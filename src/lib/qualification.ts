// Transparent, automatic qualification: the `listed` flag is computed from on-chain data rather
// than set by hand. Each automatable criterion is derived from on-chain (fsp-rewards) data and
// shown per provider with its value.
//
// Qualification LATCHES: once an entity qualifies it stays qualified, and the ONLY thing that
// revokes it is not submitting prices for ~17 consecutive epochs (60 days). After a revocation
// it must re-qualify from scratch (full criteria). The latched state lives in QualificationState
// and is advanced during ingestion
// (evaluateQualification). qualifyProvider() below computes the FRESH per-criterion checklist
// (used to decide latch-on and for the UI); the persisted latch decides the displayed badge.
//
// Not covered: independence / no-collusion (can't be automated). Qualified is a performance +
// identity signal, not a sybil guarantee.

import { prisma } from "./db";

// 30 days / 3.5-day epochs ~= 8.57 -> require ~9 epochs of history for a meaningful uptime read.
const UPTIME_WINDOW_EPOCHS = 9;

// A qualified entity is revoked after this many consecutive epochs of not submitting (60 days
// at ~3.5-day epochs).
const NO_SUBMIT_REVOKE_EPOCHS = 17;

// An epoch counts as SETTLED once its participant count reaches this share of the previous epoch's.
// Upstream (fsp-rewards) publishes an epoch incrementally, so a freshly-ingested epoch can hold only
// a fraction of its eventual entities; treating it as "latest" would mark every missing provider as
// not-submitting and silently drop it from the directory until the epoch filled in.
const SETTLED_EPOCH_MIN_RATIO = 0.8;

// Per-network cache of the newest settled epoch, memoised for the lifetime of one module load. Keyed
// by `${network}:${newestEpochId}` so a newly ingested epoch invalidates the entry naturally.
const settledEpochCache = new Map<string, number>();

/**
 * The newest epoch safe to treat as "the latest reward epoch" for qualification: walk back from the
 * newest ingested epoch while an epoch looks partially published (its participant count is well below
 * the epoch before it). Falls back to the newest epoch when there is nothing to compare against.
 */
async function settledLatestEpoch(network: string, windowEpochIds: number[]): Promise<number> {
  const newest = windowEpochIds[0];
  if (newest == null) return newest;
  const cacheKey = `${network}:${newest}`;
  const cached = settledEpochCache.get(cacheKey);
  if (cached != null) return cached;

  // Participant count per epoch in the window, so we can compare consecutive epochs.
  const counts = await prisma.providerMetricEpoch.groupBy({
    by: ["epochId"],
    where: { network, epochId: { in: windowEpochIds } },
    _count: { _all: true },
  });
  const countByEpoch = new Map(counts.map((c) => [c.epochId, c._count._all]));

  // windowEpochIds is newest-first. Accept the first epoch that is not obviously partial.
  let settled = newest;
  for (let i = 0; i < windowEpochIds.length - 1; i++) {
    const cur = countByEpoch.get(windowEpochIds[i]) ?? 0;
    const prev = countByEpoch.get(windowEpochIds[i + 1]) ?? 0;
    if (prev === 0 || cur >= prev * SETTLED_EPOCH_MIN_RATIO) {
      settled = windowEpochIds[i];
      break;
    }
    // Current epoch looks partial - step back and test the next one.
    settled = windowEpochIds[i + 1];
  }
  settledEpochCache.set(cacheKey, settled);
  return settled;
}

export type CheckStatus = "pass" | "fail" | "unknown";

