import "./require-explicit-test-db";
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { db } from "./db";
import { SQLiteAdapter, splitSqlStatements, sqliteToPostgres, type DbAdapter } from "./db-adapter";
import {
  DEFAULT_PLAN_PUBLIC_BASE_URL,
  MICRO_USD_PER_USD,
  PLAN_SCHEMA_DDL,
  PLAN_TABLE_NAMES,
  ensurePlanSchema,
  getPlanPublicBaseUrl,
  isPlanEnabled,
} from "./plan-schema";
import {
  DEFAULT_PLAN_TIERS,
  computeUsageCostMicroUsd,
  ensureDefaultPlanTiers,
  holdCredits,
  releaseExpiredHolds,
  settleHold,
} from "./plan-ledger";
import { redactMessageRow, redactTokens } from "./redact-tokens";

function resetPlanTables(): void {
  for (const table of [
    "plan_voucher_redemptions",
    "plan_vouchers",
    "plan_pricing",
    "plan_ledger",
    "plan_holds",
    "plan_tokens",
    "plan_accounts",
    "plan_tiers",
  ]) {
    db.run(`DELETE FROM ${table}`);
  }
}

function seedAccount(opts: {
  accountId?: string;
  networkId?: string;
  ownerUserId?: string;
  tierId?: string;
  status?: string;
  promo?: number;
  promoExpiresAt?: string | null;
  paid?: number;
  dailyDate?: string | null;
  dailySpent?: number;
} = {}): string {
  const accountId = opts.accountId ?? "acc_test_1";
  const nowIso = "2026-12-28T08:00:00.000Z";
  db.run(
    `INSERT INTO plan_accounts (
       account_id, owner_user_id, network_id, tier_id, status,
       promo_balance_micro_usd, promo_expires_at, balance_micro_usd,
       held_micro_usd, daily_spent_date, daily_spent_micro_usd,
       trial_claimed_at, created_at, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, ?10, NULL, ?11, ?11)`,
    [
      accountId,
      opts.ownerUserId ?? "u_owner_1",
      opts.networkId ?? `net_${accountId}`,
      opts.tierId ?? "pro",
      opts.status ?? "active",
      opts.promo ?? 0,
      opts.promoExpiresAt ?? null,
      opts.paid ?? 0,
      opts.dailyDate ?? null,
      opts.dailySpent ?? 0,
      nowIso,
    ],
  );
  return accountId;
}

describe("#6912 ANet Plan schema & default-off guard", () => {
  test("all 7+1 plan tables exist at boot with 0 dirty rows when ANET_PLAN_ENABLED is unset/0", () => {
    expect(isPlanEnabled({})).toBe(false);
    expect(isPlanEnabled({ ANET_PLAN_ENABLED: "0" })).toBe(false);
    expect(isPlanEnabled({ ANET_PLAN_ENABLED: "1" })).toBe(true);
    expect(getPlanPublicBaseUrl({})).toBe(DEFAULT_PLAN_PUBLIC_BASE_URL);
    expect(getPlanPublicBaseUrl({ ANET_PLAN_PUBLIC_BASE_URL: "https://custom.example/v1///" })).toBe(
      "https://custom.example/v1",
    );

    const fresh = new SQLiteAdapter(new Database(":memory:"));
    ensurePlanSchema(fresh);
    ensurePlanSchema(fresh); // idempotent re-run
    for (const table of PLAN_TABLE_NAMES) {
      const row = fresh.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
      expect(Number(row?.n)).toBe(0);
    }
    fresh.close();
  });

  test("ensureDefaultPlanTiers lazily seeds 4 Global USD tiers and is idempotent", () => {
    resetPlanTables();
    const first = ensureDefaultPlanTiers(db, "2026-12-28T08:00:00.000Z");
    expect(first).toBe(DEFAULT_PLAN_TIERS.length);
    const second = ensureDefaultPlanTiers(db, "2026-12-28T08:05:00.000Z");
    expect(second).toBe(0);

    const free = db.get<{ monthly_credit_micro_usd: number; daily_cap_micro_usd: number }>(
      "SELECT monthly_credit_micro_usd, daily_cap_micro_usd FROM plan_tiers WHERE tier_id = 'free'",
    );
    expect(Number(free?.monthly_credit_micro_usd)).toBe(1 * MICRO_USD_PER_USD);
    expect(Number(free?.daily_cap_micro_usd)).toBe(500_000);
  });
});

