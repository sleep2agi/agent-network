// #6046 (parent #5338) — Hub-side opencode_usage whitelist sanitization,
// report_status ingest, and REST (/api/nodes, /api/status) + MCP (get_all_status,
// get_session_status) projections with legacy null fallback.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sanitizeOpencodeUsage, type OpencodeUsageSnapshot } from "./opencode-usage-sanitize.js";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-opencode-usage-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");

const SAMPLE_USAGE: OpencodeUsageSnapshot = {
  observed_at: "2026-12-09T10:00:00.000Z",
  context_tokens: 48200,
  context_limit: 200000,
  session_input: 120500,
  session_output: 18400,
  session_cache_read: 950000,
  cost_usd: 0.4215,
};

let server: ReturnType<typeof Bun.serve>;
let base = "";
let ownerToken = "";
let ownerUserId = "";
let ownerNet = "";
let ocNodeToken = "";
let ocNodeTokenId = "";
let legacyNodeToken = "";
let legacyNodeTokenId = "";

type ToolHandler = (args: any) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
type RegisteredTool = { handler: ToolHandler; schema: any };

async function registeredTools(opts: {
  userId: string;
  callerAlias: string;
  nodeToken: boolean;
  tokenId: string | null;
  networkId: string;
}): Promise<Record<string, RegisteredTool>> {
  const { registerTools } = await import("./tools.js");
  const mcp = new McpServer({ name: "opencode-usage-test", version: "0" }) as any;
  const tools: Record<string, RegisteredTool> = {};
  const original = mcp.tool.bind(mcp);
  mcp.tool = (name: string, description: string, schema: any, handler: ToolHandler) => {
    tools[name] = { handler, schema };
    return original(name, description, schema, handler);
  };
  registerTools(mcp, undefined, opts.networkId, opts.userId, opts.callerAlias, opts.nodeToken, opts.tokenId);
  return tools;
}

async function callTool(handler: ToolHandler, args: any) {
  const res = await handler(args);
  return JSON.parse(res.content[0].text);
}

async function httpGet(path: string, token: string) {
  const r = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: r.status, body: await r.json() as any };
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  const { register, createNetworkTokenForNode, resolveToken } = await import("./auth.js");
  const stamp = Date.now();
  const owner = register(`oc_usage_owner_${stamp}`, "Oc-Usage-Strong-1!");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  ownerNet = owner.network_id!;
  ownerUserId = db.get<{ user_id: string }>(
    "SELECT user_id FROM users WHERE username = ?1",
    `oc_usage_owner_${stamp}`,
  )!.user_id;

  const ocTok = createNetworkTokenForNode(ownerUserId, ownerNet, "oc-usage-node", "node_oc_usage_1");
  const legacyTok = createNetworkTokenForNode(ownerUserId, ownerNet, "legacy-usage-node", "node_legacy_usage_1");
  expect(ocTok.ok && legacyTok.ok).toBe(true);
  ocNodeToken = ocTok.token!;
  ocNodeTokenId = resolveToken(ocNodeToken)!.tokenId!;
  legacyNodeToken = legacyTok.token!;
  legacyNodeTokenId = resolveToken(legacyNodeToken)!.tokenId!;

  const mod: any = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  rmSync(PRIVATE_DB_DIR, { recursive: true, force: true });
});

