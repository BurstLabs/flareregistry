/**
 * NEWCOMER: a provider in its first reward epoch.
 *
 * ProviderOnchain is built from published rewards, so an entity that registered for the current
 * epoch has no row until that epoch ends. It is not dormant: it is in the signing policy. One rule,
 * used by the feed, the directory and the provider page.
 *
 * Dormant stays the old rule (a confirmed registration that no ProviderOnchain row matches, which
 * the callers evaluate, succession included). Newcomer is dormant plus a registered epoch newer than
 * the newest epoch ingested for the network. Once that epoch is ingested the provider either matches
 * a row or reads as dormant again, with no further change here.
 */
export function isNewcomerAddress(a: {
  entityRegistered: boolean;
  entityRegisteredEpoch?: number | null;
  /** True when a ProviderOnchain entity matches this address (succession included). */
  matched: boolean;
  /** Newest lastEpochSeen over ProviderOnchain for this address's network, if any row exists. */
  latestIngestedEpoch: number | undefined;
}): boolean {
  if (!a.entityRegistered || a.matched) return false;
  if (a.entityRegisteredEpoch == null) return false;
  return a.entityRegisteredEpoch > (a.latestIngestedEpoch ?? -1);
}
