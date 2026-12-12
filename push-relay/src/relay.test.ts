import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSignatureMessage,
  createPushRelay,
  DEFAULT_BUNDLE_ID,
  hashTag,
  type PushRelayLogEvent,
} from "./relay.js";
import { mapApnsResponse, type ApnsDeliveryRequest, type ApnsDeliveryResult, type ApnsTransport } from "./apns-client.js";

function makeKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey,
  };
}

function signRequest(
  hubId: string,
  privateKey: crypto.KeyObject,
  rawBody: string,
  nowMs: number,
  extraHeaders?: Record<string, string>,
): Request {
  const ts = String(Math.floor(nowMs / 1000));
  const msg = buildSignatureMessage("POST", "/v1/apns/send", ts, rawBody);
  const sig = crypto.sign(null, Buffer.from(msg, "utf8"), privateKey).toString("base64");
  return new Request("http://push.local/v1/apns/send", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-anet-hub-id": hubId,
      "x-anet-timestamp": ts,
      "x-anet-signature": sig,
      "x-forwarded-for": "10.0.0.1",
      ...extraHeaders,
    },
    body: rawBody,
  });
}

function makeMockTransport(
  handler?: (req: ApnsDeliveryRequest) => ApnsDeliveryResult,
): { transport: ApnsTransport; calls: ApnsDeliveryRequest[] } {
  const calls: ApnsDeliveryRequest[] = [];
  const transport: ApnsTransport = {
    async send(req) {
      calls.push(req);
      if (handler) return handler(req);
      return { device_token: req.deviceToken, status: "sent", apns_id: `apns-${calls.length}` };
    },
    close() {},
  };
  return { transport, calls };
}

const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);

function validPayload(hubId: string, overrides: Record<string, unknown> = {}) {
  return {
    hub_id: hubId,
    event_id: "msg_123",
    bundle_id: DEFAULT_BUNDLE_ID,
    notification: {
      kind: "human_dm",
      network_id: "net_1",
      conversation_id: "u_secret_peer",
      sender_name: "AliceSecretName",
      message_id: "msg_123",
      unread: 3,
      locale: "zh-CN",
    },
    targets: [{ device_token: TOKEN_A, apns_env: "production" }],
    ...overrides,
  };
}

