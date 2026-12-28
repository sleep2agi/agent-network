// #6917 (parent #6148 PR 2) — ANet Token Plan virtual tokens, vouchers & controlled REST tests.
import "./require-explicit-test-db";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";
import { sqliteToPostgres } from "./db-adapter.js";
import { verifyPlanToken } from "./plan-tokens.js";
import { createPlanVoucher, redeemPlanVoucher } from "./plan-vouchers.js";

const PW = "PlanRestPassw0rd!9";
let hub: ReturnType<typeof Bun.serve> | null = null;
let BASE = "";
let adminTok = "";
let ownerATok = "";
let memberATok = "";
let ownerBTok = "";
let nodeATok = "";
let netA = "";
let netB = "";
let ownerAId = "";

async function api(
  method: string,
  path: string,
  token: string | null,
  body?: unknown,
): Promise<{ status: number; json: any; text: string; headers: Headers }> {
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

beforeAll(async () => {
  const suffix = Date.now();
  const adminReg = register(`plan_admin_${suffix}`, PW, undefined, "Plan Admin");
  adminTok = adminReg.token!;

  const ownerAReg = register(`plan_owner_a_${suffix}`, PW, undefined, "Owner A");
  ownerATok = ownerAReg.token!;
  ownerAId = ownerAReg.user!.user_id;
  netA = ownerAReg.network_id!;

  const memberAReg = register(`plan_member_a_${suffix}`, PW, undefined, "Member A");
  memberATok = memberAReg.token!;
  addNetworkMember(netA, memberAReg.user!.user_id, "member");

  const ownerBReg = register(`plan_owner_b_${suffix}`, PW, undefined, "Owner B");
  ownerBTok = ownerBReg.token!;
  netB = ownerBReg.network_id!;

  nodeATok = createNetworkTokenForNode(ownerAId, netA, `plan-node-${suffix}`, `node_plan_${suffix}`).token!;

  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub!.port}`;
});

afterEach(() => {
  delete process.env.ANET_PLAN_ENABLED;
});

afterAll(() => {
  delete process.env.ANET_PLAN_ENABLED;
  hub?.stop(true);
});

describe("#6917 default-off gate (ANET_PLAN_ENABLED=0)", () => {
  test("all /api/plan/* and /api/admin/plan/* routes return 404 plan_disabled when disabled", async () => {
    delete process.env.ANET_PLAN_ENABLED;
    for (const [m, p, tok, body] of [
      ["GET", `/api/plan/account?network_id=${netA}`, ownerATok, undefined],
      ["GET", `/api/plan/tokens?network_id=${netA}`, ownerATok, undefined],
      ["POST", "/api/plan/tokens", ownerATok, { network_id: netA }],
      ["POST", "/api/plan/redeem", ownerATok, { network_id: netA, code: "ANET-PRO-XXXX-XXXX" }],
      ["GET", "/api/admin/plan/vouchers", adminTok, undefined],
      ["POST", "/api/admin/plan/vouchers", adminTok, { credit_micro_usd: 1_000_000 }],
    ] as const) {
      const r = await api(m, p, tok, body);
      expect(r.status).toBe(404);
      expect(r.json).toEqual({ ok: false, error: "plan_disabled" });
      expect(r.headers.get("cache-control")).toBe("private, no-store");
    }
  });
});

describe("#6917 strict auth, allowQueryToken:false & cross-network isolation", () => {
  test("rejects missing auth, query-string ?token=, invalid tokens, and node tokens", async () => {
    process.env.ANET_PLAN_ENABLED = "1";

    const noAuth = await api("GET", `/api/plan/account?network_id=${netA}`, null);
    expect(noAuth.status).toBe(401);
    expect(noAuth.json.error).toBe("auth_required");
    expect(noAuth.headers.get("cache-control")).toBe("private, no-store");

    // Query-string token MUST be rejected (allowQueryToken: false)
    const queryTok = await api("GET", `/api/plan/account?network_id=${netA}&token=${encodeURIComponent(ownerATok)}`, null);
    expect(queryTok.status).toBe(401);
    expect(queryTok.json.error).toBe("auth_required");

    const badTok = await api("GET", `/api/plan/account?network_id=${netA}`, "utok_invalid_0000000000000000");
    expect(badTok.status).toBe(401);
    expect(badTok.json.error).toBe("invalid_token");

    const nodeCred = await api("GET", `/api/plan/account?network_id=${netA}`, nodeATok);
    expect(nodeCred.status).toBe(403);
    expect(nodeCred.json.error).toBe("user_token_required");
  });

  test("enforces admin_required, cross-network 403, and owner/admin role boundaries", async () => {
    process.env.ANET_PLAN_ENABLED = "1";

    // Non-admin rejected on /api/admin/plan/vouchers
    expect((await api("GET", "/api/admin/plan/vouchers", ownerATok)).status).toBe(403);
    expect((await api("POST", "/api/admin/plan/vouchers", ownerATok, { credit_micro_usd: 1_000_000 })).status).toBe(403);

    // Cross-network user (ownerB) gets 403 on all netA endpoints
    expect((await api("GET", `/api/plan/account?network_id=${netA}`, ownerBTok)).status).toBe(403);
    expect((await api("GET", `/api/plan/tokens?network_id=${netA}`, ownerBTok)).status).toBe(403);
    expect((await api("POST", "/api/plan/tokens", ownerBTok, { network_id: netA })).status).toBe(403);
    expect((await api("POST", "/api/plan/redeem", ownerBTok, { network_id: netA, code: "ANET-PRO-2222-3333" })).status).toBe(403);

    // Network member can read account overview, but cannot manage tokens or redeem vouchers
    const memberRead = await api("GET", `/api/plan/account?network_id=${netA}`, memberATok);
    expect(memberRead.status).toBe(200);
    expect(memberRead.json.ok).toBe(true);
    expect(memberRead.json.network_id).toBe(netA);

    expect((await api("GET", `/api/plan/tokens?network_id=${netA}`, memberATok)).status).toBe(403);
    expect((await api("POST", "/api/plan/tokens", memberATok, { network_id: netA })).status).toBe(403);
    const memberRedeem = await api("POST", "/api/plan/redeem", memberATok, { network_id: netA, code: "ANET-PRO-2222-3333" });
    expect(memberRedeem.status).toBe(403);
    expect(memberRedeem.json.error).toBe("owner_required");
  });
});

describe("#6917 virtual tokens CRUD, hash-only storage & revocation", () => {
  test("issues anet_plan_<8>_<32>, stores only SHA-256 hash, lists safely, and revokes cleanly", async () => {
    process.env.ANET_PLAN_ENABLED = "1";

    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const pastIso = new Date(Date.now() - 60_000).toISOString();

    const badExp = await api("POST", "/api/plan/tokens", ownerATok, { network_id: netA, expires_at: pastIso });
    expect(badExp.status).toBe(400);
    expect(badExp.json.error).toBe("invalid_expires_at");

    const created = await api("POST", "/api/plan/tokens", ownerATok, {
      network_id: netA,
      label: "Primary Gateway",
      expires_at: futureIso,
    });
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("private, no-store");
    const plaintext: string = created.json.plaintext;
    const tokenId: string = created.json.token.token_id;
    expect(plaintext).toMatch(/^anet_plan_[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(created.json.token.token_prefix).toBe(plaintext.slice(0, 18));

    // DB stores only SHA-256 hash — plaintext never persisted
    const dbRow = db.get<{ token_hash: string; token_prefix: string }>(
      "SELECT token_hash, token_prefix FROM plan_tokens WHERE token_id = ?1",
      tokenId,
    )!;
    expect(dbRow.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(dbRow.token_hash).not.toBe(plaintext);
    expect(verifyPlanToken(plaintext)?.token_id).toBe(tokenId);
    expect(verifyPlanToken(plaintext, Date.parse(futureIso) + 1)).toBeNull();

    // GET /api/plan/tokens never leaks plaintext or token_hash
    const listed = await api("GET", `/api/plan/tokens?network_id=${netA}`, ownerATok);
    expect(listed.status).toBe(200);
    expect(listed.text).not.toContain(plaintext);
    expect(listed.text).not.toContain(dbRow.token_hash);
    expect(listed.json.tokens.some((t: any) => t.token_id === tokenId)).toBe(true);

    // Cross-network revoke denied (403) and wrong-network revoke returns 404
    expect((await api("DELETE", `/api/plan/tokens/${tokenId}?network_id=${netA}`, ownerBTok)).status).toBe(403);
    expect((await api("DELETE", `/api/plan/tokens/${tokenId}?network_id=${netB}`, ownerBTok)).status).toBe(404);

    // Owner revokes -> verifyPlanToken immediately returns null; replay is idempotent
    const rev1 = await api("DELETE", `/api/plan/tokens/${tokenId}?network_id=${netA}`, ownerATok);
    expect(rev1.status).toBe(200);
    expect(rev1.json).toEqual({ ok: true, revoked: true });
    expect(verifyPlanToken(plaintext)).toBeNull();

    const rev2 = await api("DELETE", `/api/plan/tokens/${tokenId}?network_id=${netA}`, ownerATok);
    expect(rev2.status).toBe(200);
    expect(rev2.json.alreadyRevoked).toBe(true);
  });
});

describe("#6917 Day 1 vouchers issue, atomic redeem & anti-double-spend", () => {
  test("admin issues hashed voucher, owner redeems once to credit & upgrade tier, replay/exhausted rejected", async () => {
    process.env.ANET_PLAN_ENABLED = "1";

    const issued = await api("POST", "/api/admin/plan/vouchers", adminTok, {
      credit_micro_usd: 9_900_000,
      credit_bucket: "paid",
      grant_tier_id: "pro",
      max_uses: 1,
      note: "Seed customer wire #1",
    });
    expect(issued.status).toBe(201);
    const code: string = issued.json.code;
    const voucherId: string = issued.json.voucher.voucher_id;
    expect(code).toMatch(/^ANET-PRO-[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/);
    expect(issued.json.voucher.code_hint).toContain("****");

    // Admin list never leaks code or code_hash
    const listRes = await api("GET", "/api/admin/plan/vouchers", adminTok);
    expect(listRes.status).toBe(200);
    expect(listRes.text).not.toContain(code);
    expect(listRes.json.vouchers.some((v: any) => v.voucher_id === voucherId && v.code_hash === undefined)).toBe(true);

    // Owner A redeems with lowercase + whitespace normalization
    const red1 = await api("POST", "/api/plan/redeem", ownerATok, { network_id: netA, code: `  ${code.toLowerCase()}  ` });
    expect(red1.status).toBe(200);
    expect(red1.json.ok).toBe(true);
    expect(red1.json.creditMicroUsd).toBe(9_900_000);
    expect(red1.json.tierId).toBe("pro");
    expect(red1.json.balanceAfterMicroUsd).toBe(9_900_000);

    // Ledger row recorded idempotently with voucher:<redemptionId>
    const ledgerRow = db.get<{ idempotency_key: string; kind: string; delta_paid_micro_usd: number }>(
      "SELECT idempotency_key, kind, delta_paid_micro_usd FROM plan_ledger WHERE idempotency_key = ?1",
      `voucher:${red1.json.redemptionId}`,
    )!;
    expect(ledgerRow.kind).toBe("voucher_redeem");
    expect(Number(ledgerRow.delta_paid_micro_usd)).toBe(9_900_000);

    // Account overview reflects credit & upgraded tier
    const acct = await api("GET", `/api/plan/account?network_id=${netA}`, ownerATok);
    expect(acct.status).toBe(200);
    expect(acct.json.account.tier_id).toBe("pro");
    expect(acct.json.account.balance_micro_usd).toBe(9_900_000);
    expect(acct.json.tier.tier_id).toBe("pro");

    // Same account replay -> 409 voucher_already_redeemed
    const dup = await api("POST", "/api/plan/redeem", ownerATok, { network_id: netA, code });
    expect(dup.status).toBe(409);
    expect(dup.json.error).toBe("voucher_already_redeemed");

    // Different network on exhausted 1-use voucher -> 409 voucher_exhausted
    const exh = await api("POST", "/api/plan/redeem", ownerBTok, { network_id: netB, code });
    expect(exh.status).toBe(409);
    expect(exh.json.error).toBe("voucher_exhausted");
  });

  test("burst redemption enforces exact max_uses with zero overspend and rejects expired vouchers", () => {
    const t0 = Date.parse("2026-12-28T10:00:00.000Z");
    const v = createPlanVoucher({
      creditMicroUsd: 500_000,
      creditBucket: "promo",
      maxUses: 2,
      expiresAt: new Date(t0 + 60_000).toISOString(),
      createdBy: "u_admin",
      nowMs: t0,
    });
    expect(v.ok).toBe(true);
    if (!v.ok) return;

    let okCount = 0;
    let exhaustedCount = 0;
    for (let i = 0; i < 10; i++) {
      const r = redeemPlanVoucher({
        code: v.code,
        networkId: `net_burst_${i}_${t0}`,
        ownerUserId: `u_burst_${i}`,
        redeemedBy: `u_burst_${i}`,
        nowMs: t0 + 1_000,
      });
      if (r.ok) okCount++;
      else {
        expect(r.error).toBe("voucher_exhausted");
        exhaustedCount++;
      }
    }
    expect(okCount).toBe(2);
    expect(exhaustedCount).toBe(8);

    // Expired voucher rejected
    const vExp = createPlanVoucher({
      creditMicroUsd: 100_000,
      maxUses: 5,
      expiresAt: new Date(t0 + 1_000).toISOString(),
      createdBy: "u_admin",
      nowMs: t0,
    });
    expect(vExp.ok).toBe(true);
    if (vExp.ok) {
      const late = redeemPlanVoucher({
        code: vExp.code,
        networkId: `net_late_${t0}`,
        ownerUserId: "u_late",
        redeemedBy: "u_late",
        nowMs: t0 + 5_000,
      });
      expect(late).toEqual({ ok: false, error: "voucher_expired" });
    }
  });
});

describe("#6917 PG dual-stack dialect guard", () => {
  test("plan-tokens.ts, plan-vouchers.ts, plan-rest.ts contain zero forbidden SQLite-only dialect constructs", () => {
    for (const file of ["plan-tokens.ts", "plan-vouchers.ts", "plan-rest.ts"]) {
      const src = readFileSync(join(import.meta.dir, file), "utf8");
      expect(src).not.toMatch(/\bjulianday\b|\bjson_extract\b|datetime\s*\(|\b_?rowid_?\b/i);
      expect(src).not.toMatch(/searchParams\.get\(\s*["']token["']\s*\)/);
    }
    const samplePg = sqliteToPostgres(
      "UPDATE plan_vouchers SET used_count = used_count + 1 WHERE voucher_id = ?1 AND used_count < max_uses",
    );
    expect(samplePg).toContain("$1");
    expect(samplePg).not.toContain("?1");
  });
});
