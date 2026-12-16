import { notFound } from "next/navigation";
import type { LiveConductView, SubjectCase } from "@/lib/governance";
import { prisma } from "@/lib/db";
import { getChain } from "@/lib/chains";
import { toChecksum } from "@/lib/validation";
import { isNewcomerAddress } from "@/lib/newcomer";
import { metricsForProvider, formatWeiCompact, listingAddressesForSigner } from "@/lib/metrics";
import {
  qualifyProviders,
  latchedQualifiedByAddresses,
  PURGE_AFTER_EPOCHS,
} from "@/lib/qualification";
import {
  isHeldNewProvider,
  isHeldNewClaim,
  inNewProviderWindow,
  holdAnchor,
  claimAnchor,
  NEW_PROVIDER_WINDOW_DAYS,
} from "@/lib/governance";
import {
  chainIdentities,
  chainOf,
  collapseChains,
  entityWhere,
  getSuccessionLinks,
  mergeEpochRows,
  successionView,
} from "@/lib/succession";
import { ProviderDetailClient, type DetailData } from "@/components/provider-detail-client";
import { fetchRemovableMemberViews, fetchVotingRecord } from "@/lib/mg-votes";
import { isProtectedMember } from "@/lib/protected-members";

export const dynamic = "force-dynamic";

const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL ?? "";

function cardLogo(logoPath: string | null, logoURI: string | null): string {
  if (logoPath) return `${PUBLIC_BASE_URL}${logoPath.startsWith("/") ? "" : "/"}${logoPath}`;
  return logoURI ?? "/logo-placeholder.png";
}

