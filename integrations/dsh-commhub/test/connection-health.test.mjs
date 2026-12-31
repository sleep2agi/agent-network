import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createHubClient } from "../src/hub-client.mjs";
import { createCommhubNode } from "../src/node-loop.mjs";

const refusal = () => new TypeError("fetch failed", { cause: Object.assign(new Error("private details"), { code: "ECONNREFUSED" }) });
const tlsFailure = () => new TypeError("fetch failed", { cause: Object.assign(new Error("private details"), { code: "CERT_HAS_EXPIRED" }) });

async function waitFor(predicate, label) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${label}`);
    await delay(5);
  }
}

function fixture(t) {
  const hub = { heartbeatCalls: 0, heartbeatFailure: null, sseFailure: null, streams: new Set() };
  const client = createHubClient({
    hub: "https://example.invalid", token: "ntok_test",
    fetch: async (url, { body, signal }) => {
      if (url.includes("/events/")) {
        if (hub.sseFailure) throw hub.sseFailure();
        const body = new ReadableStream({
          start(controller) {
            const close = () => {
              if (!hub.streams.delete(close)) return;
              signal.removeEventListener("abort", close);
              controller.close();
            };
            hub.streams.add(close);
            signal.addEventListener("abort", close, { once: true });
            controller.enqueue(new TextEncoder().encode('data: {"type":"connected"}\n\n'));
          },
        });
        return new Response(body);
      }
      const rpc = JSON.parse(body);
      if (rpc.method === "initialize") return Response.json({}, { headers: { "mcp-session-id": "fixture" } });
      if (rpc.params.name === "report_status") {
        hub.heartbeatCalls++;
        if (hub.heartbeatFailure) throw hub.heartbeatFailure();
      }
      return Response.json({ result: { ok: true } });
    },
  });
  const loop = createCommhubNode({ client, alias: "health-test", ledger: new Map(), runTurn: async () => "ok",
    heartbeatMs: 10, backoff: { initialMs: 5, maxMs: 20 } });
  t.after(() => loop.stop());
  return { hub, loop };
}

test("unreachable at boot reports an error and recovers without restarting", async (t) => {
  const { hub, loop } = fixture(t);
  hub.heartbeatFailure = hub.sseFailure = refusal;
  assert.deepEqual(loop.health, { status: "stopped", lastError: null });
  const started = loop.start();
  assert.deepEqual(loop.health, { status: "starting", lastError: null });
  await started;
  // start() does not wait for the long-lived SSE loop to settle.
  await waitFor(() => loop.health.lastError?.includes("SSE failed (ECONNREFUSED)"), "SSE refusal");
  assert.deepEqual(loop.health, {
    status: "error", lastError: "report_status failed (ECONNREFUSED); SSE failed (ECONNREFUSED)",
  });
  hub.heartbeatFailure = hub.sseFailure = null;
  await waitFor(() => loop.health.status === "running", "heartbeat and SSE recovery");
  assert.deepEqual(loop.health, { status: "running", lastError: null });
});

test("heartbeats cannot mask a closed SSE stream or a TLS failure during reconnect", async (t) => {
  const { hub, loop } = fixture(t);
  await loop.start();
  await waitFor(() => loop.health.status === "running", "initial connection");
  const before = hub.heartbeatCalls;
  hub.sseFailure = tlsFailure;
  for (const close of hub.streams) close();
  await waitFor(() => loop.health.lastError === "SSE failed (CERT_HAS_EXPIRED)" && hub.heartbeatCalls > before,
    "SSE failure and a later successful heartbeat");
  assert.equal(loop.health.status, "degraded");
  hub.sseFailure = null;
  await waitFor(() => loop.health.status === "running", "SSE reconnection");
  assert.equal(loop.health.lastError, null);
});

test("an open SSE stream cannot mask heartbeat failure", async (t) => {
  const { hub, loop } = fixture(t);
  await loop.start();
  await waitFor(() => loop.health.status === "running", "initial connection");
  hub.heartbeatFailure = refusal;
  await waitFor(() => loop.health.status === "degraded", "heartbeat failure");
  assert.equal(loop.health.lastError, "report_status failed (ECONNREFUSED)");
  hub.heartbeatFailure = null;
  await waitFor(() => loop.health.status === "running", "heartbeat recovery");
  assert.equal(loop.health.lastError, null);
});

test("stop during the initial heartbeat cannot publish late health or start SSE", async () => {
  let finishHeartbeat;
  let connects = 0;
  const pending = new Promise((resolve) => { finishHeartbeat = resolve; });
  const client = {
    call: async (_tool, args) => { if (args.status === "idle") await pending; },
    events: async function* () { connects++; },
  };
  const loop = createCommhubNode({ client, alias: "late", ledger: new Map(), runTurn: async () => "ok" });
  const started = loop.start();
  await loop.stop();
  finishHeartbeat();
  await started;
  assert.equal(connects, 0);
  assert.deepEqual(loop.health, { status: "stopped", lastError: null });
});
