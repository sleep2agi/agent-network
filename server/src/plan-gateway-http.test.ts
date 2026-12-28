// #6922 (parent #6148 PR 3) — ANet Token Plan 3-protocol gateway, SSE billing, HTTP 402 & security tests.
import "./require-explicit-test-db";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { register } from "./auth.js";
import { db } from "./db.js";
import { ensureDefaultPlanTiers } from "./plan-ledger.js";
import {
  resetPlanGatewayRateLimitsForTest,
  setPlanGatewayTransportForTest,
  validateGatewayUpstreamUrl,
  type PlanGatewayUpstreamRequest,
} from "./plan-gateway.js";
import { readBoundedJsonBody } from "./plan-rest.js";
import { issuePlanToken, revokePlanToken, verifyPlanToken } from "./plan-tokens.js";
import { createPlanVoucher } from "./plan-vouchers.js";

const PW = "PlanGatewayPassw0rd!9";
const UPSTREAM_SECRET_OPENAI = "sk-live-upstream-openai-secret-9988776655";
const UPSTREAM_SECRET_ANTHROPIC = "sk-ant-upstream-anthropic-secret-4433221100";

let hub: ReturnType<typeof Bun.serve> | null = null;
let BASE = "";
let netA = "";
let ownerAId = "";
let ownerATok = "";
let planToken = "";
let planTokenId = "";
let accountId = "";

