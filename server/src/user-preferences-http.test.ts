// #6655 (parent #6653 PR2) — User-level model visibility preference (`user_preferences`)
// & cross-user server-side physical model redaction across Hub HTTP + SSE APIs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-user-prefs-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");

// Literal route constants for REST route coverage scanners.
const AUTH_ME = "/api/auth/me";
const AUTH_PREFERENCES = "/api/auth/preferences";
const API_STATUS = "/api/status";
const API_NODES = "/api/nodes";
const API_TOKEN_USAGE = "/api/token-usage";

let hub: ReturnType<typeof Bun.serve>;
let base = "";

let aliceToken = "";
let bobToken = "";
let aliceUserId = "";
let bobUserId = "";
let netId = "";
let nodeTokenBob = "";

const NODE_ALICE = "n_vis_alice";
const NODE_BOB = "n_vis_bob";
const NODE_SHARED = "n_vis_shared";

const call = async (token: string | null, method: string, path: string, body?: unknown) => {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, headers: res.headers, body: json, text };
};

async function readSseFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (evt: Record<string, any>) => boolean,
  timeoutMs = 3_000,
): Promise<Record<string, any>> {
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`SSE frame timeout after ${timeoutMs}ms`)), remaining)),
    ]);
    if (result.done) throw new Error("SSE stream closed before expected frame arrived");
    buf += decoder.decode(result.value, { stream: true });
    let sep: number;
    while ((sep = buf.indexOf("\n\n")) !== -1) {
      const raw = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const dataLine = raw.split("\n").find((l) => l.startsWith("data: "));
      if (!dataLine) continue;
      const evt = JSON.parse(dataLine.slice(6));
      if (predicate(evt)) return evt;
    }
  }
  throw new Error(`SSE frame timeout after ${timeoutMs}ms`);
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  await import("./node-token-usage.js");
  await import("./departments.js");
  await import("./user-preferences.js");
  const { register, addNetworkMember, createNetworkTokenForNode } = await import("./auth.js");

  const stamp = Date.now();
  const alice = register(`vis_alice_${stamp}`, "VisAlice-Strong-1!");
  const bob = register(`vis_bob_${stamp}`, "VisBob-Strong-1!");
  expect(alice.ok && bob.ok).toBe(true);

  aliceToken = alice.token!;
  bobToken = bob.token!;
  aliceUserId = alice.user!.user_id;
  bobUserId = bob.user!.user_id;
  netId = alice.network_id!;

  expect(addNetworkMember(netId, bobUserId, "member", aliceUserId, { agentAccess: "all" }).ok).toBe(true);

  const bobNodeTok = createNetworkTokenForNode(bobUserId, netId, "bob-node", NODE_BOB);
  expect(bobNodeTok.ok).toBe(true);
  nodeTokenBob = bobNodeTok.token!;

  // Department for verifying non-model metadata survives redaction.
  db.run(
    `INSERT INTO network_departments (network_id, department_id, name, sort)
     VALUES (?1, 'dept_vis_core', 'Core Eng', 0)`,
    [netId],
  );

  const aliceSnap = JSON.stringify({
    runtime: "claude-code",
    model: "claude-opus-4-6",
    model_effective: "claude-opus-4-6",
    modelVariant: "max",
    agy_models: ["gemini-3-pro", "claude-opus-4-6"],
    codex_models: ["gpt-5.4"],
    codex_model_efforts: { "gpt-5.4": ["high"] },
    codex_model_source: { kind: "official_account", model: "claude-opus-4-6" },
    grok_models: ["grok-4"],
    grok_model_efforts: { "grok-4": ["high"] },
    grok_model_contexts: { "grok-4": 128000 },
    opencode_catalog: [{ id: "anthropic/claude-opus-4-6", name: "Opus 4.6" }],
    opencode_catalog_variants: { "anthropic/claude-opus-4-6": ["max"] },
    unavailable_models: ["claude-sonnet-4"],
    flags: {
      model: "claude-opus-4-6",
      provider: "anthropic",
      safe_flag: true,
    },
  });

  const bobSnap = JSON.stringify({
    runtime: "codex",
    model: "gpt-5.4",
    codex_models: ["gpt-5.4"],
    codex_model_source: { kind: "official_account", model: "gpt-5.4" },
    flags: { model: "gpt-5.4", provider: "openai" },
  });

  const sharedSnap = JSON.stringify({
    runtime: "antigravity-acp",
    model: "gemini-3-pro",
    agy_models: ["gemini-3-pro"],
    flags: { model: "gemini-3-pro" },
  });

  const nowIso = new Date().toISOString();

  // Owned by Alice
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, department_id, runtime, model, config_snapshot)
     VALUES (?1, 'alice-node', 'alice-node', ?2, ?3, 'dept_vis_core', 'claude-code', 'claude-opus-4-6', ?4)`,
    [NODE_ALICE, netId, aliceUserId, aliceSnap],
  );
  // Owned by Bob (already inserted by createNetworkTokenForNode above)
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, runtime, model, config_snapshot)
     VALUES (?1, 'bob-node', 'bob-node', ?2, ?3, 'codex', 'gpt-5.4', ?4)
     ON CONFLICT(node_id) DO UPDATE SET
       owner_user_id = excluded.owner_user_id,
       runtime = excluded.runtime,
       model = excluded.model,
       config_snapshot = excluded.config_snapshot`,
    [NODE_BOB, netId, bobUserId, bobSnap],
  );
  // Unowned / shared node in Alice's network (owner_user_id IS NULL)
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, runtime, model, config_snapshot)
     VALUES (?1, 'shared-node', 'shared-node', ?2, NULL, 'antigravity-acp', 'gemini-3-pro', ?3)`,
    [NODE_SHARED, netId, sharedSnap],
  );

  // Active sessions for /api/status and /api/nodes joins
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, network_id, status, agent, model, version, updated_at)
     VALUES ('vis-s-alice', 'alice-node', ?1, ?2, 'idle', 'claude-code', 'claude-opus-4-6', '2.5.0', ?3)`,
    [NODE_ALICE, netId, nowIso],
  );
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, network_id, status, agent, model, version, updated_at)
     VALUES ('vis-s-bob', 'bob-node', ?1, ?2, 'idle', 'codex', 'gpt-5.4', '2.5.0', ?3)`,
    [NODE_BOB, netId, nowIso],
  );
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, network_id, status, agent, model, version, updated_at)
     VALUES ('vis-s-shared', 'shared-node', ?1, ?2, 'idle', 'antigravity-acp', 'gemini-3-pro', '2.5.0', ?3)`,
    [NODE_SHARED, netId, nowIso],
  );

  // Token usage rows for current hour
  const hour = nowIso.slice(0, 13);
  // Config update history row to verify last_update.requested_model/requested_variant redaction
  db.run(
    `INSERT INTO node_config_updates (update_id, node_id, network_id, patch_json, apply_mode, base_revision, status, created_at, created_by_token, acked_at, new_revision)
     VALUES ('upd_vis_alice_1', ?1, ?2, ?3, 'hot', 0, 'applied', ?4, 'tok_test', ?4, 1)`,
    [NODE_ALICE, netId, JSON.stringify({ model: "claude-opus-4-6", modelVariant: "max" }), Date.now()],
  );
  db.run(
    `INSERT INTO node_token_usage (network_id, node_id, hour, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
     VALUES (?1, ?2, ?3, 'claude-opus-4-6', 1000, 500, 200, 0.50)`,
    [netId, NODE_ALICE, hour],
  );
  db.run(
    `INSERT INTO node_token_usage (network_id, node_id, hour, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
     VALUES (?1, ?2, ?3, 'gemini-3-pro', 300, 100, 50, 0.10)`,
    [netId, NODE_SHARED, hour],
  );
  db.run(
    `INSERT INTO node_token_usage (network_id, node_id, hour, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
     VALUES (?1, ?2, ?3, 'gpt-5.4', 200, 80, 40, 0.05)`,
    [netId, NODE_BOB, hour],
  );

  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
});