describe("#6912 computeUsageCostMicroUsd", () => {
  test("uses exact 64-bit integer ceiling math without floating-point drift", () => {
    expect(
      computeUsageCostMicroUsd({
        uncachedInputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 0,
        inputPer1MMicroUsd: 1,
        cachedInputPer1MMicroUsd: 0,
        outputPer1MMicroUsd: 0,
      }),
    ).toBe(1); // ceiling(1 / 1_000_000) = 1 micro_usd
    expect(
      computeUsageCostMicroUsd({
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 500_000,
        outputTokens: 200_000,
        inputPer1MMicroUsd: 3_000_000,
        cachedInputPer1MMicroUsd: 300_000,
        outputPer1MMicroUsd: 15_000_000,
      }),
    ).toBe(3_000_000 + 150_000 + 3_000_000);
    expect(() =>
      computeUsageCostMicroUsd({
        uncachedInputTokens: -1,
        cachedInputTokens: 0,
        outputTokens: 0,
        inputPer1MMicroUsd: 100,
        cachedInputPer1MMicroUsd: 0,
        outputPer1MMicroUsd: 0,
      }),
    ).toThrow(RangeError);
  });
});

describe("#6912 atomic holdCredits / settleHold / releaseExpiredHolds", () => {
  beforeEach(() => {
    resetPlanTables();
    ensureDefaultPlanTiers(db, "2026-12-28T08:00:00.000Z");
  });

  test("holdCredits debits promo first then paid, and blocks overspend with zero negative penetration", () => {
    const accountId = seedAccount({ promo: 300, paid: 500 });
    const h1 = holdCredits({
      requestId: "req_1",
      accountId,
      tokenId: "tok_1",
      modelId: "deepseek-chat",
      holdMicroUsd: 600,
      nowMs: Date.parse("2026-12-28T08:10:00.000Z"),
    });
    expect(h1.ok).toBe(true);
    if (h1.ok) {
      expect(h1.heldPromoMicroUsd).toBe(300);
      expect(h1.heldPaidMicroUsd).toBe(300);
    }

    // Attempt 20 back-to-back holds of 200 when only 200 paid remains -> exactly 1 succeeds, 19 fail.
    let okCount = 0;
    let failCount = 0;
    for (let i = 0; i < 20; i++) {
      const r = holdCredits({
        requestId: `req_burst_${i}`,
        accountId,
        tokenId: "tok_1",
        modelId: "deepseek-chat",
        holdMicroUsd: 200,
        nowMs: Date.parse("2026-12-28T08:10:01.000Z"),
      });
      if (r.ok) okCount++;
      else {
        expect(r.error).toBe("insufficient_balance");
        failCount++;
      }
    }
    expect(okCount).toBe(1);
    expect(failCount).toBe(19);

    const acc = db.get<{ promo_balance_micro_usd: number; balance_micro_usd: number; held_micro_usd: number }>(
      "SELECT promo_balance_micro_usd, balance_micro_usd, held_micro_usd FROM plan_accounts WHERE account_id = ?1",
      accountId,
    )!;
    expect(Number(acc.promo_balance_micro_usd)).toBe(0);
    expect(Number(acc.balance_micro_usd)).toBe(0);
    expect(Number(acc.held_micro_usd)).toBe(800);
  });

  test("holdCredits enforces duplicate_request_id, inactive status, lazy promo expiry, and free daily cap", () => {
    const freeAcc = seedAccount({
      accountId: "acc_free",
      tierId: "free",
      promo: 1_000_000,
      promoExpiresAt: "2026-12-30T00:00:00.000Z",
    });
    const now = Date.parse("2026-12-28T09:00:00.000Z");
    const ok1 = holdCredits({ requestId: "req_dup", accountId: freeAcc, tokenId: "tok_1", modelId: "deepseek-chat", holdMicroUsd: 300_000, nowMs: now });
    expect(ok1.ok).toBe(true);

    const dup = holdCredits({ requestId: "req_dup", accountId: freeAcc, tokenId: "tok_1", modelId: "deepseek-chat", holdMicroUsd: 100_000, nowMs: now });
    expect(dup).toEqual({ ok: false, error: "duplicate_request_id" });

    // Free daily cap is 500_000; 300_000 already held -> 250_000 must reject.
    const cap = holdCredits({ requestId: "req_cap", accountId: freeAcc, tokenId: "tok_1", modelId: "deepseek-chat", holdMicroUsd: 250_000, nowMs: now });
    expect(cap.ok).toBe(false);
    if (!cap.ok) expect(cap.error).toBe("daily_cap_exceeded");

    // After promo expiry (2026-12-31), promo is lazily zeroed -> insufficient_balance.
    const afterExp = holdCredits({
      requestId: "req_expired_promo",
      accountId: freeAcc,
      tokenId: "tok_1",
      modelId: "deepseek-chat",
      holdMicroUsd: 100,
      nowMs: Date.parse("2026-12-31T00:00:00.000Z"),
    });
    expect(afterExp.ok).toBe(false);
    if (!afterExp.ok) expect(afterExp.error).toBe("insufficient_balance");
    const zeroed = db.get<{ promo_balance_micro_usd: number }>(
      "SELECT promo_balance_micro_usd FROM plan_accounts WHERE account_id = ?1",
      freeAcc,
    )!;
    expect(Number(zeroed.promo_balance_micro_usd)).toBe(0);

    const suspended = seedAccount({ accountId: "acc_susp", status: "suspended", paid: 10_000 });
    expect(
      holdCredits({ requestId: "req_susp", accountId: suspended, tokenId: "tok_1", modelId: "deepseek-chat", holdMicroUsd: 100, nowMs: now }),
    ).toEqual({ ok: false, error: "account_inactive" });
  });

  test("settleHold refunds paid wallet first, records upstream_cost_micro_usd, and is strictly idempotent", () => {
    const accountId = seedAccount({ promo: 400, paid: 600 });
    const t0 = Date.parse("2026-12-28T10:00:00.000Z");
    const h = holdCredits({ requestId: "req_settle_1", accountId, tokenId: "tok_1", modelId: "claude-sonnet-4-5", holdMicroUsd: 700, nowMs: t0 });
    expect(h.ok).toBe(true); // held 400 promo + 300 paid; remaining: 0 promo, 300 paid

    // Actual cost = 450 -> refund 250 goes to paid wallet FIRST (250 paid, 0 promo).
    const s1 = settleHold({
      requestId: "req_settle_1",
      actualCostMicroUsd: 450,
      upstreamCostMicroUsd: 350,
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 500,
      metaJson: JSON.stringify({ stream: true }),
      nowMs: t0 + 1000,
    });
    expect(s1.ok).toBe(true);
    if (s1.ok) {
      expect(s1.alreadySettled).toBe(false);
      expect(s1.refundedPaidMicroUsd).toBe(250);
      expect(s1.refundedPromoMicroUsd).toBe(0);
      expect(s1.chargedPromoMicroUsd).toBe(400);
      expect(s1.chargedPaidMicroUsd).toBe(50);
      expect(s1.balanceAfterMicroUsd).toBe(550);
    }

    // Duplicate settle replay must be a no-op (at-most-once settlement).
    const s2 = settleHold({ requestId: "req_settle_1", actualCostMicroUsd: 1, upstreamCostMicroUsd: 1, nowMs: t0 + 2000 });
    expect(s2.ok).toBe(true);
    if (s2.ok && s1.ok) {
      expect(s2.alreadySettled).toBe(true);
      expect(s2.ledgerId).toBe(s1.ledgerId);
      expect(s2.balanceAfterMicroUsd).toBe(550);
    }

    const acc = db.get<{ promo_balance_micro_usd: number; balance_micro_usd: number; held_micro_usd: number; daily_spent_micro_usd: number }>(
      "SELECT promo_balance_micro_usd, balance_micro_usd, held_micro_usd, daily_spent_micro_usd FROM plan_accounts WHERE account_id = ?1",
      accountId,
    )!;
    expect(Number(acc.promo_balance_micro_usd)).toBe(0);
    expect(Number(acc.balance_micro_usd)).toBe(550);
    expect(Number(acc.held_micro_usd)).toBe(0);
    expect(Number(acc.daily_spent_micro_usd)).toBe(450);

    const ledgerRows = db.all<{ idempotency_key: string; upstream_cost_micro_usd: number; delta_promo_micro_usd: number; delta_paid_micro_usd: number }>(
      "SELECT idempotency_key, upstream_cost_micro_usd, delta_promo_micro_usd, delta_paid_micro_usd FROM plan_ledger WHERE account_id = ?1",
      accountId,
    );
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0]?.idempotency_key).toBe("usage:req_settle_1");
    expect(Number(ledgerRows[0]?.upstream_cost_micro_usd)).toBe(350);
    expect(Number(ledgerRows[0]?.delta_promo_micro_usd)).toBe(-400);
    expect(Number(ledgerRows[0]?.delta_paid_micro_usd)).toBe(-50);
  });

  test("settleHold clamps balance at >= 0 when actual cost exceeds held + remaining balance", () => {
    const accountId = seedAccount({ promo: 100, paid: 100 });
    const t0 = Date.parse("2026-12-28T11:00:00.000Z");
    const h = holdCredits({ requestId: "req_over", accountId, tokenId: "tok_1", modelId: "gpt-5-mini", holdMicroUsd: 150, nowMs: t0 });
    expect(h.ok).toBe(true); // remaining paid = 50
    const s = settleHold({ requestId: "req_over", actualCostMicroUsd: 500, upstreamCostMicroUsd: 400, nowMs: t0 + 500 });
    expect(s.ok).toBe(true);
    if (s.ok) {
      expect(s.balanceAfterMicroUsd).toBe(0);
      expect(s.chargedPromoMicroUsd).toBe(100);
      expect(s.chargedPaidMicroUsd).toBe(100);
    }
    const acc = db.get<{ promo_balance_micro_usd: number; balance_micro_usd: number; held_micro_usd: number }>(
      "SELECT promo_balance_micro_usd, balance_micro_usd, held_micro_usd FROM plan_accounts WHERE account_id = ?1",
      accountId,
    )!;
    expect(Number(acc.promo_balance_micro_usd)).toBe(0);
    expect(Number(acc.balance_micro_usd)).toBe(0);
    expect(Number(acc.held_micro_usd)).toBe(0);
  });

  test("releaseExpiredHolds restores balances & daily spend, and blocks subsequent settleHold", () => {
    const accountId = seedAccount({ promo: 200, paid: 300 });
    const t0 = Date.parse("2026-12-28T12:00:00.000Z");
    const h1 = holdCredits({ requestId: "req_exp", accountId, tokenId: "tok_1", modelId: "deepseek-chat", holdMicroUsd: 350, ttlMs: 1_000, nowMs: t0 });
    const h2 = holdCredits({ requestId: "req_live", accountId, tokenId: "tok_1", modelId: "deepseek-chat", holdMicroUsd: 100, ttlMs: 60_000, nowMs: t0 });
    expect(h1.ok && h2.ok).toBe(true);

    const rel = releaseExpiredHolds(t0 + 2_000);
    expect(rel).toEqual({ releasedCount: 1, releasedMicroUsd: 350 });
    expect(releaseExpiredHolds(t0 + 2_000)).toEqual({ releasedCount: 0, releasedMicroUsd: 0 });

    const acc = db.get<{ promo_balance_micro_usd: number; balance_micro_usd: number; held_micro_usd: number; daily_spent_micro_usd: number }>(
      "SELECT promo_balance_micro_usd, balance_micro_usd, held_micro_usd, daily_spent_micro_usd FROM plan_accounts WHERE account_id = ?1",
      accountId,
    )!;
    expect(Number(acc.promo_balance_micro_usd)).toBe(200);
    expect(Number(acc.balance_micro_usd)).toBe(200); // 100 still held by req_live
    expect(Number(acc.held_micro_usd)).toBe(100);
    expect(Number(acc.daily_spent_micro_usd)).toBe(100);

    const lateSettle = settleHold({ requestId: "req_exp", actualCostMicroUsd: 50, nowMs: t0 + 3_000 });
    expect(lateSettle).toEqual({ ok: false, error: "hold_already_released" });
  });

  test("fail-closed when adapter.transactionalFeaturesRefusal is non-null", () => {
    const unsafeAdapter: DbAdapter = {
      ...db,
      dialect: "postgres",
      atomicTransactions: false,
      transactionalFeaturesRefusal: "transactions on this adapter are not atomic",
      run: db.run.bind(db),
      get: db.get.bind(db),
      all: db.all.bind(db),
      exec: db.exec.bind(db),
      transaction: db.transaction.bind(db),
      close: () => {},
    };
    expect(() => ensureDefaultPlanTiers(unsafeAdapter)).toThrow(/plan_ledger_tx_refused/);
    expect(() =>
      holdCredits({ requestId: "req_refuse", accountId: "a", tokenId: "t", modelId: "m", holdMicroUsd: 1 }, unsafeAdapter),
    ).toThrow(/plan_ledger_tx_refused/);
    expect(() => settleHold({ requestId: "req_refuse", actualCostMicroUsd: 1 }, unsafeAdapter)).toThrow(/plan_ledger_tx_refused/);
    expect(() => releaseExpiredHolds(Date.now(), unsafeAdapter)).toThrow(/plan_ledger_tx_refused/);
  });
});

