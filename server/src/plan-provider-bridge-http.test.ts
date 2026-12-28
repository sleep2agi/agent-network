// #6924 (parent #6148 PR 4) — One-click ANet Plan enable/disable Global Provider bridge,
// managed self-check, BYOK preservation, and #4665 gateway micro-hardening regressions.
import "./require-explicit-test-db";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addNetworkMember, createNetwork, createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";
import { putHubProvider, testHubProvider } from "./hub-provider-config.js";
import { resolveHubProviderEndpointForRuntime, sanitizeHubProviderDiagnostic } from "./hub-provider-ledger.js";
import { resetPlanGatewayRateLimitsForTest, setPlanGatewayTransportForTest } from "./plan-gateway.js";
import {
  MANAGED_PLAN_PROVIDER_ID,
  MANAGED_PLAN_VAULT_KEY,
  TRIAL_GRANT_MICRO_USD,
} from "./plan-provider-bridge.js";
import { vaultGet } from "./vault.js";

const PW = "PlanBridgePassw0rd!9";
const TEST_VAULT_KEY = "22334455667788990011aabbccddeeff22334455667788990011aabbccddeeff";
const UPSTREAM_REAL_SECRET = "sk-live-real-upstream-secret-do-not-expose-778899";

let hub: ReturnType<typeof Bun.serve> | null = null;
let BASE = "";
let netA = "";
let netA2 = "";
let netB = "";
let ownerAId = "";
let ownerATok = "";
let memberATok = "";
let ownerBTok = "";
let nodeATok = "";

