// #6148 (PR 1) — Comprehensive unit + concurrency + HTTP integration + PG dialect parity tests
// for ANet Token Plan Global USD ledger foundation, virtual tokens, vouchers, and redaction.
//
// Run (SQLite): cd server && COMMHUB_DB=/tmp/test-6148.db bun test src/plan-ledger-http.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/plan-ledger-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { addNetworkMember, createNetwork, createNetworkTokenForNode, register } from "./auth.js";
import { sqliteToPostgres } from "./db-adapter.js";
import { db } from "./db.js";
import { extractDiscoveredModelsFromJson } from "./hub-provider-config.js";
import { sanitizeHubProviderDiagnostic } from "./hub-provider-ledger.js";
import {
  applyRetailMarkupMicroUsd,
  calculateTokenCostMicroUsd,
  claimFreeTrial,
  creditAccount,
  getOrCreatePlanAccount,
  getPlanAccountByNetwork,
  getPlanModelPricing,
  holdCredits,
  listPlanLedger,
  listPlanTiers,
  releaseExpiredHolds,
  settleHold,
  upsertPlanModelPricing,
} from "./plan-ledger.js";
import {
  _resetPlanSchemaInitForTest,
  ensurePlanSchema,
  isAnetPlanEnabled,
  MICRO_USD_PER_USD,
  PLAN_FREE_TRIAL_CREDIT_MICRO_USD,
  PLAN_FREE_TRIAL_DAILY_CAP_MICRO_USD,
  PLAN_FREE_TRIAL_DAYS,
  PLAN_SCHEMA_DDL,
} from "./plan-schema.js";
import {
  listPlanTokens,
  mintPlanToken,
  revokePlanToken,
  rotatePlanToken,
  verifyPlanToken,
} from "./plan-tokens.js";
import { createPlanVoucher, listPlanVouchers, redeemPlanVoucher } from "./plan-vouchers.js";
import { redactTokens } from "./redact-tokens.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let hubAdminToken = "";
let ownerAId = "";
let ownerAToken = "";
let netA = "";
let netA2 = "";
let memberAId = "";
let memberAToken = "";
let ownerBId = "";
let ownerBToken = "";
let netB = "";
let nodeAToken = "";

const origPlanEnabled = process.env.ANET_PLAN_ENABLED;

async function restFetch(token: string | null, path: string, init: RequestInit = {}) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  const text = await res.text();
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    text,
    body: text ? JSON.parse(text) : null,
  };
}