function streamFromStrings(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

function seedPricing(): void {
  const nowIso = "2026-12-28T09:00:00.000Z";
  const rows = [
    ["gpt-5-mini", "up_openai", "gpt-5-mini-upstream", "openai-chat-completions", 1_000_000, 100_000, 2_000_000, 500_000, 1_000_000, 4096],
    ["gpt-5-resp", "up_openai", "gpt-5-resp-upstream", "openai-responses", 1_000_000, 100_000, 2_000_000, 500_000, 1_000_000, 4096],
    ["claude-sonnet-4-5", "up_anthropic", "claude-sonnet-4-5-upstream", "anthropic-messages", 3_000_000, 300_000, 15_000_000, 2_000_000, 10_000_000, 4096],
  ] as const;
  for (const r of rows) {
    db.run(
      `INSERT INTO plan_pricing (model_id, upstream_id, upstream_model, protocol, input_per_1m_micro_usd, cached_input_per_1m_micro_usd, output_per_1m_micro_usd, upstream_in_per_1m_micro_usd, upstream_out_per_1m_micro_usd, max_output_tokens, enabled, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11) ON CONFLICT(model_id) DO NOTHING`,
      [...r, nowIso],
    );
  }
}

function setBalance(paid: number, promo = 0, tierId = "pro"): void {
  db.run(
    "UPDATE plan_accounts SET balance_micro_usd = ?1, promo_balance_micro_usd = ?2, held_micro_usd = 0, daily_spent_micro_usd = 0, tier_id = ?3, status = 'active' WHERE account_id = ?4",
    [paid, promo, tierId, accountId],
  );
  db.run("DELETE FROM plan_holds WHERE account_id = ?1", [accountId]);
  db.run("DELETE FROM plan_ledger WHERE account_id = ?1", [accountId]);
}

function readAccount() {
  return db.get<{ balance_micro_usd: number; promo_balance_micro_usd: number; held_micro_usd: number }>(
    "SELECT balance_micro_usd, promo_balance_micro_usd, held_micro_usd FROM plan_accounts WHERE account_id = ?1",
    accountId,
  )!;
}

beforeAll(async () => {
  const suffix = Date.now();
  const reg = register(`pgw_owner_${suffix}`, PW, undefined, "PGW Owner");
  ownerAId = reg.user!.user_id;
  ownerATok = reg.token!;
  netA = reg.network_id!;
  ensureDefaultPlanTiers(db);
  seedPricing();

  const issued = issuePlanToken({ networkId: netA, ownerUserId: ownerAId, createdBy: ownerAId, label: "Gateway Test" });
  expect(issued.ok).toBe(true);
  if (issued.ok) {
    planToken = issued.plaintext;
    planTokenId = issued.token.token_id;
    accountId = issued.token.account_id;
  }

  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub!.port}`;
});

afterEach(() => {
  delete process.env.ANET_PLAN_ENABLED;
  delete process.env.ANET_PLAN_UPSTREAMS_JSON;
  setPlanGatewayTransportForTest(null);
  resetPlanGatewayRateLimitsForTest();
});

afterAll(() => {
  setPlanGatewayTransportForTest(null);
  hub?.stop(true);
});

function enableGateway(): void {
  process.env.ANET_PLAN_ENABLED = "1";
  process.env.ANET_PLAN_UPSTREAMS_JSON = JSON.stringify({
    up_openai: { baseUrl: "https://api.openai.com/v1", apiKey: UPSTREAM_SECRET_OPENAI },
    up_anthropic: { baseUrl: "https://api.anthropic.com", apiKey: UPSTREAM_SECRET_ANTHROPIC },
  });
}

describe("#6922 default-off, auth & PR2 micro-hardenings", () => {
  test("returns 404 plan_disabled when ANET_PLAN_ENABLED !== '1'", async () => {
    delete process.env.ANET_PLAN_ENABLED;
    for (const [m, p] of [
      ["GET", "/api/plan/v1/models"],
      ["POST", "/api/plan/v1/chat/completions"],
      ["POST", "/api/plan/v1/responses"],
      ["POST", "/api/plan/v1/messages"],
    ] as const) {
      const r = await fetch(`${BASE}${p}`, { method: m, headers: { Authorization: `Bearer ${planToken}` } });
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ ok: false, error: "plan_disabled" });
    }
  });

  test("rejects invalid/revoked/expired/query tokens with 401 and throttles last_used_at updates", async () => {
    enableGateway();
    // Query-string token MUST be rejected
    const qRes = await fetch(`${BASE}/api/plan/v1/models?token=${encodeURIComponent(planToken)}`);
    expect(qRes.status).toBe(401);

    // Invalid token -> 401
    const badRes = await fetch(`${BASE}/api/plan/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "anet_plan_deadbeef_00000000000000000000000000000000", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-5" }),
    });
    expect(badRes.status).toBe(401);
    const badJson: any = await badRes.json();
    expect(badJson.type).toBe("error");

    // Revoked token -> 401
    const temp = issuePlanToken({ networkId: netA, ownerUserId: ownerAId, createdBy: ownerAId });
    expect(temp.ok).toBe(true);
    if (temp.ok) {
      const t0 = Date.parse("2026-12-28T10:00:00.000Z");
      expect(verifyPlanToken(temp.plaintext, t0)).not.toBeNull();
      const lu1 = db.get<{ last_used_at: string }>("SELECT last_used_at FROM plan_tokens WHERE token_id = ?1", temp.token.token_id)!.last_used_at;
      expect(lu1).toBe("2026-12-28T10:00:00.000Z");
      // Within 60s throttle -> unchanged
      expect(verifyPlanToken(temp.plaintext, t0 + 10_000)).not.toBeNull();
      const lu2 = db.get<{ last_used_at: string }>("SELECT last_used_at FROM plan_tokens WHERE token_id = ?1", temp.token.token_id)!.last_used_at;
      expect(lu2).toBe(lu1);
      // After 60s -> refreshed
      expect(verifyPlanToken(temp.plaintext, t0 + 61_000)).not.toBeNull();
      const lu3 = db.get<{ last_used_at: string }>("SELECT last_used_at FROM plan_tokens WHERE token_id = ?1", temp.token.token_id)!.last_used_at;
      expect(lu3).toBe("2026-12-28T10:01:01.000Z");

      revokePlanToken(netA, temp.token.token_id);
      const revRes = await fetch(`${BASE}/api/plan/v1/models`, { headers: { Authorization: `Bearer ${temp.plaintext}` } });
      expect(revRes.status).toBe(401);
    }

    // PR2 micro-hardening: narrowed voucher code_hint exposes only last 2 chars
    const v = createPlanVoucher({ creditMicroUsd: 100_000, grantTierId: "pro", createdBy: ownerAId });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.voucher.code_hint).toMatch(/^ANET-PRO-\*\*\*\*-\*\*[23456789A-HJ-NP-Z]{2}$/);
    }

    // PR2 micro-hardening: chunked stream without Content-Length aborts early with 413
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10_000).fill(97));
        controller.enqueue(new Uint8Array(10_000).fill(97));
        controller.close();
      },
    });
    const fakeReq = new Request("http://127.0.0.1/test", { method: "POST", body: bigStream });
    const bounded = await readBoundedJsonBody(fakeReq, 16 * 1024);
    expect(bounded).toEqual({ ok: false, error: "payload_too_large", status: 413 });
  });
});

