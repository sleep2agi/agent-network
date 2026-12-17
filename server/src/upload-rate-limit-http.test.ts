// #6384 — HTTP regression tests for decoupled attachment upload quota vs presign
// anti-abuse rate limiting.
//
// Verifies:
//   1. Local storage mode (`presign` -> `mode: "hub"` -> `POST /api/upload`):
//      60 consecutive files succeed (no double-counting / no 429 at file #31);
//      file #61 returns HTTP 429 on presign AND direct /api/upload is also 429.
//   2. Private bucket (S3/R2) direct mode (`presign` -> `mode: "direct"` -> PUT -> complete):
//      60 consecutive direct uploads succeed; #61 returns HTTP 429, and a
//      subsequent POST /api/upload with the same token also returns HTTP 429.
//   3. Legacy client calling POST /api/upload directly (skipping presign):
//      60 consecutive uploads succeed; #61 returns HTTP 429, and a subsequent
//      presign fails fast with HTTP 429.
//   4. Pure presign flooding without calling /api/upload:
//      60 presign calls succeed; #61 returns HTTP 429 (anti-abuse intact).
//   5. Mixed local + direct quota integrity:
//      30 legacy POST /api/upload + 30 S3 direct presign = 60 succeed; #61 is
//      rejected with HTTP 429 on both /api/uploads/presign and /api/upload.
//
// Run: cd server && COMMHUB_DB=/tmp/upload-rate-limit-6384.db bun test src/upload-rate-limit-http.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNetwork, createToken, register } from "./auth.js";
import { PRESIGN_RATE_MAX_PER_WINDOW, UPLOAD_RATE_MAX_PER_WINDOW } from "./uploads.js";

const UPLOADS_DIR = mkdtempSync(join(tmpdir(), "anet-upload-rl-6384-"));
const PREV_UPLOADS_DIR = process.env.COMMHUB_UPLOADS_DIR;
const PREV_ALLOW_LOOPBACK = process.env.ANET_STORAGE_ALLOW_LOOPBACK;
const PREV_VAULT_KEY = process.env.ANET_HUB_SECRET_VAULT_KEY;

let hubServer: any;
let hubBase = "";
let mockS3Server: any;
let mockS3Base = "";
const s3Objects = new Map<string, Uint8Array>();

let ownerUserId = "";
let localNetId = "";
let s3NetId = "";

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function callPresign(token: string, networkId: string, bytes: Uint8Array, name: string): Promise<Response> {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return fetch(`${hubBase}/api/uploads/presign`, {
    method: "POST",
    headers: {
      ...authHeaders(token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      network_id: networkId,
      name,
      mime: "application/octet-stream",
      size: bytes.byteLength,
      sha256,
    }),
  });
}

async function callLocalUpload(token: string, networkId: string, bytes: Uint8Array, name: string): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([Buffer.from(bytes)], { type: "application/octet-stream" }), name);
  return fetch(`${hubBase}/api/upload?network_id=${encodeURIComponent(networkId)}`, {
    method: "POST",
    headers: authHeaders(token),
    body: form,
  });
}

function assertRateLimited429(res: Response, body: any, expectedLimit: number) {
  expect(res.status).toBe(429);
  expect(body?.ok).toBe(false);
  expect(body?.error).toBe("rate_limited");
  expect(typeof body?.retry_after_ms).toBe("number");
  expect(body.retry_after_ms).toBeGreaterThan(0);
  expect(res.headers.get("X-RateLimit-Limit")).toBe(String(expectedLimit));
  expect(res.headers.get("X-RateLimit-Remaining")).toBe("0");
  expect(res.headers.get("X-RateLimit-Reset")).toBeTruthy();
  expect(res.headers.get("Retry-After")).toBeTruthy();
}

