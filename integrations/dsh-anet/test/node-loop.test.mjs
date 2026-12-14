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
  const configAck = calls.find((c) => c.name === "ack_config_update")?.args;
  assert.equal(configAck.status, "applied");
  const fileAck = calls.find((c) => c.name === "ack_rules_file_request")?.args;
  assert.equal(fileAck.status, "done");
  assert.deepEqual(JSON.parse(fileAck.content), { path: "", entries: [], total: 0, truncated: false });
  await loop.stop();
});
