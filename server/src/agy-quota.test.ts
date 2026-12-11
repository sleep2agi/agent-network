// #6022 — Hub-side agy_quota whitelist sanitization, report_status ingest, and
// REST (/api/nodes, /api/status) + MCP (get_all_status, get_session_status) projection.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { maskAgyAccount, sanitizeAgyQuota, type AgyQuotaSnapshot } from "./agy-quota-sanitize.js";
import { clearAllStatusCache } from "./all-status-cache.js";
import { registerTools, trustedConfigSnapshotForNode } from "./tools.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-agy-quota-"));
process.env.COMMHUB_DB ||= join(DIR, "hub.db");

let hub: ReturnType<typeof Bun.serve>;
let base = "";
let net = "";
let ownerToken = "";
let agyNodeToken = "";
let legacyNodeToken = "";

const SAMPLE_QUOTA: AgyQuotaSnapshot = {
  status: "ok",
  observed_at: "2026-12-08T12:00:00.000Z",
  groups: [
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "gemini-weekly",
          window: "weekly",
          remaining_pct: 64,
          remaining_fraction: 0.6363,
          reset_at: "2026-12-12T21:58:10.000Z",
        },
        {
          id: "gemini-5h",
          window: "5h",
          remaining_pct: 90,
          remaining_fraction: 0.9037,
          reset_at: "2026-12-08T14:58:10.000Z",
        },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        {
          id: "3p-weekly",
          window: "weekly",
          remaining_pct: 100,
          remaining_fraction: 1,
          reset_at: null,
        },
        {
          id: "3p-5h",
          window: "5h",
          remaining_pct: 100,
          remaining_fraction: 1,
          reset_at: null,
        },
      ],
    },
  ],
  active_group: "Gemini Models",
  weekly_remaining_pct: 64,
  weekly_reset_at: "2026-12-12T21:58:10.000Z",
  five_hour_remaining_pct: 90,
  five_hour_reset_at: "2026-12-08T14:58:10.000Z",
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
  const stamp = Date.now();
  const owner = register(`agy_quota_owner_${stamp}`, "Agy-Quota-1!");
  net = owner.network_id!;
  ownerToken = owner.token!;
  agyNodeToken = createNetworkTokenForNode(owner.user!.user_id, net, "agy-quota-node", "node_agy_q1").token!;
  legacyNodeToken = createNetworkTokenForNode(owner.user!.user_id, net, "legacy-oc-node", "node_legacy_q2").token!;
  const mod = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
}, 60_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6022 sanitizeAgyQuota whitelist validator", () => {
  test("accepts valid ok/needs_login/unavailable snapshots and strips unknown keys", () => {
    const cleanOk = sanitizeAgyQuota({
      ...SAMPLE_QUOTA,
      extra_secret: "SHOULD_BE_STRIPPED",
      stderr: "raw stderr",
      groups: SAMPLE_QUOTA.groups.map((g) => ({
        ...g,
        extra_group_key: "drop-me",
        buckets: g.buckets.map((b) => ({ ...b, extra_bucket_key: 123 })),
      })),
    });
    expect(cleanOk).toEqual(SAMPLE_QUOTA);
    expect(JSON.stringify(cleanOk)).not.toContain("SHOULD_BE_STRIPPED");
    expect(JSON.stringify(cleanOk)).not.toContain("extra_");

    const needsLogin = sanitizeAgyQuota({
      status: "needs_login",
      observed_at: "2026-12-08T12:00:00Z",
      groups: SAMPLE_QUOTA.groups, // non-ok must clear groups and summary fields
      active_group: "Gemini Models",
      weekly_remaining_pct: 64,
    });
    expect(needsLogin).toEqual({
      status: "needs_login",
      observed_at: "2026-12-08T12:00:00.000Z",
      groups: [],
      active_group: null,
      weekly_remaining_pct: null,
      weekly_reset_at: null,
      five_hour_remaining_pct: null,
      five_hour_reset_at: null,
    });

    const unavailable = sanitizeAgyQuota({ status: "unavailable", observed_at: "2026-12-08T12:00:00Z" });
    expect(unavailable?.status).toBe("unavailable");
    expect(unavailable?.groups).toEqual([]);
  });

  test("rejects malformed shapes, invalid status/observed_at, and empty ok groups", () => {
    expect(sanitizeAgyQuota(null)).toBeNull();
    expect(sanitizeAgyQuota(undefined)).toBeNull();
    expect(sanitizeAgyQuota("ok")).toBeNull();
    expect(sanitizeAgyQuota([])).toBeNull();
    expect(sanitizeAgyQuota({ status: "bogus", observed_at: "2026-12-08T12:00:00Z" })).toBeNull();
    expect(sanitizeAgyQuota({ status: "ok", observed_at: "not-a-date", groups: SAMPLE_QUOTA.groups })).toBeNull();
    expect(sanitizeAgyQuota({ status: "ok", observed_at: "May 1, 2026", groups: SAMPLE_QUOTA.groups })).toBeNull();
    expect(sanitizeAgyQuota({ status: "ok", observed_at: "1970-01-01T00:00:00Z", groups: SAMPLE_QUOTA.groups })).toBeNull();
    expect(sanitizeAgyQuota({ status: "ok", observed_at: "2026-12-08T12:00:00Z", groups: [] })).toBeNull();
    expect(sanitizeAgyQuota({ status: "ok", observed_at: "2026-12-08T12:00:00Z", groups: "bad" })).toBeNull();
  });

  test("enforces 8x8 caps, string truncation + control char stripping, range bounds, and authoritative summary derivation", () => {
    const oversized = {
      status: "ok",
      observed_at: "2026-12-08T12:00:00Z",
      active_group: "Tampered Nonexistent Group",
      weekly_remaining_pct: 999, // tampered top-level summary must be ignored
      groups: Array.from({ length: 12 }, (_, gi) => ({
        name: `G${gi}\u0007_${"x".repeat(200)}`,
        buckets: [
          // Invalid buckets that must be dropped:
          { id: "bad-win", window: "monthly", remaining_pct: 50, remaining_fraction: 0.5, reset_at: null },
          { id: "bad-pct", window: "weekly", remaining_pct: 120, remaining_fraction: 0.5, reset_at: null },
          { id: "bad-neg", window: "weekly", remaining_pct: -1, remaining_fraction: 0.5, reset_at: null },
          { id: "bad-frac", window: "5h", remaining_pct: 50, remaining_fraction: 1.5, reset_at: null },
          // Valid buckets (10 of them → capped to 8)
          ...Array.from({ length: 10 }, (_, bi) => ({
            id: `id_${gi}_${bi}\u0000_${"y".repeat(120)}`,
            window: bi === 0 ? "weekly" : "5h",
            remaining_pct: 25 + bi,
            remaining_fraction: (25 + bi) / 100,
            reset_at: bi === 0 ? "1970-01-01T00:00:00Z" : bi === 1 ? "not-iso" : "2026-12-12T00:00:00Z",
          })),
        ],
      })),
    };

    const sanitized = sanitizeAgyQuota(oversized)!;
    expect(sanitized).not.toBeNull();
    expect(sanitized.groups).toHaveLength(8);
    expect(sanitized.groups[0]!.name.length).toBeLessThanOrEqual(120);
    expect(sanitized.groups[0]!.name).not.toContain("\u0007");
    expect(sanitized.groups[0]!.buckets).toHaveLength(8);
    expect(sanitized.groups[0]!.buckets[0]!.id.length).toBeLessThanOrEqual(80);
    expect(sanitized.groups[0]!.buckets[0]!.id).not.toContain("\u0000");
    // 1970 epoch and non-ISO reset_at normalized to null
    expect(sanitized.groups[0]!.buckets[0]!.reset_at).toBeNull();
    expect(sanitized.groups[0]!.buckets[1]!.reset_at).toBeNull();
    expect(sanitized.groups[0]!.buckets[2]!.reset_at).toBe("2026-12-12T00:00:00.000Z");
    // active_group fell back to first valid group and derived authoritative summary
    expect(sanitized.active_group).toBe(sanitized.groups[0]!.name);
    expect(sanitized.weekly_remaining_pct).toBe(25);
    expect(sanitized.five_hour_remaining_pct).toBe(26);
  });
});