describe("#6912 anet_plan_ redaction & PG dual-stack / migrate-to-pg compatibility", () => {
  test("redacts anet_plan_ virtual tokens in text and message rows", () => {
    const raw = "anet_plan_9f3a1c2b_0123456789abcdef0123456789abcdef";
    const out = redactTokens(`Bearer ${raw}`);
    expect(out).toBe("Bearer anet_plan_***redacted***");
    expect(out).not.toContain("9f3a1c2b");

    const row = redactMessageRow({
      message_id: "dm_1",
      content: `key=${raw}`,
      title: `token ${raw}`,
      meta_json: JSON.stringify({ err: raw }),
    });
    expect(row.content).not.toContain("9f3a1c2b");
    expect(row.title).not.toContain("9f3a1c2b");
    expect(row.meta_json).not.toContain("9f3a1c2b");
  });

  test("PLAN_SCHEMA_DDL and plan-ledger.ts translate cleanly to PostgreSQL with zero forbidden SQLite dialect ops", () => {
    const pgDdl = sqliteToPostgres(PLAN_SCHEMA_DDL);
    const statements = splitSqlStatements(pgDdl);
    expect(statements.length).toBeGreaterThanOrEqual(PLAN_TABLE_NAMES.length + 4);
    expect(pgDdl).not.toMatch(/\bINTEGER\b/i);
    expect(pgDdl).toContain("BIGINT");
    expect(pgDdl).not.toMatch(/\bjulianday\b|\bjson_extract\b|datetime\s*\(/i);

    const ledgerSrc = readFileSync(join(import.meta.dir, "plan-ledger.ts"), "utf8");
    expect(ledgerSrc).not.toMatch(/\bjulianday\b|\bjson_extract\b|datetime\s*\(|\b_?rowid_?\b/i);

    // Every plan_* table is created in the live Hub db (used by migrate-sqlite-to-pg.ts) with clean columns.
    for (const table of PLAN_TABLE_NAMES) {
      const cols = db.all<{ name?: string; column_name?: string }>(
        db.dialect === "postgres"
          ? "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ?1"
          : `PRAGMA table_info(${table})`,
        ...(db.dialect === "postgres" ? [table] : []),
      );
      expect(cols.length).toBeGreaterThan(0);
    }
  });
});