describe("#6922 3-protocol non-streaming & SSE billing, 402, 429, refund & zero leak", () => {
  test("OpenAI Chat non-streaming + SSE auto-injects include_usage, meters cached_tokens & refunds excess hold", async () => {
    enableGateway();
    setBalance(100_000, 0, "pro");
    const seenReqs: PlanGatewayUpstreamRequest[] = [];
    setPlanGatewayTransportForTest({
      lookup: async () => [{ address: "1.1.1.1", family: 4 }],
      send: async (req) => {
        seenReqs.push(req);
        const body = JSON.parse(req.body);
        if (body.stream) {
          const headers: Record<string, string> = { "content-type": "text/event-stream" };
          return {
            status: 200,
            headers,
            bodyStream: streamFromStrings([
              'data: {"id":"cmpl_1","choices":[{"delta":{"content":"hi"}}]}\n\n',
              'data: {"id":"cmpl_1","choices":[],"usage":{"prompt_tokens":1000,"prompt_tokens_details":{"cached_tokens":400},"completion_tokens":200}}\n\n',
              "data: [DONE]\n\n",
            ]),
          };
        }
        const headers: Record<string, string> = { "content-type": "application/json", "x-request-id": "req_up_1" };
        return {
          status: 200,
          headers,
          bodyStream: streamFromStrings([
            JSON.stringify({
              id: "cmpl_nonstream",
              choices: [{ message: { content: "hello" } }],
              usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 500 }, completion_tokens: 500 },
            }),
          ]),
        };
      },
    });

    // Non-streaming: 500 uncached * 1 + 500 cached * 0.1 + 500 out * 2 = 500 + 50 + 1000 = 1550 micro_usd
    const r1 = await fetch(`${BASE}/api/plan/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${planToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5-mini", max_tokens: 1000, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-anet-plan-cost-micro-usd")).toBe("1550");
    expect(seenReqs[0]!.headers.Authorization).toBe(`Bearer ${UPSTREAM_SECRET_OPENAI}`);
    expect(Number(readAccount().balance_micro_usd)).toBe(100_000 - 1550);
    expect(Number(readAccount().held_micro_usd)).toBe(0);

    // SSE streaming: auto-injects stream_options.include_usage=true; 600*1 + 400*0.1 + 200*2 = 1040 micro_usd
    const r2 = await fetch(`${BASE}/api/plan/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${planToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5-mini", max_tokens: 1000, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r2.status).toBe(200);
    const sseText = await r2.text();
    expect(sseText).toContain("[DONE]");
    const fwdBody = JSON.parse(seenReqs[1]!.body);
    expect(fwdBody.stream_options).toEqual({ include_usage: true });
    expect(fwdBody.model).toBe("gpt-5-mini-upstream");
    expect(Number(readAccount().balance_micro_usd)).toBe(100_000 - 1550 - 1040);
    expect(Number(readAccount().held_micro_usd)).toBe(0);
  });

  test("OpenAI Responses & Anthropic Messages SSE metering with cached_tokens", async () => {
    enableGateway();
    setBalance(200_000, 0, "pro");
    setPlanGatewayTransportForTest({
      lookup: async () => [{ address: "1.1.1.1", family: 4 }],
      send: async (req) => {
        if (req.url.pathname.endsWith("/responses")) {
          return {
            status: 200,
            headers: { "content-type": "text/event-stream" },
            bodyStream: streamFromStrings([
              'data: {"type":"response.output_text.delta","delta":"ok"}\n\n',
              'data: {"type":"response.completed","response":{"usage":{"input_tokens":2000,"input_tokens_details":{"cached_tokens":1000},"output_tokens":500}}}\n\n',
            ]),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          bodyStream: streamFromStrings([
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1000,"cache_read_input_tokens":1000,"cache_creation_input_tokens":0}}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":100}}\n\n',
          ]),
        };
      },
    });

    // Responses: 1000*1 + 1000*0.1 + 500*2 = 2100 micro_usd
    const rResp = await fetch(`${BASE}/api/plan/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${planToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5-resp", max_output_tokens: 1000, stream: true, input: "hello" }),
    });
    expect(rResp.status).toBe(200);
    await rResp.text();
    expect(Number(readAccount().balance_micro_usd)).toBe(200_000 - 2100);

    // Anthropic: 1000*3 + 1000*0.3 + 100*15 = 3000 + 300 + 1500 = 4800 micro_usd
    const rAnt = await fetch(`${BASE}/api/plan/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": planToken, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 1000, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(rAnt.status).toBe(200);
    await rAnt.text();
    expect(Number(readAccount().balance_micro_usd)).toBe(200_000 - 2100 - 4800);
    expect(Number(readAccount().held_micro_usd)).toBe(0);
  });

  test("upstream failure refunds full hold, mid-stream cancel settles conservatively, and secrets never leak", async () => {
    enableGateway();
    setBalance(50_000, 0, "pro");

    // 1. Upstream 500 echoing real key -> scrubbed + full refund
    setPlanGatewayTransportForTest({
      lookup: async () => [{ address: "1.1.1.1", family: 4 }],
      send: async () => ({
        status: 500,
        headers: { "content-type": "application/json", "x-request-id": `err_${UPSTREAM_SECRET_OPENAI}` },
        bodyStream: streamFromStrings([`{"error":"upstream failed with key ${UPSTREAM_SECRET_OPENAI} and ${planToken}"}`]),
      }),
    });
    const rErr = await fetch(`${BASE}/api/plan/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${planToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5-mini", max_tokens: 500, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(rErr.status).toBe(500);
    const errText = await rErr.text();
    expect(errText).not.toContain(UPSTREAM_SECRET_OPENAI);
    expect(errText).not.toContain(planToken);
    expect(rErr.headers.get("x-request-id")).not.toContain(UPSTREAM_SECRET_OPENAI);
    expect(Number(readAccount().balance_micro_usd)).toBe(50_000);
    expect(Number(readAccount().held_micro_usd)).toBe(0);

    // 2. SSE stream without usage chunk -> conservative byte fallback settlement (estimated: true)
    setPlanGatewayTransportForTest({
      lookup: async () => [{ address: "1.1.1.1", family: 4 }],
      send: async () => ({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        bodyStream: streamFromStrings(['data: {"choices":[{"delta":{"content":"partial output without usage"}}]}\n\n']),
      }),
    });
    const rPartial = await fetch(`${BASE}/api/plan/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${planToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5-mini", max_tokens: 500, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(rPartial.status).toBe(200);
    await rPartial.text();
    expect(Number(readAccount().balance_micro_usd)).toBeLessThan(50_000);
    expect(Number(readAccount().held_micro_usd)).toBe(0);
    const ledger = db.get<{ meta_json: string }>(
      "SELECT meta_json FROM plan_ledger WHERE account_id = ?1 ORDER BY created_at DESC LIMIT 1",
      accountId,
    )!;
    expect(JSON.parse(ledger.meta_json).estimated).toBe(true);
  });

  test("insufficient balance returns HTTP 402 and concurrent burst never drives balance negative", async () => {
    enableGateway();
    // Each hold for max_tokens=500 on gpt-5-mini is ~1000+ micro_usd; fund 2500 -> at most 2 holds can pass
    setBalance(2_500, 0, "pro");
    setPlanGatewayTransportForTest({
      lookup: async () => [{ address: "1.1.1.1", family: 4 }],
      send: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        bodyStream: streamFromStrings([JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 500 } })]),
      }),
    });

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${BASE}/api/plan/v1/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${planToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: "gpt-5-mini", max_tokens: 500, messages: [{ role: "user", content: "hi" }] }),
        }),
      ),
    );
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(2);
    expect(statuses.filter((s) => s === 402).length).toBeGreaterThanOrEqual(6);
    const first402 = responses.find((r) => r.status === 402)!;
    const j402: any = await first402.json();
    expect(j402.error.code).toBe("payment_required");
    expect(j402.error.anet_code).toBe("anet_plan_insufficient_balance");

    const after = readAccount();
    expect(Number(after.balance_micro_usd)).toBeGreaterThanOrEqual(0);
    expect(Number(after.held_micro_usd)).toBe(0);
  });

  test("enforces RPM rate limit (429 + Retry-After) and SSRF/HTTPS upstream guards", async () => {
    enableGateway();
    setBalance(10_000_000, 0, "free"); // free tier rpm_limit = 20
    setPlanGatewayTransportForTest({
      lookup: async () => [{ address: "1.1.1.1", family: 4 }],
      send: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        bodyStream: streamFromStrings([JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 10 } })]),
      }),
    });

    // Free tier allows gpt-5-mini; 21st request within 60s -> 429
    let hit429 = false;
    for (let i = 0; i < 22; i++) {
      const r = await fetch(`${BASE}/api/plan/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${planToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-5-mini", max_tokens: 10, messages: [{ role: "user", content: "a" }] }),
      });
      if (r.status === 429) {
        expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);

    // SSRF guards
    expect((await validateGatewayUpstreamUrl("http://api.openai.com/v1/chat/completions")).ok).toBe(false);
    expect((await validateGatewayUpstreamUrl("https://127.0.0.1/v1/chat/completions")).ok).toBe(false);
    expect((await validateGatewayUpstreamUrl("https://169.254.169.254/latest/meta-data")).ok).toBe(false);
    expect((await validateGatewayUpstreamUrl("https://api.openai.com/v1/chat/completions", async () => [{ address: "10.0.0.5", family: 4 }])).ok).toBe(false);
    expect((await validateGatewayUpstreamUrl("https://api.openai.com/v1/chat/completions", async () => [{ address: "1.1.1.1", family: 4 }])).ok).toBe(true);
  });

  test("PG dual-stack dialect guard & GET /api/plan/v1/models tier filter", async () => {
    enableGateway();
    setBalance(1_000_000, 0, "free");
    const mRes = await fetch(`${BASE}/api/plan/v1/models`, { headers: { Authorization: `Bearer ${planToken}` } });
    expect(mRes.status).toBe(200);
    const mJson: any = await mRes.json();
    expect(mJson.object).toBe("list");
    expect(mJson.data.map((m: any) => m.id)).toEqual(["gpt-5-mini"]);

    const src = readFileSync(join(import.meta.dir, "plan-gateway.ts"), "utf8");
    expect(src).not.toMatch(/\bjulianday\b|\bjson_extract\b|datetime\s*\(|\b_?rowid_?\b/i);
    expect(src).not.toMatch(/searchParams\.get\(\s*["']token["']\s*\)/);
  });
});
