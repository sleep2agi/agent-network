// #5937 / #6162 — Hub-side codex_quota whitelist sanitization, report_status ingest, and
// REST (/api/nodes full + light=1, /api/status, /api/nodes/:id/config) +
// MCP (get_all_status, get_session_status) projection.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { clearAllStatusCache } from "./all-status-cache.js";
import {
  sanitizeCodexQuota,
  sanitizeCodexQuotaForSnapshot,
  sanitizeCodexQuotaSnapshotInPlace,
  type CodexQuotaSnapshot,
} from "./codex-quota-sanitize.js";
import { registerTools, trustedConfigSnapshotForNode } from "./tools.js";

const STAMP = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const CODEX_NODE_ID = `node_codex_q1_${STAMP}`;
const NEEDS_LOGIN_NODE_ID = `node_codex_q2_${STAMP}`;
const LEGACY_NODE_ID = `node_legacy_cq3_${STAMP}`;
const CODEX_ALIAS = `codex-quota-node-${STAMP}`;
const NEEDS_LOGIN_ALIAS = `codex-needs-login-${STAMP}`;
const LEGACY_ALIAS = `legacy-oc-node-${STAMP}`;

let hub: ReturnType<typeof Bun.serve>;
let base = "";
let net = "";
let otherNet = "";
let ownerToken = "";
let otherOwnerToken = "";
let codexNodeToken = "";
let needsLoginCodexToken = "";
let legacyNodeToken = "";

const SAMPLE_CODEX_QUOTA: CodexQuotaSnapshot = {
  status: "ok",
  observed_at: "2026-12-13T10:00:00.000Z",
  source: "app_server_read",
  limit_id: "codex",
  limit_name: "Codex",
  plan_type: "pro",
  primary: {
    used_pct: 22.5,
    remaining_pct: 77.5,
    window_minutes: 300,
    resets_at: "2026-12-13T15:00:00.000Z",
  },
  secondary: {
    used_pct: 64,
    remaining_pct: 36,
    window_minutes: 10080,
    resets_at: "2026-12-20T00:00:00.000Z",
  },
  credits: {
    has_credits: true,
    unlimited: false,
    balance: "$12.50",
  },
  ordinary_usage_allowed: true,
  rate_limit_reached_type: null,
  five_hour_remaining_pct: 77.5,
  five_hour_used_pct: 22.5,
  five_hour_reset_at: "2026-12-13T15:00:00.000Z",
  weekly_remaining_pct: 36,
  weekly_used_pct: 64,
  weekly_reset_at: "2026-12-20T00:00:00.000Z",
};

function snapshotSchema(): any {
  let captured: any = null;
  const server = new McpServer({ name: "t", version: "0" });
  const orig = (server as any).tool.bind(server);
  (server as any).tool = (name: string, ...rest: any[]) => {
    if (name === "report_status") {
      const shape = typeof rest[0] === "string" ? rest[1] : rest[0];
      captured = shape.config_snapshot;
    }
    return orig(name, ...rest);
  };
  registerTools(server as any);
  return captured;
}

async function callMcpTool(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const line = raw.split("\n").filter((x) => x.startsWith("data:")).at(-1);
  const envelope = line ? JSON.parse(line.slice(5)) : JSON.parse(raw);
  return JSON.parse(envelope.result.content[0].text);
}

beforeAll(async () => {
  process.env.COMMHUB_AUTH_TOKEN ||= "legacy-master-token-for-test";
  const { register, createNetworkTokenForNode } = await import("./auth.js");
  const owner = register(`codex_quota_owner_${STAMP}`, "Codex-Quota-1!");
  const otherOwner = register(`codex_quota_other_${STAMP}`, "Codex-Quota-2!");
  net = owner.network_id!;
  otherNet = otherOwner.network_id!;
  ownerToken = owner.token!;
  otherOwnerToken = otherOwner.token!;
  codexNodeToken = createNetworkTokenForNode(owner.user!.user_id, net, CODEX_ALIAS, CODEX_NODE_ID).token!;
  needsLoginCodexToken = createNetworkTokenForNode(owner.user!.user_id, net, NEEDS_LOGIN_ALIAS, NEEDS_LOGIN_NODE_ID).token!;
  legacyNodeToken = createNetworkTokenForNode(owner.user!.user_id, net, LEGACY_ALIAS, LEGACY_NODE_ID).token!;
  const mod = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
}, 60_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
});