async function api(method: string, path: string, token: string | null, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

function seedPricing(): void {
  const nowIso = "2026-12-28T10:00:00.000Z";
  for (const [m, up, upModel, proto] of [
    ["gpt-5-mini", "up_openai", "gpt-5-mini-up", "openai-chat-completions"],
    ["deepseek-chat", "up_openai", "deepseek-chat-up", "openai-chat-completions"],
    ["claude-haiku-4-5", "up_anthropic", "claude-haiku-up", "anthropic-messages"],
  ] as const) {
    db.run(
      `INSERT INTO plan_pricing (model_id, upstream_id, upstream_model, protocol, input_per_1m_micro_usd, cached_input_per_1m_micro_usd, output_per_1m_micro_usd, upstream_in_per_1m_micro_usd, upstream_out_per_1m_micro_usd, max_output_tokens, enabled, updated_at)
       VALUES (?1, ?2, ?3, ?4, 1000000, 100000, 2000000, 500000, 1000000, 4096, 1, ?5) ON CONFLICT(model_id) DO NOTHING`,
      [m, up, upModel, proto, nowIso],
    );
  }
}

function enableEnv(): void {
  process.env.ANET_HUB_SECRET_VAULT_KEY = TEST_VAULT_KEY;
  process.env.ANET_PLAN_ENABLED = "1";
  process.env.ANET_PLAN_PUBLIC_BASE_URL = "https://plan.anet.sh/v1";
  process.env.ANET_PLAN_UPSTREAMS_JSON = JSON.stringify({
    up_openai: { baseUrl: "https://api.openai.com/v1", apiKey: UPSTREAM_REAL_SECRET },
    up_anthropic: { baseUrl: "https://api.anthropic.com", apiKey: UPSTREAM_REAL_SECRET },
  });
}

beforeAll(async () => {
  process.env.ANET_HUB_SECRET_VAULT_KEY = TEST_VAULT_KEY;
  const suffix = Date.now();
  const regA = register(`pb_owner_a_${suffix}`, PW, undefined, "PB Owner A");
  ownerAId = regA.user!.user_id;
  ownerATok = regA.token!;
  netA = regA.network_id!;

  const secondNet = createNetwork(ownerAId, `PB Second Net ${suffix}`);
  netA2 = secondNet.network_id!;

  const regM = register(`pb_member_a_${suffix}`, PW, undefined, "PB Member A");
  memberATok = regM.token!;
  addNetworkMember(netA, regM.user!.user_id, "member");

  const regB = register(`pb_owner_b_${suffix}`, PW, undefined, "PB Owner B");
  ownerBTok = regB.token!;
  netB = regB.network_id!;

  nodeATok = createNetworkTokenForNode(ownerAId, netA, `pb-node-${suffix}`, `node_pb_${suffix}`).token!;
  seedPricing();

  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub!.port}`;
});

afterEach(() => {
  delete process.env.ANET_PLAN_ENABLED;
  delete process.env.ANET_PLAN_PUBLIC_BASE_URL;
  delete process.env.ANET_PLAN_UPSTREAMS_JSON;
  setPlanGatewayTransportForTest(null);
  resetPlanGatewayRateLimitsForTest();
});

afterAll(() => {
  setPlanGatewayTransportForTest(null);
  hub?.stop(true);
});

describe("#6924 default-off & strict auth boundaries", () => {
  test("returns 404 plan_disabled when disabled, rejects query/node/non-owner/cross-network callers", async () => {
    delete process.env.ANET_PLAN_ENABLED;
    for (const [m, p, b] of [
      ["POST", "/api/plan/enable", { network_id: netA }],
      ["POST", "/api/plan/disable", { network_id: netA }],
      ["GET", `/api/plan/status?network_id=${netA}`, undefined],
    ] as const) {
      const r = await api(m, p, ownerATok, b);
      expect(r.status).toBe(404);
      expect(r.json).toEqual({ ok: false, error: "plan_disabled" });
      expect(r.headers.get("cache-control")).toBe("private, no-store");
    }

    enableEnv();
    // Query token rejected (allowQueryToken: false)
    expect((await api("GET", `/api/plan/status?network_id=${netA}&token=${encodeURIComponent(ownerATok)}`, null)).status).toBe(401);
    // Node token rejected
    expect((await api("POST", "/api/plan/enable", nodeATok, { network_id: netA })).status).toBe(403);
    // Network member rejected on enable/disable, allowed on status
    expect((await api("POST", "/api/plan/enable", memberATok, { network_id: netA })).status).toBe(403);
    expect((await api("POST", "/api/plan/disable", memberATok, { network_id: netA })).status).toBe(403);
    expect((await api("GET", `/api/plan/status?network_id=${netA}`, memberATok)).status).toBe(200);
    // Cross-network user (ownerB) rejected on all netA routes
    expect((await api("POST", "/api/plan/enable", ownerBTok, { network_id: netA })).status).toBe(403);
    expect((await api("POST", "/api/plan/disable", ownerBTok, { network_id: netA })).status).toBe(403);
    expect((await api("GET", `/api/plan/status?network_id=${netA}`, ownerBTok)).status).toBe(403);
  });
});

describe("#6924 one-click enable, multi-protocol provider, BYOK preservation, disable & managed self-check", () => {
  test("idempotent enable registers #6257 multi-protocol anet-plan with virtual key only, preserves BYOK, and supports managed self-check + disable", async () => {
    enableEnv();

    // Seed user BYOK provider before enabling ANet Plan
    const byokPut = putHubProvider(
      { userId: ownerAId, isNode: false, networkId: netA },
      0,
      {
        id: "user-byok-openai",
        label: "User BYOK OpenAI",
        enabled: true,
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: ["gpt-5"],
        key: "sk-user-byok-key-stay-untouched-12345678",
      },
    );
    expect(byokPut.ok).toBe(true);

    // 1. First enable: grants $1 trial, issues virtual token into Vault, registers multi-protocol provider
    const en1 = await api("POST", "/api/plan/enable", ownerATok, { network_id: netA });
    expect(en1.status).toBe(200);
    expect(en1.headers.get("cache-control")).toBe("private, no-store");
    expect(en1.json.ok).toBe(true);
    expect(en1.json.trial_granted).toBe(true);
    expect(en1.json.token_rotated).toBe(true);
    expect(en1.json.provider_id).toBe(MANAGED_PLAN_PROVIDER_ID);
    expect(en1.json.account.tier_id).toBe("free");
    expect(en1.json.account.promo_balance_micro_usd).toBe(TRIAL_GRANT_MICRO_USD);

    // Vault stores ONLY anet_plan_ virtual token (never upstream real key), and response never leaks either
    const vaultVal1 = vaultGet(netA, MANAGED_PLAN_VAULT_KEY)!;
    expect(vaultVal1).toMatch(/^anet_plan_[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(vaultVal1).not.toBe(UPSTREAM_REAL_SECRET);
    expect(en1.text).not.toContain(vaultVal1);
    expect(en1.text).not.toContain(UPSTREAM_REAL_SECRET);

    // Verify single #6257 multi-protocol hub_provider_configs row resolves across all runtimes
    const provRow = db.get<{ config_json: string; secret_key_ref: string }>(
      "SELECT config_json, secret_key_ref FROM hub_provider_configs WHERE network_id = ?1 AND provider_id = ?2",
      netA, MANAGED_PLAN_PROVIDER_ID,
    )!;
    expect(provRow.secret_key_ref).toBe(MANAGED_PLAN_VAULT_KEY);
    const provCfg = JSON.parse(provRow.config_json);
    expect(resolveHubProviderEndpointForRuntime(provCfg, "claude-agent-sdk")?.protocol).toBe("anthropic-messages");
    expect(resolveHubProviderEndpointForRuntime(provCfg, "codex-app-server")?.protocol).toBe("openai-responses");
    expect(resolveHubProviderEndpointForRuntime(provCfg, "codex-tui")?.protocol).toBe("openai-responses");
    expect(resolveHubProviderEndpointForRuntime(provCfg, "opencode-v2")?.baseUrl).toBe("https://plan.anet.sh/v1");

    // 2. Second enable is idempotent (no duplicate trial, no unnecessary token rotation)
    const en2 = await api("POST", "/api/plan/enable", ownerATok, { network_id: netA });
    expect(en2.status).toBe(200);
    expect(en2.json.trial_granted).toBe(false);
    expect(en2.json.token_rotated).toBe(false);
    expect(en2.json.account.promo_balance_micro_usd).toBe(TRIAL_GRANT_MICRO_USD);

    // 3. Anti-multi-network trial abuse: same owner's second network cannot claim trial again
    const enNet2 = await api("POST", "/api/plan/enable", ownerATok, { network_id: netA2 });
    expect(enNet2.status).toBe(200);
    expect(enNet2.json.trial_granted).toBe(false);
    expect(enNet2.json.account.promo_balance_micro_usd).toBe(0);

    // 4. Managed self-check: GET /api/plan/status + testHubProvider("anet-plan")
    const st = await api("GET", `/api/plan/status?network_id=${netA}`, ownerATok);
    expect(st.status).toBe(200);
    expect(st.json.healthy).toBe(true);
    expect(st.json.provider_enabled).toBe(true);
    expect(st.json.token_valid).toBe(true);
    expect(st.json.upstreams_ready).toBe(true);
    expect(st.json.models_endpoint_ready).toBe(true);
    expect(st.json.models).toEqual(["claude-haiku-4-5", "deepseek-chat", "gpt-5-mini"]);
    expect(st.text).not.toContain(vaultVal1);
    expect(st.text).not.toContain(UPSTREAM_REAL_SECRET);

    const probe: any = await testHubProvider({ userId: ownerAId, isNode: false, networkId: netA }, MANAGED_PLAN_PROVIDER_ID);
    expect(probe.ok).toBe(true);
    expect(probe.verification).toBe("verified");
    expect(probe.discovered_models).toEqual(["claude-haiku-4-5", "deepseek-chat", "gpt-5-mini"]);
    expect(JSON.stringify(probe)).not.toContain(vaultVal1);
    expect(JSON.stringify(probe)).not.toContain(UPSTREAM_REAL_SECRET);

    // External non-allowlisted provider STILL blocked by SSRF policy (zero relaxation)
    const customPut = putHubProvider(
      { userId: ownerAId, isNode: false, networkId: netA },
      0,
      {
        id: "external-custom",
        label: "External Custom",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://unlisted-custom.example.com/v1",
        models: ["custom-1"],
        key: "sk-custom-key-1234567890123456",
      },
    );
    expect(customPut.ok).toBe(true);
    const customProbe: any = await testHubProvider({ userId: ownerAId, isNode: false, networkId: netA }, "external-custom");
    expect(customProbe.ok).toBe(false);
    expect(customProbe.probe.reason).toBe("host_not_allowlisted");

    // 5. Token rotation revokes old managed token & gateway accepts only the new one
    const rot = await api("POST", "/api/plan/enable", ownerATok, { network_id: netA, rotate_token: true });
    expect(rot.status).toBe(200);
    expect(rot.json.token_rotated).toBe(true);
    const vaultVal2 = vaultGet(netA, MANAGED_PLAN_VAULT_KEY)!;
    expect(vaultVal2).not.toBe(vaultVal1);
    expect((await fetch(`${BASE}/api/plan/v1/models`, { headers: { Authorization: `Bearer ${vaultVal1}` } })).status).toBe(401);
    expect((await fetch(`${BASE}/api/plan/v1/models`, { headers: { Authorization: `Bearer ${vaultVal2}` } })).status).toBe(200);

    // 6. Disable revokes managed token & disables anet-plan while preserving user BYOK provider
    const dis = await api("POST", "/api/plan/disable", ownerATok, { network_id: netA });
    expect(dis.status).toBe(200);
    expect(dis.json.disabled).toBe(true);
    expect(dis.json.revoked_tokens).toBeGreaterThanOrEqual(1);
    expect((await fetch(`${BASE}/api/plan/v1/models`, { headers: { Authorization: `Bearer ${vaultVal2}` } })).status).toBe(401);

    const stAfter = await api("GET", `/api/plan/status?network_id=${netA}`, ownerATok);
    expect(stAfter.json.healthy).toBe(false);
    expect(stAfter.json.provider_enabled).toBe(false);
    expect(stAfter.json.token_valid).toBe(false);

    // User BYOK provider untouched and still enabled
    const byokRow = db.get<{ config_json: string }>(
      "SELECT config_json FROM hub_provider_configs WHERE network_id = ?1 AND provider_id = 'user-byok-openai'",
      netA,
    )!;
    expect(JSON.parse(byokRow.config_json).enabled).toBe(true);
  });
});

describe("#6924 #4665 gateway micro-hardening regressions & PG dialect guard", () => {
  test("non-streaming 2xx body read failure refunds 100% of hold + returns 502, and missing tier fails closed with 403", async () => {
    enableEnv();
    const en = await api("POST", "/api/plan/enable", ownerATok, { network_id: netA });
    expect(en.status).toBe(200);
    const tok = vaultGet(netA, MANAGED_PLAN_VAULT_KEY)!;

    const beforeAcc = db.get<{ promo_balance_micro_usd: number; balance_micro_usd: number }>(
      "SELECT promo_balance_micro_usd, balance_micro_usd FROM plan_accounts WHERE network_id = ?1",
      netA,
    )!;
    const startTotal = Number(beforeAcc.promo_balance_micro_usd) + Number(beforeAcc.balance_micro_usd);

    // 1. Non-streaming 2xx whose body stream errors mid-read -> 502 + 100% refund
    setPlanGatewayTransportForTest({
      lookup: async () => [{ address: "1.1.1.1", family: 4 }],
      send: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        bodyStream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("simulated_socket_reset"));
          },
        }),
      }),
    });
    const r502 = await fetch(`${BASE}/api/plan/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5-mini", max_tokens: 200, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r502.status).toBe(502);
    const j502: any = await r502.json();
    expect(j502.error.code).toBe("upstream_read_failed");

    const afterAcc = db.get<{ promo_balance_micro_usd: number; balance_micro_usd: number; held_micro_usd: number }>(
      "SELECT promo_balance_micro_usd, balance_micro_usd, held_micro_usd FROM plan_accounts WHERE network_id = ?1",
      netA,
    )!;
    expect(Number(afterAcc.promo_balance_micro_usd) + Number(afterAcc.balance_micro_usd)).toBe(startTotal);
    expect(Number(afterAcc.held_micro_usd)).toBe(0);

    // 2. Missing plan_tiers row -> fail-closed 403 tier_not_found
    db.run("UPDATE plan_accounts SET tier_id = 'deleted_nonexistent_tier' WHERE network_id = ?1", [netA]);
    const rModels = await fetch(`${BASE}/api/plan/v1/models`, { headers: { Authorization: `Bearer ${tok}` } });
    expect(rModels.status).toBe(403);
    expect(((await rModels.json()) as any).error.code).toBe("tier_not_found");

    const rChat = await fetch(`${BASE}/api/plan/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5-mini", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(rChat.status).toBe(403);
    expect(((await rChat.json()) as any).error.code).toBe("tier_not_found");

    // 3. Diagnostic redaction & PG dialect guard
    expect(sanitizeHubProviderDiagnostic(`failed with ${tok}`)).not.toContain(tok.slice(10));
    const bridgeSrc = readFileSync(join(import.meta.dir, "plan-provider-bridge.ts"), "utf8");
    expect(bridgeSrc).not.toMatch(/\bjulianday\b|\bjson_extract\b|datetime\s*\(|\b_?rowid_?\b/i);
  });
});
