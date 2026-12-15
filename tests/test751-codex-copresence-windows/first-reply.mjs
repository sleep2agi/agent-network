import { readFileSync, writeFileSync } from "node:fs";

// Exercise an idle node *before* opening the human turn. A delivered task,
// a status transition, a prompt echo or another task's reply cannot pass.
export async function checkFirstReply({ hub, networkId, alias, owner, userToken, waitUntil, rpcLog, completeLongTurn }) {
  const headers = { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" };
  const prompt = "anet-6312-first-contact";
  const reply = "anet-6312-connected";
  const starts = () => (readFileSync(rpcLog, "utf8").match(/^rpc:turn\/start:thread_windows_e2e$/gm) || []).length;
  const before = starts();
  const sent = await fetch(`${hub}/api/task`, {
    method: "POST", headers,
    body: JSON.stringify({
      alias, network_id: networkId, from: owner, task: prompt, priority: "normal",
      meta: { source: "dashboard-chat", client_request_id: "dreq_" + "c".repeat(32) },
    }),
  });
  const id = (await sent.json()).task_id;
  if (!sent.ok || typeof id !== "string" || !id) throw new Error(`first task refused (${sent.status})`);
  const params = new URLSearchParams({ network_id: networkId, task_id: id, skip_stats: "1" });
  await waitUntil("first matching Hub reply", async () => {
    const res = await fetch(`${hub}/api/tasks?${params}`, { headers });
    if (!res.ok) throw new Error(`first reply lookup failed (${res.status})`);
    const payload = await res.json();
    const row = (Array.isArray(payload) ? payload : payload.tasks)?.find(r => r.task_id === id);
    if (!row) return false;
    if (row.network_id !== networkId || row.to_name !== alias) throw new Error("first reply network or recipient mismatch");
    if (["expired", "failed", "cancelled"].includes(row.status)) throw new Error(`first task ${row.status}`);
    if (!["replied", "completed"].includes(row.status)) return false;
    // The Hub can add the exact sender prefix to the stored reply.
    const text = row.result?.trim();
    if (text !== reply && text !== `[${alias}] ${reply}`) throw new Error("first task ended without the expected assistant text");
    return true;
  });
  if (starts() !== before + 1) throw new Error("expected exactly one idle turn on the TUI thread");
  console.log("PASS test6312 first reply matched network, task, recipient and assistant text on one idle turn (fixture Codex)");
  writeFileSync(completeLongTurn + ".first", "verified\n");
}