beforeAll(async () => {
  process.env.COMMHUB_UPLOADS_DIR = UPLOADS_DIR;
  process.env.HOST = "127.0.0.1";
  process.env.ANET_STORAGE_ALLOW_LOOPBACK = "1";
  process.env.ANET_HUB_SECRET_VAULT_KEY ||= "cd".repeat(32);

  // Local mock private S3 bucket (path-style, AWS4-HMAC-SHA256 query params).
  mockS3Server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const isSignedS3 = url.searchParams.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256"
        && !!url.searchParams.get("X-Amz-Signature");
      if (isSignedS3) {
        if (req.method === "GET" && url.searchParams.has("acl")) {
          return new Response(
            "<AccessControlPolicy><AccessControlList><Grant><Grantee><ID>owner-id</ID></Grantee><Permission>FULL_CONTROL</Permission></Grant></AccessControlList></AccessControlPolicy>",
            { status: 200 },
          );
        }
        if (req.method === "GET" && url.searchParams.has("policyStatus")) {
          return new Response("<PolicyStatus><IsPublic>false</IsPublic></PolicyStatus>", { status: 200 });
        }
        if (req.method === "GET" && url.searchParams.has("policy")) {
          return new Response("NoSuchBucketPolicy", { status: 404 });
        }
        if (req.method === "PUT") {
          s3Objects.set(url.pathname, new Uint8Array(await req.arrayBuffer()));
          return new Response("", { status: 200 });
        }
        if (req.method === "HEAD") {
          const existing = s3Objects.get(url.pathname);
          if (!existing) return new Response(null, { status: 404 });
          return new Response(null, { status: 200, headers: { "Content-Length": String(existing.byteLength) } });
        }
        if (req.method === "GET") {
          const existing = s3Objects.get(url.pathname);
          if (!existing) return new Response("not found", { status: 404 });
          return new Response(Buffer.from(existing), { status: 200, headers: { "Content-Length": String(existing.byteLength) } });
        }
        if (req.method === "DELETE") {
          const existed = s3Objects.delete(url.pathname);
          return new Response(null, { status: existed ? 204 : 404 });
        }
      }
      // Unsigned public probes must fail closed with 403 for a private bucket.
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        return new Response("AccessDenied", { status: 403 });
      }
      if (req.method === "HEAD") {
        return new Response(null, { status: 403 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  mockS3Base = `http://127.0.0.1:${mockS3Server.port}`;

  const stamp = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const reg = register(`rl6384_owner_${stamp}`, "StrongPass123Aa!", undefined, "seed");
  expect(reg.ok).toBe(true);
  ownerUserId = reg.user!.user_id;
  localNetId = reg.network_id!;
  expect(ownerUserId).toBeTruthy();
  expect(localNetId).toBeTruthy();

  const s3Net = createNetwork(ownerUserId, `rl6384-s3-${stamp}`);
  expect(s3Net.ok).toBe(true);
  s3NetId = s3Net.network_id!;

  const { bootServer } = await import("./server.js");
  hubServer = bootServer({ port: 0, hostname: "127.0.0.1" });
  hubBase = `http://127.0.0.1:${hubServer.port}`;
  await new Promise((r) => setTimeout(r, 80));

  // Configure private S3 bucket on s3NetId only; localNetId remains local Hub storage.
  const cfgRes = await fetch(`${hubBase}/api/storage/config`, {
    method: "PUT",
    headers: { ...authHeaders(reg.token!), "Content-Type": "application/json" },
    body: JSON.stringify({
      network_id: s3NetId,
      enabled: true,
      provider: "s3",
      bucket: "anet-private-rl-6384",
      region: "us-east-1",
      endpoint: mockS3Base,
      access_key_id: "AKIAIOSFODNN7EXAMPLE",
      access_key_secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    }),
  });
  expect(cfgRes.status).toBe(200);
}, 30_000);

afterAll(() => {
  try { hubServer?.stop?.(true); } catch {}
  try { mockS3Server?.stop?.(true); } catch {}
  try { rmSync(UPLOADS_DIR, { recursive: true, force: true }); } catch {}
  if (PREV_UPLOADS_DIR === undefined) delete process.env.COMMHUB_UPLOADS_DIR;
  else process.env.COMMHUB_UPLOADS_DIR = PREV_UPLOADS_DIR;
  if (PREV_ALLOW_LOOPBACK === undefined) delete process.env.ANET_STORAGE_ALLOW_LOOPBACK;
  else process.env.ANET_STORAGE_ALLOW_LOOPBACK = PREV_ALLOW_LOOPBACK;
  if (PREV_VAULT_KEY === undefined) delete process.env.ANET_HUB_SECRET_VAULT_KEY;
  else process.env.ANET_HUB_SECRET_VAULT_KEY = PREV_VAULT_KEY;
});

function mintToken(label: string, networkId?: string): string {
  const res = createToken(ownerUserId, `rl6384_${label}_${Date.now()}`, networkId);
  expect(res.ok).toBe(true);
  expect(res.token).toBeTruthy();
  return res.token!;
}

describe("#6384 Hub upload vs presign rate limiting", () => {
  test("1. local storage mode: 60 consecutive presign -> upload succeed; 61st hits 429", async () => {
    const token = mintToken("local-relay", localNetId);
    const payload = new Uint8Array([1, 2, 3, 4]);

    for (let i = 1; i <= UPLOAD_RATE_MAX_PER_WINDOW; i++) {
      const preRes = await callPresign(token, localNetId, payload, `local-${i}.bin`);
      expect(preRes.status).toBe(200);
      const preBody: any = await preRes.json();
      expect(preBody).toMatchObject({ ok: true, mode: "hub", upload_url: "/api/upload" });

      const upRes = await callLocalUpload(token, localNetId, payload, `local-${i}.bin`);
      expect(upRes.status).toBe(200);
      const upBody: any = await upRes.json();
      expect(upBody.ok).toBe(true);
      expect(typeof upBody.file_id).toBe("string");
    }

    // 61st file hits 429 on presign, and bypassing presign to /api/upload also hits 429.
    const pre61 = await callPresign(token, localNetId, payload, "local-61.bin");
    assertRateLimited429(pre61, await pre61.json(), PRESIGN_RATE_MAX_PER_WINDOW);

    const up61 = await callLocalUpload(token, localNetId, payload, "local-61.bin");
    assertRateLimited429(up61, await up61.json(), UPLOAD_RATE_MAX_PER_WINDOW);
  }, 30_000);

  test("2. private S3/R2 direct mode: 60 direct uploads succeed; 61st hits 429 on both presign and /api/upload", async () => {
    const token = mintToken("s3-direct", s3NetId);
    const payload = new Uint8Array([9, 8, 7, 6, 5]);

    for (let i = 1; i <= UPLOAD_RATE_MAX_PER_WINDOW; i++) {
      const preRes = await callPresign(token, s3NetId, payload, `s3-${i}.bin`);
      expect(preRes.status).toBe(200);
      const preBody: any = await preRes.json();
      expect(preBody.ok).toBe(true);
      expect(preBody.mode).toBe("direct");
      expect(preBody.provider).toBe("s3");
      expect(typeof preBody.file_id).toBe("string");
      expect(typeof preBody.upload?.url).toBe("string");

      // Exercise the full direct PUT -> /api/uploads/complete flow on boundary files.
      if (i === 1 || i === UPLOAD_RATE_MAX_PER_WINDOW) {
        const putRes = await fetch(preBody.upload.url, { method: "PUT", body: payload });
        expect(putRes.status).toBe(200);
        const compRes = await fetch(`${hubBase}/api/uploads/complete`, {
          method: "POST",
          headers: { ...authHeaders(token), "Content-Type": "application/json" },
          body: JSON.stringify({ file_id: preBody.file_id }),
        });
        expect(compRes.status).toBe(200);
        const compBody: any = await compRes.json();
        expect(compBody).toMatchObject({ ok: true, file_id: preBody.file_id, storage_provider: "s3" });
      }
    }

    const pre61 = await callPresign(token, s3NetId, payload, "s3-61.bin");
    assertRateLimited429(pre61, await pre61.json(), PRESIGN_RATE_MAX_PER_WINDOW);

    // Direct uploads charged the shared 60/hour attachment quota, so /api/upload is also blocked.
    const up61 = await callLocalUpload(token, s3NetId, payload, "s3-bypass-61.bin");
    assertRateLimited429(up61, await up61.json(), UPLOAD_RATE_MAX_PER_WINDOW);
  }, 30_000);

  test("3. legacy client calling POST /api/upload directly: 60 succeed, 61st hits 429, and presign fails fast with 429", async () => {
    const token = mintToken("legacy-direct", localNetId);
    const payload = new Uint8Array([4, 2, 4, 2]);

    for (let i = 1; i <= UPLOAD_RATE_MAX_PER_WINDOW; i++) {
      const upRes = await callLocalUpload(token, localNetId, payload, `legacy-${i}.bin`);
      expect(upRes.status).toBe(200);
      const upBody: any = await upRes.json();
      expect(upBody.ok).toBe(true);
    }

    const up61 = await callLocalUpload(token, localNetId, payload, "legacy-61.bin");
    assertRateLimited429(up61, await up61.json(), UPLOAD_RATE_MAX_PER_WINDOW);

    // Presign peeks sharedUploadRateLimiter and rejects immediately once upload quota is exhausted.
    const preAfterExhausted = await callPresign(token, localNetId, payload, "legacy-after-61.bin");
    assertRateLimited429(preAfterExhausted, await preAfterExhausted.json(), UPLOAD_RATE_MAX_PER_WINDOW);
  }, 30_000);

  test("4. pure presign flooding without uploading is capped at 60/hour with 429", async () => {
    const token = mintToken("presign-flood", localNetId);
    const payload = new Uint8Array([7, 7]);

    for (let i = 1; i <= PRESIGN_RATE_MAX_PER_WINDOW; i++) {
      const preRes = await callPresign(token, localNetId, payload, `flood-${i}.bin`);
      expect(preRes.status).toBe(200);
      const preBody: any = await preRes.json();
      expect(preBody.mode).toBe("hub");
    }

    const pre61 = await callPresign(token, localNetId, payload, "flood-61.bin");
    assertRateLimited429(pre61, await pre61.json(), PRESIGN_RATE_MAX_PER_WINDOW);
  }, 30_000);

  test("5. mixed local + direct uploads share one 60/hour attachment quota (30 + 30 ok, 61st blocked)", async () => {
    // Unbound user token can write to both owner networks (localNetId and s3NetId).
    const token = mintToken("mixed-quota");
    const payload = new Uint8Array([5, 6, 7]);

    for (let i = 1; i <= 30; i++) {
      const upRes = await callLocalUpload(token, localNetId, payload, `mix-local-${i}.bin`);
      expect(upRes.status).toBe(200);
    }
    for (let i = 1; i <= 30; i++) {
      const preRes = await callPresign(token, s3NetId, payload, `mix-s3-${i}.bin`);
      expect(preRes.status).toBe(200);
      const preBody: any = await preRes.json();
      expect(preBody.mode).toBe("direct");
    }

    // Presign bucket only used 30/60, but upload quota is at 60/60 -> both endpoints must reject #61.
    const pre61 = await callPresign(token, s3NetId, payload, "mix-61.bin");
    assertRateLimited429(pre61, await pre61.json(), UPLOAD_RATE_MAX_PER_WINDOW);

    const up61 = await callLocalUpload(token, localNetId, payload, "mix-61.bin");
    assertRateLimited429(up61, await up61.json(), UPLOAD_RATE_MAX_PER_WINDOW);
  }, 30_000);
});
