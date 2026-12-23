// Prints one line naming the most recent Management Group proposals that have finished, for example
// "20:4,21:4,22:4,23:4". flareregistry-mg-vote-watch.sh compares it with the line saved after the
// last eligibility pass: a different line means a vote closed since, so who can be removed may have
// changed. state() depends on the block time, so a vote that simply runs out is seen without any
// transaction being sent.
//
// About a dozen eth_calls and no database, so it is cheap enough to run every few minutes.
const CONTRACT_REGISTRY = "0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019";
// Same endpoints, same order, as ingest-mg-eligibility.mjs, so both read the same node.
const RPCS = [
  process.env.FLARE_RPC_URL ?? "http://127.0.0.1:19650/ext/bc/C/rpc",
  "https://flare-api.flare.network/ext/C/rpc",
];
const SEL_BY_NAME = "0x82760fca"; // getContractAddressByName(string)
const SEL_ID_COUNTER = "0xeb08ab28"; // idCounter()
const SEL_PROPOSAL_STATE = "0x3e4f49e6"; // state(uint256)
const FINISHED = new Set([0, 3, 4]); // Canceled, Defeated, Succeeded (1 Pending, 2 Active)
const LOOK_BACK = 12;

const pad = (v) => BigInt(v).toString(16).padStart(64, "0");

async function ethCall(to, data) {
  let last;
  for (const url of RPCS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
        signal: AbortSignal.timeout(15_000),
      });
      const j = await res.json();
      if (typeof j.result === "string" && j.result.length > 2) return j.result;
      last = new Error(j.error?.message ?? `HTTP ${res.status}, empty result`);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

try {
  const name = Buffer.from("PollingManagementGroup");
  const found = await ethCall(
    CONTRACT_REGISTRY,
    SEL_BY_NAME + pad(32) + pad(name.length) + name.toString("hex").padEnd(64, "0")
  );
  const pmg = "0x" + found.slice(-40);
  if (/^0x0{40}$/.test(pmg)) throw new Error("PollingManagementGroup not in the contract registry");

  const top = Number(BigInt(await ethCall(pmg, SEL_ID_COUNTER)));
  const ids = [];
  for (let id = Math.max(1, top - LOOK_BACK + 1); id <= top; id++) ids.push(id);
  const states = await Promise.all(ids.map(async (id) => Number(BigInt(await ethCall(pmg, SEL_PROPOSAL_STATE + pad(id))))));
  console.log(ids.map((id, i) => [id, states[i]]).filter(([, s]) => FINISHED.has(s)).map((x) => x.join(":")).join(",") || "none");
} catch (e) {
  // Never print a partial line: it would look like a change.
  console.error(`mg-finished-proposals: ${e.message ?? e}`);
  process.exit(1);
}
