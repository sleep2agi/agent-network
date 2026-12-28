import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelayServer, type RelayServerHandle } from "../../relay/src/relay-server.js";
import { SQLiteAdapter, sqliteToPostgres } from "./db-adapter.js";
import { parseTunnelQrUri } from "./tunnel-slug.js";
import { createTunnelPairStore } from "./tunnel-pair.js";
import {
  TUNNEL_STATE_SCHEMA_DDL,
  TUNNEL_STATE_SQL,
  computeTunnelBackoffMs,
  createTunnelClientManager,
  isLoopbackTunnelControlRequest,
  signLocalTunnelToken,
} from "./tunnel-client.js";

const root = mkdtempSync(join(tmpdir(), "tunnel-client-"));
process.env.COMMHUB_DB = join(root, "test.db");
process.env.COMMHUB_UPLOADS_DIR = join(root, "uploads");
delete process.env.COMMHUB_TUNNEL_SECRET;
delete process.env.COMMHUB_TUNNEL_TOKEN;
delete process.env.COMMHUB_TUNNEL_RELAY_URL;

const RELAY_SECRET = "e2e-real-relay-hmac-signing-secret-6936";

let hub: ReturnType<typeof Bun.serve>;
let realRelay: RelayServerHandle;
let hubBase = "";
let realRelayWsUrl = "";
let ownerToken = "";
let ownerNetId = "";
let memberToken = "";
let nodeToken = "";

