import { prisma } from "./db";

// IDENTITY SUCCESSION: one provider identity (voter) taking over another's delegation address
// (scripts/sync-successions.mjs, table ProviderSuccession).
//
// The delegation address is where the delegators' vote power sits, so the identity that holds it is the
// provider those delegators back. When it moves to a new identity, the two identities are ONE provider
// for the purposes a new identity would otherwise reset: a listing finds its entity through the whole
// chain of identities, and the epochs of every identity in the chain count toward its history. Luganodes
// moved its delegation address from 0x3887...a109 to 0x5e8e...8d25 on 30 November 2026.
//
// Nothing measured changes: every identity's metric rows stay stored under that identity. Only how a
// listing finds its entity, and which epochs it reads, widens. A provider with no link is untouched:
// every function here returns its input unchanged when no link touches it.

export interface SuccessionLink {
  network: string;
  fromIdentity: string;
  toIdentity: string;
  delegationAddress: string;
  confirmedAt: string; // ISO
  txHash: string;
}

const TTL_MS = 60_000;
let cache: { at: number; links: SuccessionLink[] } | null = null;

/** Every known handover, oldest first. Empty when the table does not exist yet. */
export async function getSuccessionLinks(): Promise<SuccessionLink[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.links;
  let links: SuccessionLink[] = [];
  try {
    const rows = await prisma.providerSuccession.findMany({ orderBy: { confirmedAt: "asc" } });
    links = rows.map((r) => ({
      network: r.network,
      fromIdentity: r.fromIdentity.toLowerCase(),
      toIdentity: r.toIdentity.toLowerCase(),
      delegationAddress: r.delegationAddress.toLowerCase(),
      confirmedAt: r.confirmedAt.toISOString(),
      txHash: r.txHash,
    }));
  } catch {
    // Table not created yet on this database: behave as if there were no handovers.
    links = [];
  }
  cache = { at: Date.now(), links };
  return links;
}

const linksOf = (links: SuccessionLink[], network: string) => links.filter((l) => l.network === network);

/**
 * The identities connected to `addrs` by handovers on one network: every link whose delegationAddress,
 * fromIdentity or toIdentity is among the addresses (or among identities found so far) contributes its
 * two identities, repeated until nothing new appears. Cycle-safe: a set grows monotonically.
 */
export function chainIdentities(links: SuccessionLink[], network: string, addrs: string[]): string[] {
  const nl = linksOf(links, network);
  if (!nl.length) return [];
  const known = new Set(addrs.map((a) => a.toLowerCase()));
  const identities = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const l of nl) {
      if (!(known.has(l.delegationAddress) || known.has(l.fromIdentity) || known.has(l.toIdentity))) continue;
      for (const id of [l.fromIdentity, l.toIdentity]) {
        if (!identities.has(id)) {
          identities.add(id);
          known.add(id);
          grew = true;
        }
      }
    }
  }
  return [...identities];
}

/** `addrs` plus the chain identities on one network. Returns `addrs` itself (lowercased) when no link applies. */
export function expandAddresses(links: SuccessionLink[], network: string, addrs: string[]): string[] {
  const base = addrs.map((a) => a.toLowerCase());
  const extra = chainIdentities(links, network, base);
  return extra.length ? [...new Set([...base, ...extra])] : base;
}

/** How many identities came before this one in its chain. The newest identity has the largest depth. */
export function chainDepth(links: SuccessionLink[], network: string, identity: string): number {
  const nl = linksOf(links, network);
  const seen = new Set([identity.toLowerCase()]);
  let cur = identity.toLowerCase();
  for (;;) {
    const l = [...nl].reverse().find((x) => x.toIdentity === cur && !seen.has(x.fromIdentity));
    if (!l) break;
    seen.add(l.fromIdentity);
    cur = l.fromIdentity;
  }
  return seen.size - 1;
}

/** The identities in the same chain as `identity` (including itself), or just itself with no link. */
export function chainOf(links: SuccessionLink[], network: string, identity: string): string[] {
  const id = identity.toLowerCase();
  const rest = chainIdentities(links, network, [id]);
  return rest.length ? [...new Set([id, ...rest])] : [id];
}

interface EntityRoles {
  network: string;
  voter: string;
  delegationAddress: string | null;
  submitAddress: string | null;
  submitSignaturesAddress: string | null;
  signingPolicyAddress: string | null;
}

