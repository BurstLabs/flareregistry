// Which validators belong to which provider, read from Flare's EntityManager contract.
//
// The reward files name a provider's nodes too, but as they stood when an epoch's voters registered,
// and they are published after that epoch ends. A second validator started on 27 Dec 2026 would have
// reached its provider's page on the 31st. The contract knows as soon as the node is registered, so it
// is the only writer of nodeIds on a row that exists; the reward ingest fills them on a NEW row only.
//
// RATE LIMITS. Every provider on a network is read in ONE eth_call through Multicall3, so a run is three
// requests per network however many providers there are. Flare asks our own node first and the public
// server only if that fails. A 429 is retried with a growing wait.
//
//   node scripts/sync-validator-nodes.mjs           # read and save
//   node scripts/sync-validator-nodes.mjs --dry     # report only
import { pathToFileURL } from "node:url";
import { createPublicClient, http, parseAbi } from "viem";

const CONTRACT_REGISTRY = "0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019";
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const registryAbi = parseAbi(["function getContractAddressByName(string) view returns (address)"]);
const emAbi = parseAbi(["function getNodeIdsOfAt(address,uint256) view returns (bytes20[])"]);

const NETWORKS = {
  flare: [
    process.env.FLARE_RPC_URL ?? "http://127.0.0.1:19650/ext/bc/C/rpc",
    "https://flare-api.flare.network/ext/C/rpc",
  ],
  songbird: [process.env.SONGBIRD_RPC_URL ?? "https://songbird-api.flare.network/ext/C/rpc"],
};

const listOf = (v) => (Array.isArray(v) ? v.map((n) => String(n).toLowerCase()) : []);

/**
 * What to write. rows: [{ id, voter, nodeIds }]; answers: node list per row, null where the read failed.
 * A failed read keeps the row as it is. An answer that would empty more than a fifth of the providers
 * that have nodes is a broken read and not a mass departure, so it throws and nothing is written.
 */
export function planUpdates(rows, answers) {
  if (rows.length !== answers.length) throw new Error(`${answers.length} answers for ${rows.length} providers`);
  const changes = [];
  let failed = 0, had = 0, emptied = 0;
  rows.forEach((row, i) => {
    const before = listOf(row.nodeIds);
    if (before.length) had++;
    if (!Array.isArray(answers[i])) return void failed++;
    const after = [...new Set(listOf(answers[i]))];
    if (before.length && !after.length) emptied++;
    const added = after.filter((n) => !before.includes(n));
    const removed = before.filter((n) => !after.includes(n));
    if (added.length || removed.length) changes.push({ id: row.id, voter: row.voter, nodeIds: after, added, removed });
  });
  if (emptied > Math.max(2, had / 5)) throw new Error(`refused: ${emptied} of ${had} providers would lose every node`);
  return { changes, failed };
}

/** Every voter's nodes from one server, in one eth_call. */
export async function readNodes(url, voters) {
  const client = createPublicClient({ transport: http(url, { retryCount: 5, retryDelay: 1000, timeout: 20_000 }) });
  const em = await client.readContract({
    address: CONTRACT_REGISTRY, abi: registryAbi, functionName: "getContractAddressByName", args: ["EntityManager"],
  });
  // A few blocks back: the public address is several servers, and one can trail the one that answered.
  const block = (await client.getBlockNumber({ cacheTime: 0 })) - 5n;
  const res = await client.multicall({
    multicallAddress: MULTICALL3,
    batchSize: 0, // no splitting: one request
    allowFailure: true,
    contracts: voters.map((v) => ({ address: em, abi: emAbi, functionName: "getNodeIdsOfAt", args: [v, block] })),
  });
  const answers = res.map((r) => (r.status === "success" ? r.result : null));
  if (answers.length && answers.every((a) => a === null)) throw new Error("no provider could be read");
  return answers;
}

async function main() {
  const dry = process.argv.includes("--dry");
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  try {
    for (const [network, urls] of Object.entries(NETWORKS)) {
      try {
        const rows = await prisma.providerOnchain.findMany({
          where: { network, registered: true },
          select: { id: true, voter: true, nodeIds: true },
          orderBy: { voter: "asc" },
        });
        if (!rows.length) continue;
        let answers, from;
        for (const url of urls) {
          try {
            answers = await readNodes(url, rows.map((r) => r.voter));
            from = new URL(url).hostname;
            break;
          } catch (e) {
            console.error(`validator nodes ${network}: ${new URL(url).hostname} failed: ${e?.shortMessage ?? e?.message ?? e}`);
          }
        }
        if (!answers) throw new Error("no server answered");
        const { changes, failed } = planUpdates(rows, answers);
        if (!dry && changes.length) {
          await prisma.$transaction(
            changes.map((c) => prisma.providerOnchain.update({ where: { id: c.id }, data: { nodeIds: c.nodeIds } }))
          );
        }
        for (const c of changes) console.log(`  ${network} ${c.voter} added [${c.added}] removed [${c.removed}]`);
        console.log(`validator nodes ${network}: ${rows.length} providers read from ${from}, ${failed} unreadable, ${changes.length} ${dry ? "would change" : "changed"}`);
      } catch (e) {
        process.exitCode = 1;
        console.error(`validator nodes ${network}: FAILED, rows kept: ${e?.shortMessage ?? e?.message ?? e}`);
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
