// #6352 (parent #6351 PR 1) — Unit + DB + dual-engine PG-SQL translation tests
// for Hub subscription account registry & unified quota overview.
//
// Run (SQLite): cd server && bun run test --file=server/src/hub-subscription-accounts.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/hub-subscription-accounts.test.ts

import { beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import "./require-explicit-test-db.js";
import { db, ensureHubSubscriptionAccountSchema, HUB_SUBSCRIPTION_ACCOUNTS_SCHEMA_SQL } from "./db.js";
import { splitSqlStatements, sqliteToPostgres } from "./db-adapter.js";
import {
  backfillSubscriptionAccountsFromNodes,
  deleteHubSubscriptionAccount,
  extractSubscriptionReportsFromSnapshot,
  listHubSubscriptionAccounts,
  recordNodeSubscriptionSnapshots,
  resetSubscriptionBackfillStateForTests,
} from "./hub-subscription-accounts.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const NET_A = `net_sub_unit_a_${stamp}`;
const NET_B = `net_sub_unit_b_${stamp}`;

function sqliteUtc(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

function seedNodeAndSession(opts: {
  nodeId: string;
  alias: string;
  networkId: string;
  status?: string;
  lastSeenMs?: number;
  lifecycleState?: string;
  snapshot?: Record<string, unknown> | null;
}) {
  const seen = sqliteUtc(opts.lastSeenMs ?? Date.now() - 10_000);
  db.run(
    `INSERT INTO nodes (
       node_id, node_name, alias, runtime, network_id, lifecycle_state,
       config_snapshot, created_at, updated_at
     ) VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
    [
      opts.nodeId,
      opts.alias,
      "codex-app-server",
      opts.networkId,
      opts.lifecycleState ?? "active",
      opts.snapshot ? JSON.stringify(opts.snapshot) : null,
      seen,
    ],
  );
  if (opts.status !== undefined) {
    db.run(
      `INSERT INTO sessions (
         resume_id, alias, agent, status, node_id, network_id, updated_at, last_seen_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
      [`res_${opts.nodeId}`, opts.alias, "codex-app-server", opts.status, opts.nodeId, opts.networkId, seen],
    );
  }
}

beforeEach(() => {
  db.run("DELETE FROM hub_subscription_account_deletions WHERE network_id IN (?1, ?2)", [NET_A, NET_B]);
  db.run("DELETE FROM hub_subscription_account_nodes WHERE network_id IN (?1, ?2)", [NET_A, NET_B]);
  db.run("DELETE FROM hub_subscription_accounts WHERE network_id IN (?1, ?2)", [NET_A, NET_B]);
  db.run("DELETE FROM sessions WHERE network_id IN (?1, ?2)", [NET_A, NET_B]);
  db.run("DELETE FROM nodes WHERE network_id IN (?1, ?2)", [NET_A, NET_B]);
  resetSubscriptionBackfillStateForTests();
});

describe("#6352 dual-engine DDL & PG translation", () => {
  test("schema SQL translates cleanly via sqliteToPostgres and is idempotent", () => {
    const stmts = splitSqlStatements(HUB_SUBSCRIPTION_ACCOUNTS_SCHEMA_SQL);
    expect(stmts.length).toBe(6);
    for (const stmt of stmts) {
      const pg = sqliteToPostgres(stmt);
      expect(pg.length).toBeGreaterThan(20);
      expect(pg).not.toMatch(/\bINSERT OR REPLACE\b/i);
      expect(pg).not.toMatch(/\bjson_extract\b/i);
    }
    const joinedPg = stmts.map((s) => sqliteToPostgres(s)).join("\n");
    expect(joinedPg).toContain("CREATE TABLE IF NOT EXISTS hub_subscription_accounts");
    expect(joinedPg).toContain("UNIQUE(network_id, provider, account_key)");
    expect(joinedPg).toContain("CREATE TABLE IF NOT EXISTS hub_subscription_account_nodes");
    expect(joinedPg).toContain("PRIMARY KEY (account_id, node_id)");
    expect(joinedPg).toContain("CREATE TABLE IF NOT EXISTS hub_subscription_account_deletions");
    expect(joinedPg).toContain("PRIMARY KEY (network_id, provider, account_key)");
    // Idempotent re-run must not throw
    expect(() => ensureHubSubscriptionAccountSchema(db)).not.toThrow();
  });
});

describe("#6352 privacy masking & secret red line", () => {
  test("force-masks plaintext emails and drops tokens/JWTs/cookies across all 3 providers", () => {
    const reports = extractSubscriptionReportsFromSnapshot({
      codex_login_state: "logged_in",
      codex_account: "alice.developer@openai.com",
      codex_quota: {
        status: "ok",
        observed_at: "2026-12-16T01:00:00.000Z",
        source: "app_server_read",
        plan_type: "pro",
        primary: { used_pct: 20, remaining_pct: 80, window_minutes: 300, resets_at: "2026-12-16T06:00:00.000Z" },
        secondary: { used_pct: 35, remaining_pct: 65, window_minutes: 10080, resets_at: "2026-12-23T00:00:00.000Z" },
      },
      grok_login_state: "logged_in",
      grok_account: "eyJhbGciOiJIUzI1NiJ9.secretpayload.sig",
      grok_quota: {
        status: "ok",
        observed_at: "2026-12-16T01:00:00.000Z",
        source: "acp_billing",
        billing_cycle: "monthly",
        balance_exhausted: false,
        remaining_pct: 55,
        used_pct: 45,
        resets_at: "2027-01-01T00:00:00.000Z",
        remaining_usd: 11,
        limit_usd: 20,
        detail_code: null,
      },
      agy_login_state: "logged_in",
      agy_quota: {
        status: "ok",
        observed_at: "2026-12-16T01:00:00.000Z",
        account: "van.testing@gmail.com",
        active_group: "Gemini 3 Pro",
        groups: [
          {
            name: "Gemini 3 Pro",
            buckets: [
              { id: "b1", window: "5h", remaining_pct: 85, remaining_fraction: 0.85, reset_at: "2026-12-16T05:00:00.000Z" },
              { id: "b2", window: "weekly", remaining_pct: 70, remaining_fraction: 0.7, reset_at: "2026-12-22T00:00:00.000Z" },
            ],
          },
        ],
      },
    });

    expect(reports.length).toBe(3);
    const oa = reports.find((r) => r.provider === "openai")!;
    const gr = reports.find((r) => r.provider === "grok")!;
    const ag = reports.find((r) => r.provider === "antigravity")!;

    expect(oa.accountLabel).toBe("ali***er@openai.com");
    expect(gr.accountLabel).toBeNull(); // JWT rejected
    expect(ag.accountLabel).toBe("van***ng@gmail.com");

    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: "n_sec_1",
      alias: "sec-node",
      snapshot: {
        codex_login_state: "logged_in",
        codex_account: "alice.developer@openai.com",
        grok_login_state: "logged_in",
        grok_account: "sk-proj-supersecretkey1234567890",
        agy_login_state: "logged_in",
        agy_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:00:00.000Z",
          account: "van.testing@gmail.com",
          groups: [{ name: "Claude", buckets: [{ id: "w", window: "weekly", remaining_pct: 90, remaining_fraction: 0.9, reset_at: null }] }],
        },
      },
    });

    const rawRows = db.all<Record<string, unknown>>(
      "SELECT * FROM hub_subscription_accounts WHERE network_id = ?1",
      NET_A,
    );
    const rawDump = JSON.stringify(rawRows);
    expect(rawDump).not.toContain("alice.developer@openai.com");
    expect(rawDump).not.toContain("sk-proj-supersecretkey1234567890");
    expect(rawDump).not.toContain("van.testing@gmail.com");
    expect(rawDump).toContain("ali***er@openai.com");
    expect(rawDump).toContain("van***ng@gmail.com");
    // Grok rejected secret -> safe node fallback key
    expect(rawRows.find((r) => r.provider === "grok")?.account_key).toBe("node:n_sec_1");

    // Defense-in-depth on read: even if DB row were directly tampered with a plaintext email, read re-masks it.
    const oaRow = rawRows.find((r) => r.provider === "openai")!;
    db.run(
      "UPDATE hub_subscription_accounts SET account_label = ?1, quota_json = ?2 WHERE id = ?3",
      [
        "tampered.plain@openai.com",
        JSON.stringify({
          observed_at: "2026-12-16T01:00:00.000Z",
          five_hour: null,
          weekly: null,
          monthly: null,
          credits: { has_credits: true, unlimited: false, balance: "leak@evil.com" },
          secret_token: "ya29.should_never_exit",
        }),
        oaRow.id,
      ],
    );
    const listed = listHubSubscriptionAccounts({ networkId: NET_A });
    const listedDump = JSON.stringify(listed);
    expect(listedDump).not.toContain("tampered.plain@openai.com");
    expect(listedDump).not.toContain("leak@evil.com");
    expect(listedDump).not.toContain("ya29.should_never_exit");
    expect(listed.accounts.find((a) => a.provider === "openai")?.account_label).toBe("tam***in@openai.com");
  });
});