export interface Check {
  key: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface Qualification {
  network: string | null;
  voter: string | null;
  qualified: boolean; // all automatable checks pass
  checks: Check[];
}

function pass(key: string, label: string, detail: string): Check {
  return { key, label, status: "pass", detail };
}
function fail(key: string, label: string, detail: string): Check {
  return { key, label, status: "fail", detail };
}
function unknown(key: string, label: string, detail: string): Check {
  return { key, label, status: "unknown", detail };
}

/**
 * Compute qualification for a provider given its addresses. Reads the provider's ingested epoch
 * metrics. Qualification is purely on-chain performance: an FTSO signal provider's job is entirely
 * on-chain, so we do not gate on a website (control of the address is already proven by the claim
 * signature; a self-supplied URL proves nothing about identity).
 */
export async function qualifyProvider(opts: {
  addresses: string[];
}): Promise<Qualification> {
  const addrs = opts.addresses.map((a) => a.toLowerCase());

  // Match to the on-chain entity (any of its 5 addresses). A provider may be a registered entity on
  // BOTH Flare and Songbird, so match ALL of them and pick the network whose checklist QUALIFIES (or
  // the best one if none qualify), instead of an arbitrary findFirst that could show one network's
  // failing checks while the other network qualifies.
  const matchedEntities = await prisma.providerOnchain.findMany({
    where: {
      OR: [
        { voter: { in: addrs } },
        { delegationAddress: { in: addrs } },
        { submitAddress: { in: addrs } },
        { submitSignaturesAddress: { in: addrs } },
        { signingPolicyAddress: { in: addrs } },
      ],
    },
  });
  const entity = matchedEntities[0] ?? null;

  if (!entity) {
    // Not matched on-chain: every criterion is on-chain, so none can be evaluated yet.
    return {
      network: null,
      voter: null,
      qualified: false,
      checks: [
        unknown("submitting", "Submitting prices", "Not matched to an on-chain FTSO entity."),
        unknown("votepower", "Sufficient vote power", "Not matched to an on-chain FTSO entity."),
        unknown("uptime", "Uptime (last 9 epochs)", "Not matched to an on-chain FTSO entity."),
      ],
    };
  }

  // Evaluate the on-chain criteria for ONE matched entity (network + voter).
  async function evaluateEntity(network: string, voter: string): Promise<Qualification> {
    // Recent epochs for this network and this voter.
    const epochs = await prisma.providerMetricEpoch.findMany({
      where: { network },
      distinct: ["epochId"],
      orderBy: { epochId: "desc" },
      // One extra: if the newest epoch is still filling upstream we discard it below, and the uptime
      // window must still have UPTIME_WINDOW_EPOCHS settled epochs to read (otherwise every provider
      // would flip to "Insufficient history" the moment a new epoch landed).
      take: UPTIME_WINDOW_EPOCHS + 1,
      select: { epochId: true },
    });
    const windowEpochIds = epochs.map((e) => e.epochId);
    // The newest epoch may still be PARTIALLY published upstream: fsp-rewards fills an epoch in over
    // time, so we can ingest it while most entities are still missing from it. Anchoring "submitting"
    // on such an epoch makes every not-yet-included provider look inactive and drops it out of the
    // directory until the epoch completes. So use the newest SETTLED epoch as the yardstick: one whose
    // participant count is not far below the epoch before it. (settledLatestEpoch is memoised per
    // network for this call.)
    const latestEpochId = await settledLatestEpoch(network, windowEpochIds);

    // The settled evaluation window: the last UPTIME_WINDOW_EPOCHS epochs at or before the settled
    // one. Everything below (activity, vote power, uptime) is judged against exactly this set.
    const uptimeEpochIds = windowEpochIds
      .filter((e) => e <= latestEpochId)
      .slice(0, UPTIME_WINDOW_EPOCHS);
    const uptimeWindowIds = new Set(uptimeEpochIds);

    const mine = await prisma.providerMetricEpoch.findMany({
      where: { network, voter, epochId: { in: windowEpochIds } },
    });
    // Judge activity over the WHOLE window, not just the newest epoch: an operator restart or a brief
    // outage costs one epoch, and dropping a provider off the directory for ~3.5 days over a single
    // blip is far harsher than "is this provider still operating?" warrants. A provider fails only
    // when it is absent from EVERY epoch in the window. `latest` is therefore its most recent
    // appearance inside the window (used for the point-in-time weight read below), not strictly the
    // newest epoch.
    const inWindow = mine
      .filter((m) => uptimeWindowIds.has(m.epochId))
      .sort((a, b) => b.epochId - a.epochId);
    const latest = inWindow[0];
    const activeEpochs = inWindow.filter(
      (m) => m.signingWeight != null || BigInt(m.feeReward ?? "0") > 0n
    );
    const lastActive = activeEpochs[0];

    // 1) Submitting prices: active in at least one epoch of the window (present in the signing policy
    //    and participating, or earning rewards). Only a provider that submitted in NONE of the last
    //    ~9 epochs is treated as not submitting.
    const submitting = lastActive
      ? pass(
          "submitting",
          "Submitting prices",
          lastActive.epochId === latestEpochId
            ? `Active in epoch ${latestEpochId}.`
            : `Last active in epoch ${lastActive.epochId}.`
        )
      : fail(
          "submitting",
          "Submitting prices",
          `Not active in any of the last ${uptimeWindowIds.size} reward epochs.`
        );

    // 2) Sufficient vote power: the entity's EFFECTIVE consensus weight for the latest epoch is
    //    non-zero. Flare normalises each entity's vote power into a uint16 signing weight (0..65535)
    //    that is its share of total network vote power; an entity's price submissions and rewards
    //    are counted with THIS weight. An entity can be registered and "submitting" yet have so
    //    little wNat that its signing weight rounds to 0 -- it participates in name but contributes
    //    nothing to the median and earns nothing. So "sufficient" means signingWeight > 0: its
    //    weight actually counts. We surface the raw weight, the network total, and the share so the
    //    check is transparent rather than a bare pass/fail. Total is the sum of all entities'
    //    signing weights this epoch (one cheap aggregate, scoped to the latest epoch).
    const sw = latest?.signingWeight != null ? BigInt(latest.signingWeight) : null;
    let votepower: Check;
    if (latest == null || sw == null) {
      votepower = fail(
        "votepower",
        "Sufficient vote power",
        `Not present in the signing policy for any of the last ${uptimeEpochIds.length} epochs.`
      );
    } else {
      // Compare the weight against the network total for the SAME epoch it was read from (the
      // entity's most recent appearance), not the newest epoch - mixing epochs would misstate the
      // share for a provider that missed the newest one.
      const weightEpochId = latest.epochId;
      // signingWeight is stored as a decimal string, so sum in JS (Prisma cannot _sum a String).
      const allWeights = await prisma.providerMetricEpoch.findMany({
        where: { network, epochId: weightEpochId, signingWeight: { not: null } },
        select: { signingWeight: true },
      });
      const total = allWeights.reduce((acc, r) => acc + BigInt(r.signingWeight as string), 0n);
      // Share in basis points (two decimals of a percent), integer math to avoid float drift.
      const shareBips = total > 0n ? Number((sw * 10000n) / total) : 0;
      // A nonzero weight whose share rounds below 0.01% shows "<0.01%" rather than a misleading
      // "0.00%" next to a passing check.
      const sharePct =
        sw > 0n && shareBips === 0 ? "<0.01" : (shareBips / 100).toFixed(2);
      const detail =
        total > 0n
          ? `Signing weight ${sw} of ${total} (${sharePct}% of network vote power).`
          : `Signing weight ${sw}.`;
      votepower =
        sw > 0n
          ? pass("votepower", "Sufficient vote power", detail)
          : fail(
              "votepower",
              "Sufficient vote power",
              `Signing weight rounds to 0: vote power too low to count toward consensus this epoch.`
            );
    }

    // 3) Uptime: present in at least ONE of the last ~9 epochs. A provider only fails when it has been
    //    absent from the ENTIRE window, i.e. it has genuinely stopped operating. Requiring near-perfect
    //    attendance punished a single missed epoch (a restart or brief outage) with ~3.5 days off the
    //    directory, which is far harsher than an availability signal should be. Honest "unknown" when
    //    there is not yet enough history.
    let uptime: Check;
    if (uptimeEpochIds.length < UPTIME_WINDOW_EPOCHS) {
      uptime = unknown(
        "uptime",
        "Uptime (last 9 epochs)",
        `Insufficient history (${uptimeEpochIds.length}/${UPTIME_WINDOW_EPOCHS} epochs).`
      );
    } else {
      const presentCount = mine.filter((m) => uptimeWindowIds.has(m.epochId)).length;
      const n = uptimeEpochIds.length;
      // Say plainly that ONE epoch is enough: "Present in 5 of 9" alone reads like four misses
      // against a near-perfect bar. And epochs before the entity first appeared on this network are
      // not misses, they are epochs in which it did not exist yet, so name them as such.
      const firstEver = await prisma.providerMetricEpoch.findFirst({
        where: { network, voter },
        orderBy: { epochId: "asc" },
        select: { epochId: true },
      });
      const oldest = Math.min(...uptimeEpochIds);
      const startedInWindow = firstEver != null && firstEver.epochId > oldest;
      const sinceStart = startedInWindow
        ? uptimeEpochIds.filter((e) => e >= firstEver!.epochId).length
        : n;
      let present: string;
      if (presentCount === 0) {
        present = `Absent from all ${n} of the last ${n} epochs. Needs at least 1.`;
      } else if (startedInWindow && presentCount === sinceStart) {
        present =
          `Present in all ${presentCount} epochs since it started (epoch ${firstEver!.epochId}). ` +
          `Met: needs only 1 of the last ${n}.`;
      } else {
        present = `Present in ${presentCount} of the last ${n} epochs. Met: needs only 1.`;
      }
      uptime =
        presentCount > 0
          ? pass("uptime", "Uptime (last 9 epochs)", present)
          : fail("uptime", "Uptime (last 9 epochs)", present);
    }

    // Note: "one provider per network" is NOT a verifiable on-chain criterion. It is an
    // operator attestation (we do not cluster entities by operator to detect entity-splitting;
    // that is a case-by-case Management Group judgment). It is surfaced as a self-declared item
    // in the UI, not as a pass/fail qualification check.
    const checks = [submitting, votepower, uptime];
    const qualified = checks.every((c) => c.status === "pass");
    return { network, voter, qualified, checks };
  }

  // Evaluate every matched entity (one per network the provider is registered on) and return the
  // network whose checklist QUALIFIES; if none qualify, return the "best" (fewest failing checks) so
  // the displayed checklist reflects the provider's strongest network, not an arbitrary one.
  const results = await Promise.all(
    matchedEntities.map((e) => evaluateEntity(e.network, e.voter))
  );
  const qualifyingResult = results.find((r) => r.qualified);
  if (qualifyingResult) return qualifyingResult;
  const failCount = (r: Qualification) => r.checks.filter((c) => c.status === "fail").length;
  results.sort((a, b) => failCount(a) - failCount(b));
  return results[0];
}

/**
 * Batch qualification for many providers, fast enough for the directory grid. Qualification is
 * purely on-chain, so this is just a fan-out over qualifyProvider with no extra I/O per provider.
 * `url` is accepted for caller convenience but is not used by qualification.
 */
export async function qualifyProviders(
  providers: {
    id: string;
    url?: string | null;
    addresses: { address: string }[];
  }[]
): Promise<Map<string, Qualification>> {
  const out = new Map<string, Qualification>();
  await Promise.all(
    providers.map(async (p) => {
      const q = await qualifyProvider({
        addresses: p.addresses.map((a) => a.address),
      });
      out.set(p.id, q);
    })
  );
  return out;
}

/**
 * Advance the LATCHED qualification state for every on-chain entity, given the latest ingested
 * epoch per network. Call this after ingestion. Rules:
 *   - Update lastSubmittedEpoch when the entity is present (submitting) this epoch.
 *   - If currently qualified: revoke only if it has not submitted for >= NO_SUBMIT_REVOKE_EPOCHS
 *     epochs; on revoke, reset to not-qualified (must re-qualify from scratch).
 *   - If not qualified: run the fresh full checklist; if all pass, latch on (qualified=true).
 */
export async function evaluateQualification(): Promise<{
  evaluated: number;
  latchedOn: number;
  revoked: number;
}> {
  const entities = await prisma.providerOnchain.findMany();
  if (!entities.length) return { evaluated: 0, latchedOn: 0, revoked: 0 };

  // Latest ingested epoch per network.
  const latestPerNetwork = new Map<string, number>();
  for (const e of entities) {
    const cur = latestPerNetwork.get(e.network) ?? 0;
    if (e.lastEpochSeen > cur) latestPerNetwork.set(e.network, e.lastEpochSeen);
  }

  // Build a map from any entity address -> the Flare Registry provider listing (for its full
  // address set, so the fresh checklist can match on any of the listing's addresses).
  const provs = await prisma.provider.findMany({
    select: {
      id: true,
      addresses: { select: { address: true } },
    },
  });
  const listingByAddress = new Map<string, (typeof provs)[number]>();
  for (const p of provs)
    for (const a of p.addresses) listingByAddress.set(a.address.toLowerCase(), p);

  let latchedOn = 0;
  let revoked = 0;

  for (const e of entities) {
    const latestEpoch = latestPerNetwork.get(e.network);
    if (latestEpoch == null) continue;

    // Did this entity submit in the latest epoch? (present in the metric rows for that epoch)
    const submittedLatest = await prisma.providerMetricEpoch.findFirst({
      where: { network: e.network, voter: e.voter, epochId: latestEpoch },
      select: { id: true },
    });

    const state = await prisma.qualificationState.findUnique({
      where: { network_voter: { network: e.network, voter: e.voter } },
    });

    const lastSubmittedEpoch = submittedLatest
      ? latestEpoch
      : (state?.lastSubmittedEpoch ?? null);

    let qualified = state?.qualified ?? false;
    let qualifiedAt = state?.qualifiedAt ?? null;

    // The no-submit gap: epochs since this entity last submitted. Used both to revoke a latched
    // entity AND to refuse to latch one that is already stale (prevents latch/revoke flapping).
    const gap = lastSubmittedEpoch == null ? Infinity : latestEpoch - lastSubmittedEpoch;
    const stale = gap >= NO_SUBMIT_REVOKE_EPOCHS;

    if (qualified) {
      // Latched on: revoke only after a long no-submit gap.
      if (stale) {
        qualified = false;
        qualifiedAt = null;
        revoked++;
      }
    } else if (!stale) {
      // Not yet qualified and currently active: run the fresh checklist; latch on if all pass.
      // (A stale entity is never latched, so it cannot latch-then-immediately-revoke.)
      const listing = [
        e.voter,
        e.delegationAddress,
        e.submitAddress,
        e.submitSignaturesAddress,
        e.signingPolicyAddress,
      ]
        .map((a) => (a ? listingByAddress.get(a.toLowerCase()) : undefined))
        .find(Boolean);

      const fresh = await qualifyProvider({
        addresses: listing ? listing.addresses.map((a) => a.address) : [e.voter],
      });
      if (fresh.qualified) {
        qualified = true;
        qualifiedAt = new Date();
        latchedOn++;
      }
    }

    await prisma.qualificationState.upsert({
      where: { network_voter: { network: e.network, voter: e.voter } },
      create: {
        network: e.network,
        voter: e.voter,
        qualified,
        qualifiedAt,
        lastSubmittedEpoch,
        lastEvaluatedEpoch: latestEpoch,
      },
      update: { qualified, qualifiedAt, lastSubmittedEpoch, lastEvaluatedEpoch: latestEpoch },
    });
  }

  return { evaluated: entities.length, latchedOn, revoked };
}

/**
 * Read the persisted latched qualification for a set of provider addresses. Returns true if the
 * matched entity is currently latched-qualified. This is what the feed/UI should display.
 */
export async function latchedQualifiedByAddresses(
  addressSets: { id: string; addresses: string[] }[]
): Promise<Map<string, boolean>> {
  const states = await prisma.qualificationState.findMany({ where: { qualified: true } });
  const qualifiedAddrs = new Set<string>();
  // Map qualified entities' voter to true; we also need their other addresses, so join via
  // ProviderOnchain.
  if (states.length) {
    const entities = await prisma.providerOnchain.findMany({
      where: {
        OR: states.map((s) => ({ network: s.network, voter: s.voter })),
      },
    });
    for (const e of entities) {
      for (const a of [
        e.voter,
        e.delegationAddress,
        e.submitAddress,
        e.submitSignaturesAddress,
        e.signingPolicyAddress,
      ])
        if (a) qualifiedAddrs.add(a.toLowerCase());
    }
  }
  const out = new Map<string, boolean>();
  for (const p of addressSets) {
    out.set(p.id, p.addresses.some((a) => qualifiedAddrs.has(a.toLowerCase())));
  }
  return out;
}

// The consecutive-no-submit epochs that revoke a qualified entity (exported for consumers).
export const REVOKE_AFTER_EPOCHS = NO_SUBMIT_REVOKE_EPOCHS;

export interface QualRisk {
  qualified: boolean;
  qualifiedSince: string | null; // ISO timestamp the current latch started (qualifiedAt)
  lastSubmittedEpoch: number | null;
  epochsSinceSubmit: number | null; // 0 = submitted in the latest evaluated epoch
  epochsUntilRevoke: number | null; // how many more missed epochs until revoke (REVOKE - sinceSubmit)
  revokeAfterEpochs: number; // the threshold (constant), for context
}

/**
 * Like latchedQualifiedByAddresses but returns the qualification RISK state per provider:
 * how long they've been qualified, epochs since last submission, and epochs until they'd be
 * revoked if they keep missing. Lets consumers see disqualification risk.
 */
export async function latchedRiskByAddresses(
  addressSets: { id: string; addresses: string[] }[]
): Promise<Map<string, QualRisk>> {
  const states = await prisma.qualificationState.findMany();
  const entities = await prisma.providerOnchain.findMany();
  // Latest evaluated epoch per network (the reference point for "epochs since submit").
  const latestPerNetwork = new Map<string, number>();
  for (const s of states) {
    if (s.lastEvaluatedEpoch == null) continue;
    const cur = latestPerNetwork.get(s.network) ?? 0;
    if (s.lastEvaluatedEpoch > cur) latestPerNetwork.set(s.network, s.lastEvaluatedEpoch);
  }
  // address -> state (via the entity's addresses).
  const stateByKey = new Map(states.map((s) => [`${s.network}:${s.voter}`, s]));
  const stateByAddr = new Map<string, (typeof states)[number]>();
  for (const e of entities) {
    const st = stateByKey.get(`${e.network}:${e.voter}`);
    if (!st) continue;
    for (const a of [
      e.voter,
      e.delegationAddress,
      e.submitAddress,
      e.submitSignaturesAddress,
      e.signingPolicyAddress,
    ])
      if (a) stateByAddr.set(a.toLowerCase(), st);
  }

  const out = new Map<string, QualRisk>();
  for (const p of addressSets) {
    let st: (typeof states)[number] | undefined;
    for (const a of p.addresses) {
      const s = stateByAddr.get(a.toLowerCase());
      // Prefer a qualified state if the provider matches multiple networks.
      if (s && (!st || (s.qualified && !st.qualified))) st = s;
    }
    if (!st) {
      out.set(p.id, {
        qualified: false,
        qualifiedSince: null,
        lastSubmittedEpoch: null,
        epochsSinceSubmit: null,
        epochsUntilRevoke: null,
        revokeAfterEpochs: NO_SUBMIT_REVOKE_EPOCHS,
      });
      continue;
    }
    const latest = latestPerNetwork.get(st.network) ?? st.lastEvaluatedEpoch ?? null;
    const sinceSubmit =
      latest != null && st.lastSubmittedEpoch != null ? latest - st.lastSubmittedEpoch : null;
    out.set(p.id, {
      qualified: st.qualified,
      qualifiedSince: st.qualified ? (st.qualifiedAt?.toISOString() ?? null) : null,
      lastSubmittedEpoch: st.lastSubmittedEpoch,
      epochsSinceSubmit: sinceSubmit,
      epochsUntilRevoke:
        st.qualified && sinceSubmit != null
          ? Math.max(0, NO_SUBMIT_REVOKE_EPOCHS - sinceSubmit)
          : null,
      revokeAfterEpochs: NO_SUBMIT_REVOKE_EPOCHS,
    });
  }
  return out;
}

// 3 months at 3.5-day epochs ~= 26 epochs. A provider not qualified for this long is purged.
// Reward epochs of silence after which a provider counts as departed. Exported because the feed
// publishes the same judgement as flareregistry.status rather than removing the entry: a departed
// provider stays in the list at listed:false, so the threshold has to be the same number in both
// places or the feed and the status would disagree about the same provider.
export const PURGE_AFTER_EPOCHS = 26;

// There is no purge. A provider that stops submitting is not removed from anything: it keeps its
// listing, its page and its place in the feed, and the feed reports it as status "departed" once
// it has been silent for PURGE_AFTER_EPOCHS. Removing it used to mean consumers had nothing at
// that address, which is why Flare's Systems Explorer sourced the names of twenty-nine
// still-registered entities from a provider list that was archived and can never be updated.

