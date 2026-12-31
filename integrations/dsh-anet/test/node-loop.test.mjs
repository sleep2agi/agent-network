import test from "node:test";
import assert from "node:assert/strict";
import { createCommhubNode } from "../src/node-loop.mjs";

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("node loop reports Hub identity and handles config/file doorbells", async () => {
  const calls = [];
  const ledger = new Map();
  let configUpdateCalled = false;
  let fileRequestCalled = false;
  const client = {
    hub: "http://hub",
    async call(name, args = {}) {
      calls.push({ name, args });
      if (name === "report_status") return { ok: true };
      if (name === "get_config_update") return { ok: true, update: { update_id: "cu_test", patch: { model: "model-b" }, apply_mode: "restart", base_revision: 0 } };
      if (name === "ack_config_update") return { ok: true };
      if (name === "get_rules_file_request") return { ok: true, request: { request_id: "rf_test", op: "files_list", content: "" } };
      if (name === "ack_rules_file_request") return { ok: true };
      if (name === "get_inbox") return { ok: true, messages: [] };
      return { ok: true };
    },
    async *events() {
      yield { type: "connected" };
    },
  };
  const loop = createCommhubNode({
    client,
    alias: "dsh-box",
    nodeId: "node_test",
    projectDir: "/work/project",
    sessionId: "session-test",
    configPath: "/home/test/.anet/dsh/nodes.json",
    model: "model-a",
    provider: "provider-a",
    ledger: { get: (id) => ledger.get(id), set: (id, value) => ledger.set(id, value) },
    runTurn: async () => "ok",
    onConfigUpdate: async (update) => {
      configUpdateCalled = true;
      assert.equal(update.update_id, "cu_test");
      return { model: "model-b", provider: "provider-a" };
    },
    onRulesFileRequest: async (request) => {
      fileRequestCalled = true;
      assert.equal(request.op, "files_list");
      return { path: "", entries: [], total: 0, truncated: false };
    },
    log: () => {},
  });
  await loop.start();
  await waitFor(() => calls.some((c) => c.name === "ack_config_update"), "config ack");
  await waitFor(() => calls.some((c) => c.name === "ack_rules_file_request"), "file ack");
  assert.equal(configUpdateCalled, true);
  assert.equal(fileRequestCalled, true);
  const status = calls.find((c) => c.name === "report_status")?.args;
  assert.equal(status.node_id, "node_test");
  assert.equal(status.project_dir, "/work/project");
  assert.equal(status.files_capable, true);
  assert.equal(status.config_snapshot.runtime, "dsh");
  assert.equal(status.config_snapshot.config_update_capable, true);
  assert.equal(status.config_snapshot.peer_reply_inbox_capable, true);
  const configAck = calls.find((c) => c.name === "ack_config_update")?.args;
  assert.equal(configAck.status, "applied");
  const fileAck = calls.find((c) => c.name === "ack_rules_file_request")?.args;
  assert.equal(fileAck.status, "done");
  assert.deepEqual(JSON.parse(fileAck.content), { path: "", entries: [], total: 0, truncated: false });
  await loop.stop();
});

test("node loop delivers type=reply into runTurn without auto-reply, skips self-reply, and wakes on new_reply", async () => {
  const calls = [];
  const turns = [];
  const ledger = new Map();
  let ackedIds = [];
  let inbox = [];
  let pushEvent;
  const client = {
    hub: "http://hub",
    async call(name, args = {}) {
      calls.push({ name, args });
      if (name === "report_status") return { ok: true };
      if (name === "get_inbox") return { ok: true, messages: inbox.filter((m) => !ackedIds.includes(m.id)) };
      if (name === "ack_inbox") { ackedIds.push(args.message_id); return { ok: true }; }
      return { ok: true };
    },
    async *events(alias, signal) {
      yield { type: "connected" };
      while (!signal.aborted) {
        const ev = await new Promise((resolve) => {
          pushEvent = resolve;
          signal.addEventListener("abort", () => resolve(null), { once: true });
        });
        if (!ev) return;
        yield ev;
      }
    },
  };
  const loop = createCommhubNode({
    client,
    alias: "dsh-box",
    nodeId: "node_test",
    ledger: { get: (id) => ledger.get(id), set: (id, value) => ledger.set(id, value) },
    runTurn: async (prompt, msg) => { turns.push({ prompt, msg }); return "noted"; },
    log: () => {},
  });
  await loop.start();
  await waitFor(() => typeof pushEvent === "function", "SSE ready");

  inbox.push({ id: "rep-1", type: "reply", task_id: "orig-1", in_reply_to: "orig-1", from_session: "peer-b", content: "subtask done" });
  inbox.push({ id: "rep-self", type: "reply", task_id: "orig-2", in_reply_to: "orig-2", from_session: "dsh-box", content: "echo" });
  pushEvent({ type: "new_reply", id: "rep-1" });

  await waitFor(() => ackedIds.includes("rep-1") && ackedIds.includes("rep-self"), "reply rows acked");
  assert.equal(turns.length, 1, "only peer reply triggers runTurn; self-reply is skipped");
  assert.match(turns[0].prompt, /peer-b/);
  assert.match(turns[0].prompt, /subtask done/);
  assert.equal(calls.filter((c) => c.name === "send_reply").length, 0, "type=reply must never send_reply back");

  // Re-delivering rep-1 must not re-run the turn thanks to ledger dedup.
  ackedIds = ackedIds.filter((id) => id !== "rep-1");
  await loop.drain();
  assert.equal(turns.length, 1);
  assert.ok(ackedIds.includes("rep-1"));
  await loop.stop();
});

test("node loop drops stale task when send_reply returns task_not_found or task not found", async () => {
  for (const errText of ["task_not_found", "task not found"]) {
    const ledger = new Map();
    const acked = [];
    const inbox = [{ id: "stale-1", type: "task", task_id: "stale-1", from_session: "peer-b", content: "old" }];
    const client = {
      hub: "http://hub",
      async call(name, args = {}) {
        if (name === "report_status") return { ok: true };
        if (name === "get_inbox") return { ok: true, messages: inbox.filter((m) => !acked.includes(m.id)) };
        if (name === "send_reply") throw new Error(errText);
        if (name === "ack_inbox") { acked.push(args.message_id); return { ok: true }; }
        return { ok: true };
      },
      async *events() { yield { type: "connected" }; },
    };
    const loop = createCommhubNode({
      client,
      alias: "dsh-box",
      ledger: { get: (id) => ledger.get(id), set: (id, value) => ledger.set(id, value) },
      runTurn: async () => "done",
      log: () => {},
    });
    await loop.start();
    await waitFor(() => acked.includes("stale-1"), `stale task acked on ${errText}`);
    await loop.stop();
  }
});
