import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SQLiteAdapter, sqliteToPostgres } from "./db-adapter.js";
import {
  TENANT_QUOTA_SCHEMA_DDL,
  TENANT_QUOTA_SQL,
  checkAndConsumeDailyTaskQuota,
  checkAndConsumeStorageQuota,
  checkNetworkCreationQuota,
  checkNetworkNotFrozen,
  checkNodeQuota,
  checkSseConnectionQuota,
  ensureTenantQuotaSchema,
  getNetworkCloudQuotaSummary,
  getTenantControl,
  getTierQuotaLimits,
  isTenantQuotasEnabled,
  resolveNetworkTier,
  setTenantControl,
} from "./tenant-quotas.js";

function makeAdapter(opts?: { withPlanTable?: boolean }) {
  const raw = new Database(":memory:");
  const adapter = new SQLiteAdapter(raw);
  adapter.exec(`
    CREATE TABLE networks (network_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL);
    CREATE TABLE nodes (node_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, lifecycle_state TEXT DEFAULT 'active');
  `);
  if (opts?.withPlanTable !== false) {
    adapter.exec(`
      CREATE TABLE plan_accounts (
        account_id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        network_id TEXT NOT NULL UNIQUE,
        tier_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
      );
    `);
  }
  ensureTenantQuotaSchema(adapter);
  return adapter;
}

