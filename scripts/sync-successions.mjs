// Record every handover of a DELEGATION ADDRESS from one provider identity to another.
//
// Source: EntityManager's DelegationAddressRegistrationConfirmed(voter, delegationAddress) events, read
// from each network's block explorer because public RPCs cap eth_getLogs at a few blocks. topic1 = the
// identity that confirmed, topic2 = the delegation address. Confirmations of one delegation address
// are walked in block order; whenever the confirming identity differs from the one before it, that is
// a handover and becomes a ProviderSuccession row. Rows are facts about the chain and are never
// deleted; running this again only adds new ones.
//
// The EntityManager address is resolved from FlareContractRegistry on each network, so a contract
// redeploy is followed without a code change. Same method as oracleindependence's sync-successions.
//
// Run: node scripts/sync-successions.mjs
import { PrismaClient } from "@prisma/client";
import { createPublicClient, http, parseAbi } from "viem";

const prisma = new PrismaClient();
const REGISTRY = "0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019";
const registryAbi = parseAbi(["function getContractAddressByName(string) view returns (address)"]);
// keccak256("DelegationAddressRegistrationConfirmed(address,address)").
const CONFIRMED = "0x614066d64432bd11a481cb202e15398e6b92baffd86c2573f54f9e9cd6c29ee4";
const PAGE = 1000;
const NETWORKS = [
  {
    key: "flare",
    rpc: "https://flare-api.flare.network/ext/C/rpc",
    explorer: process.env.FLARE_EXPLORER_API ?? "https://flare-explorer.flare.network/api",
  },
  {
    key: "songbird",
    rpc: "https://songbird-api.flare.network/ext/C/rpc",
    explorer: process.env.SONGBIRD_EXPLORER_API ?? "https://songbird-explorer.flare.network/api",
  },
];
const addr = (topic) => "0x" + topic.slice(-40).toLowerCase();

async function fetchAll(explorer, entityManager) {
  const out = [];
  let from = 0;
  for (;;) {
    const url =
      `${explorer}?module=logs&action=getLogs&fromBlock=${from}&toBlock=latest` +
      `&address=${entityManager}&topic0=${CONFIRMED}`;
    const res = await fetch(url, { headers: { "user-agent": "flareregistry/1.0 (+https://flareregistry.com)" } });
    if (!res.ok) throw new Error(`explorer HTTP ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body.result)) throw new Error(`explorer answered without a result list: ${String(body.message).slice(0, 80)}`);
    const logs = body.result;
    out.push(...logs);
    if (logs.length < PAGE) break;
    // Restart from the last block seen; duplicates from that block are removed below.
    const next = parseInt(logs[logs.length - 1].blockNumber, 16);
    if (next <= from) break;
    from = next;
  }
  const seen = new Set();
  return out.filter((l) => {
    const k = `${l.transactionHash}:${l.logIndex}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function syncNetwork(net) {
  const client = createPublicClient({ transport: http(net.rpc) });
  const entityManager = (
    await client.readContract({
      address: REGISTRY,
      abi: registryAbi,
      functionName: "getContractAddressByName",
      args: ["EntityManager"],
    })
  ).toLowerCase();
  const logs = await fetchAll(net.explorer, entityManager);
  const byDelegation = new Map();
  for (const l of logs) {
    const d = addr(l.topics[2]);
    if (!byDelegation.has(d)) byDelegation.set(d, []);
    byDelegation.get(d).push({
      voter: addr(l.topics[1]),
      block: parseInt(l.blockNumber, 16),
      logIndex: parseInt(l.logIndex, 16) || 0,
      at: new Date(parseInt(l.timeStamp, 16) * 1000),
      tx: l.transactionHash,
    });
  }
  let handovers = 0,
    created = 0;
  for (const [delegation, list] of byDelegation) {
    list.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
    for (let i = 1; i < list.length; i++) {
      if (list[i].voter === list[i - 1].voter) continue;
      handovers++;
      const key = { network: net.key, fromIdentity: list[i - 1].voter, toIdentity: list[i].voter, delegationAddress: delegation };
      const existing = await prisma.providerSuccession.findUnique({
        where: { network_fromIdentity_toIdentity_delegationAddress: key },
      });
      if (existing) continue;
      await prisma.providerSuccession.create({
        data: { ...key, confirmedAt: list[i].at, blockNumber: list[i].block, txHash: list[i].tx },
      });
      created++;
      console.log(`succession ${net.key} ${key.fromIdentity} -> ${key.toIdentity} (delegation ${delegation}) at ${list[i].at.toISOString()}`);
    }
  }
  console.log(`successions ${net.key}: ${logs.length} confirmations, ${handovers} handovers, ${created} new`);
}

async function main() {
  let failed = 0;
  // One network failing must not stop the other: each is independent and idempotent.
  for (const net of NETWORKS) {
    try {
      await syncNetwork(net);
    } catch (e) {
      failed++;
      console.error(`successions ${net.key}: FAILED ${e?.shortMessage ?? e?.message ?? e}`);
    }
  }
  if (failed === NETWORKS.length) process.exitCode = 1;
}

main().finally(() => prisma.$disconnect());
