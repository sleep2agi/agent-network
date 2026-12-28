// #6954 (parent #6931) — End-to-end HTTP integration tests for dedicated per-network
// subdomains (*.hub.anet.sh): lazy backfill, 57 reserved slugs, Host-level tenant isolation,
// cross-tenant 403 network_host_mismatch, PATCH /api/networks/:id/subdomain, CORS, & PG compat.
import "./require-explicit-test-db";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { db } from "./db.js";
import { sqliteToPostgres } from "./db-adapter.js";
import { setTenantControl } from "./tenant-quotas.js";
import {
  NETWORK_SUBDOMAINS_SCHEMA_DDL,
  NETWORK_SUBDOMAINS_SQL,
  RESERVED_TENANT_SLUGS,
  extractTenantSlugFromHost,
  isSameTenantSubdomainOrigin,
  validateTenantSlug,
} from "./tenant-subdomains.js";

const STRONG_PW = "SubdomainPassw0rd!9";
let hub: ReturnType<typeof Bun.serve> | null = null;
let BASE = "";

const ENV_KEYS = [
  "COMMHUB_TENANT_SUBDOMAIN_BASE",
  "COMMHUB_CLOUD_MODE",
  "COMMHUB_TENANT_QUOTAS_ENABLED",
  "COMMHUB_QUOTA_FREE_NETWORKS",
];

function resetState(): void {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const tbl of [
    "network_subdomains",
    "tenant_controls",
    "tenant_usage_daily",
    "inbox",
    "tasks",
    "sessions",
    "nodes",
    "api_tokens",
    "network_members",
    "networks",
    "users",
  ]) {
    try { db.run(`DELETE FROM ${tbl}`); } catch {}
  }
}

async function reqJson(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; host?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.host) headers.Host = opts.host;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

async function registerUser(username: string): Promise<{ userId: string; token: string; networkId: string }> {
  const r = await reqJson("POST", "/api/auth/register", { body: { username, password: STRONG_PW } });
  expect(r.status).toBe(200);
  expect(r.json?.ok).toBe(true);
  return { userId: r.json.user.user_id, token: r.json.token, networkId: r.json.network_id };
}

function seedOnlineAgent(networkId: string, nodeId: string, alias: string, ownerUserId: string) {
  db.run(
    "INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, lifecycle_state, updated_at) VALUES (?1, ?2, ?2, ?3, ?4, 'active', datetime('now'))",
    [nodeId, alias, networkId, ownerUserId],
  );
  db.run(
    "INSERT INTO sessions (session_id, node_id, alias, status, network_id, updated_at) VALUES (?1, ?2, ?3, 'idle', ?4, datetime('now'))",
    [`sess_${nodeId}`, nodeId, alias, networkId],
  );
}