describe("#6046 sanitizeOpencodeUsage whitelist validator", () => {
  test("accepts valid full and partial snapshots, normalizes offset timestamps, and strips untrusted keys", () => {
    const clean = sanitizeOpencodeUsage({
      observed_at: "2026-12-09T18:00:00+08:00",
      context_tokens: 48200.4,
      context_limit: 200000,
      session_input: 120500,
      session_output: 18400,
      session_cache_read: 950000,
      cost_usd: 0.4215000001,
      prompt: "SECRET USER PROMPT MUST BE STRIPPED",
      api_key: "sk-must-never-leak",
      content: "message body",
    });
    expect(clean).toEqual(SAMPLE_USAGE);
    expect(Object.keys(clean!).sort()).toEqual([
      "context_limit",
      "context_tokens",
      "cost_usd",
      "observed_at",
      "session_cache_read",
      "session_input",
      "session_output",
    ]);

    // Partial snapshot: unavailable fields explicitly stay null, 0 is preserved as a valid count
    const partial = sanitizeOpencodeUsage({
      observed_at: "2026-12-09T10:00:00Z",
      context_tokens: 0,
      context_limit: null,
      session_input: 0,
      cost_usd: null,
    });
    expect(partial).toEqual({
      observed_at: "2026-12-09T10:00:00.000Z",
      context_tokens: 0,
      context_limit: null,
      session_input: 0,
      session_output: null,
      session_cache_read: null,
      cost_usd: null,
    });
  });

  test("rejects malformed shapes, invalid observed_at, non-numeric/negative metrics, and empty metric payloads", () => {
    expect(sanitizeOpencodeUsage(null)).toBeNull();
    expect(sanitizeOpencodeUsage("bad")).toBeNull();
    expect(sanitizeOpencodeUsage([])).toBeNull();
    expect(sanitizeOpencodeUsage({ context_tokens: 100 })).toBeNull();
    expect(sanitizeOpencodeUsage({ observed_at: "not-a-date", context_tokens: 100 })).toBeNull();
    expect(sanitizeOpencodeUsage({ observed_at: "2026-12-09 10:00:00", context_tokens: 100 })).toBeNull();
    expect(sanitizeOpencodeUsage({ observed_at: "2026-12-09T10:00:00Z" })).toBeNull();
    expect(sanitizeOpencodeUsage({ observed_at: "2026-12-09T10:00:00Z", prompt: "only-prose" })).toBeNull();
    expect(sanitizeOpencodeUsage({
      observed_at: "2026-12-09T10:00:00Z",
      context_tokens: -1,
      context_limit: 0,
      session_input: Number.NaN,
      session_output: Number.POSITIVE_INFINITY,
      session_cache_read: "999",
      cost_usd: -0.5,
    })).toBeNull();
  });
});