describe("#5937 sanitizeCodexQuota whitelist validator", () => {
  test("accepts valid 5h + weekly snapshot, strips untrusted/PII keys, and authoritatively recomputes summaries", () => {
    const clean = sanitizeCodexQuota({
      ...SAMPLE_CODEX_QUOTA,
      // Tampered summaries & remaining_pct must be authoritatively recomputed:
      five_hour_remaining_pct: 99,
      weekly_remaining_pct: 1,
      primary: {
        ...SAMPLE_CODEX_QUOTA.primary!,
        remaining_pct: 5,
        extra_win_key: "drop-me",
      },
      // Untrusted / secret / PII fields must be dropped:
      accountId: "acct_secret_123",
      rateLimitUpsell: { url: "https://chatgpt.com/upgrade", raw: "drop" },
      access_token: "eyJleaked.jwt.payload",
      user_email: "alice@example.com",
    });

    expect(clean).toEqual(SAMPLE_CODEX_QUOTA);
    const serialized = JSON.stringify(clean);
    expect(serialized).not.toContain("accountId");
    expect(serialized).not.toContain("rateLimitUpsell");
    expect(serialized).not.toContain("access_token");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("extra_win_key");
  });

  test("preserves genuine 0% and 100% boundary values and supports single-window or credits-only snapshots", () => {
    const zeroAndFull = sanitizeCodexQuota({
      status: "ok",
      observed_at: "2026-12-13T10:00:00Z",
      source: "app_server_updated",
      primary: { used_pct: 0, remaining_pct: 100, window_minutes: 300, resets_at: null },
      secondary: { used_pct: 100, remaining_pct: 0, window_minutes: 10080, resets_at: "2026-12-20T00:00:00Z" },
      credits: null,
    })!;
    expect(zeroAndFull.five_hour_used_pct).toBe(0);
    expect(zeroAndFull.five_hour_remaining_pct).toBe(100);
    expect(zeroAndFull.weekly_used_pct).toBe(100);
    expect(zeroAndFull.weekly_remaining_pct).toBe(0);

    const creditsOnly = sanitizeCodexQuota({
      status: "ok",
      observed_at: "2026-12-13T10:00:00Z",
      source: "rollout_token_count",
      primary: null,
      secondary: null,
      credits: { has_credits: true, unlimited: true, balance: null },
    })!;
    expect(creditsOnly.primary).toBeNull();
    expect(creditsOnly.secondary).toBeNull();
    expect(creditsOnly.five_hour_remaining_pct).toBeNull();
    expect(creditsOnly.weekly_remaining_pct).toBeNull();
    expect(creditsOnly.credits).toEqual({ has_credits: true, unlimited: true, balance: null });

    // Window classification uses window_minutes first (even if swapped) and positional fallback only when null.
    const swapped = sanitizeCodexQuota({
      status: "ok",
      observed_at: "2026-12-13T10:00:00Z",
      source: "app_server_read",
      primary: { used_pct: 80, remaining_pct: 20, window_minutes: 10080, resets_at: "2026-12-20T00:00:00Z" },
      secondary: { used_pct: 10, remaining_pct: 90, window_minutes: 300, resets_at: "2026-12-13T15:00:00Z" },
    })!;
    expect(swapped.five_hour_remaining_pct).toBe(90);
    expect(swapped.weekly_remaining_pct).toBe(20);
  });

  test("whole-window discard on any malformed field; rejects snapshots with no surviving quota data or bad metadata", () => {
    // Malformed primary is completely discarded while valid secondary survives (never fabricates 0% for primary).
    const partial = sanitizeCodexQuota({
      status: "ok",
      observed_at: "2026-12-13T10:00:00Z",
      source: "app_server_read",
      primary: { used_pct: 25, remaining_pct: 75, window_minutes: 300, resets_at: "not-a-date" },
      secondary: { used_pct: 40, remaining_pct: 60, window_minutes: 10080, resets_at: "2026-12-20T00:00:00Z" },
    })!;
    expect(partial.primary).toBeNull();
    expect(partial.five_hour_used_pct).toBeNull();
    expect(partial.five_hour_remaining_pct).toBeNull();
    expect(partial.secondary?.remaining_pct).toBe(60);
    expect(partial.weekly_remaining_pct).toBe(60);

    // Rejects completely invalid / empty / secret-bearing payloads:
    expect(sanitizeCodexQuota(null)).toBeNull();
    expect(sanitizeCodexQuota("ok")).toBeNull();
    expect(sanitizeCodexQuota([])).toBeNull();
    expect(sanitizeCodexQuota({ ...SAMPLE_CODEX_QUOTA, status: "needs_login" })).toBeNull();
    expect(sanitizeCodexQuota({ ...SAMPLE_CODEX_QUOTA, source: "unknown_src" })).toBeNull();
    expect(sanitizeCodexQuota({ ...SAMPLE_CODEX_QUOTA, observed_at: "1970-01-01T00:00:00Z" })).toBeNull();
    expect(sanitizeCodexQuota({ ...SAMPLE_CODEX_QUOTA, observed_at: "May 1, 2026" })).toBeNull();
    expect(
      sanitizeCodexQuota({
        status: "ok",
        observed_at: "2026-12-13T10:00:00Z",
        source: "app_server_read",
        primary: { used_pct: 120, remaining_pct: 0, window_minutes: 300, resets_at: null },
        secondary: { used_pct: -1, remaining_pct: 100, window_minutes: 10080, resets_at: null },
        credits: null,
      }),
    ).toBeNull();
    expect(
      sanitizeCodexQuota({
        status: "ok",
        observed_at: "2026-12-13T10:00:00Z",
        source: "app_server_read",
        primary: { used_pct: 10, remaining_pct: 90, window_minutes: -5, resets_at: null },
        secondary: null,
        credits: null,
      }),
    ).toBeNull();

    // Secret-like or email-like strings in limit_id / limit_name / credits.balance are stripped/dropped:
    const scrubbed = sanitizeCodexQuota({
      ...SAMPLE_CODEX_QUOTA,
      limit_id: "sk-proj-secret1234567890",
      limit_name: "alice@example.com",
      credits: { has_credits: true, unlimited: false, balance: "eyJheader.payload.signature" },
    })!;
    expect(scrubbed.limit_id).toBeNull();
    expect(scrubbed.limit_name).toBeNull();
    expect(scrubbed.credits).toBeNull();
  });

  test("suppresses codex_quota to null whenever codex_login_state === 'needs_login'", () => {
    expect(
      sanitizeCodexQuotaForSnapshot({
        codex_login_state: "needs_login",
        codex_quota: SAMPLE_CODEX_QUOTA,
      }),
    ).toBeNull();
    expect(
      sanitizeCodexQuotaForSnapshot({
        codex_login_state: "logged_in",
        codex_quota: SAMPLE_CODEX_QUOTA,
      }),
    ).toEqual(SAMPLE_CODEX_QUOTA);

    const copy: Record<string, unknown> = {
      codex_login_state: "needs_login",
      codex_quota: SAMPLE_CODEX_QUOTA,
    };
    sanitizeCodexQuotaSnapshotInPlace(copy);
    expect("codex_quota" in copy).toBe(false);
  });
});