describe("#6022 Hub report_status ingest & REST/MCP projections", () => {
  test("report_status Zod schema preserves agy_quota and trustedConfigSnapshotForNode sanitizes/drops invalid payloads without rejecting heartbeat", () => {
    const schema = snapshotSchema();
    const okParsed = schema.parse({ agy_quota: { ...SAMPLE_QUOTA, leaked: "no" }, model: "gemini-4-neon-high" });
    const okTrusted = trustedConfigSnapshotForNode(okParsed, null, "node_agy_q1") as Record<string, unknown>;
    expect(okTrusted.agy_quota).toEqual(SAMPLE_QUOTA);
    expect(okTrusted.model).toBe("gemini-4-neon-high");

    const badParsed = schema.parse({ agy_quota: { status: "bogus", observed_at: "nope" }, model: "gemini-4-neon-high" });
    const badTrusted = trustedConfigSnapshotForNode(badParsed, null, "node_agy_q1") as Record<string, unknown>;
    expect(badTrusted.agy_quota).toBeUndefined();
    expect("agy_quota" in badTrusted).toBe(false);
    expect(badTrusted.model).toBe("gemini-4-neon-high");
  });

  test("/api/nodes, /api/status (list + single-node), get_all_status, and get_session_status project agy_quota with legacy null fallback", async () => {
    // 1. Antigravity node reports status with valid agy_quota (plus an extra untrusted key)
    const r1 = await callMcpTool(agyNodeToken, "report_status", {
      resume_id: "res_agy_q1",
      alias: "agy-quota-node",
      status: "idle",
      node_id: "node_agy_q1",
      agent: "agent-node:antigravity",
      model: "gemini-4-neon-high",
      config_snapshot: {
        model: "gemini-4-neon-high",
        agy_login_state: "logged_in",
        agy_quota: { ...SAMPLE_QUOTA, untrusted_extra: "strip" },
      },
    });
    expect(r1.ok).toBe(true);

    // 2. Legacy/non-agy node reports status without agy_quota (and even with malformed agy_quota it stays null)
    const r2 = await callMcpTool(legacyNodeToken, "report_status", {
      resume_id: "res_legacy_q2",
      alias: "legacy-oc-node",
      status: "idle",
      node_id: "node_legacy_q2",
      agent: "agent-node:opencode",
      model: "openai/gpt-5",
      config_snapshot: {
        model: "openai/gpt-5",
        agy_quota: { status: "invalid", observed_at: "bad" },
      },
    });
    expect(r2.ok).toBe(true);
    clearAllStatusCache();

    // 3. GET /api/nodes projection (next to agy_login_state)
    const nodesRes = await fetch(`${base}/api/nodes?network_id=${net}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(nodesRes.status).toBe(200);
    const nodesBody = (await nodesRes.json()) as any;
    const nodeByAlias = Object.fromEntries(nodesBody.nodes.map((n: any) => [n.alias, n]));
    expect(nodeByAlias["agy-quota-node"].agy_login_state).toBe("logged_in");
    expect(nodeByAlias["agy-quota-node"].agy_quota).toEqual(SAMPLE_QUOTA);
    expect(nodeByAlias["legacy-oc-node"].agy_quota).toBeNull();

    // 4. GET /api/status (full list & single-node ?alias= / ?node_id=)
    const statusRes = await fetch(`${base}/api/status?network_id=${net}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as any;
    const sessByAlias = Object.fromEntries(statusBody.sessions.map((s: any) => [s.alias, s]));
    expect(sessByAlias["agy-quota-node"].agy_quota).toEqual(SAMPLE_QUOTA);
    // /api/status omits optional snapshot-derived fields on non-agy/legacy rows to preserve GOLDEN_RESPONSE_KEYS.statusSession
    expect("agy_quota" in sessByAlias["legacy-oc-node"]).toBe(false);
    expect(sessByAlias["legacy-oc-node"].agy_quota ?? null).toBeNull();

    const singleByAlias = (await (await fetch(
      `${base}/api/status?network_id=${net}&alias=${encodeURIComponent("agy-quota-node")}`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    )).json()) as any;
    expect(singleByAlias.sessions).toHaveLength(1);
    expect(singleByAlias.sessions[0].agy_quota).toEqual(SAMPLE_QUOTA);

    const singleByNodeId = (await (await fetch(
      `${base}/api/status?network_id=${net}&node_id=node_agy_q1`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    )).json()) as any;
    expect(singleByNodeId.sessions).toHaveLength(1);
    expect(singleByNodeId.sessions[0].agy_quota).toEqual(SAMPLE_QUOTA);

    // Light projection keeps minimal shape without agy_quota payload
    const lightBody = (await (await fetch(
      `${base}/api/status?network_id=${net}&light=1`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    )).json()) as any;
    for (const row of lightBody.sessions) {
      expect("agy_quota" in row).toBe(false);
    }

    // 5. MCP get_all_status & get_session_status
    const allStatus = await callMcpTool(ownerToken, "get_all_status", { network_id: net });
    expect(allStatus.ok).toBe(true);
    const mcpByAlias = Object.fromEntries(allStatus.sessions.map((s: any) => [s.alias, s]));
    expect(mcpByAlias["agy-quota-node"].agy_quota).toEqual(SAMPLE_QUOTA);
    expect(mcpByAlias["legacy-oc-node"].agy_quota).toBeNull();

    const oneStatus = await callMcpTool(ownerToken, "get_session_status", { alias: "agy-quota-node" });
    expect(oneStatus.ok).toBe(true);
    expect(oneStatus.session.agy_quota).toEqual(SAMPLE_QUOTA);

    const oneLegacy = await callMcpTool(ownerToken, "get_session_status", { alias: "legacy-oc-node" });
    expect(oneLegacy.ok).toBe(true);
    expect(oneLegacy.session.agy_quota).toBeNull();
  });
});

describe("#6115 Hub-side agy_quota.account defense-in-depth masking", () => {
  test("force-masks accidental plaintext emails, preserves already-masked accounts idempotently, rejects control chars/oversized/tokens, and preserves legacy compatibility", () => {
    // 1. Plaintext emails of all local-part lengths are force-masked by Hub
    const plainCases: Array<[string, string]> = [
      ["a@gmail.com", "a***@gmail.com"],
      ["ab@gmail.com", "a***@gmail.com"],
      ["alice@gmail.com", "al***@gmail.com"],
      ["vansinghu@gmail.com", "van***hu@gmail.com"],
      ["alice01@gmail.com", "ali***01@gmail.com"],
      ["google-user-42", "goo***42"],
    ];
    for (const [plain, masked] of plainCases) {
      const sanitized = sanitizeAgyQuota({ ...SAMPLE_QUOTA, account: plain });
      expect(sanitized?.account).toBe(masked);
      expect(JSON.stringify(sanitized)).not.toContain(plain);
      // Already-masked input stays strictly idempotent
      const again = sanitizeAgyQuota({ ...SAMPLE_QUOTA, account: masked });
      expect(again?.account).toBe(masked);
      expect(maskAgyAccount(masked)).toBe(masked);
    }

    // 2. Control characters, oversized strings, token-like strings, and malformed masks are rejected to null
    const badAccounts: unknown[] = [
      "vansinghu@gmail.com\nX-Injected: 1",
      "van\u0007***hu@gmail.com",
      "alice\u0000@gmail.com",
      "x".repeat(65),
      `van***hu@${"a".repeat(60)}.com`,
      "ya29.secretGoogleTokenValue",
      "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
      "sk-proj-1234567890abcdef",
      "secretlong***@gmail.com",
      "***@gmail.com",
      "",
      "   ",
      12345,
    ];
    for (const bad of badAccounts) {
      const sanitized = sanitizeAgyQuota({ ...SAMPLE_QUOTA, account: bad });
      expect(sanitized?.status).toBe("ok");
      expect(sanitized?.account).toBeNull();
    }

    // 3. needs_login always clears account to null (even if plaintext email was passed)
    const needsLogin = sanitizeAgyQuota({
      status: "needs_login",
      observed_at: "2026-12-08T12:00:00Z",
      account: "vansinghu@gmail.com",
    });
    expect(needsLogin?.status).toBe("needs_login");
    expect(needsLogin?.account).toBeNull();
    expect(JSON.stringify(needsLogin)).not.toContain("vansinghu@gmail.com");

    // 4. Legacy node without `account` key omits `account` (backward compatible)
    const legacy = sanitizeAgyQuota(SAMPLE_QUOTA)!;
    expect("account" in legacy).toBe(false);
    expect(legacy.account ?? null).toBeNull();
  });

  test("report_status ingest and /api/nodes, /api/status, get_all_status, get_session_status never persist or expose plaintext email", async () => {
    const rawEmail = "vansinghu@gmail.com";
    const expectedMasked = "van***hu@gmail.com";

    const rep = await callMcpTool(agyNodeToken, "report_status", {
      resume_id: "res_agy_q1",
      alias: "agy-quota-node",
      status: "idle",
      node_id: "node_agy_q1",
      agent: "agent-node:antigravity",
      model: "gemini-4-neon-high",
      config_snapshot: {
        model: "gemini-4-neon-high",
        agy_login_state: "logged_in",
        agy_quota: { ...SAMPLE_QUOTA, account: rawEmail },
      },
    });
    expect(rep.ok).toBe(true);
    clearAllStatusCache();

    // Check REST /api/nodes
    const nodesBody = (await (await fetch(`${base}/api/nodes?network_id=${net}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })).json()) as any;
    const agyNode = nodesBody.nodes.find((n: any) => n.alias === "agy-quota-node");
    expect(agyNode.agy_quota.account).toBe(expectedMasked);
    expect(JSON.stringify(nodesBody)).not.toContain(rawEmail);

    // Check REST /api/status
    const statusBody = (await (await fetch(`${base}/api/status?network_id=${net}&alias=agy-quota-node`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })).json()) as any;
    expect(statusBody.sessions[0].agy_quota.account).toBe(expectedMasked);
    expect(JSON.stringify(statusBody)).not.toContain(rawEmail);

    // Check MCP get_all_status & get_session_status
    const allStatus = await callMcpTool(ownerToken, "get_all_status", { network_id: net });
    const allAgy = allStatus.sessions.find((s: any) => s.alias === "agy-quota-node");
    expect(allAgy.agy_quota.account).toBe(expectedMasked);
    expect(JSON.stringify(allStatus)).not.toContain(rawEmail);

    const oneStatus = await callMcpTool(ownerToken, "get_session_status", { alias: "agy-quota-node" });
    expect(oneStatus.session.agy_quota.account).toBe(expectedMasked);
    expect(JSON.stringify(oneStatus)).not.toContain(rawEmail);
  });
});