describe("tenant-quotas dual-stack ledger, tiers, and freeze primitives", () => {
  test("default OFF gate leaves self-hosted OSS Hubs 100% unaffected", () => {
    const db = makeAdapter();
    const offEnv: NodeJS.ProcessEnv = {};
    expect(isTenantQuotasEnabled(offEnv)).toBe(false);
    expect(isTenantQuotasEnabled({ COMMHUB_CLOUD_MODE: "1" })).toBe(true);
    expect(isTenantQuotasEnabled({ COMMHUB_TENANT_QUOTAS_ENABLED: "1" })).toBe(true);

    setTenantControl(db, { networkId: "net_1", frozen: true, freezeReason: "abuse", updatedBy: "admin" });
    expect(checkNetworkNotFrozen(db, "net_1", offEnv)).toEqual({ ok: true });
    expect(checkNodeQuota(db, { networkId: "net_1", env: offEnv })).toMatchObject({ ok: true, enforced: false });
    expect(checkSseConnectionQuota(db, { networkId: "net_1", activeConnections: 999, env: offEnv })).toMatchObject({ ok: true, enforced: false });
    expect(checkAndConsumeDailyTaskQuota(db, { networkId: "net_1", increment: 9999, env: offEnv })).toMatchObject({ ok: true, enforced: false });
    expect(checkAndConsumeStorageQuota(db, { networkId: "net_1", bytes: 999_999_999_999, env: offEnv })).toMatchObject({ ok: true, enforced: false });
    expect(db.all("SELECT * FROM tenant_usage_daily")).toHaveLength(0);
  });

  test("resolves tier loosely from plan_accounts with graceful fallback and tier_override precedence", () => {
    // Missing plan_accounts table gracefully degrades to free
    const minimalDb = makeAdapter({ withPlanTable: false });
    expect(resolveNetworkTier(minimalDb, "net_missing_plan")).toBe("free");

    const db = makeAdapter({ withPlanTable: true });
    expect(resolveNetworkTier(db, "net_free")).toBe("free");

    db.run("INSERT INTO plan_accounts (account_id, owner_user_id, network_id, tier_id, status) VALUES ('acc_1', 'u1', 'net_pro', 'pro', 'active')");
    db.run("INSERT INTO plan_accounts (account_id, owner_user_id, network_id, tier_id, status) VALUES ('acc_2', 'u2', 'net_team', 'team', 'active')");
    db.run("INSERT INTO plan_accounts (account_id, owner_user_id, network_id, tier_id, status) VALUES ('acc_3', 'u3', 'net_susp', 'pro', 'suspended')");
    db.run("INSERT INTO plan_accounts (account_id, owner_user_id, network_id, tier_id, status) VALUES ('acc_4', 'u4', 'net_topup', 'topup', 'active')");

    expect(resolveNetworkTier(db, "net_pro")).toBe("pro");
    expect(resolveNetworkTier(db, "net_team")).toBe("team");
    expect(resolveNetworkTier(db, "net_susp")).toBe("free");
    expect(resolveNetworkTier(db, "net_topup")).toBe("free");

    // Admin tier_override takes precedence over plan_accounts
    setTenantControl(db, { networkId: "net_free", tierOverride: "pro", updatedBy: "admin_1" });
    expect(resolveNetworkTier(db, "net_free")).toBe("pro");
    setTenantControl(db, { networkId: "net_free", tierOverride: null, updatedBy: "admin_1" });
    expect(resolveNetworkTier(db, "net_free")).toBe("free");
  });

  test("enforces Free/Pro/Team quotas (networks, nodes, daily tasks with UTC rollover, cumulative storage, SSE) and env overrides", () => {
    const db = makeAdapter();
    const env: NodeJS.ProcessEnv = {
      COMMHUB_CLOUD_MODE: "1",
      COMMHUB_QUOTA_FREE_NODES: "2",
      COMMHUB_QUOTA_FREE_TASKS_DAILY: "3",
      COMMHUB_QUOTA_FREE_STORAGE_BYTES: "1000",
      COMMHUB_QUOTA_FREE_SSE: "2",
    };

    expect(getTierQuotaLimits("free", env)).toEqual({
      tier: "free", networks_limit: 1, nodes_limit: 2, tasks_daily_limit: 3, storage_limit_bytes: 1000, sse_limit: 2,
    });

    // Networks per user quota (Free = 1, Pro = 3)
    db.run("INSERT INTO networks (network_id, owner_id) VALUES ('net_a', 'u_a')");
    expect(checkNetworkCreationQuota(db, { userId: "u_a", env })).toEqual({
      ok: false, error: "quota_exceeded", quota_kind: "networks", limit: 1, used: 1, tier: "free", upgrade_hint: "anet_plan_pro",
    });

    // Nodes quota ignores deleted nodes
    db.run("INSERT INTO nodes (node_id, network_id, lifecycle_state) VALUES ('n1', 'net_a', 'active')");
    db.run("INSERT INTO nodes (node_id, network_id, lifecycle_state) VALUES ('n2', 'net_a', 'deleted')");
    expect(checkNodeQuota(db, { networkId: "net_a", env })).toEqual({ ok: true, tier: "free", limit: 2, used: 1, enforced: true });
    db.run("INSERT INTO nodes (node_id, network_id, lifecycle_state) VALUES ('n3', 'net_a', 'active')");
    expect(checkNodeQuota(db, { networkId: "net_a", env })).toEqual({
      ok: false, error: "quota_exceeded", quota_kind: "nodes", limit: 2, used: 2, tier: "free", upgrade_hint: "anet_plan_pro",
    });

    // SSE concurrency quota
    expect(checkSseConnectionQuota(db, { networkId: "net_a", activeConnections: 1, env })).toEqual({ ok: true, tier: "free", limit: 2, used: 1, enforced: true });
    expect(checkSseConnectionQuota(db, { networkId: "net_a", activeConnections: 2, env })).toEqual({
      ok: false, error: "quota_exceeded", quota_kind: "sse_connections", limit: 2, used: 2, tier: "free", upgrade_hint: "anet_plan_pro",
    });

    // Daily tasks atomic consumption + reject without writing on overflow + UTC day rollover
    const day1 = new Date("2026-12-28T10:00:00.000Z");
    const day2 = new Date("2026-12-29T00:00:01.000Z");
    expect(checkAndConsumeDailyTaskQuota(db, { networkId: "net_a", increment: 2, now: day1, env })).toEqual({ ok: true, tier: "free", limit: 3, used: 2, enforced: true });
    expect(checkAndConsumeDailyTaskQuota(db, { networkId: "net_a", increment: 2, now: day1, env })).toEqual({
      ok: false, error: "quota_exceeded", quota_kind: "tasks_daily", limit: 3, used: 2, tier: "free", upgrade_hint: "anet_plan_pro",
    });
    expect(checkAndConsumeDailyTaskQuota(db, { networkId: "net_a", increment: 1, now: day1, env })).toEqual({ ok: true, tier: "free", limit: 3, used: 3, enforced: true });
    expect(checkAndConsumeDailyTaskQuota(db, { networkId: "net_a", increment: 1, now: day2, env })).toEqual({ ok: true, tier: "free", limit: 3, used: 1, enforced: true });

    // Cumulative storage across multiple UTC days
    expect(checkAndConsumeStorageQuota(db, { networkId: "net_a", bytes: 600, now: day1, env })).toEqual({ ok: true, tier: "free", limit: 1000, used: 600, enforced: true });
    expect(checkAndConsumeStorageQuota(db, { networkId: "net_a", bytes: 500, now: day2, env })).toEqual({
      ok: false, error: "quota_exceeded", quota_kind: "storage_bytes", limit: 1000, used: 600, tier: "free", upgrade_hint: "anet_plan_pro",
    });
    expect(checkAndConsumeStorageQuota(db, { networkId: "net_a", bytes: 400, now: day2, env })).toEqual({ ok: true, tier: "free", limit: 1000, used: 1000, enforced: true });

    // Summary projection aligns with #6925 v1 contract cloud_quota
    expect(getNetworkCloudQuotaSummary(db, "net_a", { now: day2, env })).toEqual({
      tier: "free",
      frozen: false,
      freeze_reason: null,
      nodes_used: 2,
      nodes_limit: 2,
      storage_used_bytes: 1000,
      storage_limit_bytes: 1000,
      tasks_today: 1,
      tasks_daily_limit: 3,
      networks_limit: 1,
      sse_limit: 2,
    });

    // Upgrading plan_accounts to Pro immediately lifts all limits
    db.run("INSERT INTO plan_accounts (account_id, owner_user_id, network_id, tier_id, status) VALUES ('acc_a', 'u_a', 'net_a', 'pro', 'active')");
    expect(checkNetworkCreationQuota(db, { userId: "u_a", env })).toMatchObject({ ok: true, tier: "pro", limit: 3 });
    expect(checkNodeQuota(db, { networkId: "net_a", env })).toMatchObject({ ok: true, tier: "pro", limit: 15 });
    expect(checkAndConsumeStorageQuota(db, { networkId: "net_a", bytes: 5000, now: day2, env })).toMatchObject({ ok: true, tier: "pro", used: 6000 });
  });

  test("network freeze blocks all hot-path checks and unfreezing restores access", () => {
    const db = makeAdapter();
    const env: NodeJS.ProcessEnv = { COMMHUB_TENANT_QUOTAS_ENABLED: "1" };

    const ctrl = setTenantControl(db, {
      networkId: "net_f",
      frozen: true,
      freezeReason: "suspected spam\nflood",
      updatedBy: "admin_u1",
      nowIso: "2026-12-28T10:00:00.000Z",
    });
    expect(ctrl).toEqual({
      network_id: "net_f",
      frozen: true,
      freeze_reason: "suspected spam flood",
      tier_override: null,
      updated_by: "admin_u1",
      updated_at: "2026-12-28T10:00:00.000Z",
    });

    const expected = { ok: false, error: "network_frozen", reason: "suspected spam flood" } as const;
    expect(checkNodeQuota(db, { networkId: "net_f", env })).toEqual(expected);
    expect(checkSseConnectionQuota(db, { networkId: "net_f", activeConnections: 0, env })).toEqual(expected);
    expect(checkAndConsumeDailyTaskQuota(db, { networkId: "net_f", env })).toEqual(expected);
    expect(checkAndConsumeStorageQuota(db, { networkId: "net_f", bytes: 10, env })).toEqual(expected);

    setTenantControl(db, { networkId: "net_f", frozen: false, updatedBy: "admin_u1" });
    expect(getTenantControl(db, "net_f").frozen).toBe(false);
    expect(getTenantControl(db, "net_f").freeze_reason).toBeNull();
    expect(checkAndConsumeDailyTaskQuota(db, { networkId: "net_f", env })).toMatchObject({ ok: true, used: 1 });
  });

  test("schema DDL and every SQL query translate cleanly to PostgreSQL via sqliteToPostgres", () => {
    const pgDdl = sqliteToPostgres(TENANT_QUOTA_SCHEMA_DDL);
    expect(pgDdl).toContain("BIGINT");
    expect(pgDdl).not.toContain("julianday");
    expect(pgDdl).not.toContain("json_extract");
    expect(pgDdl).not.toContain("datetime(");

    for (const [name, sql] of Object.entries(TENANT_QUOTA_SQL)) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, name).toBeGreaterThan(0);
      expect(pg, name).not.toContain("julianday");
      expect(pg, name).not.toContain("json_extract");
      expect(pg, name).not.toContain("datetime(");
      expect(pg, name).not.toMatch(/\?\d+/);
    }
  });
});