beforeAll(async () => {
  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub!.port}`;
});

afterEach(() => { resetState(); });

afterAll(() => {
  resetState();
  hub?.stop(true);
});

describe("#6954 Dedicated per-network subdomains — default OFF & validation", () => {
  test("default OFF (COMMHUB_TENANT_SUBDOMAIN_BASE unset) leaves OSS Hub 100% unchanged", async () => {
    const alice = await registerUser("oss_sub_alice");
    const me = await reqJson("GET", "/api/auth/me", { token: alice.token });
    expect(me.status).toBe(200);
    expect(me.json.default_hub_url).toBeUndefined();
    expect(me.json.networks[0].slug).toBeUndefined();
    expect(me.json.networks[0].hub_url).toBeUndefined();

    const nets = await reqJson("GET", "/api/networks", { token: alice.token });
    expect(nets.status).toBe(200);
    expect(nets.json.networks[0].slug).toBeUndefined();

    const patch = await reqJson("PATCH", `/api/networks/${alice.networkId}/subdomain`, {
      token: alice.token,
      body: { slug: "my-custom" },
    });
    expect(patch.status).toBe(404);
    expect(patch.json.error).toBe("subdomains_disabled");
  });

  test("enforces exact 57 reserved slugs, 4-30 DNS label format, and PostgreSQL SQL compat", () => {
    expect(RESERVED_TENANT_SLUGS.size).toBe(57);
    for (const reserved of RESERVED_TENANT_SLUGS) {
      const r = validateTenantSlug(reserved);
      expect(r.ok, `reserved slug should fail: ${reserved}`).toBe(false);
    }
    for (const bad of ["abc", "a".repeat(31), "-abcd", "abcd-", "ab--cd", "ab_cd", "ab.cd", "123"]) {
      expect(validateTenantSlug(bad).ok, `invalid format should fail: ${bad}`).toBe(false);
    }
    expect(validateTenantSlug("  Team-Alpha-01 ")).toEqual({ ok: true, slug: "team-alpha-01" });
    expect(extractTenantSlugFromHost("My-Hub.HUB.ANET.SH:443", "hub.anet.sh")).toBe("my-hub");
    expect(extractTenantSlugFromHost("hub.anet.sh", "hub.anet.sh")).toBeNull();
    expect(extractTenantSlugFromHost("cloud.anet.sh", "hub.anet.sh")).toBeNull();

    // PG dialect check
    const pgDdl = sqliteToPostgres(NETWORK_SUBDOMAINS_SCHEMA_DDL);
    expect(pgDdl).toContain("CREATE TABLE IF NOT EXISTS network_subdomains");
    expect(pgDdl).not.toContain("julianday");
    expect(pgDdl).not.toContain("json_extract");
    for (const [k, sql] of Object.entries(NETWORK_SUBDOMAINS_SQL)) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, k).toBeGreaterThan(0);
      expect(pg, k).not.toMatch(/\?\d+/);
      expect(pg, k).not.toContain("julianday");
      expect(pg, k).not.toContain("json_extract");
    }
  });
});

describe("#6954 Dedicated per-network subdomains — backfill, Host isolation, CORS & PATCH rename", () => {
  test("lazy backfill for legacy networks + auto-assign on POST /api/networks + Host isolation & cross-tenant 403", async () => {
    // Register Alice & Bob BEFORE enabling subdomains (simulates existing legacy networks)
    const alice = await registerUser("sub_alice");
    const bob = await registerUser("sub_bob");
    seedOnlineAgent(alice.networkId, "node_sub_a", "agent_a", alice.userId);
    seedOnlineAgent(bob.networkId, "node_sub_b", "agent_b", bob.userId);

    // Enable subdomain base (with trailing newline/whitespace to prove trim)
    process.env.COMMHUB_TENANT_SUBDOMAIN_BASE = "  HUB.ANET.SH \n";

    // 1. Legacy network gets unique slug & hub_url lazily on /api/auth/me and stays idempotent on /api/networks
    const meA = await reqJson("GET", "/api/auth/me", { token: alice.token });
    expect(meA.status).toBe(200);
    const aliceSlug = meA.json.networks[0].slug as string;
    const aliceUrl = meA.json.networks[0].hub_url as string;
    expect(validateTenantSlug(aliceSlug).ok).toBe(true);
    expect(aliceUrl).toBe(`https://${aliceSlug}.hub.anet.sh`);
    expect(meA.json.default_hub_url).toBe(aliceUrl);

    const netsA = await reqJson("GET", "/api/networks", { token: alice.token });
    expect(netsA.status).toBe(200);
    expect(netsA.json.networks[0].slug).toBe(aliceSlug);
    expect(netsA.json.networks[0].hub_url).toBe(aliceUrl);

    // 2. Newly created network immediately gets distinct slug & hub_url
    const created = await reqJson("POST", "/api/networks", { token: bob.token, body: { name: "Bob Lab" } });
    expect(created.status).toBe(200);
    expect(validateTenantSlug(created.json.slug).ok).toBe(true);
    expect(created.json.hub_url).toBe(`https://${created.json.slug}.hub.anet.sh`);
    expect(created.json.slug).not.toBe(aliceSlug);

    const aliceHost = `${aliceSlug}.hub.anet.sh`;
    const bobMe = await reqJson("GET", "/api/auth/me", { token: bob.token });
    const bobSlug = bobMe.json.networks.find((n: any) => n.network_id === bob.networkId).slug as string;
    const bobHost = `${bobSlug}.hub.anet.sh`;

    // 3. Unknown subdomain returns 404 hub_not_found
    const unknown = await reqJson("GET", "/health", { host: "does-not-exist-99.hub.anet.sh" });
    expect(unknown.status).toBe(404);
    expect(unknown.json).toEqual({ ok: false, error: "hub_not_found" });

    // 4. Valid tenant Host allows public /health, /api/hub/capabilities (with tenant_slug), /api/auth/providers
    expect((await reqJson("GET", "/health", { host: aliceHost })).status).toBe(200);
    const caps = await reqJson("GET", "/api/hub/capabilities", { host: aliceHost });
    expect(caps.status).toBe(200);
    expect(caps.json.tenant_slug).toBe(aliceSlug);
    expect((await reqJson("GET", "/api/auth/providers", { host: aliceHost })).status).toBe(200);

    // 5. Same-origin CORS allowed for https://<slug>.hub.anet.sh, cross-tenant subdomain blocked
    expect(isSameTenantSubdomainOrigin(`https://${aliceHost}`, aliceHost)).toBe(true);
    expect(isSameTenantSubdomainOrigin(`https://${bobHost}`, aliceHost)).toBe(false);
    const optSame = await reqJson("OPTIONS", "/api/status", {
      host: aliceHost,
      headers: { Origin: `https://${aliceHost}` },
    });
    expect(optSame.status).toBe(204);
    expect(optSame.headers.get("access-control-allow-origin")).toBe(`https://${aliceHost}`);
    const optCross = await reqJson("OPTIONS", "/api/status", {
      host: aliceHost,
      headers: { Origin: `https://${bobHost}` },
    });
    expect(optCross.headers.get("access-control-allow-origin")).toBe("");

    // 6. Host auto-binds default network_id for Alice's reads & writes (without passing network_id)
    const statusA = await reqJson("GET", "/api/status", { token: alice.token, host: aliceHost });
    expect(statusA.status).toBe(200);
    const dispatchA = await reqJson("POST", "/api/task", {
      token: alice.token,
      host: aliceHost,
      body: { alias: "agent_a", task: "hello via dedicated host" },
    });
    expect(dispatchA.status).toBe(200);

    // 7. Cross-tenant isolation: Bob's utok_ on Alice's Host -> 403 network_host_mismatch
    const crossUserStatus = await reqJson("GET", "/api/status", { token: bob.token, host: aliceHost });
    expect(crossUserStatus.status).toBe(403);
    expect(crossUserStatus.json).toEqual({ ok: false, error: "network_host_mismatch" });

    // Bob's ntok_ on Alice's Host -> 403 network_host_mismatch
    const bobNodeTok = await reqJson("POST", "/api/auth/node-token", {
      token: bob.token,
      body: { network_id: bob.networkId, node_name: "agent_b", node_id: "node_sub_b" },
    });
    expect(bobNodeTok.status).toBe(200);
    const crossNodeRes = await reqJson("GET", "/api/status", { token: bobNodeTok.json.token, host: aliceHost });
    expect(crossNodeRes.status).toBe(403);
    expect(crossNodeRes.json).toEqual({ ok: false, error: "network_host_mismatch" });

    // Explicit mismatched network_id in query, header, path, or JSON body -> 403 network_host_mismatch
    expect((await reqJson("GET", `/api/status?network_id=${bob.networkId}`, { token: alice.token, host: aliceHost })).status).toBe(403);
    expect((await reqJson("GET", "/api/status", { token: alice.token, host: aliceHost, headers: { "X-ANet-Network-Id": bob.networkId } })).status).toBe(403);
    expect((await reqJson("GET", `/api/networks/${bob.networkId}`, { token: alice.token, host: aliceHost })).status).toBe(403);
    const crossBody = await reqJson("POST", "/api/task", {
      token: alice.token,
      host: aliceHost,
      body: { alias: "agent_a", task: "cross net", network_id: bob.networkId },
    });
    expect(crossBody.status).toBe(403);
    expect(crossBody.json).toEqual({ ok: false, error: "network_host_mismatch" });

    // MCP cross-network network_id argument on Alice's Host -> 403 network_host_mismatch
    const crossMcp = await reqJson("POST", "/mcp", {
      token: alice.token,
      host: aliceHost,
      headers: { Accept: "application/json, text/event-stream" },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_all_status", arguments: { network_id: bob.networkId } },
      },
    });
    expect(crossMcp.status).toBe(403);
    expect(crossMcp.json).toEqual({ ok: false, error: "network_host_mismatch" });
  });

  test("PATCH /api/networks/:id/subdomain enforces owner, free->pro_required, freeze, 57 reserved, 409 conflict, and old->404 / new->200", async () => {
    const admin = await registerUser("patch_admin");
    const alice = await registerUser("patch_alice");
    const bob = await registerUser("patch_bob");

    process.env.COMMHUB_TENANT_SUBDOMAIN_BASE = "hub.anet.sh";
    process.env.COMMHUB_TENANT_QUOTAS_ENABLED = "1";

    // Seed initial slugs
    const oldSlug = (await reqJson("GET", "/api/auth/me", { token: alice.token })).json.networks[0].slug as string;
    const bobSlug = (await reqJson("GET", "/api/auth/me", { token: bob.token })).json.networks[0].slug as string;

    // 1. Non-owner -> 403 owner_required
    const nonOwner = await reqJson("PATCH", `/api/networks/${alice.networkId}/subdomain`, {
      token: bob.token,
      body: { slug: "bob-hijack" },
    });
    expect(nonOwner.status).toBe(403);
    expect(nonOwner.json.error).toBe("owner_required");

    // 2. Free tier with quotas enabled -> 403 pro_required
    const freeDeny = await reqJson("PATCH", `/api/networks/${alice.networkId}/subdomain`, {
      token: alice.token,
      body: { slug: "alice-pro" },
    });
    expect(freeDeny.status).toBe(403);
    expect(freeDeny.json).toEqual({ ok: false, error: "pro_required" });

    // 3. Upgrade Alice to Pro via admin tier-override
    setTenantControl(db, { networkId: alice.networkId, tierOverride: "pro", updatedBy: admin.userId });

    // 4. Frozen network -> 403 network_frozen (no freeze_reason leak)
    setTenantControl(db, { networkId: alice.networkId, frozen: true, freezeReason: "SUBDOMAIN_SECRET_FREEZE", updatedBy: admin.userId });
    const frzRes = await reqJson("PATCH", `/api/networks/${alice.networkId}/subdomain`, {
      token: alice.token,
      body: { slug: "alice-pro" },
    });
    expect(frzRes.status).toBe(403);
    expect(frzRes.json).toEqual({ ok: false, error: "network_frozen" });
    expect(frzRes.text).not.toContain("SUBDOMAIN_SECRET_FREEZE");
    setTenantControl(db, { networkId: alice.networkId, frozen: false, updatedBy: admin.userId });

    // 5. Reserved slug & invalid format -> 400 invalid_slug
    for (const bad of ["admin", "cloud", "platform", "ab", "bad--slug", "UPPER_BAD"]) {
      const r = await reqJson("PATCH", `/api/networks/${alice.networkId}/subdomain`, {
        token: alice.token,
        body: { slug: bad },
      });
      expect(r.status, bad).toBe(400);
      expect(r.json.error, bad).toBe("invalid_slug");
    }

    // 6. Conflict with another network's slug -> 409 slug_taken
    const conflict = await reqJson("PATCH", `/api/networks/${alice.networkId}/subdomain`, {
      token: alice.token,
      body: { slug: bobSlug },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json).toEqual({ ok: false, error: "slug_taken" });

    // 7. Pro custom rename succeeds -> old slug returns 404 hub_not_found, new slug returns 200
    const renamed = await reqJson("PATCH", `/api/networks/${alice.networkId}/subdomain`, {
      token: alice.token,
      body: { slug: "Alice-HQ" },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toEqual({
      ok: true,
      network_id: alice.networkId,
      slug: "alice-hq",
      customized: true,
      hub_url: "https://alice-hq.hub.anet.sh",
    });

    const oldHostRes = await reqJson("GET", "/health", { host: `${oldSlug}.hub.anet.sh` });
    expect(oldHostRes.status).toBe(404);
    expect(oldHostRes.json).toEqual({ ok: false, error: "hub_not_found" });

    const newHostCaps = await reqJson("GET", "/api/hub/capabilities", { host: "alice-hq.hub.anet.sh" });
    expect(newHostCaps.status).toBe(200);
    expect(newHostCaps.json.tenant_slug).toBe("alice-hq");
  });
});
