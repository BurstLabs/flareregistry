import type { ConductDirectoryView } from "@/lib/governance";
import { prisma } from "@/lib/db";
import { getChain } from "@/lib/chains";
import { isNewcomerAddress } from "@/lib/newcomer";
import { metricsForProviders, formatWeiCompact } from "@/lib/metrics";
import { chainIdentities, collapseChains, getSuccessionLinks } from "@/lib/succession";
import {
  qualifyProviders,
  latchedQualifiedByAddresses,
  PURGE_AFTER_EPOCHS,
} from "@/lib/qualification";
import {
  isHeldNewProvider,
  isHeldNewClaim,
  holdAnchor,
  claimAnchor,
  NEW_PROVIDER_WINDOW_DAYS,
} from "@/lib/governance";
import { DirectoryClient, type CardProvider } from "@/components/directory-client";

// Public directory. Fetches + computes here, hands a serializable shape to the client component.
export const dynamic = "force-dynamic";

const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL ?? "";

function cardLogo(logoPath: string | null, logoURI: string | null): string {
  if (logoPath)
    return `${PUBLIC_BASE_URL}${logoPath.startsWith("/") ? "" : "/"}${logoPath}`;
  return logoURI ?? "/logo-placeholder.png";
}

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ show?: string }>;
}) {
  // THREE VIEWS, not two.
  //
  // "all" existed so nothing could be hidden, but it answers the wrong question for the one reader
  // who most needs an answer: somebody asking which providers are in a review window RIGHT NOW. A
  // held provider is by definition not qualified, so the default view never shows it, and finding it
  // under "all" meant scrolling 105 rows looking for an amber clock. The window is the whole point of
  // the hold, and it was the one thing the directory could not be asked about.
  const showParam = (await searchParams)?.show;
  const showAll = showParam === "all";
  const showReview = showParam === "review";

  const everyProvider = await prisma.provider.findMany({
    where: {
      OR: [{ addresses: { some: { verified: true } } }, { source: { in: ["imported", "onchain"] } }],
    },
    include: { addresses: true },
    orderBy: { name: "asc" },
  });

  // THE SAME RULE THE FEED USES: show a provider we hold evidence of our own for, which is an
  // address its owner signed for or a match to an entity registered on-chain. A provider that has
  // stopped submitting keeps its card and is marked unlisted; it is not hidden, because hiding it
  // is what left consumers with nothing to resolve its name against.
  //
  // What this does exclude is the thirty-six rows seeded from the legacy provider list in June for
  // operators we have never found on-chain on either network (SAKURA and the like). Without the
  // filter they reappear here, which is the bug the old archive flag was papering over.
  const onchainEntities = await prisma.providerOnchain.findMany({
    select: {
      network: true,
      lastEpochSeen: true,
      voter: true,
      delegationAddress: true,
      submitAddress: true,
      submitSignaturesAddress: true,
      signingPolicyAddress: true,
    },
  });
  const onchainAddrs = new Set<string>();
  const entityByAddr = new Map<string, (typeof onchainEntities)[number]>();
  const latestEpochByNetwork = new Map<string, number>();
  for (const e of onchainEntities) {
    if (e.lastEpochSeen > (latestEpochByNetwork.get(e.network) ?? -1)) {
      latestEpochByNetwork.set(e.network, e.lastEpochSeen);
    }
    for (const a of [
      e.voter,
      e.delegationAddress,
      e.submitAddress,
      e.submitSignaturesAddress,
      e.signingPolicyAddress,
    ]) {
      if (a) {
        onchainAddrs.add(a.toLowerCase());
        entityByAddr.set(a.toLowerCase(), e);
      }
    }
  }
  const all = everyProvider.filter((p) =>
    p.addresses.some(
      (a) => a.verified || a.entityRegistered || onchainAddrs.has(a.address.toLowerCase())
    )
  );

  // An address a delegation-address handover leads from to an entity row counts as matched, the same
  // rule the feed and the provider page use (lib/succession.ts). Without it the listing would read
  // "Dormant" and "Departed" until the new identity shows up in the reward data.
  const successionLinks = await getSuccessionLinks();
  if (successionLinks.length) {
    for (const p of all)
      for (const a of p.addresses) {
        const key = a.address.toLowerCase();
        if (entityByAddr.has(key)) continue;
        for (const net of ["flare", "songbird"]) {
          const ids = new Set(chainIdentities(successionLinks, net, [key]));
          if (!ids.size) continue;
          const hit = collapseChains(
            successionLinks,
            onchainEntities.filter((e) => e.network === net && ids.has(e.voter.toLowerCase())),
          )[0];
          if (hit) {
            entityByAddr.set(key, hit);
            break;
          }
        }
      }
  }

  const latched = await latchedQualifiedByAddresses(
    all.map((p) => ({ id: p.id, addresses: p.addresses.map((a) => a.address) }))
  );
  const qualifications = await qualifyProviders(all);

  const { governanceByProvider } = await import("@/lib/governance");
  const govByProvider = await governanceByProvider();
  const isSuspended = (id: string) => govByProvider.get(id)?.suspended ?? false;

  // New-provider hold: a provider inside its 30-day new-provider window (anchored on the signed-
  // claim date) is treated exactly like a not-yet-listed provider even if it already qualifies,
  // so a pre-warmed on-chain entity cannot register and instantly show as Qualified/listed before
  // the Management Group can react. Not MG-gated: it lists automatically once the window elapses.
  // A live governance case (pending or under review) also holds it, independent of the clock, so a
  // case opened late in the window keeps it unlisted through the vote instead of auto-listing at
  // day 30 mid-vote (matches feed.ts).
  const now = new Date();
  // The hold anchor, not the row date; see holdAnchor in lib/governance.
  const createdById = new Map(all.map((p) => [p.id, holdAnchor(p)]));
  const sourceById = new Map(all.map((p) => [p.id, p.source]));
  // The claim clock, kept beside the entity clock; a provider is held until both have run.
  const claimedById = new Map(all.map((p) => [p.id, claimAnchor(p)]));
  // What the listing was before it was claimed; only a chain-only registration serves a window.
  const claimSrcById = new Map(all.map((p) => [p.id, p.claimedFromSource]));
  const held = (id: string) => {
    const c = createdById.get(id);
    const g = govByProvider.get(id);
    return (
      (c ? isHeldNewProvider(c, now) : false) ||
      isHeldNewClaim(claimedById.get(id) ?? null, claimSrcById.get(id) ?? null, now) ||
      !!g?.underReview ||
      !!g?.pending
    );
  };
  const isQualified = (id: string) => (latched.get(id) ?? false) && !held(id);
  // The auto-list date for a provider held SOLELY by the new-provider clock, mirroring the provider
  // detail page so the directory card explains the hold instead of silently showing a qualifying-but-
  // unlisted provider. Gated on meetsCriteria: the hold is only the reason a provider isn't listed
  // when it already passes every on-chain check. A provider still failing a check (e.g. uptime) is
  // unlisted because of that failure, not the clock, so surfacing "lists on {date}" would be
  // misleading (the date is irrelevant until the check passes). Null then, and null when a live case
  // has no fixed end date. Matches provider/[address]/page.tsx exactly.
  const heldUntil = (id: string) => {
    const c = createdById.get(id);
    const g = govByProvider.get(id);
    const liveCase = !!g?.underReview || !!g?.pending;
    const meetsCriteria = latched.get(id) ?? false;
    const cl = claimedById.get(id) ?? null;
    const byEntity = !!c && isHeldNewProvider(c, now);
    const byClaim = isHeldNewClaim(cl, claimSrcById.get(id) ?? null, now);
    // NOT FOR A CHAIN-ONLY LISTING, which has listed hardcoded false: the clock running out
    // changes nothing, so naming a date is a promise nothing will keep. Matches the detail page.
    if (sourceById.get(id) === "onchain") return null;
    if (!c || !meetsCriteria || liveCase || (!byEntity && !byClaim)) return null;
    // The later of the two clocks, matching provider/[address]/page.tsx exactly.
    return new Date(
      Math.max(
        byEntity ? c.getTime() + NEW_PROVIDER_WINDOW_DAYS * 86_400_000 : 0,
        byClaim && cl ? cl.getTime() + NEW_PROVIDER_WINDOW_DAYS * 86_400_000 : 0
      )
    ).toISOString();
  };
  // True if any qualification check passes. Zero passes = stale name, hidden even from "show all".
  const hasAnyPass = (id: string) =>
    (qualifications.get(id)?.checks ?? []).some((c) => c.status === "pass");

  // DEPARTED, the same judgement the feed publishes as flareregistry.status: not qualified and
  // silent for PURGE_AFTER_EPOCHS on every network we match it on.
  const isDeparted = (p: (typeof all)[number]) => {
    if (isQualified(p.id)) return false;
    const silences = p.addresses
      .map((a) => entityByAddr.get(a.address.toLowerCase()))
      .filter((e): e is NonNullable<typeof e> => !!e)
      .map((e) => (latestEpochByNetwork.get(e.network) ?? e.lastEpochSeen) - e.lastEpochSeen);
    return silences.length > 0 && silences.every((g) => g >= PURGE_AFTER_EPOCHS);
  };

  // A confirmed EntityManager registration that has not taken part YET. It passes no qualification
  // check by definition, so it needs naming here for the same reason departed does. Same rule as the
  // feed: the flag only counts while no on-chain entity matches the address. Once the provider
  // starts submitting it is an ordinary entity (HUMAN_589 kept showing "Dormant" while submitting).
  // A newcomer (registered for an epoch not yet ingested) is the same case with a first epoch still
  // running, so it is named as that and never as dormant (lib/newcomer.ts).
  const addrNewcomer = (a: (typeof all)[number]["addresses"][number]) =>
    isNewcomerAddress({
      entityRegistered: a.entityRegistered,
      entityRegisteredEpoch: a.entityRegisteredEpoch,
      matched: entityByAddr.has(a.address.toLowerCase()),
      latestIngestedEpoch: latestEpochByNetwork.get(getChain(a.chainId)?.key ?? ""),
    });
  const isNewcomer = (p: (typeof all)[number]) => p.addresses.some(addrNewcomer);
  const isDormant = (p: (typeof all)[number]) =>
    !isNewcomer(p) &&
    p.addresses.some((a) => a.entityRegistered && !entityByAddr.has(a.address.toLowerCase()));

  // Hide a row only when there is nothing we can say about it: no qualification check passes AND
  // we cannot call it departed or dormant either. A departed provider used to be hidden here too,
  // by a filter written when it was also archived out of the feed, which meant the directory kept
  // a provider invisible for the states we can describe most precisely.
  const listable = all.filter((p) => hasAnyPass(p.id) || isDeparted(p) || isDormant(p) || isNewcomer(p));
  // An "onchain" provider was seeded from the chain because it is registered and submitting, but
  // nothing publishes a name, a site or a logo for it and nobody has claimed it. It is held out of
  // the default view for that reason and not because of anything about its performance: it may well
  // be Qualified, and its card says so. Putting a row of bare addresses in front of every visitor
  // would be worse than the gap it closes, but hiding them entirely is what let a third-party list
  // decide, invisibly, which competitors this registry shows.
  const isOnchainOnly = (p: (typeof all)[number]) => p.source === "onchain";
  // Qualified count and the default view both exclude suspended providers. The "show all" view
  // still shows them (with a Suspended chip) so the record stays public.
  const qualifiedCount = listable.filter(
    (p) => isQualified(p.id) && !isSuspended(p.id) && !isOnchainOnly(p)
  ).length;
  // Everything inside a review window: the new-provider clock, the new-claim clock, or a live
  // governance case. Chain-only listings are excluded because their clock decides nothing (they are
  // unclaimed and never auto-list), so calling them "under review" would pad the number with rows
  // nobody is reviewing.
  const underReview = listable.filter((p) => held(p.id) && !isOnchainOnly(p));
  const shown = showAll
    ? listable
    : showReview
      ? underReview
      : listable.filter((p) => isQualified(p.id) && !isSuspended(p.id) && !isOnchainOnly(p));

  const metrics = await metricsForProviders(shown);

  // REPUTATION, read from the precomputed table rather than scored inline. Running the scorer here
  // would be ~14 queries per provider against every listing on the page. See compute-scores.
  //
  // The stored version is checked against the running one: the rules have moved several times, and a
  // row written under older rules is a different number wearing the same name. A mismatched row is
  // treated as absent, so a card shows no score rather than a misleading one.
  // PENDING CONDUCT CASES, resolved on the SERVER for a signed-in Management Group member.
  //
  // The client used to do this in two round trips after paint, confirm membership then fetch counts,
  // so a member watched the badges appear a beat after the cards. The session cookie is already on
  // this request and is proof of control, so both answers are available here and the badges can be
  // in the first byte of HTML.
  //
  // SAFE ONLY BECAUSE THIS ROUTE IS force-dynamic. Rendering per session means one member's view is
  // never handed to anyone else. If this page is ever made static or shared-cached, this block must
  // move back to the client, or a sealed case would be served to whoever got the cached copy.
  const { getSessionAddress } = await import("@/lib/session");
  const { loadMembers, memberVoterFor, conductDirectoryForMember } = await import("@/lib/governance");
  const session = await getSessionAddress();
  let viewerIsMember = false;
  let initialPending: ConductDirectoryView["pending"] = [];
  let initialOpen: ConductDirectoryView["open"] = [];
  if (session) {
    try {
      const members = await loadMembers();
      const memberVoter = memberVoterFor(session, members.voterByAddress);
      if (memberVoter) {
        viewerIsMember = true;
        // The SAME loader the API uses, so the badges a member sees in the first paint and the ones
        // they see after a refetch cannot disagree. This shape had been written out twice before.
        const dir = await conductDirectoryForMember(memberVoter);
        initialPending = dir.pending;
        initialOpen = dir.open;
      }
    } catch {
      // Membership unreadable: fall through as a non-member. The client still probes after mount, so
      // a transient failure here costs the flicker it used to have, not the feature.
    }
  }

  const { REPUTATION_VERSION } = await import("@/lib/reputation");
  const scoreRows = await prisma.providerScore.findMany({
    where: { version: REPUTATION_VERSION },
    select: { network: true, voter: true, score: true, band: true },
  });
  const scoreByVoter = new Map(
    scoreRows.map((r) => [`${r.network}:${r.voter.toLowerCase()}`, r])
  );
  // A provider is matched through its entity, which is what the score is keyed by. metricsForProviders
  // already resolved that entity, so reuse it rather than repeating the five-role join.
  // FLARE ONLY, matching the provider page. This looked the score up on the provider's OWN
  // network, so a Songbird-only provider carried "17 - Needs attention" on its card while the page
  // it linked to showed no score at all, because that page has always scored Flare and nothing
  // else. A number visible exactly where it cannot be examined is the worst of the two.
  const scoreFor = (id: string) => {
    const m = metrics.get(id);
    if (!m || m.network !== "flare") return null;
    return scoreByVoter.get(`flare:${m.voter.toLowerCase()}`) ?? null;
  };
  const { managementGroupByProvider } = await import("@/lib/management-group");
  const mgByProvider = await managementGroupByProvider();

  // Batch-load per-validator stats (fee/connected) for every node across all shown providers in one
  // query, then map per provider for the card validator list.
  const allNodeIds = Array.from(new Set([...metrics.values()].flatMap((m) => m.nodeIds)));
  const validatorRows = allNodeIds.length
    ? await prisma.providerValidator.findMany({ where: { nodeId: { in: allNodeIds } } })
    : [];
  const validatorByNode = new Map(validatorRows.map((v) => [v.nodeId, v]));

  const cards: CardProvider[] = shown.map((p) => {
    const m = metrics.get(p.id);
    const q = qualifications.get(p.id);
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      url: p.url,
      logo: cardLogo(p.logoPath, p.logoURI),
      // See the provider page: a chain-only listing shows its checks but never claims to qualify,
      // since it cannot be listed. The qualified COUNT above already excluded these.
      qualified: isQualified(p.id) && !isOnchainOnly(p),
      heldUntil: heldUntil(p.id),
      registered: !!m?.registered,
      managementGroup: mgByProvider.get(p.id) ?? false,
      verified: p.source === "submitted",
      onchainOnly: isOnchainOnly(p),
      departed: isDeparted(p),
      dormant: isDormant(p),
      newcomer: isNewcomer(p),
      roles: m?.roles ?? [],
      // WHY THERE IS NO FIGURE, when there is none. An empty space meant Songbird, or too little
      // history, or departed, and a reader could not tell which.
      reputationNote: (() => {
        const m = metrics.get(p.id);
        if (!m) return null;
        if (m.network !== "flare") return "offNetwork" as const;
        const r = scoreByVoter.get(`flare:${m.voter.toLowerCase()}`);
        return r && r.score == null ? ("immature" as const) : null;
      })(),
      reputation: (() => {
        const r = scoreFor(p.id);
        // An immature row carries no figure; the note above says so instead.
        return r && r.score != null && r.band != null ? { score: r.score, band: r.band } : null;
      })(),
      governance: govByProvider.get(p.id)
        ? {
            pending: govByProvider.get(p.id)!.pending,
            underReview: govByProvider.get(p.id)!.underReview,
            suspended: govByProvider.get(p.id)!.suspended,
            caseId: govByProvider.get(p.id)!.caseId,
          }
        : null,
      votePower: formatWeiCompact(m?.wNatWeight ?? null),
      reward: formatWeiCompact(m?.delegatorReward ?? null),
      rewardEpoch: m?.lastEpoch ?? null,
      validators: (m?.nodeIds ?? []).map((id) => {
        const v = validatorByNode.get(id);
        return {
          nodeId: id,
          feePercent: v?.feePercent ?? null,
          connected: v?.connected ?? null,
        };
      }),
      checks: (q?.checks ?? []).map((c) => ({
        key: c.key,
        label: c.label,
        status: c.status,
        detail: c.detail,
      })),
      chains: Array.from(
        new Set(p.addresses.map((a) => getChain(a.chainId)?.name ?? `chain ${a.chainId}`))
      ),
      privateNode: !!p.privateNode,
      singleEntity: !!p.singleEntity,
      algorithm: p.algorithm,
      detailAddress: p.addresses[0]?.address ?? "",
    };
  });

  return (
    <DirectoryClient
      providers={cards}
      total={listable.length}
      qualifiedCount={qualifiedCount}
      viewerIsMember={viewerIsMember}
      initialPending={initialPending}
      initialOpen={initialOpen}
      showAll={showAll}
      showReview={showReview}
      reviewCount={underReview.length}
    />
  );
}