afterAll(() => {
  hub?.stop(true);
  try { rmSync(PRIVATE_DB_DIR, { recursive: true, force: true }); } catch {}
});

describe("#6655 user_preferences & cross-user model redaction", () => {
  test("1. GET/PUT /api/auth/preferences & /api/auth/me auth, validation, persistence & audit", async () => {
    const { db } = await import("./db.js");
    const { _resetUserPreferencesCacheForTest } = await import("./user-preferences.js");

    // Unauthenticated rejected 401 with no-store
    const noAuthGet = await call(null, "GET", AUTH_PREFERENCES);
    expect(noAuthGet.status).toBe(401);
    expect(noAuthGet.headers.get("cache-control")).toContain("no-store");
    expect((await call(null, "PUT", AUTH_PREFERENCES, { show_model_info: false })).status).toBe(401);

    // Node token rejected 403 user_token_required
    const nodeGet = await call(nodeTokenBob, "GET", AUTH_PREFERENCES);
    expect(nodeGet.status).toBe(403);
    expect(nodeGet.body.error).toBe("user_token_required");
    const nodePut = await call(nodeTokenBob, "PUT", AUTH_PREFERENCES, { show_model_info: false });
    expect(nodePut.status).toBe(403);
    expect(nodePut.body.error).toBe("user_token_required");

    // Default preference is true on both /api/auth/me and /api/auth/preferences
    const meDefault = await call(aliceToken, "GET", AUTH_ME);
    expect(meDefault.status).toBe(200);
    expect(meDefault.body.show_model_info).toBe(true);

    const prefDefault = await call(aliceToken, "GET", AUTH_PREFERENCES);
    expect(prefDefault.status).toBe(200);
    expect(prefDefault.headers.get("cache-control")).toContain("no-store");
    expect(prefDefault.body).toEqual({
      ok: true,
      user_id: aliceUserId,
      show_model_info: true,
      updated_at: null,
    });

    // Strict payload validation
    for (const bad of [
      null,
      [],
      {},
      { show_model_info: "false" },
      { show_model_info: 0 },
      { show_model_info: false, user_id: bobUserId },
      { show_model_info: false, extra: 1 },
    ]) {
      const r = await call(aliceToken, "PUT", AUTH_PREFERENCES, bad);
      expect(r.status).toBe(400);
    }
    const malformed = await fetch(`${base}${AUTH_PREFERENCES}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
      body: "{bad-json",
    });
    expect(malformed.status).toBe(400);

    // Toggle to false → persists to DB + audit log + survives cache reset (restart simulation)
    const hideRes = await call(aliceToken, "PUT", AUTH_PREFERENCES, { show_model_info: false });
    expect(hideRes.status).toBe(200);
    expect(hideRes.headers.get("cache-control")).toContain("no-store");
    expect(hideRes.body.ok).toBe(true);
    expect(hideRes.body.user_id).toBe(aliceUserId);
    expect(hideRes.body.show_model_info).toBe(false);
    expect(typeof hideRes.body.updated_at).toBe("number");

    const audit = db.get<{ action: string; user_id: string; detail: string }>(
      "SELECT action, user_id, detail FROM audit_log WHERE action = 'user_preferences.update' AND user_id = ?1 ORDER BY id DESC LIMIT 1",
      aliceUserId,
    );
    expect(audit?.action).toBe("user_preferences.update");
    expect(audit?.detail).toContain("\"show_model_info\":false");

    // Simulate process restart by clearing in-memory cache
    _resetUserPreferencesCacheForTest();
    const afterRestartMe = await call(aliceToken, "GET", AUTH_ME);
    expect(afterRestartMe.body.show_model_info).toBe(false);
    const afterRestartPref = await call(aliceToken, "GET", AUTH_PREFERENCES);
    expect(afterRestartPref.body.show_model_info).toBe(false);
    expect(afterRestartPref.body.updated_at).toBe(hideRes.body.updated_at);

    // Bob's preference remains unaffected (default true)
    expect((await call(bobToken, "GET", AUTH_ME)).body.show_model_info).toBe(true);
  });

  test("2. Cross-user redaction on /api/status, /api/nodes, /api/nodes/:id/config (owner vs other member vs node token + cache isolation)", async () => {
    // Ensure Alice has show_model_info = false
    expect((await call(aliceToken, "PUT", AUTH_PREFERENCES, { show_model_info: false })).status).toBe(200);

    // 2a. GET /api/status — call Alice FIRST to warm memoStatusBody cache, then Bob & Bob's node token.
    const statusAlice = await call(aliceToken, "GET", `${API_STATUS}?network_id=${netId}`);
    expect(statusAlice.status).toBe(200);
    const sAliceOwn = statusAlice.body.sessions.find((s: any) => s.node_id === NODE_ALICE);
    const sAliceShared = statusAlice.body.sessions.find((s: any) => s.node_id === NODE_SHARED);
    const sAliceBob = statusAlice.body.sessions.find((s: any) => s.node_id === NODE_BOB);
    expect(sAliceOwn.model).toBe("claude-opus-4-6");
    expect(sAliceOwn.codex_model_source).toEqual({ kind: "official_account", model: "claude-opus-4-6" });
    expect(sAliceShared.model).toBe("gemini-3-pro");
    expect(sAliceBob.model).toBe("gpt-5.4");

    const statusBob = await call(bobToken, "GET", `${API_STATUS}?network_id=${netId}`);
    expect(statusBob.status).toBe(200);
    const sBobAlice = statusBob.body.sessions.find((s: any) => s.node_id === NODE_ALICE);
    const sBobShared = statusBob.body.sessions.find((s: any) => s.node_id === NODE_SHARED);
    const sBobOwn = statusBob.body.sessions.find((s: any) => s.node_id === NODE_BOB);
    expect(sBobAlice.model).toBeNull();
    expect(sBobAlice.codex_model_source).toBeUndefined();
    expect(sBobAlice.alias).toBe("alice-node");
    expect(sBobAlice.runtime).toBe("claude-code-cli");
    expect(sBobAlice.status).toBe("idle");
    expect(sBobShared.model).toBeNull();
    expect(sBobOwn.model).toBe("gpt-5.4");
    expect(statusBob.text).not.toContain("claude-opus-4-6");
    expect(statusBob.text).not.toContain("gemini-3-pro");

    // Foreign node token (Bob's node) also gets redacted view for Alice & shared nodes, own node unredacted
    const statusNodeBob = await call(nodeTokenBob, "GET", `${API_STATUS}?network_id=${netId}`);
    expect(statusNodeBob.status).toBe(200);
    expect(statusNodeBob.body.sessions.find((s: any) => s.node_id === NODE_ALICE).model).toBeNull();
    expect(statusNodeBob.body.sessions.find((s: any) => s.node_id === NODE_SHARED).model).toBeNull();
    expect(statusNodeBob.body.sessions.find((s: any) => s.node_id === NODE_BOB).model).toBe("gpt-5.4");

    // 2b. GET /api/nodes — Owner sees everything; Bob sees redacted model + catalogs, intact metadata
    const nodesAlice = await call(aliceToken, "GET", `${API_NODES}?network_id=${netId}`);
    expect(nodesAlice.status).toBe(200);
    const nAliceOwn = nodesAlice.body.nodes.find((n: any) => n.node_id === NODE_ALICE);
    expect(nAliceOwn.model).toBe("claude-opus-4-6");
    expect(nAliceOwn.agy_models).toEqual(["gemini-3-pro", "claude-opus-4-6"]);
    expect(nAliceOwn.codex_models).toEqual(["gpt-5.4"]);
    expect(nAliceOwn.grok_models).toEqual(["grok-4"]);
    expect(nAliceOwn.unavailable_models).toEqual(["claude-sonnet-4"]);

    const nodesBob = await call(bobToken, "GET", `${API_NODES}?network_id=${netId}`);
    expect(nodesBob.status).toBe(200);
    const nBobAlice = nodesBob.body.nodes.find((n: any) => n.node_id === NODE_ALICE);
    const nBobShared = nodesBob.body.nodes.find((n: any) => n.node_id === NODE_SHARED);
    const nBobOwn = nodesBob.body.nodes.find((n: any) => n.node_id === NODE_BOB);
    expect(nBobAlice.model).toBeNull();
    expect(nBobAlice.agy_models).toBeNull();
    expect(nBobAlice.codex_models).toBeNull();
    expect(nBobAlice.codex_model_efforts).toBeNull();
    expect(nBobAlice.codex_model_source).toBeNull();
    expect(nBobAlice.grok_models).toBeNull();
    expect(nBobAlice.grok_model_efforts).toBeNull();
    expect(nBobAlice.grok_model_contexts).toBeNull();
    expect(nBobAlice.opencode_catalog).toBeNull();
    expect(nBobAlice.opencode_catalog_variants).toBeNull();
    expect(nBobAlice.unavailable_models).toBeUndefined();
    // Non-model identity/org fields preserved
    expect(nBobAlice.alias).toBe("alice-node");
    expect(nBobAlice.runtime).toBe("claude-code");
    expect(nBobAlice.department_id).toBe("dept_vis_core");
    expect(nBobShared.model).toBeNull();
    expect(nBobShared.agy_models).toBeNull();
    expect(nBobOwn.model).toBe("gpt-5.4");
    expect(nodesBob.text).not.toContain("claude-opus-4-6");
    expect(nodesBob.text).not.toContain("gemini-3-pro");
    expect(nodesBob.text).not.toContain("claude-sonnet-4");

    // 2c. GET /api/nodes/:id/config — Owner sees full config; Bob sees redacted model/provider/catalogs
    const cfgAlice = await call(aliceToken, "GET", `/api/nodes/${NODE_ALICE}/config`);
    expect(cfgAlice.status).toBe(200);
    expect(cfgAlice.body.model).toBe("claude-opus-4-6");
    expect(cfgAlice.body.model_effective).toBe("claude-opus-4-6");
    expect(cfgAlice.body.flags.model).toBe("claude-opus-4-6");
    expect(cfgAlice.body.last_update.requested_model).toBe("claude-opus-4-6");
    expect(cfgAlice.body.last_update.requested_variant).toBe("max");

    const cfgBob = await call(bobToken, "GET", `/api/nodes/${NODE_ALICE}/config`);
    expect(cfgBob.status).toBe(200);
    expect(cfgBob.body.model).toBeNull();
    expect(cfgBob.body.model_effective).toBeUndefined();
    expect(cfgBob.body.modelVariant).toBeUndefined();
    expect(cfgBob.body.codex_models).toBeUndefined();
    expect(cfgBob.body.flags.model).toBeNull();
    expect(cfgBob.body.flags.provider).toBeNull();
    expect(cfgBob.body.flags.safe_flag).toBe(true);
    expect(cfgBob.body.last_update.requested_model).toBeNull();
    expect(cfgBob.body.last_update.requested_variant).toBeNull();
    expect(cfgBob.text).not.toContain("claude-opus-4-6");
    expect(cfgBob.text).not.toContain("claude-sonnet-4");

    // 2d. Toggling Alice back to show_model_info = true immediately invalidates /api/status cache
    expect((await call(aliceToken, "PUT", AUTH_PREFERENCES, { show_model_info: true })).status).toBe(200);
    const statusBobRestored = await call(bobToken, "GET", `${API_STATUS}?network_id=${netId}`);
    expect(statusBobRestored.status).toBe(200);
    expect(statusBobRestored.body.sessions.find((s: any) => s.node_id === NODE_ALICE).model).toBe("claude-opus-4-6");
    expect(statusBobRestored.body.sessions.find((s: any) => s.node_id === NODE_SHARED).model).toBe("gemini-3-pro");
  });

  test("3. GET /api/token-usage?include_breakdown=1 aggregates hidden nodes under model='hidden' with exact totals", async () => {
    expect((await call(aliceToken, "PUT", AUTH_PREFERENCES, { show_model_info: false })).status).toBe(200);

    const usageAlice = await call(aliceToken, "GET", `${API_TOKEN_USAGE}?network_id=${netId}&window=24h&include_breakdown=1`);
    expect(usageAlice.status).toBe(200);
    const aliceModels = new Map(usageAlice.body.by_model.map((m: any) => [m.model, m]));
    expect(aliceModels.has("claude-opus-4-6")).toBe(true);
    expect(aliceModels.has("gemini-3-pro")).toBe(true);
    expect(aliceModels.has("gpt-5.4")).toBe(true);
    expect(aliceModels.has("hidden")).toBe(false);

    const usageBob = await call(bobToken, "GET", `${API_TOKEN_USAGE}?network_id=${netId}&window=24h&include_breakdown=1`);
    expect(usageBob.status).toBe(200);
    expect(usageBob.text).not.toContain("claude-opus-4-6");
    expect(usageBob.text).not.toContain("gemini-3-pro");
    // Exact overall totals preserved (1000+500 + 300+100 + 200+80 = 2180)
    expect(usageBob.body.totals.total_tokens).toBe(2180);
    const bobModels = new Map<string, any>(usageBob.body.by_model.map((m: any) => [m.model, m]));
    expect(bobModels.has("claude-opus-4-6")).toBe(false);
    expect(bobModels.has("gemini-3-pro")).toBe(false);
    expect(bobModels.get("hidden")).toMatchObject({
      model: "hidden",
      input_tokens: 1300,
      output_tokens: 600,
      total_tokens: 1900,
      cache_read_tokens: 250,
    });
    expect(Math.abs(bobModels.get("hidden").cost_usd - 0.6)).toBeLessThan(1e-6);
    expect(bobModels.get("gpt-5.4")).toMatchObject({
      model: "gpt-5.4",
      input_tokens: 200,
      output_tokens: 80,
      total_tokens: 280,
    });
  });

  test("4. SSE /events/network/:id and /events/users/me redact hidden node model events per subscriber", async () => {
    const { pushNetworkObserverEvent, pushUserEvent } = await import("./push.js");
    expect((await call(aliceToken, "PUT", AUTH_PREFERENCES, { show_model_info: false })).status).toBe(200);

    // 4a. Network observer SSE (/events/network/:id)
    const acNetA = new AbortController();
    const acNetB = new AbortController();
    const resNetA = await fetch(`${base}/events/network/${netId}`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
      signal: acNetA.signal,
    });
    const resNetB = await fetch(`${base}/events/network/${netId}`, {
      headers: { Authorization: `Bearer ${bobToken}` },
      signal: acNetB.signal,
    });
    expect(resNetA.status).toBe(200);
    expect(resNetB.status).toBe(200);
    const readerNetA = resNetA.body!.getReader();
    const readerNetB = resNetB.body!.getReader();
    try {
      await readSseFrame(readerNetA, (e) => e.type === "connected");
      await readSseFrame(readerNetB, (e) => e.type === "connected");

      pushNetworkObserverEvent(netId, {
        type: "node_status_update",
        node_id: NODE_ALICE,
        alias: "alice-node",
        model: "claude-opus-4-6",
        current_model: "claude-opus-4-6",
        codex_model_source: { kind: "official_account", model: "claude-opus-4-6" },
        config_snapshot: {
          model: "claude-opus-4-6",
          provider: "anthropic",
          safe_flag: true,
        },
      });

      const evtA = await readSseFrame(readerNetA, (e) => e.type === "node_status_update");
      const evtB = await readSseFrame(readerNetB, (e) => e.type === "node_status_update");

      expect(evtA.model).toBe("claude-opus-4-6");
      expect(evtA.current_model).toBe("claude-opus-4-6");
      expect(evtA.config_snapshot.model).toBe("claude-opus-4-6");

      expect(evtB.model).toBeNull();
      expect(evtB.current_model).toBeNull();
      expect(evtB.codex_model_source).toBeNull();
      expect(evtB.config_snapshot.model).toBeNull();
      expect(evtB.config_snapshot.provider).toBeNull();
      expect(evtB.config_snapshot.safe_flag).toBe(true);
      expect(JSON.stringify(evtB)).not.toContain("claude-opus-4-6");
    } finally {
      acNetA.abort();
      acNetB.abort();
      await readerNetA.cancel().catch(() => {});
      await readerNetB.cancel().catch(() => {});
    }

    // 4b. User event SSE (/events/users/me?network_id=...)
    const acUserA = new AbortController();
    const acUserB = new AbortController();
    const resUserA = await fetch(`${base}/events/users/me?network_id=${netId}`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
      signal: acUserA.signal,
    });
    const resUserB = await fetch(`${base}/events/users/me?network_id=${netId}`, {
      headers: { Authorization: `Bearer ${bobToken}` },
      signal: acUserB.signal,
    });
    expect(resUserA.status).toBe(200);
    expect(resUserB.status).toBe(200);
    const readerUserA = resUserA.body!.getReader();
    const readerUserB = resUserB.body!.getReader();
    try {
      await readSseFrame(readerUserA, (e) => e.type === "connected");
      await readSseFrame(readerUserB, (e) => e.type === "connected");

      const payload = {
        type: "status_snapshot",
        sessions: [
          { node_id: NODE_ALICE, alias: "alice-node", model: "claude-opus-4-6", status: "idle" },
          { node_id: NODE_BOB, alias: "bob-node", model: "gpt-5.4", status: "idle" },
        ],
      };
      pushUserEvent(netId, aliceUserId, payload);
      pushUserEvent(netId, bobUserId, payload);

      const uEvtA = await readSseFrame(readerUserA, (e) => e.type === "status_snapshot");
      const uEvtB = await readSseFrame(readerUserB, (e) => e.type === "status_snapshot");

      expect(uEvtA.sessions.find((s: any) => s.node_id === NODE_ALICE).model).toBe("claude-opus-4-6");
      expect(uEvtB.sessions.find((s: any) => s.node_id === NODE_ALICE).model).toBeNull();
      expect(uEvtB.sessions.find((s: any) => s.node_id === NODE_BOB).model).toBe("gpt-5.4");
      expect(JSON.stringify(uEvtB)).not.toContain("claude-opus-4-6");
    } finally {
      acUserA.abort();
      acUserB.abort();
      await readerUserA.cancel().catch(() => {});
      await readerUserB.cancel().catch(() => {});
    }
  });

  test("5. Dual-dialect SQLite + PostgreSQL schema safety (no PRAGMA, BIGINT updated_at, standard ON CONFLICT)", () => {
    const src = readFileSync(join(import.meta.dir, "user-preferences.ts"), "utf-8");
    expect(src).toContain("CREATE TABLE IF NOT EXISTS user_preferences");
    expect(src).toContain("updated_at BIGINT NOT NULL");
    expect(src).toContain("ON CONFLICT(user_id) DO UPDATE");
    expect(src).not.toMatch(/\bPRAGMA\b/i);
  });
});