describe("#6352 multi-node aggregation, monotonicity, fallback upgrade & offline persistence", () => {
  test("deduplicates shared account across nodes, prevents stale quota regression, and preserves offline accounts", () => {
    const n1 = `n_agg1_${stamp}`;
    const n2 = `n_agg2_${stamp}`;
    seedNodeAndSession({ nodeId: n1, alias: "codex-a", networkId: NET_A, status: "idle" });
    seedNodeAndSession({ nodeId: n2, alias: "codex-b", networkId: NET_A, status: "working" });

    // T1: node 1 reports 80% remaining
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: n1,
      alias: "codex-a",
      snapshot: {
        codex_login_state: "logged_in",
        codex_account: "van***hu@gmail.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:00:00.000Z",
          source: "app_server_read",
          plan_type: "plus",
          primary: { used_pct: 20, remaining_pct: 80, window_minutes: 300, resets_at: "2026-12-16T06:00:00.000Z" },
          secondary: { used_pct: 40, remaining_pct: 60, window_minutes: 10080, resets_at: "2026-12-23T00:00:00.000Z" },
        },
      },
    });

    // T2 (newer): node 2 reports same account with 15% remaining (low quota!)
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: n2,
      alias: "codex-b",
      snapshot: {
        codex_login_state: "logged_in",
        codex_account: "VAN***HU@GMAIL.COM",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:10:00.000Z",
          source: "app_server_updated",
          plan_type: "plus",
          primary: { used_pct: 85, remaining_pct: 15, window_minutes: 300, resets_at: "2026-12-16T06:00:00.000Z" },
          secondary: { used_pct: 50, remaining_pct: 50, window_minutes: 10080, resets_at: "2026-12-23T00:00:00.000Z" },
        },
      },
    });

    // T0 (stale/out-of-order): node 1 sends an older snapshot (01:05Z, 70% remaining) -> MUST NOT regress!
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: n1,
      alias: "codex-a",
      snapshot: {
        codex_login_state: "logged_in",
        codex_account: "van***hu@gmail.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:05:00.000Z",
          source: "rollout_token_count",
          plan_type: "plus",
          primary: { used_pct: 30, remaining_pct: 70, window_minutes: 300, resets_at: "2026-12-16T06:00:00.000Z" },
        },
      },
    });

    // Login-only heartbeat without quota from node 1 -> MUST NOT wipe quota!
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: n1,
      alias: "codex-a",
      snapshot: {
        codex_login_state: "logged_in",
        codex_account: "van***hu@gmail.com",
      },
      observedFallbackIso: "2026-12-16T01:20:00.000Z",
    });

    const res1 = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(res1.summary).toEqual({
      total_accounts: 1,
      by_provider: { openai: 1, grok: 0, antigravity: 0 },
      low_quota_count: 1,
    });
    const acct = res1.accounts[0]!;
    expect(acct.account_label).toBe("van***hu@gmail.com");
    expect(acct.plan_type).toBe("plus");
    expect(acct.status).toBe("ok");
    expect(acct.low_quota).toBe(true);
    expect(acct.last_observed_at).toBe("2026-12-16T01:10:00.000Z");
    expect(acct.first_seen_at).toBe("2026-12-16T01:00:00.000Z");
    expect(acct.quota.five_hour?.remaining_pct).toBe(15);
    expect(acct.quota.weekly?.remaining_pct).toBe(50);
    expect(acct.online_node_count).toBe(2);
    expect(acct.total_node_count).toBe(2);

    // Take node 2 offline and make node 1 stale (> 5 min) -> account persists with 0 online / 2 total!
    db.run("UPDATE sessions SET status = 'offline' WHERE node_id = ?1", [n2]);
    db.run("UPDATE sessions SET last_seen_at = ?1 WHERE node_id = ?2", [sqliteUtc(Date.now() - 10 * 60_000), n1]);

    const res2 = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(res2.accounts.length).toBe(1);
    expect(res2.accounts[0]!.online_node_count).toBe(0);
    expect(res2.accounts[0]!.total_node_count).toBe(2);
    expect(res2.accounts[0]!.nodes.every((n) => n.status === "offline" && n.online === false)).toBe(true);
  });

  test("legacy node fallback key upgrades in-place and merges into existing shared account without duplicates", () => {
    const nLegacy = `n_leg1_${stamp}`;
    const nShared = `n_leg2_${stamp}`;

    // Scenario A: legacy node registers without account name -> in-place upgrade when name arrives
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: nLegacy,
      alias: "old-grok",
      snapshot: {
        grok_login_state: "logged_in",
        grok_quota: {
          status: "ok",
          observed_at: "2026-12-16T00:10:00.000Z",
          source: "cli_usage",
          billing_cycle: "weekly",
          balance_exhausted: false,
          remaining_pct: 60,
          used_pct: 40,
          resets_at: "2026-12-20T00:00:00.000Z",
          remaining_usd: null,
          limit_usd: null,
          detail_code: null,
        },
      },
    });
    const beforeUpgrade = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(beforeUpgrade.accounts.length).toBe(1);
    const originalId = beforeUpgrade.accounts[0]!.id;
    expect(beforeUpgrade.accounts[0]!.is_anonymous_fallback).toBe(true);
    expect(beforeUpgrade.accounts[0]!.account_key).toBe(`node:${nLegacy}`);
    expect(beforeUpgrade.accounts[0]!.account_label).toBeNull();

    // Node upgrades and reports masked account name -> same id, first_seen_at preserved, 0 duplicates
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: nLegacy,
      alias: "old-grok",
      snapshot: {
        grok_login_state: "logged_in",
        grok_account: "gro***01@x.ai",
        grok_quota: {
          status: "ok",
          observed_at: "2026-12-16T00:20:00.000Z",
          source: "cli_usage",
          billing_cycle: "weekly",
          balance_exhausted: false,
          remaining_pct: 50,
          used_pct: 50,
          resets_at: "2026-12-20T00:00:00.000Z",
          remaining_usd: null,
          limit_usd: null,
          detail_code: null,
        },
      },
    });
    const afterUpgrade = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(afterUpgrade.accounts.length).toBe(1);
    expect(afterUpgrade.accounts[0]!.id).toBe(originalId);
    expect(afterUpgrade.accounts[0]!.first_seen_at).toBe("2026-12-16T00:10:00.000Z");
    expect(afterUpgrade.accounts[0]!.account_label).toBe("gro***01@x.ai");
    expect(afterUpgrade.accounts[0]!.is_anonymous_fallback).toBe(false);

    // Scenario B: second legacy node starts anonymous then reveals the same account -> merges cleanly!
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: nShared,
      alias: "second-grok",
      snapshot: {
        grok_login_state: "logged_in",
        grok_quota: {
          status: "exhausted",
          observed_at: "2026-12-16T00:30:00.000Z",
          source: "acp_error_402",
          billing_cycle: "weekly",
          balance_exhausted: true,
          remaining_pct: 0,
          used_pct: 100,
          resets_at: null,
          remaining_usd: 0,
          limit_usd: 10,
          detail_code: "http_402_balance_exhausted",
        },
      },
    });
    expect(listHubSubscriptionAccounts({ networkId: NET_A }).accounts.length).toBe(2);

    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: nShared,
      alias: "second-grok",
      snapshot: {
        grok_login_state: "logged_in",
        grok_account: "gro***01@x.ai",
      },
      observedFallbackIso: "2026-12-16T00:35:00.000Z",
    });
    const afterMerge = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(afterMerge.accounts.length).toBe(1);
    expect(afterMerge.accounts[0]!.id).toBe(originalId);
    expect(afterMerge.accounts[0]!.total_node_count).toBe(2);
    expect(afterMerge.accounts[0]!.status).toBe("exhausted");
    expect(afterMerge.accounts[0]!.quota.balance_exhausted).toBe(true);
    expect(afterMerge.accounts[0]!.quota.detail_code).toBe("http_402_balance_exhausted");
  });

  test("backfills pre-existing nodes.config_snapshot rows once and does not resurrect deleted accounts", () => {
    const nPre = `n_pre_${stamp}`;
    seedNodeAndSession({
      nodeId: nPre,
      alias: "preexisting-agy",
      networkId: NET_A,
      status: "idle",
      snapshot: {
        agy_login_state: "logged_in",
        agy_quota: {
          status: "ok",
          observed_at: "2026-12-16T00:50:00.000Z",
          account: "pre***01@gmail.com",
          active_group: "Claude",
          groups: [
            {
              name: "Claude",
              buckets: [
                { id: "c5h", window: "5h", remaining_pct: 90, remaining_fraction: 0.9, reset_at: "2026-12-16T05:50:00.000Z" },
                { id: "cw", window: "weekly", remaining_pct: 75, remaining_fraction: 0.75, reset_at: "2026-12-22T00:00:00.000Z" },
              ],
            },
          ],
        },
      },
    });

    // First read auto-backfills from nodes.config_snapshot
    const first = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(first.accounts.length).toBe(1);
    expect(first.accounts[0]!.provider).toBe("antigravity");
    expect(first.accounts[0]!.account_label).toBe("pre***01@gmail.com");
    expect(first.accounts[0]!.quota.five_hour?.remaining_pct).toBe(90);
    expect(first.accounts[0]!.quota.five_hour?.used_pct).toBe(10);
    expect(first.accounts[0]!.quota.weekly?.remaining_pct).toBe(75);
    expect(first.accounts[0]!.online_node_count).toBe(1);

    // Explicit delete persists tombstone; neither same-process GET nor post-restart backfill resurrects it.
    const del = deleteHubSubscriptionAccount({ networkId: NET_A, accountId: first.accounts[0]!.id });
    expect(del.ok).toBe(true);

    const afterDel = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(afterDel.accounts.length).toBe(0);
    expect(afterDel.summary.total_accounts).toBe(0);

    // Simulate Hub restart (clear in-memory backfill set) + explicit backfill -> deleted account stays absent!
    resetSubscriptionBackfillStateForTests();
    expect(backfillSubscriptionAccountsFromNodes(NET_A)).toBe(0);
    expect(listHubSubscriptionAccounts({ networkId: NET_A }).accounts.length).toBe(0);

    // A separate non-deleted pre-existing node in the same network still backfills normally.
    const nPre2 = `n_pre2_${stamp}`;
    seedNodeAndSession({
      nodeId: nPre2,
      alias: "preexisting-agy-2",
      networkId: NET_A,
      status: "idle",
      snapshot: {
        agy_login_state: "logged_in",
        agy_quota: {
          status: "ok",
          observed_at: "2026-12-16T00:55:00.000Z",
          account: "pre***02@gmail.com",
          active_group: "Claude",
          groups: [
            {
              name: "Claude",
              buckets: [
                { id: "c5h", window: "5h", remaining_pct: 80, remaining_fraction: 0.8, reset_at: null },
              ],
            },
          ],
        },
      },
    });
    expect(backfillSubscriptionAccountsFromNodes(NET_A)).toBe(1);
    const listedAfterSecond = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(listedAfterSecond.accounts.length).toBe(1);
    expect(listedAfterSecond.accounts[0]!.account_label).toBe("pre***02@gmail.com");
  });

  test("persistent deletion tombstones survive fresh-process restart, block subsequent reports/fallback keys, and stay scoped per network & provider", () => {
    const nNetA = `n_tomb_a_${stamp}`;
    const nLegacyA = `n_tomb_leg_${stamp}`;
    const nLateRevealA = `n_tomb_rev_${stamp}`;
    const nNetB = `n_tomb_b_${stamp}`;

    const sharedOpenAiSnap = {
      codex_login_state: "logged_in",
      codex_account: "tmb***01@openai.com",
      codex_quota: {
        status: "ok",
        observed_at: "2026-12-16T01:00:00.000Z",
        source: "app_server_read",
        plan_type: "pro",
        primary: { used_pct: 10, remaining_pct: 90, window_minutes: 300, resets_at: null },
      },
    };
    const legacyFallbackSnap = {
      codex_login_state: "logged_in",
      codex_quota: {
        status: "ok",
        observed_at: "2026-12-16T01:00:00.000Z",
        source: "app_server_read",
        plan_type: "plus",
        primary: { used_pct: 20, remaining_pct: 80, window_minutes: 300, resets_at: null },
      },
    };
    const sameLabelAgySnap = {
      agy_login_state: "logged_in",
      agy_quota: {
        status: "ok",
        observed_at: "2026-12-16T01:00:00.000Z",
        account: "tmb***01@openai.com",
        active_group: "Gemini 3 Pro",
        groups: [{ name: "Gemini 3 Pro", buckets: [{ id: "g5", window: "5h", remaining_pct: 95, remaining_fraction: 0.95, reset_at: null }] }],
      },
    };

    seedNodeAndSession({ nodeId: nNetA, alias: "tomb-a", networkId: NET_A, status: "idle", snapshot: { ...sharedOpenAiSnap, ...sameLabelAgySnap } });
    seedNodeAndSession({ nodeId: nLegacyA, alias: "tomb-leg", networkId: NET_A, status: "idle", snapshot: legacyFallbackSnap });
    seedNodeAndSession({ nodeId: nNetB, alias: "tomb-b", networkId: NET_B, status: "idle", snapshot: sharedOpenAiSnap });

    const beforeA = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(beforeA.accounts.length).toBe(3); // masked openai, fallback openai, agy
    const beforeB = listHubSubscriptionAccounts({ networkId: NET_B });
    expect(beforeB.accounts.length).toBe(1);

    const oaMaskedA = beforeA.accounts.find((a) => a.provider === "openai" && !a.is_anonymous_fallback)!;
    const oaFallbackA = beforeA.accounts.find((a) => a.provider === "openai" && a.is_anonymous_fallback)!;

    // Delete both OpenAI accounts in NET_A; repeat delete returns not found.
    expect(deleteHubSubscriptionAccount({ networkId: NET_A, accountId: oaMaskedA.id }).ok).toBe(true);
    expect(deleteHubSubscriptionAccount({ networkId: NET_A, accountId: oaMaskedA.id })).toEqual({
      ok: false,
      error: "subscription_account_not_found",
    });
    expect(deleteHubSubscriptionAccount({ networkId: NET_A, accountId: oaFallbackA.id }).ok).toBe(true);

    // 1. Subsequent report_status/snapshot writes for both deleted accounts in NET_A must NOT resurrect them.
    expect(recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: nNetA,
      alias: "tomb-a",
      snapshot: {
        codex_login_state: "logged_in",
        codex_account: "TMB***01@OPENAI.COM",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T02:00:00.000Z",
          source: "app_server_updated",
          plan_type: "pro",
          primary: { used_pct: 5, remaining_pct: 95, window_minutes: 300, resets_at: null },
        },
      },
    })).toBe(0);
    expect(recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: nLegacyA,
      alias: "tomb-leg",
      snapshot: legacyFallbackSnap,
    })).toBe(0);

    // 2. A separate legacy fallback node revealing the tombstoned masked account removes its fallback and does NOT resurrect the tombstoned account.
    expect(recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: nLateRevealA,
      alias: "tomb-rev",
      snapshot: legacyFallbackSnap,
    })).toBe(1);
    expect(recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: nLateRevealA,
      alias: "tomb-rev",
      snapshot: sharedOpenAiSnap,
    })).toBe(0);

    // 3. Simulated Hub restart (memory cleared) -> only the non-deleted AGY account exists in NET_A.
    resetSubscriptionBackfillStateForTests();
    const afterRestartA = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(afterRestartA.accounts.length).toBe(1);
    expect(afterRestartA.accounts[0]!.provider).toBe("antigravity");
    expect(afterRestartA.accounts[0]!.account_label).toBe("tmb***01@openai.com");

    // 4. Real fresh-process Hub restart check on SQLite (brand-new process + empty memory reading the same DB file).
    if (db.dialect === "sqlite" && process.env.COMMHUB_DB && process.env.COMMHUB_DB !== ":memory:") {
      const modPath = fileURLToPath(new URL("./hub-subscription-accounts.ts", import.meta.url));
      const proc = spawnSync(
        process.execPath,
        [
          "-e",
          `const m = await import(${JSON.stringify(modPath)}); const r = m.listHubSubscriptionAccounts({ networkId: ${JSON.stringify(NET_A)} }); console.log(JSON.stringify(r.accounts.map(a => ({ p: a.provider, k: a.account_key }))));`,
        ],
        {
          env: { ...process.env, COMMHUB_DB: process.env.COMMHUB_DB, DATABASE_URL: "" },
          encoding: "utf8",
        },
      );
      expect(proc.status).toBe(0);
      const lastLine = proc.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "[]";
      expect(JSON.parse(lastLine)).toEqual([{ p: "antigravity", k: "acct:tmb***01@openai.com" }]);
    }

    // 5. Cross-network isolation: NET_B's identical OpenAI account stays intact and accepts newer updates.
    resetSubscriptionBackfillStateForTests();
    const afterNetB = listHubSubscriptionAccounts({ networkId: NET_B });
    expect(afterNetB.accounts.length).toBe(1);
    expect(afterNetB.accounts[0]!.account_label).toBe("tmb***01@openai.com");
    expect(recordNodeSubscriptionSnapshots({
      networkId: NET_B,
      nodeId: nNetB,
      alias: "tomb-b",
      snapshot: {
        codex_login_state: "logged_in",
        codex_account: "tmb***01@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T03:00:00.000Z",
          source: "app_server_updated",
          plan_type: "pro",
          primary: { used_pct: 55, remaining_pct: 45, window_minutes: 300, resets_at: null },
        },
      },
    })).toBe(1);
    expect(listHubSubscriptionAccounts({ networkId: NET_B }).accounts[0]!.quota.five_hour?.remaining_pct).toBe(45);
  });

  test("needs_login updates existing link without creating new account or wiping stored quota, and switching accounts detaches old link", () => {
    const n1 = `n_sw_${stamp}`;
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: n1,
      alias: "switch-node",
      snapshot: {
        codex_login_state: "needs_login",
      },
    });
    // Pure needs_login creates zero accounts
    expect(listHubSubscriptionAccounts({ networkId: NET_A }).accounts.length).toBe(0);

    // Login as Account A
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: n1,
      alias: "switch-node",
      snapshot: {
        codex_login_state: "logged_in",
        codex_account: "aaa***01@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:00:00.000Z",
          source: "app_server_read",
          plan_type: "pro",
          primary: { used_pct: 10, remaining_pct: 90, window_minutes: 300, resets_at: null },
        },
      },
    });

    // Later needs_login marks link as needs_login without wiping quota
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: n1,
      alias: "switch-node",
      snapshot: {
        codex_login_state: "needs_login",
      },
    });
    const afterLogout = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(afterLogout.accounts.length).toBe(1);
    expect(afterLogout.accounts[0]!.quota.five_hour?.remaining_pct).toBe(90);
    expect(afterLogout.accounts[0]!.nodes[0]!.login_state).toBe("needs_login");

    // Re-login as Account B -> detaches node from Account A while keeping Account A persisted
    recordNodeSubscriptionSnapshots({
      networkId: NET_A,
      nodeId: n1,
      alias: "switch-node",
      snapshot: {
        codex_login_state: "logged_in",
        codex_account: "bbb***02@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T02:00:00.000Z",
          source: "app_server_read",
          plan_type: "team",
          primary: { used_pct: 5, remaining_pct: 95, window_minutes: 300, resets_at: null },
        },
      },
    });
    const afterSwitch = listHubSubscriptionAccounts({ networkId: NET_A });
    expect(afterSwitch.accounts.length).toBe(2);
    const accA = afterSwitch.accounts.find((a) => a.account_label === "aaa***01@openai.com")!;
    const accB = afterSwitch.accounts.find((a) => a.account_label === "bbb***02@openai.com")!;
    expect(accA.total_node_count).toBe(0);
    expect(accB.total_node_count).toBe(1);
    expect(accB.nodes[0]!.node_id).toBe(n1);
  });
});