describe("#5937 Hub report_status ingest & REST/MCP projections", () => {
  test("report_status Zod schema preserves codex_quota and trustedConfigSnapshotForNode sanitizes/drops invalid or needs_login payloads without rejecting heartbeat", () => {
    const schema = snapshotSchema();
    const okParsed = schema.parse({
      codex_login_state: "logged_in",
      codex_quota: { ...SAMPLE_CODEX_QUOTA, accountId: "acct_drop_me", five_hour_remaining_pct: 1 },
      model: "gpt-5.4",
    });
    const okTrusted = trustedConfigSnapshotForNode(okParsed, null, CODEX_NODE_ID) as Record<string, unknown>;
    expect(okTrusted.codex_quota).toEqual(SAMPLE_CODEX_QUOTA);
    expect(okTrusted.model).toBe("gpt-5.4");

    const badParsed = schema.parse({
      codex_login_state: "logged_in",
      codex_quota: { status: "bogus", observed_at: "nope" },
      model: "gpt-5.4",
    });
    const badTrusted = trustedConfigSnapshotForNode(badParsed, null, CODEX_NODE_ID) as Record<string, unknown>;
    expect("codex_quota" in badTrusted).toBe(false);
    expect(badTrusted.model).toBe("gpt-5.4");

    const needsLoginParsed = schema.parse({
      codex_login_state: "needs_login",
      codex_quota: SAMPLE_CODEX_QUOTA,
      model: "gpt-5.4",
    });
    const needsLoginTrusted = trustedConfigSnapshotForNode(needsLoginParsed, null, NEEDS_LOGIN_NODE_ID) as Record<string, unknown>;
    expect("codex_quota" in needsLoginTrusted).toBe(false);
  });

  test("/api/nodes (full + light=1), /api/status (list + single + light=1), /api/nodes/:id/config, get_all_status, and get_session_status project codex_quota cleanly", async () => {
    // 1. Logged-in Codex node reports valid codex_quota alongside untrusted keys that must be stripped.
    const r1 = await callMcpTool(codexNodeToken, "report_status", {
      resume_id: `res_codex_q1_${STAMP}`,
      alias: CODEX_ALIAS,
      status: "idle",
      node_id: CODEX_NODE_ID,
      agent: "agent-node:codex-app-server",
      model: "gpt-5.4",
      config_snapshot: {
        model: "gpt-5.4",
        codex_login_capable: true,
        codex_login_state: "logged_in",
        codex_account: "ali***ce@example.com",
        codex_quota: {
          ...SAMPLE_CODEX_QUOTA,
          accountId: "acct_must_not_leak",
          rateLimitUpsell: "https://upsell.invalid",
          five_hour_remaining_pct: 99,
        },
      },
    });
    expect(r1.ok).toBe(true);

    // 2. Codex node in needs_login state must have codex_quota suppressed to null.
    const r2 = await callMcpTool(needsLoginCodexToken, "report_status", {
      resume_id: `res_codex_q2_${STAMP}`,
      alias: NEEDS_LOGIN_ALIAS,
      status: "idle",
      node_id: NEEDS_LOGIN_NODE_ID,
      agent: "agent-node:codex-app-server",
      model: "gpt-5.4",
      config_snapshot: {
        model: "gpt-5.4",
        codex_login_capable: true,
        codex_login_state: "needs_login",
        codex_quota: SAMPLE_CODEX_QUOTA,
      },
    });
    expect(r2.ok).toBe(true);

    // 3. Legacy/non-codex node reports malformed codex_quota -> dropped to null without failing heartbeat.
    const r3 = await callMcpTool(legacyNodeToken, "report_status", {
      resume_id: `res_legacy_cq3_${STAMP}`,
      alias: LEGACY_ALIAS,
      status: "idle",
      node_id: LEGACY_NODE_ID,
      agent: "agent-node:opencode",
      model: "openai/gpt-5",
      config_snapshot: {
        model: "openai/gpt-5",
        codex_quota: { status: "ok", observed_at: "bad", source: "app_server_read" },
      },
    });
    expect(r3.ok).toBe(true);
    clearAllStatusCache();

    // 4. GET /api/nodes full & light=1 both project sanitized codex_quota.
    for (const suffix of ["", "&light=1"]) {
      const nodesRes = await fetch(`${base}/api/nodes?network_id=${net}${suffix}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      expect(nodesRes.status).toBe(200);
      const nodesText = await nodesRes.text();
      expect(nodesText).not.toContain("acct_must_not_leak");
      expect(nodesText).not.toContain("upsell.invalid");
      const nodesBody = JSON.parse(nodesText) as any;
      const byAlias = Object.fromEntries(nodesBody.nodes.map((n: any) => [n.alias, n]));
      expect(byAlias[CODEX_ALIAS].codex_login_state).toBe("logged_in");
      expect(byAlias[CODEX_ALIAS].codex_quota).toEqual(SAMPLE_CODEX_QUOTA);
      expect(byAlias[NEEDS_LOGIN_ALIAS].codex_login_state).toBe("needs_login");
      expect(byAlias[NEEDS_LOGIN_ALIAS].codex_quota).toBeNull();
      expect(byAlias[LEGACY_ALIAS].codex_quota).toBeNull();
    }

    // 5. Cross-network isolation: another network's owner cannot see this network's Codex quota.
    const otherNodesRes = await fetch(`${base}/api/nodes?network_id=${otherNet}`, {
      headers: { Authorization: `Bearer ${otherOwnerToken}` },
    });
    expect(otherNodesRes.status).toBe(200);
    const otherNodesBody = (await otherNodesRes.json()) as any;
    expect(otherNodesBody.nodes).toEqual([]);

    // 6. GET /api/status (full list, single-node ?alias=, ?node_id=, and ?light=1).
    const statusRes = await fetch(`${base}/api/status?network_id=${net}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as any;
    const sessByAlias = Object.fromEntries(statusBody.sessions.map((s: any) => [s.alias, s]));
    expect(sessByAlias[CODEX_ALIAS].codex_quota).toEqual(SAMPLE_CODEX_QUOTA);
    expect("codex_quota" in sessByAlias[NEEDS_LOGIN_ALIAS]).toBe(false);
    expect("codex_quota" in sessByAlias[LEGACY_ALIAS]).toBe(false);

    const singleByAlias = (await (await fetch(
      `${base}/api/status?network_id=${net}&alias=${encodeURIComponent(CODEX_ALIAS)}`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    )).json()) as any;
    expect(singleByAlias.sessions).toHaveLength(1);
    expect(singleByAlias.sessions[0].codex_quota).toEqual(SAMPLE_CODEX_QUOTA);

    const singleByNodeId = (await (await fetch(
      `${base}/api/status?network_id=${net}&node_id=${encodeURIComponent(CODEX_NODE_ID)}`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    )).json()) as any;
    expect(singleByNodeId.sessions).toHaveLength(1);
    expect(singleByNodeId.sessions[0].codex_quota).toEqual(SAMPLE_CODEX_QUOTA);

    const lightStatus = (await (await fetch(
      `${base}/api/status?network_id=${net}&light=1`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    )).json()) as any;
    const lightByAlias = Object.fromEntries(lightStatus.sessions.map((s: any) => [s.alias, s]));
    expect("codex_quota" in lightByAlias[CODEX_ALIAS]).toBe(false);

    // 7. GET /api/nodes/:id/config projects codex_quota when present and omits when needs_login/absent.
    const cfgOk = (await (await fetch(
      `${base}/api/nodes/${encodeURIComponent(CODEX_NODE_ID)}/config?network_id=${net}`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    )).json()) as any;
    expect(cfgOk.ok).toBe(true);
    expect(cfgOk.codex_quota).toEqual(SAMPLE_CODEX_QUOTA);

    const cfgNeedsLogin = (await (await fetch(
      `${base}/api/nodes/${encodeURIComponent(NEEDS_LOGIN_NODE_ID)}/config?network_id=${net}`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    )).json()) as any;
    expect(cfgNeedsLogin.ok).toBe(true);
    expect("codex_quota" in cfgNeedsLogin).toBe(false);

    // 8. MCP get_all_status & get_session_status project codex_quota with null fallback.
    const allStatus = await callMcpTool(ownerToken, "get_all_status", { network_id: net });
    expect(allStatus.ok).toBe(true);
    const mcpByAlias = Object.fromEntries(allStatus.sessions.map((s: any) => [s.alias, s]));
    expect(mcpByAlias[CODEX_ALIAS].codex_quota).toEqual(SAMPLE_CODEX_QUOTA);
    expect(mcpByAlias[NEEDS_LOGIN_ALIAS].codex_quota).toBeNull();
    expect(mcpByAlias[LEGACY_ALIAS].codex_quota).toBeNull();

    const sessCodex = await callMcpTool(ownerToken, "get_session_status", { alias: CODEX_ALIAS, network_id: net });
    expect(sessCodex.ok).toBe(true);
    expect(sessCodex.session.codex_quota).toEqual(SAMPLE_CODEX_QUOTA);

    const sessNeedsLogin = await callMcpTool(ownerToken, "get_session_status", { alias: NEEDS_LOGIN_ALIAS, network_id: net });
    expect(sessNeedsLogin.ok).toBe(true);
    expect(sessNeedsLogin.session.codex_quota).toBeNull();

    const sessLegacy = await callMcpTool(ownerToken, "get_session_status", { alias: LEGACY_ALIAS, network_id: net });
    expect(sessLegacy.ok).toBe(true);
    expect(sessLegacy.session.codex_quota).toBeNull();
  });
});