async function reqJson(token: string, method: string, path: string, body?: object, extraHeaders?: Record<string, string>) {
  const res = await fetch(hubBase + path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
      ...(extraHeaders ?? {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, headers: res.headers, data: (await res.json()) as any };
}

async function waitForStatus(pred: (st: any) => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    last = (await reqJson(ownerToken, "GET", "/api/local/tunnel/status")).data;
    if (pred(last)) return last;
    await Bun.sleep(25);
  }
  throw new Error(`tunnel did not reach expected state; last=${JSON.stringify(last)}`);
}

beforeAll(async () => {
  realRelay = startRelayServer({
    port: 0,
    hostname: "127.0.0.1",
    signingSecret: RELAY_SECRET,
  });
  realRelayWsUrl = `ws://127.0.0.1:${realRelay.port}/_tunnel/connect`;

  const { register, createNetworkTokenForNode, addNetworkMember } = await import("./auth.js");
  register("tun_bootstrap", "TunBoot-Admin-1!");
  const owner = register("tun_owner", "TunOwner-Pass-1!");
  ownerToken = owner.token!;
  ownerNetId = owner.network_id!;
  const member = register("tun_member", "TunMember-Pass-1!");
  memberToken = member.token!;
  const { db } = await import("./db.js");
  db.run("DELETE FROM network_members WHERE user_id = ?1", [member.user!.user_id]);
  addNetworkMember(ownerNetId, member.user!.user_id, "member", owner.user!.user_id);
  nodeToken = createNetworkTokenForNode(owner.user!.user_id, ownerNetId, "tun-agent", "n_tun_agent").token!;

  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  hubBase = `http://127.0.0.1:${hub.port}`;
}, 30000);

afterAll(async () => {
  delete process.env.COMMHUB_TUNNEL_SECRET;
  delete process.env.COMMHUB_TUNNEL_TOKEN;
  await reqJson(ownerToken, "POST", "/api/local/tunnel/disable").catch(() => {});
  hub?.stop(true);
  realRelay?.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("tunnel-pair & tunnel-client unit primitives + PG compat", () => {
  test("pair store enforces TTL, 410 expiry, per-IP 429 lockout without cross-IP DoS, and control-char cleaning on client_label/UA", () => {
    const store = createTunnelPairStore();
    const t0 = 1_700_000_000_000;
    const issued = store.issue({
      userId: "u1", username: "alice", displayName: "Alice", networkId: "net_1", slug: "k7m2p9q4", ttlSeconds: 999, now: t0,
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    expect(issued.ttl_seconds).toBe(300);

    // Expired -> 410 pair_expired
    const expired = store.redeem({
      pairCode: issued.pair_code, tunnelEnabled: true, currentSlug: "k7m2p9q4", clientIp: "198.51.100.1",
      issueToken: () => ({ token: "utok_unused", token_id: "tok_1" }), now: t0 + 300_000,
    });
    expect(expired).toEqual({ ok: false, status: 410, body: { ok: false, error: "pair_expired" } });

    // Per-IP brute-force 5 failures locks attacker IP (429) WITHOUT revoking legitimate owner's active code
    const issued2 = store.issue({
      userId: "u1", username: "alice", displayName: "Alice", networkId: "net_1", slug: "k7m2p9q4", ttlSeconds: 120, now: t0,
    });
    expect(issued2.ok).toBe(true);
    if (!issued2.ok) return;
    for (let i = 0; i < 4; i++) {
      expect(store.redeem({
        pairCode: "pair_bad000000000000000000000000000000", tunnelEnabled: true, currentSlug: "k7m2p9q4",
        clientIp: "203.0.113.66", issueToken: () => ({ token: "utok_no", token_id: "t0" }), now: t0 + i * 100,
      }).status).toBe(403);
    }
    const locked = store.redeem({
      pairCode: "pair_bad000000000000000000000000000000", tunnelEnabled: true, currentSlug: "k7m2p9q4",
      clientIp: "203.0.113.66", issueToken: () => ({ token: "utok_no", token_id: "t0" }), now: t0 + 500,
    });
    expect(locked.status).toBe(429);
    expect(locked.body).toMatchObject({ ok: false, error: "rate_limited" });

    // Legitimate device on another IP still redeems cleanly + clientLabel & userAgent control chars cleaned
    let capturedOpts: { clientLabel: string | null; userAgent: string | null } | undefined;
    const okRedeem = store.redeem({
      pairCode: issued2.pair_code, tunnelEnabled: true, currentSlug: "k7m2p9q4", clientIp: "198.51.100.77",
      clientLabel: "My\r\nPhone\x00Label", userAgent: "ANetApp/1.0\r\nInjected\x1b[31m",
      issueToken: (_u, _n, opts) => { capturedOpts = { clientLabel: opts.clientLabel, userAgent: opts.userAgent }; return { token: "utok_ok", token_id: "tok_2" }; },
      now: t0 + 600,
    });
    expect(okRedeem.status).toBe(200);
    expect(capturedOpts as unknown).toEqual({ clientLabel: "My  Phone Label", userAgent: "ANetApp/1.0  Injected [31m" });
  });

  test("sleep/wake clock-jump detection, fail-closed missing credentials, loopback proxy header guards, and PG SQL compat", () => {
    // Loopback guard rejects forwarded / x-real-ip / x-forwarded-proto as well
    for (const [k, v] of [
      ["x-anet-tunnel", "1"],
      ["x-forwarded-for", "203.0.113.1"],
      ["x-forwarded-host", "abc.h.anet.sh"],
      ["x-forwarded-proto", "https"],
      ["x-real-ip", "203.0.113.1"],
      ["forwarded", "for=203.0.113.1"],
    ]) {
      expect(isLoopbackTunnelControlRequest(new Request("http://127.0.0.1/api/local/tunnel/status", { headers: { [k]: v } }), "127.0.0.1")).toBe(false);
    }
    expect(isLoopbackTunnelControlRequest(new Request("http://127.0.0.1/api/local/tunnel/status"), "127.0.0.1")).toBe(true);

    const adapter = new SQLiteAdapter(new Database(":memory:"));
    let fakeNow = 1_700_000_000_000;
    const capturedAuthHeaders: Array<string | undefined> = [];
    const mgrNoCreds = createTunnelClientManager({ db: adapter, getLocalPort: () => 9200, now: () => fakeNow });
    const noCredRes = mgrNoCreds.enable({ relay_url: "ws://127.0.0.1:9999/_tunnel/connect" });
    expect(noCredRes).toEqual({ ok: false, error: "missing_relay_credentials" });
    expect(mgrNoCreds.getStatus().enabled).toBe(false);

    const mgr = createTunnelClientManager({
      db: adapter,
      getLocalPort: () => 9200,
      signingSecret: RELAY_SECRET,
      now: () => fakeNow,
      backoffBaseMs: 5,
      webSocketFactory: (_url, headers) => {
        capturedAuthHeaders.push(headers?.Authorization);
        const listeners = new Map<string, Array<(e?: any) => void>>();
        const sock: any = {
          readyState: 1,
          binaryType: "arraybuffer",
          addEventListener: (ev: string, fn: (e?: any) => void) => {
            const arr = listeners.get(ev) ?? []; arr.push(fn); listeners.set(ev, arr);
          },
          send: () => {},
          close: () => { sock.readyState = 3; for (const fn of listeners.get("close") ?? []) fn(); },
        };
        return sock;
      },
    });
    expect(computeTunnelBackoffMs(0)).toBe(500);
    expect(computeTunnelBackoffMs(5)).toBe(15_000);
    expect(mgr.enable({ relay_url: "ws://127.0.0.1:9999/_tunnel/connect?token=bad" })).toEqual({ ok: false, error: "query_token_forbidden" });

    const en = mgr.enable({ relay_url: "ws://127.0.0.1:9999/_tunnel/connect" });
    expect(en.ok).toBe(true);
    expect(mgr.getConnEpoch()).toBe(1);
    expect(capturedAuthHeaders[0]).toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    // Simulate laptop sleep jump (+30s)
    fakeNow += 30_000;
    expect(mgr.handleSleepWakeCheck(fakeNow)).toBe(true);
    expect(mgr.getStatus().state).toBe("sleeping");
    mgr.disable();

    // PG dual-stack SQL compat
    const pgDdl = sqliteToPostgres(TUNNEL_STATE_SCHEMA_DDL);
    expect(pgDdl).not.toContain("julianday");
    expect(pgDdl).not.toContain("json_extract");
    expect(pgDdl).not.toContain("datetime(");
    for (const [k, sql] of Object.entries(TUNNEL_STATE_SQL)) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, k).toBeGreaterThan(0);
      expect(pg, k).not.toContain("datetime(");
    }
  });
});

describe("Track 1 PR2 real startRelayServer E2E integration: auth, HTTP/SSE forwarding, QR pair redeem, and 403 guards", () => {
  test("default OFF zero-regression, missing-credential guard, query-token rejection, and strict loopback/owner guards", async () => {
    const st = await reqJson(ownerToken, "GET", "/api/local/tunnel/status");
    expect(st.status).toBe(200);
    expect(st.headers.get("cache-control")).toBe("private, no-store");
    expect(st.data).toMatchObject({ ok: true, supported: true, enabled: false, state: "off", public_url: null, slug: null });

    expect((await reqJson(ownerToken, "POST", "/api/local/tunnel/pair-code")).status).toBe(409);
    expect((await reqJson("", "POST", "/api/auth/pair/redeem", { pair_code: "pair_0123456789abcdef0123456789abcdef" })).status).toBe(403);

    // Fail-closed when no COMMHUB_TUNNEL_SECRET / COMMHUB_TUNNEL_TOKEN / relay_token is provided
    const noCreds = await reqJson(ownerToken, "POST", "/api/local/tunnel/enable", { relay_url: realRelayWsUrl });
    expect(noCreds.status).toBe(400);
    expect(noCreds.data).toEqual({ ok: false, error: "missing_relay_credentials" });

    // Query token in relay_url is rejected
    const qTokUrl = await reqJson(ownerToken, "POST", "/api/local/tunnel/enable", { relay_url: `${realRelayWsUrl}?token=abc`, relay_token: "a.b" });
    expect(qTokUrl.status).toBe(400);
    expect(qTokUrl.data).toEqual({ ok: false, error: "query_token_forbidden" });

    // Auth & loopback proxy-header rejections
    expect((await reqJson("", "GET", "/api/local/tunnel/status")).status).toBe(401);
    expect((await fetch(`${hubBase}/api/local/tunnel/status?token=${ownerToken}`)).status).toBe(401);
    expect((await reqJson(nodeToken, "GET", "/api/local/tunnel/status")).status).toBe(403);
    expect((await reqJson(memberToken, "GET", "/api/local/tunnel/status")).status).toBe(403);
    const proxyHeaders: Array<Record<string, string>> = [
      { "X-ANet-Tunnel": "1" },
      { "X-Forwarded-For": "203.0.113.5" },
      { "X-Forwarded-Host": "abc.h.anet.sh" },
      { "X-Forwarded-Proto": "https" },
      { "X-Real-IP": "203.0.113.5" },
      { Forwarded: "for=203.0.113.5" },
    ];
    for (const hdr of proxyHeaders) {
      expect((await reqJson(ownerToken, "GET", "/api/local/tunnel/status", undefined, hdr)).status).toBe(403);
    }
  });

  test("real startRelayServer rejects invalid token with HELLO_ACK { ok: false, error: 'unauthorized' } and surfaces exact error_code", async () => {
    const badToken = signLocalTunnelToken({ tunnel_id: "tun_wrong_id" }, "wrong-secret");
    const en = await reqJson(ownerToken, "POST", "/api/local/tunnel/enable", { relay_url: realRelayWsUrl, relay_token: badToken });
    expect(en.status).toBe(200);

    const errStatus = await waitForStatus((s) => s.state === "error");
    expect(errStatus.error_code).toBe("unauthorized");
    expect(errStatus.error_message).toBe("unauthorized");
    expect(realRelay.stats().active_tunnels).toBe(0);

    await reqJson(ownerToken, "POST", "/api/local/tunnel/disable");
  });

  test("full E2E via real startRelayServer: signed auth -> HTTP & SSE forwarding -> pair redeem -> utok_ -> 403 /api/local/tunnel/* -> rotate -> per-IP 429", async () => {
    process.env.COMMHUB_TUNNEL_SECRET = RELAY_SECRET;
    const en = await reqJson(ownerToken, "POST", "/api/local/tunnel/enable", { relay_url: realRelayWsUrl, relay_token: "" });
    expect(en.status).toBe(200);

    const online = await waitForStatus((s) => s.state === "online");
    expect(online.enabled).toBe(true);
    expect(online.public_url).toBe(`https://${online.slug}.h.anet.sh`);
    expect(online.short_url).toBe(`https://anet.sh/h/${online.slug}`);
    expect(realRelay.stats().active_tunnels).toBe(1);
    const tunnelHost = `${online.slug}.h.anet.sh`;

    // Dynamic CORS allows ONLY active tunnel origin
    const goodCors = await reqJson("", "GET", "/api/hub/capabilities", undefined, { Origin: online.public_url });
    expect(goodCors.headers.get("access-control-allow-origin")).toBe(online.public_url);
    const badCors = await reqJson("", "GET", "/api/hub/capabilities", undefined, { Origin: "https://other999.h.anet.sh" });
    expect(badCors.headers.get("access-control-allow-origin") || "").toBe("");

    // 1. Real relay HTTP forwarding -> local Hub /api/hub/capabilities
    const fwdCaps = await fetch(`${realRelay.url}/api/hub/capabilities`, { headers: { Host: tunnelHost } });
    expect(fwdCaps.status).toBe(200);
    expect((await fwdCaps.json() as any).ok).toBe(true);

    // 2. Real relay hard-blocks /api/local/tunnel/* (403)
    const fwdBlocked = await fetch(`${realRelay.url}/api/local/tunnel/status`, {
      headers: { Host: tunnelHost, Authorization: `Bearer ${ownerToken}` },
    });
    expect(fwdBlocked.status).toBe(403);
    expect(await fwdBlocked.json()).toEqual({ ok: false, error: "local_control_route_blocked" });

    // 3. Mint 120s QR code locally -> redeem THROUGH REAL RELAY -> utok_ authenticates through real relay
    const pc = await reqJson(ownerToken, "POST", "/api/local/tunnel/pair-code", { ttl_seconds: 120 });
    expect(pc.status).toBe(200);
    const parsedQr = parseTunnelQrUri(pc.data.qr_uri);
    expect(parsedQr.ok).toBe(true);
    if (parsedQr.ok) expect(parsedQr.pairCode).toBe(pc.data.pair_code);

    const redeemRes = await fetch(`${realRelay.url}/api/auth/pair/redeem`, {
      method: "POST",
      headers: { Host: tunnelHost, "Content-Type": "application/json" },
      body: JSON.stringify({ pair_code: pc.data.pair_code, client_label: "iPhone 16 Pro", client_kind: "ios" }),
    });
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as any;
    expect(redeemed.ok).toBe(true);
    expect(String(redeemed.token)).toMatch(/^utok_/);
    expect(redeemed.user.username).toBe("tun_owner");
    expect(redeemed.hub_url).toBe(online.public_url);

    // Verify redeemed utok_ works through real relay on /api/auth/me
    const meRes = await fetch(`${realRelay.url}/api/auth/me`, {
      headers: { Host: tunnelHost, Authorization: `Bearer ${redeemed.token}` },
    });
    expect(meRes.status).toBe(200);
    expect((await meRes.json() as any).user.username).toBe("tun_owner");

    // 4. Real relay SSE forwarding -> /events/users/me returns live SSE stream with X-Accel-Buffering: no
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${realRelay.url}/events/users/me?network_id=${encodeURIComponent(ownerNetId)}`, {
      headers: { Host: tunnelHost, Authorization: `Bearer ${redeemed.token}`, Accept: "text/event-stream" },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.headers.get("x-accel-buffering")).toBe("no");
    const sseReader = sseRes.body!.getReader();
    const firstSse = await sseReader.read();
    expect(firstSse.done).toBe(false);
    expect(new TextDecoder().decode(firstSse.value).length).toBeGreaterThan(0);
    sseAbort.abort();
    await sseReader.cancel().catch(() => {});

    // Replay same pair code -> 409 pair_used
    const usedRes = await fetch(`${realRelay.url}/api/auth/pair/redeem`, {
      method: "POST",
      headers: { Host: tunnelHost, "Content-Type": "application/json" },
      body: JSON.stringify({ pair_code: pc.data.pair_code }),
    });
    expect(usedRes.status).toBe(409);
    expect((await usedRes.json() as any).error).toBe("pair_used");

    // 5. Rotate slug -> reconnects to real relay cleanly (zero zombies) & revokes active pair codes
    const pc2 = await reqJson(ownerToken, "POST", "/api/local/tunnel/pair-code");
    expect(pc2.status).toBe(200);
    const rotated = await reqJson(ownerToken, "POST", "/api/local/tunnel/rotate-slug");
    expect(rotated.status).toBe(200);
    expect(rotated.data.slug).not.toBe(online.slug);
    const online2 = await waitForStatus((s) => s.state === "online" && s.slug === rotated.data.slug);
    expect(realRelay.stats().active_tunnels).toBe(1);

    const revokedRes = await fetch(`${realRelay.url}/api/auth/pair/redeem`, {
      method: "POST",
      headers: { Host: `${online2.slug}.h.anet.sh`, "Content-Type": "application/json" },
      body: JSON.stringify({ pair_code: pc2.data.pair_code }),
    });
    expect(revokedRes.status).toBe(403);
    expect((await revokedRes.json() as any).error).toBe("pair_disabled");

    // 6. Per-IP brute-force lockout (5 bad guesses -> 429) does NOT DoS legitimate owner on another IP
    const pc3 = await reqJson(ownerToken, "POST", "/api/local/tunnel/pair-code");
    expect(pc3.status).toBe(200);
    for (let i = 0; i < 4; i++) {
      expect((await reqJson("", "POST", "/api/auth/pair/redeem", { pair_code: "pair_wrong0000000000000000000000000000" }, { "X-Forwarded-For": "198.51.100.88" })).status).toBe(403);
    }
    const fifth = await reqJson("", "POST", "/api/auth/pair/redeem", { pair_code: "pair_wrong0000000000000000000000000000" }, { "X-Forwarded-For": "198.51.100.88" });
    expect(fifth.status).toBe(429);
    expect(fifth.data.error).toBe("rate_limited");
    expect(fifth.data.retry_after_ms).toBeGreaterThan(0);

    // Different IP can STILL redeem pc3 cleanly (no cross-user DoS!)
    const legitAfterAttacker = await reqJson("", "POST", "/api/auth/pair/redeem", { pair_code: pc3.data.pair_code }, { "X-Forwarded-For": "198.51.100.99" });
    expect(legitAfterAttacker.status).toBe(200);
    expect(legitAfterAttacker.data.ok).toBe(true);

    // 7. Disable disconnects from real relay -> relay returns 503 tunnel_offline & dynamic CORS revoked
    const dis = await reqJson(ownerToken, "POST", "/api/local/tunnel/disable");
    expect(dis.status).toBe(200);
    expect(dis.data).toMatchObject({ enabled: false, state: "off", public_url: null });
    await Bun.sleep(40);
    expect(realRelay.stats().active_tunnels).toBe(0);
    const offlineRes = await fetch(`${realRelay.url}/api/hub/capabilities`, { headers: { Host: `${online2.slug}.h.anet.sh` } });
    expect(offlineRes.status).toBe(503);
    const afterOffCors = await reqJson("", "GET", "/api/hub/capabilities", undefined, { Origin: online2.public_url });
    expect(afterOffCors.headers.get("access-control-allow-origin") || "").toBe("");
  });
});