describe("push-relay (#5966)", () => {
  test("zero-key auto-degradation returns 503 push_not_configured without crashing", async () => {
    const relay = createPushRelay({ apnsConfig: null, transport: null });
    const h = await relay.fetch(new Request("http://push.local/health"));
    expect(h.status).toBe(200);
    expect(await h.json()).toMatchObject({ ok: true, configured: false, status: "unconfigured" });

    const r = await relay.fetch(
      new Request("http://push.local/v1/apns/send", { method: "POST", body: "{}" }),
    );
    expect(r.status).toBe(503);
    const body = (await r.json()) as { error: string; message: string };
    expect(body.error).toBe("push_not_configured");
    expect(body.message).toContain("消息收发不受影响");
    relay.close();
  });

  test("hub registration (no PoW), Ed25519 signature verification, replay protection, and privacy-hashed logs", async () => {
    let nowMs = 1_760_000_000_000;
    const logs: PushRelayLogEvent[] = [];
    const { transport, calls } = makeMockTransport();
    const relay = createPushRelay({ transport, now: () => nowMs, logger: (e) => logs.push(e) });
    const kp = makeKeyPair();
    const hubId = "hub_test_0001";

    const reg = await relay.fetch(
      new Request("http://push.local/v1/hubs/register", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.2" },
        body: JSON.stringify({ hub_id: hubId, public_key_pem: kp.publicKeyPem }),
      }),
    );
    expect(reg.status).toBe(201);

    // Re-register same key is idempotent; different key returns 409
    const regSame = await relay.fetch(
      new Request("http://push.local/v1/hubs/register", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.3" },
        body: JSON.stringify({ hub_id: hubId, public_key_pem: kp.publicKeyPem }),
      }),
    );
    expect(regSame.status).toBe(200);

    const kpOther = makeKeyPair();
    const regConflict = await relay.fetch(
      new Request("http://push.local/v1/hubs/register", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.4" },
        body: JSON.stringify({ hub_id: hubId, public_key_pem: kpOther.publicKeyPem }),
      }),
    );
    expect(regConflict.status).toBe(409);

    // Signed send succeeds
    const raw = JSON.stringify(validPayload(hubId));
    const sendRes = await relay.fetch(signRequest(hubId, kp.privateKey, raw, nowMs));
    expect(sendRes.status).toBe(200);
    const sendJson = (await sendRes.json()) as { ok: boolean; results: ApnsDeliveryResult[] };
    expect(sendJson.ok).toBe(true);
    expect(sendJson.results[0]?.status).toBe("sent");
    expect(calls.length).toBe(1);
    expect((calls[0].payload.aps as any).alert).toEqual({
      title: "ANet",
      body: "你有 1 条新消息（来自 AliceSecretName）",
    });
    expect((calls[0].payload.aps as any).badge).toBe(3);

    // Logs MUST hash sender_name, conversation_id, and device_token — zero plaintext!
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(TOKEN_A);
    expect(serializedLogs).not.toContain("AliceSecretName");
    expect(serializedLogs).not.toContain("u_secret_peer");
    const deliveryLog = logs.find((l) => l.event === "apns_delivery");
    expect(deliveryLog?.token_hash).toBe(hashTag(TOKEN_A));
    expect(deliveryLog?.sender_hash).toBe(hashTag("AliceSecretName"));
    expect(deliveryLog?.conv_hash).toBe(hashTag("u_secret_peer"));

    // Tampered signature -> 401
    const badSig = await relay.fetch(signRequest(hubId, kpOther.privateKey, raw, nowMs));
    expect(badSig.status).toBe(401);

    // Expired timestamp (> 300s) -> 401
    const oldReq = signRequest(hubId, kp.privateKey, raw, nowMs - 400_000);
    const oldRes = await relay.fetch(oldReq);
    expect(oldRes.status).toBe(401);

    relay.close();
  });

  test("strictly rejects message body/content fields and disallowed bundle_id", async () => {
    const nowMs = 1_760_000_000_000;
    const { transport } = makeMockTransport();
    const relay = createPushRelay({ transport, now: () => nowMs, logger: () => {} });
    const kp = makeKeyPair();
    const hubId = "hub_strict_01";
    await relay.fetch(
      new Request("http://push.local/v1/hubs/register", {
        method: "POST",
        body: JSON.stringify({ hub_id: hubId, public_key_pem: kp.publicKeyPem }),
      }),
    );

    // Message content inside notification -> 400
    const withBody = validPayload(hubId);
    (withBody.notification as any).content = "secret message body";
    const r1 = await relay.fetch(signRequest(hubId, kp.privateKey, JSON.stringify(withBody), nowMs));
    expect(r1.status).toBe(400);
    expect((await r1.json() as any).error).toBe("unexpected_notification_field");

    // Top-level body field -> 400
    const r2 = await relay.fetch(
      signRequest(hubId, kp.privateKey, JSON.stringify({ ...validPayload(hubId), body: "leak" }), nowMs),
    );
    expect(r2.status).toBe(400);

    // Foreign bundle_id -> 400
    const r3 = await relay.fetch(
      signRequest(
        hubId,
        kp.privateKey,
        JSON.stringify(validPayload(hubId, { bundle_id: "com.evil.other" })),
        nowMs,
      ),
    );
    expect(r3.status).toBe(400);
    expect((await r3.json() as any).error).toBe("bundle_id_not_allowed");
    relay.close();
  });

  test("enforces per-IP, per-hub_id, per-device_token rate limits and invalid_token ratio circuit breaker", async () => {
    const nowMs = 1_760_000_000_000;
    let forceInvalid = false;
    const { transport } = makeMockTransport((req) =>
      forceInvalid
        ? { device_token: req.deviceToken, status: "invalid_token", reason: "BadDeviceToken" }
        : { device_token: req.deviceToken, status: "sent", apns_id: "ok" },
    );

    const relay = createPushRelay({
      transport,
      now: () => nowMs,
      logger: () => {},
      rateLimits: {
        registerPerIpPerHour: 2,
        sendPerIpPerMin: 100,
        hubPerMin: 50,
        hubPerDay: 500,
        tokenPerMin: 2,
        tokenPerDay: 100,
        invalidBreakerWindow: 10,
        invalidBreakerMinSamples: 4,
        invalidBreakerRatio: 0.3,
        invalidBreakerCooldownMs: 60_000,
      },
    });

    // 1. Register IP rate limit (limit 2/hr)
    const kp1 = makeKeyPair();
    const kp2 = makeKeyPair();
    const kp3 = makeKeyPair();
    for (const [id, kp, expected] of [
      ["hub_rate_001", kp1, 201],
      ["hub_rate_002", kp2, 201],
      ["hub_rate_003", kp3, 429],
    ] as const) {
      const r = await relay.fetch(
        new Request("http://push.local/v1/hubs/register", {
          method: "POST",
          headers: { "x-forwarded-for": "198.51.100.7" },
          body: JSON.stringify({ hub_id: id, public_key_pem: kp.publicKeyPem }),
        }),
      );
      expect(r.status).toBe(expected);
    }

    // 2. Per-device_token rate limit (limit 2/min)
    const rawA = JSON.stringify(validPayload("hub_rate_001"));
    const s1 = await (await relay.fetch(signRequest("hub_rate_001", kp1.privateKey, rawA, nowMs))).json() as any;
    const s2 = await (await relay.fetch(signRequest("hub_rate_001", kp1.privateKey, rawA, nowMs))).json() as any;
    const s3 = await (await relay.fetch(signRequest("hub_rate_001", kp1.privateKey, rawA, nowMs))).json() as any;
    expect(s1.results[0].status).toBe("sent");
    expect(s2.results[0].status).toBe("sent");
    expect(s3.results[0].status).toBe("retryable");
    expect(s3.results[0].reason).toBe("token_rate_limited");

    // 3. Invalid-token ratio circuit breaker (> 30% over min 4 samples)
    forceInvalid = true;
    for (let i = 0; i < 4; i++) {
      const tok = i.toString(16).padStart(64, "c");
      const raw = JSON.stringify(
        validPayload("hub_rate_002", { targets: [{ device_token: tok, apns_env: "production" }] }),
      );
      const r = await relay.fetch(signRequest("hub_rate_002", kp2.privateKey, raw, nowMs));
      expect(r.status).toBe(200);
    }
    // 5th request from hub_rate_002 should trip the circuit breaker (429)
    const rawBlocked = JSON.stringify(
      validPayload("hub_rate_002", { targets: [{ device_token: TOKEN_B, apns_env: "production" }] }),
    );
    const blocked = await relay.fetch(signRequest("hub_rate_002", kp2.privateKey, rawBlocked, nowMs));
    expect(blocked.status).toBe(429);
    expect((await blocked.json() as any).error).toBe("hub_invalid_token_breaker");

    relay.close();
  });

  test("persists hub registry across restarts when dbPath is provided", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anet-push-relay-"));
    const dbPath = join(dir, "relay.db");
    const nowMs = 1_760_000_000_000;
    const kp = makeKeyPair();
    const hubId = "hub_persist_01";

    try {
      const { transport: t1 } = makeMockTransport();
      const r1 = createPushRelay({ transport: t1, dbPath, now: () => nowMs, logger: () => {} });
      const reg = await r1.fetch(
        new Request("http://push.local/v1/hubs/register", {
          method: "POST",
          body: JSON.stringify({ hub_id: hubId, public_key_pem: kp.publicKeyPem }),
        }),
      );
      expect(reg.status).toBe(201);
      r1.close();

      const { transport: t2 } = makeMockTransport();
      const r2 = createPushRelay({ transport: t2, dbPath, now: () => nowMs, logger: () => {} });
      const send = await r2.fetch(
        signRequest(hubId, kp.privateKey, JSON.stringify(validPayload(hubId)), nowMs),
      );
      expect(send.status).toBe(200);
      r2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mapApnsResponse maps APNs HTTP/2 status codes accurately", () => {
    expect(mapApnsResponse(TOKEN_A, 200, "", "apns-1")).toEqual({
      device_token: TOKEN_A,
      status: "sent",
      apns_id: "apns-1",
    });
    expect(
      mapApnsResponse(TOKEN_A, 410, JSON.stringify({ reason: "Unregistered", timestamp: 1733198400 })),
    ).toEqual({
      device_token: TOKEN_A,
      status: "invalid_token",
      reason: "Unregistered",
      timestamp: 1733198400,
    });
    expect(mapApnsResponse(TOKEN_A, 400, JSON.stringify({ reason: "BadDeviceToken" }))).toEqual({
      device_token: TOKEN_A,
      status: "invalid_token",
      reason: "BadDeviceToken",
    });
    expect(mapApnsResponse(TOKEN_A, 429, JSON.stringify({ reason: "TooManyRequests" }), undefined, "30")).toEqual({
      device_token: TOKEN_A,
      status: "retryable",
      reason: "TooManyRequests",
      retry_after_sec: 30,
    });
  });
});