beforeAll(async () => {
  // Start with feature flag explicitly OFF to verify zero boot-time side effects.
  delete process.env.ANET_PLAN_ENABLED;
  _resetPlanSchemaInitForTest();

  // First registered user becomes Hub system admin.
  const boot = register(`pl6148_admin_${stamp}`, "Pl6148-Admin-0!", undefined, "hubAdmin");
  expect(boot.ok).toBe(true);
  hubAdminToken = boot.token!;

  const regA = register(`pl6148_owner_a_${stamp}`, "Pl6148-Owner-A1!", undefined, "ownerA");
  expect(regA.ok).toBe(true);
  ownerAId = regA.user!.user_id;
  ownerAToken = regA.token!;
  netA = regA.network_id!;

  // Second network owned by the same user (used to verify free-trial anti-farming across networks).
  const createdNetA2 = createNetwork(ownerAId, `pl6148_net2_${stamp}`);
  expect(createdNetA2.ok).toBe(true);
  netA2 = createdNetA2.network_id!;

  const regMem = register(`pl6148_mem_a_${stamp}`, "Pl6148-Mem-A1!", undefined, "memberA");
  expect(regMem.ok).toBe(true);
  memberAId = regMem.user!.user_id;
  memberAToken = regMem.token!;
  expect(addNetworkMember(netA, memberAId, "member", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regB = register(`pl6148_owner_b_${stamp}`, "Pl6148-Owner-B1!", undefined, "ownerB");
  expect(regB.ok).toBe(true);
  ownerBId = regB.user!.user_id;
  ownerBToken = regB.token!;
  netB = regB.network_id!;

  const tokNode = createNetworkTokenForNode(ownerAId, netA, `pl6148-node-${stamp}`, `n_pl6148_${stamp}`);
  expect(tokNode.ok).toBe(true);
  nodeAToken = tokNode.token!;

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

afterAll(() => {
  if (origPlanEnabled === undefined) delete process.env.ANET_PLAN_ENABLED;
  else process.env.ANET_PLAN_ENABLED = origPlanEnabled;
  try { server?.stop(true); } catch {}
});

function clearPlanTables() {
  ensurePlanSchema();
  db.run("DELETE FROM plan_voucher_redemptions");
  db.run("DELETE FROM plan_vouchers");
  db.run("DELETE FROM plan_holds");
  db.run("DELETE FROM plan_ledger");
  db.run("DELETE FROM plan_tokens");
  db.run("DELETE FROM plan_accounts");
  db.run("DELETE FROM plan_model_pricing");
}

// ════════════════════════════════════════════════════════════════════════
// 1. Default OFF Feature Flag Silence (Zero Side Effects)
// ════════════════════════════════════════════════════════════════════════

describe("#6148 PR 1 feature flag default OFF silence", () => {
  test("ANET_PLAN_ENABLED defaults to OFF and all /api/plan/* & /api/admin/plan/* routes return 404 plan_disabled without creating tables", async () => {
    delete process.env.ANET_PLAN_ENABLED;
    expect(isAnetPlanEnabled()).toBe(false);

    const rAccount = await restFetch(ownerAToken, `/api/plan/account?network_id=${netA}`);
    expect(rAccount.status).toBe(404);
    expect(rAccount.body?.error).toBe("plan_disabled");

    const rRedeem = await restFetch(ownerAToken, "/api/plan/redeem", {
      method: "POST",
      body: JSON.stringify({ code: "ANET-PRO-TEST-1234", network_id: netA }),
    });
    expect(rRedeem.status).toBe(404);
    expect(rRedeem.body?.error).toBe("plan_disabled");

    const rAdmin = await restFetch(hubAdminToken, "/api/admin/plan/vouchers");
    expect(rAdmin.status).toBe(404);
    expect(rAdmin.body?.error).toBe("plan_disabled");

    // Verify open-source default-OFF boot never even created plan_accounts table yet!
    const tbl = db.get<{ name?: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plan_accounts'",
    );
    expect(tbl).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════
// 2. Integer Micro-USD Pricing, Atomic Hold/Settle/Release & Anti-Abuse
// ════════════════════════════════════════════════════════════════════════

describe("#6148 PR 1 Global USD integer ledger, concurrency hold/settle, and trial anti-abuse", () => {
  beforeEach(() => {
    process.env.ANET_PLAN_ENABLED = "1";
    clearPlanTables();
  });

  test("seeds default USD tiers and computes exact integer micro-USD costs with zero float drift", () => {
    const tiers = listPlanTiers();
    const byId = Object.fromEntries(tiers.map((t) => [t.tier_id, t]));
    expect(byId.free.monthly_credit_micro_usd).toBe(1_000_000);
    expect(byId.free.daily_cap_micro_usd).toBe(500_000);
    expect(byId.pro.monthly_price_cents).toBe(990);
    expect(byId.pro.monthly_credit_micro_usd).toBe(9_900_000);
    expect(byId.team.monthly_price_cents).toBe(3900);
    expect(byId.team.monthly_credit_micro_usd).toBe(39_000_000);
    expect(byId.topup.monthly_price_cents).toBe(0);

    // Exact micro-USD cost math: $3/1M input, $0.30/1M cached, $15/1M output
    const exact1M = calculateTokenCostMicroUsd({
      inputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      outputTokens: 1_000_000,
      inputPer1mMicroUsd: 3_000_000,
      cachedInputPer1mMicroUsd: 300_000,
      outputPer1mMicroUsd: 15_000_000,
    });
    expect(exact1M).toBe(18_300_000); // exact $18.30

    // Single token ceilings to 1 micro_usd (never truncates down to 0)
    const tiny = calculateTokenCostMicroUsd({
      inputTokens: 1,
      outputTokens: 0,
      inputPer1mMicroUsd: 300_000,
      outputPer1mMicroUsd: 1_200_000,
    });
    expect(tiny).toBe(1);

    // Large batch (100M tokens) stays overflow-safe via BigInt
    const huge = calculateTokenCostMicroUsd({
      inputTokens: 100_000_000,
      outputTokens: 10_000_000,
      inputPer1mMicroUsd: 3_000_000,
      outputPer1mMicroUsd: 15_000_000,
    });
    expect(huge).toBe(450_000_000); // exact $450.00

    // Markup helper (1.25x = 12500 bps)
    expect(applyRetailMarkupMicroUsd(1_000_000, 12_500)).toBe(1_250_000);
    expect(applyRetailMarkupMicroUsd(3, 12_500)).toBe(4); // ceil(3.75)

    // Model pricing upsert + readback
    const priced = upsertPlanModelPricing({
      modelId: "anthropic/claude-sonnet-4-5",
      upstreamId: "openrouter",
      upstreamModel: "anthropic/claude-sonnet-4.5",
      protocol: "anthropic-messages",
      inputPer1mMicroUsd: 3_750_000,
      cachedInputPer1mMicroUsd: 375_000,
      outputPer1mMicroUsd: 18_750_000,
      upstreamInPer1mMicroUsd: 3_000_000,
      upstreamOutPer1mMicroUsd: 15_000_000,
      markupBps: 12_500,
      maxOutputTokens: 16_384,
    });
    expect(priced.model_id).toBe("anthropic/claude-sonnet-4-5");
    expect(getPlanModelPricing("anthropic/claude-sonnet-4-5")?.markup_bps).toBe(12_500);
  });

  test("concurrent holdCredits never overdrafts into negative balance, settleHold refunds paid-first idempotently, and releaseExpiredHolds sweeps zombies", async () => {
    const t0 = Date.UTC(2026, 11, 12, 10, 0, 0);
    const acc = getOrCreatePlanAccount({ networkId: netA, ownerUserId: ownerAId, nowMs: t0 });

    // Credit $0.50 promo + $0.50 paid and upgrade to Pro (no daily cap)
    expect(creditAccount({
      networkId: netA,
      ownerUserId: ownerAId,
      idempotencyKey: "seed-promo",
      kind: "admin_adjust",
      creditMicroUsd: 500_000,
      bucket: "promo",
      grantTierId: "pro",
      nowMs: t0,
    }).ok).toBe(true);
    expect(creditAccount({
      networkId: netA,
      ownerUserId: ownerAId,
      idempotencyKey: "seed-paid",
      kind: "payment_topup",
      creditMicroUsd: 500_000,
      bucket: "paid",
      nowMs: t0,
    }).ok).toBe(true);

    // Fire 15 concurrent holds of $0.25 each against $1.00 total -> EXACTLY 4 succeed, 11 fail with 402
    const results = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        Promise.resolve(
          holdCredits({
            requestId: `req_conc_${i}`,
            accountId: acc.account_id,
            tokenId: "pt_test",
            modelId: "anthropic/claude-sonnet-4-5",
            estimatedMicroUsd: 250_000,
            ttlMs: 60_000,
            nowMs: t0,
          }),
        ),
      ),
    );
    const okHolds = results.filter((r) => r.ok);
    const deniedHolds = results.filter((r) => !r.ok);
    expect(okHolds.length).toBe(4);
    expect(deniedHolds.length).toBe(11);
    for (const d of deniedHolds) {
      expect(!d.ok && d.httpStatus === 402 && d.error === "insufficient_balance").toBe(true);
    }

    const afterHolds = getPlanAccountByNetwork(netA, t0)!;
    expect(afterHolds.promo_balance_micro_usd).toBe(0);
    expect(afterHolds.balance_micro_usd).toBe(0);
    expect(afterHolds.held_micro_usd).toBe(1_000_000);

    // First 2 holds used promo ($0.50); next 2 holds used paid ($0.50).
    // Settle hold #2 (which held $0.25 from paid) for actual $0.10 -> refunds $0.15 to PAID!
    const paidHold = okHolds.find((h) => h.ok && h.held_paid_micro_usd === 250_000)!;
    expect(paidHold.ok).toBe(true);
    const s1 = settleHold({
      requestId: paidHold.ok ? paidHold.request_id : "",
      actualMicroUsd: 100_000,
      upstreamCostMicroUsd: 80_000,
      inputTokens: 10_000,
      cachedInputTokens: 2_000,
      outputTokens: 3_000,
      nowMs: t0 + 1_000,
    });
    expect(s1.ok).toBe(true);
    if (s1.ok) {
      expect(s1.idempotent).toBe(false);
      expect(s1.charged_paid_micro_usd).toBe(100_000);
      expect(s1.refunded_micro_usd).toBe(150_000);
    }

    // Duplicate settleHold on same request_id is strictly idempotent (zero double charge/refund)
    const s1Dup = settleHold({
      requestId: paidHold.ok ? paidHold.request_id : "",
      actualMicroUsd: 100_000,
      nowMs: t0 + 2_000,
    });
    expect(s1Dup.ok && s1Dup.idempotent).toBe(true);

    const afterSettle1 = getPlanAccountByNetwork(netA, t0 + 2_000)!;
    expect(afterSettle1.balance_micro_usd).toBe(150_000); // paid refunded!
    expect(afterSettle1.held_micro_usd).toBe(750_000);

    // Over-use settle on a promo hold ($0.25 held, actual $0.35 -> collects extra $0.10 from paid, never negative!)
    const promoHold = okHolds.find((h) => h.ok && h.held_promo_micro_usd === 250_000)!;
    const sOver = settleHold({
      requestId: promoHold.ok ? promoHold.request_id : "",
      actualMicroUsd: 350_000,
      upstreamCostMicroUsd: 280_000,
      nowMs: t0 + 3_000,
    });
    expect(sOver.ok).toBe(true);
    if (sOver.ok) {
      expect(sOver.charged_promo_micro_usd).toBe(250_000);
      expect(sOver.charged_paid_micro_usd).toBe(100_000);
      expect(sOver.balance_after_micro_usd).toBe(50_000);
    }

    // Sweep remaining 2 zombie holds after TTL expiry (t0 + 61s)
    const swept = releaseExpiredHolds(t0 + 61_000);
    expect(swept.released_count).toBe(2);
    expect(swept.refunded_micro_usd).toBe(500_000);

    const finalAcc = getPlanAccountByNetwork(netA, t0 + 61_000)!;
    expect(finalAcc.held_micro_usd).toBe(0);
    expect(finalAcc.promo_balance_micro_usd).toBe(250_000);
    expect(finalAcc.balance_micro_usd).toBe(300_000);

    // Verify ledger recorded upstream_cost_micro_usd for margin audit
    const ledger = listPlanLedger(acc.account_id, 20);
    const usageEntries = ledger.filter((e) => e.kind === "usage_debit");
    expect(usageEntries.length).toBe(2);
    expect(usageEntries.some((e) => e.upstream_cost_micro_usd === 80_000)).toBe(true);
  });

  test("Free Trial enforces 1x per network & per user anti-farming, model allowlist, $0.50 daily cap, and 7-day expiry", () => {
    const t0 = Date.UTC(2026, 11, 12, 8, 0, 0);
    const c1 = claimFreeTrial({ networkId: netA, ownerUserId: ownerAId, nowMs: t0 });
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    expect(c1.granted_micro_usd).toBe(PLAN_FREE_TRIAL_CREDIT_MICRO_USD);
    expect(c1.account.promo_balance_micro_usd).toBe(1_000_000);

    // Repeat claim on same network refused
    const cDupNet = claimFreeTrial({ networkId: netA, ownerUserId: ownerAId, nowMs: t0 + 1000 });
    expect(cDupNet.ok).toBe(false);
    if (!cDupNet.ok) expect(cDupNet.error).toBe("trial_already_claimed");

    // Multi-network farming by same user refused!
    const cFarm = claimFreeTrial({ networkId: netA2, ownerUserId: ownerAId, nowMs: t0 + 2000 });
    expect(cFarm.ok).toBe(false);
    if (!cFarm.ok) expect(cFarm.error).toBe("trial_already_claimed_by_user");

    // Disallowed expensive flagship model refused on Free tier
    const badModel = holdCredits({
      requestId: "req_free_bad_model",
      accountId: c1.account.account_id,
      tokenId: "pt_free",
      modelId: "anthropic/claude-opus-4-1",
      estimatedMicroUsd: 100_000,
      nowMs: t0 + 3000,
    });
    expect(!badModel.ok && badModel.error === "model_not_allowed_for_tier").toBe(true);

    // Allowed cost-effective model hits $0.50 daily cap on 2nd $0.30 hold
    const h1 = holdCredits({
      requestId: "req_free_day1_a",
      accountId: c1.account.account_id,
      tokenId: "pt_free",
      modelId: "deepseek/deepseek-chat",
      estimatedMicroUsd: 300_000,
      nowMs: t0 + 4000,
    });
    expect(h1.ok).toBe(true);
    const h2 = holdCredits({
      requestId: "req_free_day1_b",
      accountId: c1.account.account_id,
      tokenId: "pt_free",
      modelId: "deepseek/deepseek-chat",
      estimatedMicroUsd: 300_000,
      nowMs: t0 + 5000,
    });
    expect(!h2.ok && h2.httpStatus === 402 && h2.error === "daily_cap_exceeded").toBe(true);
    if (!h2.ok) expect(h2.daily_cap_micro_usd).toBe(PLAN_FREE_TRIAL_DAILY_CAP_MICRO_USD);

    // Settle h1 for $0.20 (refunds $0.10 and frees $0.10 of daily cap!) -> $0.30 hold now fits under $0.50 cap
    expect(settleHold({ requestId: "req_free_day1_a", actualMicroUsd: 200_000, nowMs: t0 + 6000 }).ok).toBe(true);
    const h2Retry = holdCredits({
      requestId: "req_free_day1_c",
      accountId: c1.account.account_id,
      tokenId: "pt_free",
      modelId: "deepseek/deepseek-chat",
      estimatedMicroUsd: 300_000,
      nowMs: t0 + 7000,
    });
    expect(h2Retry.ok).toBe(true);
    expect(settleHold({ requestId: "req_free_day1_c", actualMicroUsd: 300_000, nowMs: t0 + 8000 }).ok).toBe(true);

    // After 7 days + 1 second, remaining $0.50 promo balance expires automatically and cannot be held!
    const afterExpiryMs = t0 + PLAN_FREE_TRIAL_DAYS * 24 * 60 * 60 * 1000 + 1000;
    const hExpired = holdCredits({
      requestId: "req_free_after_exp",
      accountId: c1.account.account_id,
      tokenId: "pt_free",
      modelId: "deepseek/deepseek-chat",
      estimatedMicroUsd: 10_000,
      nowMs: afterExpiryMs,
    });
    expect(!hExpired.ok && hExpired.httpStatus === 402 && hExpired.error === "insufficient_balance").toBe(true);
    const expiredAcc = getPlanAccountByNetwork(netA, afterExpiryMs)!;
    expect(expiredAcc.promo_balance_micro_usd).toBe(0);
    const ledger = listPlanLedger(c1.account.account_id, 20);
    expect(ledger.some((e) => e.kind === "promo_expired" && e.delta_promo_micro_usd === -500_000)).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════════
// 3. Virtual Token Lifecycle & Redaction + Concurrent Voucher Redemption
// ════════════════════════════════════════════════════════════════════════

describe("#6148 PR 1 virtual tokens, redaction, and concurrent voucher redemption", () => {
  beforeEach(() => {
    process.env.ANET_PLAN_ENABLED = "1";
    clearPlanTables();
  });

  test("virtual anet_plan_ tokens store only SHA-256 hash, support verify/rotate/revoke, and are redacted across all surfaces", () => {
    const minted = mintPlanToken({ networkId: netA, ownerUserId: ownerAId, label: "prod-fleet" });
    expect(minted.token.startsWith("anet_plan_")).toBe(true);

    // DB must NEVER contain plaintext token
    const dbRow = db.get<{ token_hash: string; token_prefix: string }>(
      "SELECT token_hash, token_prefix FROM plan_tokens WHERE token_id = ?1",
      minted.summary.token_id,
    )!;
    expect(dbRow.token_hash).not.toBe(minted.token);
    expect(dbRow.token_hash.length).toBe(64);
    expect(dbRow.token_prefix.length).toBeLessThan(minted.token.length);

    // Verify succeeds for active token, fails for forged token
    const v1 = verifyPlanToken(minted.token);
    expect(v1.ok && v1.network_id === netA).toBe(true);
    expect(verifyPlanToken("anet_plan_forged_1234567890abcdef").ok).toBe(false);

    // Rotate revokes old token and issues new active token
    const rotated = rotatePlanToken({ networkId: netA, ownerUserId: ownerAId, label: "prod-fleet-v2" });
    expect(rotated.revoked_count).toBe(1);
    expect(rotated.token).not.toBe(minted.token);
    const vOld = verifyPlanToken(minted.token);
    expect(!vOld.ok && vOld.error === "plan_token_revoked").toBe(true);
    expect(verifyPlanToken(rotated.token).ok).toBe(true);

    // Revoke explicitly
    expect(revokePlanToken({ networkId: netA, tokenId: rotated.summary.token_id }).ok).toBe(true);
    const vRev = verifyPlanToken(rotated.token);
    expect(!vRev.ok && vRev.error === "plan_token_revoked").toBe(true);

    // listPlanTokens never contains plaintext or hash
    const listed = listPlanTokens(netA);
    expect(listed.length).toBe(2);
    expect(JSON.stringify(listed)).not.toContain(minted.token);
    expect(JSON.stringify(listed)).not.toContain(rotated.token);
    expect(JSON.stringify(listed)).not.toContain(dbRow.token_hash);

    // Redaction defense-in-depth across redact-tokens, hub-provider-ledger, and model discovery
    const redactedMsg = redactTokens(`key=${minted.token} ok`);
    expect(redactedMsg).toContain("anet_plan_***redacted***");
    expect(redactedMsg).not.toContain(minted.token);

    const sanitizedDiag = sanitizeHubProviderDiagnostic(`Upstream rejected ${minted.token}`);
    expect(sanitizedDiag).toContain("[REDACTED]");
    expect(sanitizedDiag).not.toContain(minted.token);

    const discovered = extractDiscoveredModelsFromJson(
      JSON.stringify({ data: [{ id: "deepseek/deepseek-chat" }, { id: minted.token }] }),
    );
    expect(discovered.models).toEqual(["deepseek/deepseek-chat"]);
  });

  test("single-use voucher redemption prevents concurrent double-spend and enforces expiry", async () => {
    const t0 = Date.UTC(2026, 11, 12, 12, 0, 0);
    const v = createPlanVoucher({
      creditMicroUsd: 9_900_000, // $9.90 Pro
      creditBucket: "paid",
      grantTierId: "pro",
      maxUses: 1,
      codePrefix: "PRO",
      note: "Launch customer #1",
      createdBy: "hubAdmin",
      nowMs: t0,
    });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.code.startsWith("ANET-PRO-")).toBe(true);
    expect(v.voucher.code_hint).toContain("****");
    expect(JSON.stringify(listPlanVouchers(10))).not.toContain(v.code);

    // 10 concurrent redemptions across netA and netB on a 1-use voucher -> EXACTLY 1 succeeds!
    const attempts = await Promise.all([
      ...Array.from({ length: 5 }, () =>
        Promise.resolve(
          redeemPlanVoucher({ code: v.code.toLowerCase(), networkId: netA, ownerUserId: ownerAId, redeemedBy: "ownerA", nowMs: t0 + 100 }),
        ),
      ),
      ...Array.from({ length: 5 }, () =>
        Promise.resolve(
          redeemPlanVoucher({ code: `  ${v.code}  `, networkId: netB, ownerUserId: ownerBId, redeemedBy: "ownerB", nowMs: t0 + 100 }),
        ),
      ),
    ]);
    const wins = attempts.filter((a) => a.ok);
    const losses = attempts.filter((a) => !a.ok);
    expect(wins.length).toBe(1);
    expect(losses.length).toBe(9);
    const winner = wins[0]!;
    if (winner.ok) {
      expect(winner.credited_micro_usd).toBe(9_900_000);
      expect(winner.account.tier_id).toBe("pro");
      expect(winner.account.balance_micro_usd).toBe(9_900_000);
    }

    // Expired voucher returns 410 voucher_expired
    const vExp = createPlanVoucher({
      creditMicroUsd: 5 * MICRO_USD_PER_USD,
      expiresAt: new Date(t0 - 1_000).toISOString(),
      nowMs: t0 - 10_000,
    });
    expect(vExp.ok).toBe(true);
    if (vExp.ok) {
      const rExp = redeemPlanVoucher({
        code: vExp.code,
        networkId: netB,
        ownerUserId: ownerBId,
        redeemedBy: "ownerB",
        nowMs: t0,
      });
      expect(!rExp.ok && rExp.httpStatus === 410 && rExp.error === "voucher_expired").toBe(true);
    }
  });
});

// ════════════════════════════════════════════════════════════════════════
// 4. HTTP Control Plane Auth Matrix & End-to-End Flow
// ════════════════════════════════════════════════════════════════════════

describe("#6148 PR 1 HTTP REST control plane (/api/plan/* & /api/admin/plan/*)", () => {
  beforeEach(() => {
    process.env.ANET_PLAN_ENABLED = "1";
    clearPlanTables();
  });

  test("enforces human-only, owner/admin, cross-network, and Hub-admin boundaries across all PR 1 endpoints", async () => {
    // 1. Unauthenticated -> 401
    expect((await restFetch(null, `/api/plan/account?network_id=${netA}`)).status).toBe(401);

    // 2. Node token -> 403 user_token_required
    const rNode = await restFetch(nodeAToken, `/api/plan/account?network_id=${netA}`);
    expect(rNode.status).toBe(403);
    expect(rNode.body?.error).toBe("user_token_required");

    // 3. Non-admin cannot create or list vouchers -> 403 admin_required
    const rNonAdminCreate = await restFetch(ownerAToken, "/api/admin/plan/vouchers", {
      method: "POST",
      body: JSON.stringify({ credit_micro_usd: 10_000_000 }),
    });
    expect(rNonAdminCreate.status).toBe(403);
    expect(rNonAdminCreate.body?.error).toBe("admin_required");

    // 4. Hub admin mints a $10 USD top-up voucher
    const rAdminVoucher = await restFetch(hubAdminToken, "/api/admin/plan/vouchers", {
      method: "POST",
      body: JSON.stringify({
        credit_micro_usd: 10_000_000,
        credit_bucket: "paid",
        grant_tier_id: "pro",
        max_uses: 1,
        code_prefix: "PRO",
        note: "Global USD Stripe pilot",
      }),
    });
    expect(rAdminVoucher.status).toBe(200);
    expect(rAdminVoucher.cacheControl).toBe("no-store");
    expect(rAdminVoucher.body?.currency).toBe("USD");
    const voucherCode = String(rAdminVoucher.body?.code ?? "");
    expect(voucherCode.startsWith("ANET-PRO-")).toBe(true);

    // 5. Plain member can read GET /api/plan/account, but CANNOT claim trial or redeem or mint tokens
    const rMemRead = await restFetch(memberAToken, `/api/plan/account?network_id=${netA}`);
    expect(rMemRead.status).toBe(200);
    expect(rMemRead.body?.currency).toBe("USD");
    expect(rMemRead.body?.public_base_url).toBe("https://plan.anet.sh/v1");

    const rMemRedeem = await restFetch(memberAToken, "/api/plan/redeem", {
      method: "POST",
      body: JSON.stringify({ network_id: netA, code: voucherCode }),
    });
    expect(rMemRedeem.status).toBe(403);
    expect(rMemRedeem.body?.error).toBe("permission_denied");

    // 6. Cross-network ownerB cannot access netA via query OR body (two defense-in-depth layers -> 403)
    const rCrossQuery = await restFetch(ownerBToken, `/api/plan/account?network_id=${netA}`);
    expect(rCrossQuery.status).toBe(403);
    const rCrossBody = await restFetch(ownerBToken, "/api/plan/redeem", {
      method: "POST",
      body: JSON.stringify({ network_id: netA, code: voucherCode }),
    });
    expect(rCrossBody.status).toBe(403);
    expect(rCrossBody.body?.error).toBe("cross_network_forbidden");

    // 7. OwnerA claims Free Trial -> redeems $10 Pro voucher -> mints, rotates & revokes virtual token
    const rTrial = await restFetch(ownerAToken, "/api/plan/trial/claim", {
      method: "POST",
      body: JSON.stringify({ network_id: netA }),
    });
    expect(rTrial.status).toBe(200);
    expect(rTrial.body?.granted_micro_usd).toBe(1_000_000);

    const rRedeem = await restFetch(ownerAToken, "/api/plan/redeem", {
      method: "POST",
      body: JSON.stringify({ network_id: netA, code: voucherCode }),
    });
    expect(rRedeem.status).toBe(200);
    expect(rRedeem.body?.account?.tier_id).toBe("pro");
    expect(rRedeem.body?.account?.promo_balance_micro_usd).toBe(1_000_000);
    expect(rRedeem.body?.account?.balance_micro_usd).toBe(10_000_000);

    const rMint = await restFetch(ownerAToken, "/api/plan/tokens", {
      method: "POST",
      body: JSON.stringify({ network_id: netA, label: "primary" }),
    });
    expect(rMint.status).toBe(200);
    const tok1 = String(rMint.body?.token ?? "");
    expect(tok1.startsWith("anet_plan_")).toBe(true);

    const rRot = await restFetch(ownerAToken, "/api/plan/tokens/rotate", {
      method: "POST",
      body: JSON.stringify({ network_id: netA, label: "rotated" }),
    });
    expect(rRot.status).toBe(200);
    expect(rRot.body?.revoked_count).toBe(1);
    const tok2Id = String(rRot.body?.token_info?.token_id ?? "");

    const rDel = await restFetch(ownerAToken, `/api/plan/tokens/${tok2Id}?network_id=${netA}`, {
      method: "DELETE",
    });
    expect(rDel.status).toBe(200);
    expect(rDel.body?.revoked).toBe(true);

    // Final account view has USD balance, ledger entries, and zero plaintext tokens/vouchers
    const rFinal = await restFetch(ownerAToken, `/api/plan/account?network_id=${netA}`);
    expect(rFinal.status).toBe(200);
    expect(rFinal.body?.account?.total_available_micro_usd).toBe(11_000_000);
    expect(rFinal.body?.ledger?.length).toBe(2);
    expect(rFinal.text).not.toContain(tok1);
    expect(rFinal.text).not.toContain(voucherCode);
  });
});

// ════════════════════════════════════════════════════════════════════════
// 5. PostgreSQL Dual-Stack SQL Translation Parity (Zero Dialect Warnings)
// ════════════════════════════════════════════════════════════════════════

describe("#6148 PR 1 PostgreSQL SQL translation parity", () => {
  test("PLAN_SCHEMA_DDL and core conditional mutations translate to PostgreSQL with zero SQLite dialect warnings", () => {
    const queries = [
      PLAN_SCHEMA_DDL,
      `INSERT INTO plan_tiers (
         tier_id, name, monthly_price_cents, monthly_credit_micro_usd,
         rpm_limit, tpm_limit, daily_cap_micro_usd, allowed_models_json, enabled, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9)
       ON CONFLICT(tier_id) DO NOTHING`,
      `UPDATE plan_accounts
          SET promo_balance_micro_usd = promo_balance_micro_usd - ?1,
              balance_micro_usd = balance_micro_usd - ?2,
              held_micro_usd = held_micro_usd + ?3,
              daily_spent_day = ?4,
              daily_spent_micro_usd = ?5,
              updated_at = ?6
        WHERE account_id = ?7
          AND status = 'active'
          AND promo_balance_micro_usd >= ?8
          AND balance_micro_usd >= ?9`,
      `UPDATE plan_vouchers SET used_count = used_count + 1 WHERE voucher_id = ?1 AND used_count < max_uses`,
    ];

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const translated = queries.map((q) => sqliteToPostgres(q));
      expect(translated[0]).toContain("BIGINT");
      expect(translated[0]).toContain("CREATE TABLE IF NOT EXISTS plan_accounts");
      expect(translated[2]).toContain("$9");
      expect(translated[3]).toContain("$1");
    } finally {
      console.warn = origWarn;
    }
    expect(warnings).toEqual([]);
  });
});