export default async function ProviderDetail({
  params,
}: {
  params: Promise<{ address: string }>;
}) {
  const addr = (await params).address.toLowerCase();

  // Find the provider that owns this address. Resolve by a stored listing address OR by any of the
  // entity's five on-chain role addresses, so a link shared with a non-delegation role address (e.g.
  // after claiming with a submit address) still resolves to the listing.
  let owned = await prisma.providerAddress.findFirst({
    where: { address: addr },
    include: { provider: { include: { addresses: true, chainDescriptions: true } } },
  });
  if (!owned) {
    const canon = await listingAddressesForSigner(addr);
    if (canon.length) {
      owned = await prisma.providerAddress.findFirst({
        where: { address: { in: canon } },
        include: { provider: { include: { addresses: true, chainDescriptions: true } } },
      });
    }
  }
  if (!owned) notFound();
  const p = owned.provider;
  const addresses = p.addresses.map((a) => a.address);

  const [metrics, qualMap, latchedMap] = await Promise.all([
    metricsForProvider(addresses),
    qualifyProviders([{ id: p.id, url: p.url, addresses: p.addresses.map((a) => ({ address: a.address })) }]),
    latchedQualifiedByAddresses([{ id: p.id, addresses }]),
  ]);
  const qual = qualMap.get(p.id);

  // Per-epoch history for the matched entity (for the trend).
  // Every identity in the matched voter's handover chain contributes its epochs; one row per epoch,
  // the larger signing weight winning when two identities both hold the epoch.
  const historyLinks = await getSuccessionLinks();
  const historyRows = metrics
    ? mergeEpochRows(
        await prisma.providerMetricEpoch.findMany({
          where: { network: metrics.network, voter: { in: chainOf(historyLinks, metrics.network, metrics.voter) } },
          orderBy: { epochId: "asc" },
        }),
      )
    : [];

  // Per-validator stats (fee/uptime/connected) for this entity's node ids, joined by nodeId.
  const validatorInfo =
    metrics && metrics.nodeIds.length
      ? await (await import("@/lib/validators")).validatorsForNodeIds(metrics.network, metrics.nodeIds)
      : new Map();
  const validators = (metrics?.nodeIds ?? []).map((id) => {
    const v = validatorInfo.get(id);
    return {
      nodeId: id,
      feePercent: v?.feePercent ?? null,
      uptimePercent: v?.uptimePercent ?? null,
      connected: v?.connected ?? null,
    };
  });

  // The full registered on-chain entity (all five role addresses) for each network this provider
  // is matched on, so the detail page can show the entity's complete on-chain identity.
  const lowerAddrs = addresses.map((a) => a.toLowerCase());
  // Widened through delegation-address handovers: identities linked by one are one provider, and the
  // newest identity that has an entity row is the one shown (lib/succession.ts).
  const successionLinks = await getSuccessionLinks();
  const entities = collapseChains(
    successionLinks,
    await prisma.providerOnchain.findMany({ where: entityWhere(successionLinks, lowerAddrs) }),
  );
  const entityRoleAddrs = new Set(
    entities.flatMap((e) =>
      [e.voter, e.delegationAddress, e.submitAddress, e.submitSignaturesAddress, e.signingPolicyAddress]
        .filter((x): x is string => !!x)
        .map((x) => x.toLowerCase())
    )
  );
  // DEPARTED: the same judgement the feed publishes as flareregistry.status and the directory
  // prints as a chip. Not qualified, and silent past the purge window on every network we match.
  const latestEpochByNetwork = new Map<string, number>();
  for (const row of await prisma.providerOnchain.findMany({
    select: { network: true, lastEpochSeen: true },
  })) {
    if (row.lastEpochSeen > (latestEpochByNetwork.get(row.network) ?? -1)) {
      latestEpochByNetwork.set(row.network, row.lastEpochSeen);
    }
  }
  const silences = entities.map(
    (e) => (latestEpochByNetwork.get(e.network) ?? e.lastEpochSeen) - e.lastEpochSeen
  );
  const departed =
    !(latchedMap.get(p.id) ?? false) &&
    silences.length > 0 &&
    silences.every((g) => g >= PURGE_AFTER_EPOCHS);

  // THE SAME RULE THE FEED AND THE DIRECTORY USE. A listing we publish nowhere should not have a
  // page either: no entity registered on any network and no address its owner signed for means we
  // hold no evidence of our own, only a row copied from a legacy list in June. Thirty-six of those
  // exist. They used to 404 because they were archived; the archive flag is gone and the reason it
  // stood for is stated directly, so the page does not render a name with nothing behind it.
  if (
    entities.length === 0 &&
    !p.addresses.some((a) => a.verified || a.entityRegistered)
  ) {
    notFound();
  }

  const NETWORK_LABEL: Record<string, string> = { flare: "Flare", songbird: "Songbird" };
  const entityAddresses = entities.map((e) => ({
    network: NETWORK_LABEL[e.network] ?? e.network,
    // roleKey is a stable identifier translated client-side (detail.role.*); role keeps the English
    // term as a fallback for any client that does not translate.
    roles: [
      { roleKey: "identity", role: "Identity", address: e.voter },
      { roleKey: "submit", role: "Submit", address: e.submitAddress },
      { roleKey: "submitSignatures", role: "Submit signatures", address: e.submitSignaturesAddress },
      { roleKey: "signingPolicy", role: "Signing policy", address: e.signingPolicyAddress },
      { roleKey: "delegation", role: "Delegation", address: e.delegationAddress },
    ].filter((r): r is { roleKey: string; role: string; address: string } => !!r.address),
  }));

  // A listing address no ProviderOnchain entity matches. An address a handover chain leads from to an
  // entity row counts as matched: see lib/succession.
  const addrMatched = (a: (typeof p.addresses)[number]) =>
    entityRoleAddrs.has(a.address.toLowerCase()) ||
    entities.some((e) => chainIdentities(successionLinks, e.network, [a.address]).includes(e.voter.toLowerCase()));
  // Same rule as the feed and the directory (lib/newcomer.ts).
  const newcomer = p.addresses.some((a) =>
    isNewcomerAddress({
      entityRegistered: a.entityRegistered,
      entityRegisteredEpoch: a.entityRegisteredEpoch,
      matched: addrMatched(a),
      latestIngestedEpoch: latestEpochByNetwork.get(getChain(a.chainId)?.key ?? ""),
    }),
  );
  // Chain-read role addresses for a network where no entity matched, so a dormant or newcomer listing
  // still shows its registration. One block per network, never beside a matched entity. Display only.
  const chainEntityAddresses: typeof entityAddresses = [];
  for (const a of p.addresses) {
    const key = getChain(a.chainId)?.key;
    if (!key || !a.entityRegistered || !a.entityIdentity) continue;
    if (entities.some((e) => e.network === key)) continue;
    const label = NETWORK_LABEL[key] ?? key;
    if (chainEntityAddresses.some((c) => c.network === label)) continue;
    chainEntityAddresses.push({
      network: label,
      roles: [
        { roleKey: "identity", role: "Identity", address: a.entityIdentity },
        { roleKey: "submit", role: "Submit", address: a.entitySubmit },
        { roleKey: "submitSignatures", role: "Submit signatures", address: a.entitySubmitSignatures },
        { roleKey: "signingPolicy", role: "Signing policy", address: a.entitySigningPolicy },
        { roleKey: "delegation", role: "Delegation", address: a.entityDelegation },
      ].filter((r): r is { roleKey: string; role: string; address: string } => !!r.address)
        .map((r) => ({ ...r, address: toChecksum(r.address) })),
    });
  }

  // Management Group standing. The group is a single Flare mainnet contract, so only the Flare entity
  // has one; a Songbird-only provider gets no section rather than a misleading "not eligible".
  const flareEntity = entities.find((e) => e.network === "flare") ?? null;
  const mg =
    flareEntity && flareEntity.mgCheckedEpoch != null
      ? {
          identity: flareEntity.voter,
          member: flareEntity.managementGroup,
          memberSinceEpoch: flareEntity.mgMemberSinceEpoch,
          eligible: flareEntity.mgEligible,
          blockReason: flareEntity.mgBlockReason,
          rewardedStreak: flareEntity.mgRewardedStreak,
          requiredEpochs: flareEntity.mgRequiredEpochs,
          epochsRemaining: flareEntity.mgEpochsRemaining,
          blockedAtEpoch: flareEntity.mgBlockedAtEpoch,
          blockedUntil: flareEntity.mgBlockedUntil?.toISOString() ?? null,
          removedAt: flareEntity.managementGroup ? null : flareEntity.mgRemovedAt?.toISOString() ?? null,
          removedReason: flareEntity.managementGroup ? null : flareEntity.mgRemovedReason,
          chillClearEpoch: flareEntity.mgChillClearEpoch,
          eligibleEstimatedAt: flareEntity.mgEligibleEstimatedAt?.toISOString() ?? null,
          blockedAtEpochTs: flareEntity.mgBlockedAtEpochTs?.toISOString() ?? null,
          checkedEpoch: flareEntity.mgCheckedEpoch,
          checkedAt: flareEntity.mgCheckedAt?.toISOString() ?? null,
          // Removal standing. Only meaningful for a sitting member; null everywhere else.
          // A listed member reads as not removable HERE TOO, not only in the panel: this flag is
          // what puts the warning and the button on the provider's own page, and leaving it true
          // would offer from one page exactly what the other declines to. The participation margin
          // below it is untouched, so the standing the member needs to act on is still stated.
          removable: isProtectedMember(flareEntity.voter) ? false : flareEntity.mgRemovable,
          removeReason: isProtectedMember(flareEntity.voter) ? null : flareEntity.mgRemoveReason,
          missedVotes: flareEntity.mgMissedVotes,
          relevantProposals: flareEntity.mgRelevantProposals,
          missedVotesLimit: flareEntity.mgMissedVotesLimit,
          epochsSinceReward: flareEntity.mgEpochsSinceReward,
          // THE WHOLE REMOVABLE SET, not just this provider's own standing. Removal is
          // permissionless, so the useful thing to put in front of a reader who is already looking
          // at the group is every member a stranger could remove today, this page's subject
          // included. Own try/catch: a sidebar fact must not cost the page.
          removableAll: await fetchRemovableMemberViews().catch(() => []),
          groupSize: await prisma.providerOnchain.count({
            where: { network: "flare", managementGroup: true },
          }),
          // THE RECORD ITSELF, not just the count of what it missed. Every address the entity
          // holds is passed, because the two polling generations key members by different roles
          // and a proxy can cast the vote: matching on the identity address alone would report a
          // provider absent from proposals it actually voted in. Own try/catch, like the rest of
          // this panel: the record is worth having and worth nothing at the cost of the page.
          record: await fetchVotingRecord(
            [
              flareEntity.voter,
              flareEntity.delegationAddress,
              flareEntity.submitAddress,
              flareEntity.submitSignaturesAddress,
              flareEntity.signingPolicyAddress,
            ].filter((a): a is string => !!a)
          ).catch(() => null),
        }
      : null;

  // Reputation, per matched entity. Scoped to the entity the page's metrics describe, so it never
  // averages a healthy chain together with a struggling one. The eligibility record still exists and
  // still feeds the reliability component; it just no longer gets a section of its own, since the
  // component already states it.
  // FLARE ONLY, and keyed off the Flare entity rather than whichever network metricsForProvider
  // happened to pick. That helper prefers the most recently active network, so a provider active on
  // both would get whichever entity was one epoch fresher: Comfy Nodes scored 73.6 on Flare and 15 on
  // Songbird, and the page showed the Songbird figure under an unlabelled heading. A Songbird-only
  // provider now gets no section at all, which is honest, rather than a number that reads as Flare.
  const { reputationFor } = await import("@/lib/reputation");
  // FLARE ONLY. The reputation score is a statement about Flare mainnet operation and is not
  // published for Songbird, by decision rather than by omission. A Songbird-only provider gets no
  // section at all, which is honest; what it must NOT get is a figure somewhere else, which is the
  // bug this pairs with. See the directory, which now looks scores up on flare alone, and
  // compute-scores, which no longer stores anything for Songbird.
  const reputation = flareEntity ? await reputationFor("flare", flareEntity.voter) : null;
  const reputationNetwork = flareEntity ? "flare" : null;

  const gov = (await (await import("@/lib/governance")).governanceByProvider()).get(p.id) ?? null;
  // Published conduct findings, entirely separate from the new-provider case record above. A
  // finding never affects `qualified`, `held` or the score; it is a statement of what the
  // Management Group decided, shown next to them.
  const conduct =
    (await (await import("@/lib/governance")).conductFindingsByProvider()).get(p.id) ?? [];

  // New-provider hold, decomposed into its two independent axes so the flag/badge logic stays clear:
  //  - heldWindow: the raw 30-day new-provider clock (createdAt-anchored), regardless of criteria.
  //  - liveCase:   a pending or under-review governance case (holds listing past the clock).
  // meetsCriteria is the on-chain qualification latch. A provider is effectively Qualified/listed
  // only when it meets criteria AND is not held by either axis (mirrors feed.ts and the directory).
  const nowDate = new Date();
  const meetsCriteria = latchedMap.get(p.id) ?? false;
  const anchor = holdAnchor(p);
  // TWO INDEPENDENT CLOCKS, and a provider lists only when both have run. The entity clock measures
  // time on-chain; the claim clock measures time since anyone asserted an identity for it. Neither
  // substitutes for the other, and for an ordinary submitted provider they start together.
  const claimedAt = claimAnchor(p);
  const heldWindow =
    isHeldNewProvider(anchor, nowDate) ||
    isHeldNewClaim(claimedAt, p.claimedFromSource, nowDate);
  const liveCase = !!gov?.underReview || !!gov?.pending;
  const held = meetsCriteria && (heldWindow || liveCase);
  // heldUntil (the "lists on {date}" note) reflects only the clock; a live case has no fixed end
  // date, so we only surface the auto-list date when the sole reason for the hold is the window.
  // NOT FOR A CHAIN-ONLY LISTING. `listed` is hardcoded false for source "onchain", so the clock
  // running out changes nothing and promising a date is simply untrue: this listing showed "Lists
  // automatically on September 2" for an entity that cannot list on any date until it is claimed.
  const heldUntil =
    held && heldWindow && !liveCase && p.source !== "onchain"
      ? new Date(
          Math.max(
            isHeldNewProvider(anchor, nowDate)
              ? anchor.getTime() + NEW_PROVIDER_WINDOW_DAYS * 86_400_000
              : 0,
            // The later of the two, since the provider is held until BOTH have elapsed. Showing the
            // earlier one would promise a listing date that comes and goes with nothing happening.
            claimedAt && isHeldNewClaim(claimedAt, p.claimedFromSource, nowDate)
              ? claimedAt.getTime() + NEW_PROVIDER_WINDOW_DAYS * 86_400_000
              : 0
          )
        ).toISOString()
      : null;

  // Same server-side resolution as the directory: the session is already on this request, so a
  // member's pending-case badge can be in the first paint instead of two round trips after it.
  // Depends on this route being force-dynamic, declared at the top of the file.
  const { getSessionAddress: getSess } = await import("@/lib/session");
  const {
    loadMembers: loadMg,
    memberVoterFor: mgVoterFor,
    CONDUCT_CO_INITIATORS_REQUIRED: MG_REQUIRED,
    liveConductForMember: liveConduct,
    subjectCasesFor: subjectCases,
  } = await import("@/lib/governance");
  let viewerIsMember = false;
  let viewerLiveCase: LiveConductView | null = null;
  /** The sealed cases against THIS listing, for a signed-in owner. Null for everyone else. */
  let viewerSubjectCases: SubjectCase[] | null = null;
  try {
    const sess = await getSess();
    if (sess) {
      const mg = await loadMg();
      if (mgVoterFor(sess, mg.voterByAddress)) {
        viewerIsMember = true;
        // THE WHOLE CASE, not just the count. A member opening the panel needs to read what they
        // would be co-signing, and fetching it after mount meant the details only appeared once the
        // panel was expanded and a round trip had completed.
        //
        // Built by the SAME function the API route uses. This page had its own copy of the query and
        // the mapping, and the two drifted the moment fields were added to one of them: endorsements
        // rendered as blank grounds here and the withdraw control never appeared, because this path
        // needs no fetch and is therefore the one every member actually hits.
        const memberVoter = mgVoterFor(sess, mg.voterByAddress)!;
        viewerLiveCase = await liveConduct(p.id, memberVoter);
      }

      // THE SUBJECT'S OWN NOTICES, resolved the same way and for the same reason.
      //
      // This panel sat behind a "Check for notices" button, so a provider who had been served with a
      // sealed case had to know to press something before the site would tell them. The session on
      // this request already proves who they are; asking them to prove it again with a wallet popup
      // added nothing except the chance they never found out.
      //
      // Independent of membership: the subject of a case is usually not a Management Group member,
      // and the two panels answer different questions.
      viewerSubjectCases = await subjectCases(p.id, sess.toLowerCase());
    }
  } catch {
    // Unreadable membership falls back to the client probe, which costs the old flicker, not the
    // feature.
  }
  // WHAT EACH NETWORK ACTUALLY PUBLISHES, one entry per network this listing is on.
  //
  // The page used to show p.description alone, which is only the fallback: a network with its own
  // text publishes that instead, and a provider that has given both networks their own text has a
  // p.description that appears nowhere at all. The page claims to show the listing, so it shows
  // what is in the feed rather than the field the feed falls back to.
  const descriptions = Array.from(new Set(p.addresses.map((a) => a.chainId)))
    .sort((a, b) => a - b)
    .map((cid) => ({
      chain: getChain(cid)?.name ?? `chain ${cid}`,
      description:
        p.chainDescriptions.find((d) => d.chainId === cid)?.description ?? p.description,
    }));

  const data: DetailData = {
    name: p.name,
    description: p.description,
    descriptions,
    departed,
    // Same rule as the feed: registered but not yet taking part, so no entity matches the address.
    dormant: !newcomer && p.addresses.some((a) => a.entityRegistered && !addrMatched(a)),
    newcomer,
    succession: (() => {
      for (const e of entities) {
        const v = successionView(successionLinks, e.network, [...lowerAddrs, e.voter]);
        if (v) return v;
      }
      return null;
    })(),
    url: p.url,
    logo: cardLogo(p.logoPath, p.logoURI),
    verified: p.source === "submitted",
    onchainOnly: p.source === "onchain",
    registered: !!metrics?.registered,
    managementGroup: (await (await import("@/lib/management-group")).managementGroupByProvider()).get(p.id) ?? false,
    governance: gov,
    conduct,
    // A conduct case is the instrument for an ESTABLISHED provider, so it is offered exactly where
    // the new-provider flag is not: matched on-chain and past the flag window. The
    // server enforces Management Group membership on the signature; this only decides whether the
    // form is worth showing at all.
    viewerIsMember,
    viewerLiveCase,
    viewerSubjectCases,
    // NOT against a provider that has gone. A case is a formal record about a named operator who
    // is expected to answer it; one silent for months has no owner watching, often no notice
    // address, and nothing a verdict would change. The archive flag used to do this by accident,
    // under a condition that said "archived" when the reason was always that they had left.
    conductEligible: entities.length > 0 && !departed && !inNewProviderWindow(anchor, nowDate),
    pastCases: (await (await import("@/lib/governance")).pastCasesByProvider()).get(p.id) ?? [],
    providerId: p.id,
    hasLogo: !!p.logoURI,
    // Flaggable: matched on-chain, not yet EFFECTIVELY qualified (a provider that meets every
    // criterion but is still inside its 30-day hold is not listed yet and IS still flaggable, which
    // is the whole point of the review window), inside the new-provider window, not already flagged,
    // and not suspended. Gate on the raw window (`heldWindow`) so a held-but-criteria-meeting
    // provider (e.g. a pre-warmed entrant) stays flaggable instead of vanishing the moment it latches.
    flaggable:
      entities.length > 0 &&
      !(meetsCriteria && !heldWindow) &&
      !p.flaggedOnce &&
      !p.suspended &&
      inNewProviderWindow(anchor, nowDate),
    // Watchable: a new provider still in its review window. Anyone may subscribe to be emailed if it
    // is flagged; the subscription is shredded once it lists/qualifies (or is denied). Uses the raw
    // window (heldWindow) so it is offered throughout review regardless of criteria state.
    watchable: heldWindow && !p.suspended,
    // New-provider hold: qualifying providers still inside their 30-day window (or with a live case)
    // are not shown as Qualified/listed yet (same effect as listed:false), matching the feed and the
    // directory. Not MG-gated; auto-lists once the window elapses and no case is open.
    // NOT FOR AN UNCLAIMED CHAIN-ONLY LISTING. The three checks behind this are real and still
    // shown, but `listed` is hardcoded false for this tier, so badging it Qualified asserts an
    // eligibility it can never act on and contradicts the On-chain only badge beside it, whose own
    // tooltip says it stays out of the listed feed. Nine providers carried both badges at once.
    qualified: meetsCriteria && !held && p.source !== "onchain",
    heldUntil,
    network: metrics?.network ?? null,
    votePower: formatWeiCompact(metrics?.wNatWeight ?? null),
    votePowerCapped: formatWeiCompact(metrics?.wNatCappedWeight ?? null),
    feedCount: metrics?.feedCount ?? null,
    activeSince: metrics?.activeSince ?? null,
    reward: formatWeiCompact(metrics?.delegatorReward ?? null),
    stakerReward: formatWeiCompact(metrics?.stakerReward ?? null),
    rewardEpoch: metrics?.lastEpoch ?? null,
    validators,
    privateNode: !!p.privateNode,
    singleEntity: !!p.singleEntity,
    algorithm: p.algorithm,
    checks: (qual?.checks ?? []).map((c) => ({
      key: c.key,
      label: c.label,
      status: c.status,
      detail: c.detail,
    })),
    addresses: p.addresses.map((a) => ({
      chainId: a.chainId,
      chain: getChain(a.chainId)?.name ?? `chain ${a.chainId}`,
      address: a.address,
      verified: a.verified,
      testnet: getChain(a.chainId)?.mainnet === false,
    })),
    entityAddresses,
    chainEntityAddresses,
    mg,
    reputation,
    reputationNetwork,
    history: historyRows.map((r) => ({
      epoch: r.epochId,
      feeBips: r.feeBips,
      votePower: r.wNatWeight,
      delegatorReward: r.delegatorReward,
      feeReward: r.feeReward,
      votePowerLabel: formatWeiCompact(r.wNatWeight),
      rewardLabel: formatWeiCompact(r.delegatorReward),
    })),
  };

  return <ProviderDetailClient data={data} />;
}
