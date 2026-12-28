// Checks sync-validator-nodes.mjs against a stand-in server. No network, no database.
import { createServer } from "node:http";
import { decodeFunctionData, encodeFunctionResult, parseAbi } from "viem";
import { planUpdates, readNodes } from "./sync-validator-nodes.mjs";

let bad = 0;
const check = (name, ok) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}`); if (!ok) bad++; };
const throws = (f) => { try { f(); return false; } catch { return true; } };
const A = "0x" + "aa".repeat(20), B = "0x" + "bb".repeat(20);
const row = (i, nodeIds) => ({ id: String(i), voter: `v${i}`, nodeIds });

let p = planUpdates([row(1, [A])], [[A, B]]);
check("a second validator is added", p.changes.length === 1 && p.changes[0].nodeIds.join() === `${A},${B}`);
check("same nodes in another order or case is no change", planUpdates([row(1, [A, B])], [[B, A.toUpperCase().replace("0X", "0x")]]).changes.length === 0);
p = planUpdates([row(1, [A]), row(2, null)], [null, [B]]);
check("a failed read keeps the row, the others go on", p.failed === 1 && p.changes.length === 1 && p.changes[0].id === "2");
check("one provider may drop its only node", planUpdates([row(1, [A]), row(2, [B])], [[], [B]]).changes[0].nodeIds.length === 0);
check("a mass loss is refused", throws(() => planUpdates([1, 2, 3, 4].map((i) => row(i, [A])), [[], [], [], [A]])));
check("a short answer is refused", throws(() => planUpdates([row(1, [A])], [])));

const mc = parseAbi(["function aggregate3((address target,bool allowFailure,bytes callData)[]) payable returns ((bool success,bytes returnData)[])"]);
const reg = parseAbi(["function getContractAddressByName(string) view returns (address)"]);
const em = parseAbi(["function getNodeIdsOfAt(address,uint256) view returns (bytes20[])"]);
let requests = 0, limited = 0;
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    requests++;
    if (limited > 0) { limited--; res.writeHead(429).end("slow down"); return; }
    const q = JSON.parse(body);
    let result = "0x64";
    if (q.method === "eth_call") {
      const data = q.params[0].data;
      if (data.startsWith("0x82ad56cb")) {
        const calls = decodeFunctionData({ abi: mc, data }).args[0];
        result = encodeFunctionResult({ abi: mc, functionName: "aggregate3", result: calls.map((_, i) => i === 1
          ? { success: false, returnData: "0x" }
          : { success: true, returnData: encodeFunctionResult({ abi: em, functionName: "getNodeIdsOfAt", result: [A] }) }) });
      } else result = encodeFunctionResult({ abi: reg, functionName: "getContractAddressByName", result: B });
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}`;
const voters = Array.from({ length: 300 }, (_, i) => "0x" + (i + 1).toString(16).padStart(40, "0"));
let got = await readNodes(url, voters);
check("300 providers take 3 requests", requests === 3 && got.length === 300);
check("one unreadable provider is null, not empty", got[1] === null && got[2].length === 1);
limited = 2;
got = await readNodes(url, voters);
check("a rate limit is waited out", got.length === 300 && limited === 0);
server.close();
process.exit(bad ? 1 : 0);