/**
 * Every address of the provider behind `entity`: its own five role addresses plus, when a handover
 * links it to other identities, theirs too. This is the set to ask "do we already list this provider".
 * The retired half of a handover keeps a registration of its own with a NEW delegation address, so its
 * own roles alone look like a provider we have never seen. That is how Luganodes was listed a second
 * time on 16 December 2026, under an address whose delegators earn nothing.
 */
export function providerRoles<T extends EntityRoles>(links: SuccessionLink[], entities: T[], entity: T): string[] {
  const chain = new Set(chainOf(links, entity.network, entity.voter));
  const out = new Set<string>(chain);
  for (const e of entities) {
    if (e.network !== entity.network || !chain.has(e.voter.toLowerCase())) continue;
    for (const a of [e.delegationAddress, e.submitAddress, e.submitSignaturesAddress, e.signingPolicyAddress]) {
      if (a) out.add(a.toLowerCase());
    }
  }
  return [...out];
}

/**
 * Of the matched entity rows, drop any whose identity is in the same chain as a newer matched one, so
 * a listing resolves to the newest identity that has a row. Rows outside any chain pass through, and
 * the order of the input is kept.
 */
export function collapseChains<T extends { network: string; voter: string; lastEpochSeen?: number }>(
  links: SuccessionLink[],
  rows: T[],
): T[] {
  if (rows.length < 2 || !links.length) return rows;
  return rows.filter((r) => {
    const chain = new Set(chainOf(links, r.network, r.voter));
    if (chain.size < 2) return true;
    const mine = chainDepth(links, r.network, r.voter);
    return !rows.some(
      (o) =>
        o !== r &&
        o.network === r.network &&
        chain.has(o.voter.toLowerCase()) &&
        (chainDepth(links, o.network, o.voter) > mine ||
          (chainDepth(links, o.network, o.voter) === mine && (o.lastEpochSeen ?? 0) > (r.lastEpochSeen ?? 0))),
    );
  });
}

/** Prisma OR clauses matching an entity by any of its five addresses, per network, with the chain widened. */
export function entityWhere(links: SuccessionLink[], addrs: string[]) {
  const lower = addrs.map((a) => a.toLowerCase());
  const byNetwork = (network: string) => {
    const set = expandAddresses(links, network, lower);
    return {
      network,
      OR: [
        { voter: { in: set } },
        { delegationAddress: { in: set } },
        { submitAddress: { in: set } },
        { submitSignaturesAddress: { in: set } },
        { signingPolicyAddress: { in: set } },
      ],
    };
  };
  return { OR: [byNetwork("flare"), byNetwork("songbird")] };
}

/** What a feed entry and the provider page say about a handover. */
export interface SuccessionView {
  previousIdentity: string;
  currentIdentity: string;
  delegationAddress: string;
  date: string; // ISO
}

/**
 * The latest handover in the chain of `identity` on a network, or null. Entry points to the chain by
 * any of the listing's addresses too, so a listing that holds only the delegation address finds it.
 */
export function successionView(links: SuccessionLink[], network: string, addrs: string[]): SuccessionView | null {
  const ids = new Set(chainIdentities(links, network, addrs));
  if (!ids.size) return null;
  const mine = linksOf(links, network).filter((l) => ids.has(l.fromIdentity) && ids.has(l.toIdentity));
  const last = mine[mine.length - 1];
  if (!last) return null;
  return {
    previousIdentity: last.fromIdentity,
    currentIdentity: last.toIdentity,
    delegationAddress: last.delegationAddress,
    date: last.confirmedAt,
  };
}

/** Merge metric rows of several identities: one row per epoch, the larger signingWeight wins. */
export function mergeEpochRows<T extends { epochId: number; signingWeight: string | null }>(rows: T[]): T[] {
  const best = new Map<number, T>();
  for (const r of rows) {
    const cur = best.get(r.epochId);
    if (!cur) {
      best.set(r.epochId, r);
      continue;
    }
    const a = cur.signingWeight != null ? BigInt(cur.signingWeight) : -1n;
    const b = r.signingWeight != null ? BigInt(r.signingWeight) : -1n;
    if (b > a) best.set(r.epochId, r);
  }
  return rows.filter((r) => best.get(r.epochId) === r);
}
