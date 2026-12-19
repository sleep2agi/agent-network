// #4070 — the local management view must describe the connection, not start().
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as tick } from "node:timers/promises";
import { createCommhubNode } from "../src/node-loop.mjs";
import * as nodes from "../src/nodes.mjs";
import { startConfigServer } from "../src/ui-server.mjs";

const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await tick(5);
  }
  assert.fail("state did not converge");
};
const closed = new Error("sensitive-test-marker", { cause: { code: "ECONNREFUSED" } });
function fixture(t, alias = "one") {
  const state = { sse: true, beat: true, reports: 0, disconnect: null, log: [] };
  const client = {
    async call(name) {
      if (name === "report_status") {
        state.reports++;
        if (!state.beat) throw closed;
      }
      return { ok: true, messages: [] };
    },
    async *events(_alias, signal) {
      if (!state.sse) throw Object.assign(new Error("sensitive-test-marker"), { status: 503 });
      const latch = Promise.withResolvers();
      state.disconnect = () => latch.resolve();
      signal.addEventListener("abort", state.disconnect, { once: true });
      try {
        yield { type: "connected" };
        await latch.promise;
      } finally {
        signal.removeEventListener("abort", state.disconnect);
      }
    },
  };
  const loop = createCommhubNode({ client, alias, ledger: new Map(), heartbeatMs: 15,
    backoff: { initialMs: 10, maxMs: 20 }, log: m => state.log.push(m) });
  t.after(() => loop.stop());
  return { client, loop, state };
}

test("initial refusal, one working channel, then recovery without a restart", async t => {
  const { loop, state } = fixture(t);
  state.sse = state.beat = false;
  await loop.start();
  await until(() => loop.health.lastError?.includes("503"));
  assert.equal(loop.health.status, "error");
  assert.match(loop.health.lastError, /ECONNREFUSED/);
  assert.doesNotMatch(JSON.stringify([loop.health, state.log]), /sensitive-test-marker/);
  state.sse = true;
  await until(() => loop.health.status === "degraded");
  assert.match(loop.health.lastError, /report_status/);
  state.beat = true;
  await until(() => loop.health.status === "running");
  assert.equal(loop.health.lastError, null);
  await loop.stop();
  assert.deepEqual(loop.health, { status: "stopped", lastError: null });
});

test("each /nodes row reflects its own live state, and heartbeats cannot mask a dropped stream", async t => {
  const one = fixture(t), two = fixture(t, "two");
  await Promise.all([one.loop.start(), two.loop.start()]);
  await until(() => [one, two].every(v => v.loop.health.status === "running"));
  const ui = startConfigServer({
    port: 0, defaults: () => ({}),
    listNodes: () => ({ nodes: [one, two].map(({ loop }, i) => nodes.publicNode({
      id: String(i), name: "node-" + i, token: "sensitive-test-marker",
    }, loop.health)) }),
  });
  t.after(() => ui.close());
  await until(() => ui.port > 0);
  const read = async () => {
    const res = await fetch("http://127.0.0.1:" + ui.port + "/nodes");
    assert.ok(res.ok);
    const body = await res.json();
    assert.doesNotMatch(JSON.stringify(body), /sensitive-test-marker/);
    return body.nodes;
  };
  assert.deepEqual((await read()).map(n => n.status), ["running", "running"]);
  one.state.sse = false;
  one.state.disconnect();
  two.state.beat = false;
  const count = one.state.reports;
  await until(() => one.loop.health.lastError?.includes("503") && one.state.reports > count && two.loop.health.status === "degraded");
  const both = await read();
  assert.deepEqual(both.map(n => n.status), ["degraded", "degraded"]);
  assert.match(both[0].lastError, /SSE/);
  assert.match(both[1].lastError, /report_status/);
  one.state.sse = two.state.beat = true;
  await until(() => [one, two].every(v => v.loop.health.status === "running"));
  assert.deepEqual((await read()).map(n => n.lastError), [null, null]);
});

test("a delayed first heartbeat cannot resurrect a stopped loop", async t => {
  const { client, loop } = fixture(t);
  const latch = Promise.withResolvers();
  client.call = async (_name, { status }) => status === "offline" ? {} : latch.promise;
  const pending = loop.start();
  await loop.stop();
  latch.reject(closed);
  await pending;
  assert.equal(loop.stats.connects, 0);
  assert.deepEqual(loop.health, { status: "stopped", lastError: null });
});

test("a delayed old heartbeat failure cannot overwrite a newer successful report", async t => {
  const { client, loop, state } = fixture(t);
  const original = client.call;
  const late = Promise.withResolvers();
  let beats = 0;
  client.call = async (name, args) => {
    if (name === "report_status" && ++beats === 2) return late.promise;
    return original(name, args);
  };
  await loop.start();
  await until(() => state.reports >= 2 && loop.health.status === "running");
  assert.ok(beats >= 3);
  late.reject(closed);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(loop.health, { status: "running", lastError: null });
});