describe("#6046 Hub report_status ingest & REST/MCP projections", () => {
  test("report_status Zod schema preserves opencode_usage and trustedConfigSnapshotForNode sanitizes/drops invalid payloads without rejecting heartbeat", async () => {
    const { trustedConfigSnapshotForNode } = await import("./tools.js");
    const tools = await registeredTools({
      userId: ownerUserId,
      callerAlias: "oc-usage-node",
      nodeToken: true,
      tokenId: ocNodeTokenId,
      networkId: ownerNet,
    });
    const schema = tools.report_status.schema.config_snapshot;
    const okParsed = schema.parse({
      opencode_usage: { ...SAMPLE_USAGE, prompt: "strip-me", token: "ntok_secret" },
      model: "openai/gpt-5",
    });
    const okTrusted = trustedConfigSnapshotForNode(okParsed, "node_oc_usage_1", ocNodeTokenId) as Record<string, unknown>;
    expect(okTrusted.opencode_usage).toEqual(SAMPLE_USAGE);
    expect(JSON.stringify(okTrusted)).not.toContain("strip-me");
    expect(JSON.stringify(okTrusted)).not.toContain("ntok_secret");

    const badParsed = schema.parse({
      opencode_usage: { observed_at: "bogus", context_tokens: -10, prompt: "bad" },
      model: "openai/gpt-5",
    });
    const badTrusted = trustedConfigSnapshotForNode(badParsed, "node_oc_usage_1", ocNodeTokenId) as Record<string, unknown>;
    expect("opencode_usage" in badTrusted).toBe(false);
  });

  test("/api/nodes, /api/status (list + single-node + light), get_all_status, and get_session_status project opencode_usage with legacy null fallback", async () => {
    const ocTools = await registeredTools({
      userId: ownerUserId,
      callerAlias: "oc-usage-node",
      nodeToken: true,
      tokenId: ocNodeTokenId,
      networkId: ownerNet,
    });
    const r1 = await callTool(ocTools.report_status.handler, {
      resume_id: "res_oc_usage_1",
      alias: "oc-usage-node",
      node_id: "node_oc_usage_1",
      status: "idle",
      agent: "opencode",
      version: "2.5.0",
      config_snapshot: {
        model: "openai/gpt-5",
        opencode_usage: { ...SAMPLE_USAGE, prompt: "do-not-store", secret: "nope" },
      },
    });
    expect(r1.ok).toBe(true);

    const legacyTools = await registeredTools({
      userId: ownerUserId,
      callerAlias: "legacy-usage-node",
      nodeToken: true,
      tokenId: legacyNodeTokenId,
      networkId: ownerNet,
    });
    const r2 = await callTool(legacyTools.report_status.handler, {
      resume_id: "res_legacy_usage_1",
      alias: "legacy-usage-node",
      node_id: "node_legacy_usage_1",
      status: "idle",
      agent: "claude",
      version: "2.5.0-preview.179",
      config_snapshot: {
        model: "claude-sonnet-4",
        opencode_usage: { observed_at: "invalid", context_tokens: -5 },
      },
    });
    expect(r2.ok).toBe(true);

    // 1. REST /api/nodes
    const nodesRes = await httpGet(`/api/nodes?network_id=${ownerNet}`, ownerToken);
    expect(nodesRes.status).toBe(200);
    const nodeByAlias = Object.fromEntries((nodesRes.body.nodes as any[]).map((n) => [n.alias, n]));
    expect(nodeByAlias["oc-usage-node"].opencode_usage).toEqual(SAMPLE_USAGE);
    expect(nodeByAlias["legacy-usage-node"].opencode_usage).toBeNull();
    expect(JSON.stringify(nodesRes.body)).not.toContain("do-not-store");

    // 2. REST /api/status (full list + single-node + light)
    const statusRes = await httpGet(`/api/status?network_id=${ownerNet}`, ownerToken);
    expect(statusRes.status).toBe(200);
    const sessByAlias = Object.fromEntries((statusRes.body.sessions as any[]).map((s) => [s.alias, s]));
    expect(sessByAlias["oc-usage-node"].opencode_usage).toEqual(SAMPLE_USAGE);
    // Legacy rows omit opencode_usage to preserve GOLDEN_RESPONSE_KEYS.statusSession
    expect("opencode_usage" in sessByAlias["legacy-usage-node"]).toBe(false);

    const singleByNodeId = await httpGet(`/api/status?network_id=${ownerNet}&node_id=node_oc_usage_1`, ownerToken);
    expect(singleByNodeId.status).toBe(200);
    expect(singleByNodeId.body.sessions[0].opencode_usage).toEqual(SAMPLE_USAGE);

    const lightRes = await httpGet(`/api/status?network_id=${ownerNet}&light=1`, ownerToken);
    expect(lightRes.status).toBe(200);
    for (const row of lightRes.body.sessions as any[]) {
      expect("opencode_usage" in row).toBe(false);
    }

    // 3. MCP get_all_status & get_session_status
    const ownerTools = await registeredTools({
      userId: ownerUserId,
      callerAlias: "owner",
      nodeToken: false,
      tokenId: null,
      networkId: ownerNet,
    });
    const allStatus = await callTool(ownerTools.get_all_status.handler, { network_id: ownerNet });
    const mcpByAlias = Object.fromEntries((allStatus.sessions as any[]).map((s) => [s.alias, s]));
    expect(mcpByAlias["oc-usage-node"].opencode_usage).toEqual(SAMPLE_USAGE);
    expect(mcpByAlias["legacy-usage-node"].opencode_usage).toBeNull();

    const oneOc = await callTool(ownerTools.get_session_status.handler, { alias: "oc-usage-node" });
    expect(oneOc.session.opencode_usage).toEqual(SAMPLE_USAGE);
    const oneLegacy = await callTool(ownerTools.get_session_status.handler, { alias: "legacy-usage-node" });
    expect(oneLegacy.session.opencode_usage).toBeNull();
    expect(oneLegacy.session.context_usage).toBeNull();
  });

  test("runtime-agnostic context_usage (e.g. Codex/Claude without opencode_usage) is sanitized and projected on REST & MCP with back-compat opencode_usage mirror", async () => {
    const { createNetworkTokenForNode, resolveToken } = await import("./auth.js");
    const codexTok = createNetworkTokenForNode(ownerUserId, ownerNet, "codex-ctx-node", "node_codex_ctx_1");
    expect(codexTok.ok).toBe(true);
    const codexTokenId = resolveToken(codexTok.token!)!.tokenId!;

    const codexUsage: OpencodeUsageSnapshot = {
      observed_at: "2026-12-12T10:30:00.000Z",
      context_tokens: 174254,
      context_limit: 258400,
      session_input: 932324,
      session_output: 33776,
      session_cache_read: 11164544,
      cost_usd: null,
    };
    const codexTools = await registeredTools({
      userId: ownerUserId,
      callerAlias: "codex-ctx-node",
      nodeToken: true,
      tokenId: codexTokenId,
      networkId: ownerNet,
    });
    const r = await callTool(codexTools.report_status.handler, {
      resume_id: "res_codex_ctx_1",
      alias: "codex-ctx-node",
      node_id: "node_codex_ctx_1",
      status: "idle",
      agent: "codex",
      version: "2.5.4",
      config_snapshot: {
        model: "gpt-6.3-astra",
        context_usage: { ...codexUsage, prompt: "must-strip", token: "ntok_secret" },
      },
    });
    expect(r.ok).toBe(true);

    const nodesRes = await httpGet(`/api/nodes?network_id=${ownerNet}`, ownerToken);
    expect(nodesRes.status).toBe(200);
    const nodeByAlias = Object.fromEntries((nodesRes.body.nodes as any[]).map((n) => [n.alias, n]));
    expect(nodeByAlias["codex-ctx-node"].context_usage).toEqual(codexUsage);
    expect(nodeByAlias["codex-ctx-node"].opencode_usage).toEqual(codexUsage);
    expect(nodeByAlias["legacy-usage-node"].context_usage).toBeNull();
    expect(JSON.stringify(nodesRes.body)).not.toContain("must-strip");

    const statusRes = await httpGet(`/api/status?network_id=${ownerNet}`, ownerToken);
    expect(statusRes.status).toBe(200);
    const sessByAlias = Object.fromEntries((statusRes.body.sessions as any[]).map((s) => [s.alias, s]));
    expect(sessByAlias["codex-ctx-node"].context_usage).toEqual(codexUsage);
    expect(sessByAlias["codex-ctx-node"].opencode_usage).toEqual(codexUsage);
    expect("context_usage" in sessByAlias["legacy-usage-node"]).toBe(false);

    const lightRes = await httpGet(`/api/status?network_id=${ownerNet}&light=1`, ownerToken);
    expect(lightRes.status).toBe(200);
    for (const row of lightRes.body.sessions as any[]) {
      expect("context_usage" in row).toBe(false);
    }

    const ownerTools = await registeredTools({
      userId: ownerUserId,
      callerAlias: "owner",
      nodeToken: false,
      tokenId: null,
      networkId: ownerNet,
    });
    const allStatus = await callTool(ownerTools.get_all_status.handler, { network_id: ownerNet });
    const mcpByAlias = Object.fromEntries((allStatus.sessions as any[]).map((s) => [s.alias, s]));
    expect(mcpByAlias["codex-ctx-node"].context_usage).toEqual(codexUsage);
    expect(mcpByAlias["codex-ctx-node"].opencode_usage).toEqual(codexUsage);

    const oneCodex = await callTool(ownerTools.get_session_status.handler, { alias: "codex-ctx-node" });
    expect(oneCodex.session.context_usage).toEqual(codexUsage);
    expect(oneCodex.session.opencode_usage).toEqual(codexUsage);
  });
});
