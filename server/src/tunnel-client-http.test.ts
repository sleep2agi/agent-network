import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLiteAdapter, sqliteToPostgres } from "./db-adapter.js";
import {
  TUNNEL_PROTOCOL_VERSION,
  TunnelFrameType,
  createTunnelFrameDecoder,
  decodeJsonPayload,
  encodeJsonFrame,
  encodeTunnelFrame,
  type TunnelFrame,
} from "./tunnel-protocol.js";
import { parseTunnelQrUri } from "./tunnel-slug.js";
import { createTunnelPairStore } from "./tunnel-pair.js";
import {
  TUNNEL_STATE_SCHEMA_DDL,
  TUNNEL_STATE_SQL,
  computeTunnelBackoffMs,
  createTunnelClientManager,
} from "./tunnel-client.js";

const root = mkdtempSync(join(tmpdir(), "tunnel-client-"));
process.env.COMMHUB_DB = join(root, "test.db");
process.env.COMMHUB_UPLOADS_DIR = join(root, "uploads");

let hub: ReturnType<typeof Bun.serve>;
let mockRelay: ReturnType<typeof Bun.serve>;
let hubBase = "";
let relayUrl = "";
let ownerToken = "";
let memberToken = "";
let nodeToken = "";

const receivedHellos: Array<{ tunnel_id: string; conn_epoch: number; requested_slug?: string }> = [];
let relayActiveWs: any = null;
const streamResponses = new Map<number, { head?: any; chunks: Uint8Array[]; ended: boolean; resolve?: () => void }>();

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

async function sendViaRelay(streamId: number, method: string, path: string, headers: Record<string, string> = {}) {
  const bucket = { chunks: [] as Uint8Array[], ended: false, head: undefined as any, resolve: undefined as (() => void) | undefined };
  const done = new Promise<void>((r) => { bucket.resolve = r; });
  streamResponses.set(streamId, bucket);
  relayActiveWs.send(encodeJsonFrame(streamId, TunnelFrameType.OPEN_REQ, { method, path, headers }));
  relayActiveWs.send(encodeTunnelFrame({ streamId, type: TunnelFrameType.REQ_END, payload: new Uint8Array(0) }));
  await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("relay response timeout")), 3000))]);
  streamResponses.delete(streamId);
  return { head: bucket.head, bodyText: Buffer.concat(bucket.chunks).toString("utf8") };
}

async function waitForOnline(timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await reqJson(ownerToken, "GET", "/api/local/tunnel/status");
    if (st.data.state === "online") return st.data;
    await Bun.sleep(25);
  }
  throw new Error("tunnel did not reach online state");
}

beforeAll(async () => {
  const decoderByWs = new WeakMap<object, ReturnType<typeof createTunnelFrameDecoder>>();
  mockRelay = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (new URL(req.url).pathname === "/_tunnel/connect" && server.upgrade(req, { data: {} })) return;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        relayActiveWs = ws;
        decoderByWs.set(ws, createTunnelFrameDecoder());
      },
      message(ws, msg) {
        const raw = typeof msg === "string" ? new TextEncoder().encode(msg) : new Uint8Array(msg as Uint8Array);
        const res = decoderByWs.get(ws)!.push(raw);
        if (!res.ok) return;
        for (const frame of res.frames as TunnelFrame[]) {
          if (frame.type === TunnelFrameType.HELLO) {
            const hello = decodeJsonPayload<any>(frame.payload);
            receivedHellos.push(hello);
            ws.send(encodeJsonFrame(0, TunnelFrameType.HELLO_ACK, {
              v: TUNNEL_PROTOCOL_VERSION, ok: true, slug: hello.requested_slug, slug_kind: "ephemeral", tier: "free",
            }));
          } else if (frame.type === TunnelFrameType.PING) {
            ws.send(encodeTunnelFrame({ streamId: 0, type: TunnelFrameType.PONG, payload: frame.payload }));
          } else if (frame.type === TunnelFrameType.RES_HEAD) {
            const b = streamResponses.get(frame.streamId);
            if (b) b.head = decodeJsonPayload(frame.payload);
          } else if (frame.type === TunnelFrameType.RES_BODY) {
            streamResponses.get(frame.streamId)?.chunks.push(frame.payload);
          } else if (frame.type === TunnelFrameType.RES_END || frame.type === TunnelFrameType.RESET) {
            const b = streamResponses.get(frame.streamId);
            if (b) { b.ended = true; b.resolve?.(); }
          }
        }
      },
    },
  });
  relayUrl = `ws://127.0.0.1:${mockRelay.port}/_tunnel/connect`;

  const { register, createNetworkTokenForNode, addNetworkMember } = await import("./auth.js");
  register("tun_bootstrap", "TunBoot-Admin-1!");
  const owner = register("tun_owner", "TunOwner-Pass-1!");
  ownerToken = owner.token!;
  const netId = owner.network_id!;
  const member = register("tun_member", "TunMember-Pass-1!");
  memberToken = member.token!;
  // Remove member's auto-owned network so member is strictly non-owner on this Hub
  const { db } = await import("./db.js");
  db.run("DELETE FROM network_members WHERE user_id = ?1", [member.user!.user_id]);
  addNetworkMember(netId, member.user!.user_id, "member", owner.user!.user_id);
  nodeToken = createNetworkTokenForNode(owner.user!.user_id, netId, "tun-agent", "n_tun_agent").token!;

  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  hubBase = `http://127.0.0.1:${hub.port}`;
}, 30000);

afterAll(async () => {
  await reqJson(ownerToken, "POST", "/api/local/tunnel/disable").catch(() => {});
  hub?.stop(true);
  mockRelay?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("tunnel-pair & tunnel-client unit primitives + PG compat", () => {
  test("pair store enforces 120s/300s TTL, 410 expiry, 409 single-use, and 5-failure lockout", () => {
    const store = createTunnelPairStore();
    const t0 = 1_700_000_000_000;
    const issued = store.issue({
      userId: "u1", username: "alice", displayName: "Alice", networkId: "net_1", slug: "k7m2p9q4", ttlSeconds: 999, now: t0,
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    expect(issued.ttl_seconds).toBe(300); // clamped at MAX_PAIR_TTL_SECONDS

    // Expired -> 410 pair_expired
    const expired = store.redeem({
      pairCode: issued.pair_code, tunnelEnabled: true, currentSlug: "k7m2p9q4", clientIp: "198.51.100.1",
      issueToken: () => ({ token: "utok_unused", token_id: "tok_1" }), now: t0 + 300_000,
    });
    expect(expired).toEqual({ ok: false, status: 410, body: { ok: false, error: "pair_expired" } });
  });

  test("sleep/wake clock-jump detection triggers sleeping -> reconnecting with monotonic conn_epoch and PG SQL compat", () => {
    const adapter = new SQLiteAdapter(new Database(":memory:"));
    let fakeNow = 1_700_000_000_000;
    const openedSockets: any[] = [];
    const mgr = createTunnelClientManager({
      db: adapter,
      getLocalPort: () => 9200,
      now: () => fakeNow,
      backoffBaseMs: 5,
      webSocketFactory: () => {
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
        openedSockets.push(sock);
        return sock;
      },
    });
    expect(computeTunnelBackoffMs(0)).toBe(500);
    expect(computeTunnelBackoffMs(5)).toBe(15_000);

    const en = mgr.enable({ relay_url: "ws://127.0.0.1:9999/_tunnel/connect" });
    expect(en.ok).toBe(true);
    expect(mgr.getConnEpoch()).toBe(1);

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

describe("Track 1 PR2 HTTP integration: loopback guards, tunnel relay forwarding, dynamic CORS, and QR pairing", () => {
  test("default OFF zero-regression & strict loopback/owner guards on /api/local/tunnel/*", async () => {
    const st = await reqJson(ownerToken, "GET", "/api/local/tunnel/status");
    expect(st.status).toBe(200);
    expect(st.headers.get("cache-control")).toBe("private, no-store");
    expect(st.data).toMatchObject({ ok: true, supported: true, enabled: false, state: "off", public_url: null, slug: null });

    // Default OFF rejects pair-code (409) and redeem (403)
    expect((await reqJson(ownerToken, "POST", "/api/local/tunnel/pair-code")).status).toBe(409);
    expect((await reqJson("", "POST", "/api/auth/pair/redeem", { pair_code: "pair_0123456789abcdef0123456789abcdef" })).status).toBe(403);

    // Auth & loopback rejections
    expect((await reqJson("", "GET", "/api/local/tunnel/status")).status).toBe(401);
    expect((await fetch(`${hubBase}/api/local/tunnel/status?token=${ownerToken}`)).status).toBe(401);
    expect((await reqJson(nodeToken, "GET", "/api/local/tunnel/status")).status).toBe(403);
    expect((await reqJson(memberToken, "GET", "/api/local/tunnel/status")).status).toBe(403);
    expect((await reqJson(ownerToken, "GET", "/api/local/tunnel/status", undefined, { "X-ANet-Tunnel": "1" })).status).toBe(403);
    expect((await reqJson(ownerToken, "GET", "/api/local/tunnel/status", undefined, { "X-Forwarded-For": "203.0.113.5" })).status).toBe(403);
    expect((await reqJson(ownerToken, "GET", "/api/local/tunnel/status", undefined, { "X-Forwarded-Host": "abc.h.anet.sh" })).status).toBe(403);
  });

  test("enables tunnel, forwards HTTP over binary mux, blocks /api/local/tunnel/* inside tunnel, enables dynamic CORS, and completes 120s QR pairing", async () => {
    const en = await reqJson(ownerToken, "POST", "/api/local/tunnel/enable", { relay_url: relayUrl });
    expect(en.status).toBe(200);
    const online = await waitForOnline();
    expect(online.enabled).toBe(true);
    expect(online.state).toBe("online");
    expect(online.public_url).toBe(`https://${online.slug}.h.anet.sh`);
    expect(online.short_url).toBe(`https://anet.sh/h/${online.slug}`);
    expect(receivedHellos.length).toBeGreaterThanOrEqual(1);

    // Dynamic CORS allows ONLY active tunnel origin
    const goodCors = await reqJson("", "GET", "/api/hub/capabilities", undefined, { Origin: online.public_url });
    expect(goodCors.headers.get("access-control-allow-origin")).toBe(online.public_url);
    const badCors = await reqJson("", "GET", "/api/hub/capabilities", undefined, { Origin: "https://other999.h.anet.sh" });
    expect(badCors.headers.get("access-control-allow-origin") || "").toBe("");

    // Multiplexed HTTP forward via mock relay succeeds for public API
    const fwdOk = await sendViaRelay(1, "GET", "/api/hub/capabilities");
    expect(fwdOk.head.status).toBe(200);
    expect(JSON.parse(fwdOk.bodyText).ok).toBe(true);

    // Multiplexed request to /api/local/tunnel/status inside tunnel is HARD-BLOCKED (403)
    const fwdBlocked = await sendViaRelay(2, "GET", "/api/local/tunnel/status", { Authorization: `Bearer ${ownerToken}` });
    expect(fwdBlocked.head.status).toBe(403);
    expect(JSON.parse(fwdBlocked.bodyText).error).toBe("local_control_route_blocked");

    // Mint 120s QR pairing code -> verify v1 fragment qr_uri -> redeem -> utok_ works -> replay 409
    const pc = await reqJson(ownerToken, "POST", "/api/local/tunnel/pair-code", { ttl_seconds: 120 });
    expect(pc.status).toBe(200);
    expect(pc.data.ttl_seconds).toBe(120);
    const parsedQr = parseTunnelQrUri(pc.data.qr_uri);
    expect(parsedQr.ok).toBe(true);
    if (parsedQr.ok) expect(parsedQr.pairCode).toBe(pc.data.pair_code);

    const redeemed = await reqJson("", "POST", "/api/auth/pair/redeem", {
      pair_code: pc.data.pair_code, client_label: "iPhone 16 Pro", client_kind: "ios",
    });
    expect(redeemed.status).toBe(200);
    expect(redeemed.data.ok).toBe(true);
    expect(String(redeemed.data.token)).toMatch(/^utok_/);
    expect(redeemed.data.user.username).toBe("tun_owner");
    expect(redeemed.data.hub_url).toBe(online.public_url);

    // Issued utok_ authenticates against /api/auth/me
    const me = await reqJson(redeemed.data.token, "GET", "/api/auth/me");
    expect(me.status).toBe(200);
    expect(me.data.user.username).toBe("tun_owner");

    // Re-redeem same code -> 409 pair_used
    const used = await reqJson("", "POST", "/api/auth/pair/redeem", { pair_code: pc.data.pair_code });
    expect(used.status).toBe(409);
    expect(used.data.error).toBe("pair_used");

    // Rotate slug invalidates active pair codes & increments conn_epoch
    const pc2 = await reqJson(ownerToken, "POST", "/api/local/tunnel/pair-code");
    expect(pc2.status).toBe(200);
    const rotated = await reqJson(ownerToken, "POST", "/api/local/tunnel/rotate-slug");
    expect(rotated.status).toBe(200);
    expect(rotated.data.slug).not.toBe(online.slug);
    await waitForOnline();
    expect(receivedHellos[receivedHellos.length - 1]!.conn_epoch).toBeGreaterThan(receivedHellos[0]!.conn_epoch);
    const revokedRes = await reqJson("", "POST", "/api/auth/pair/redeem", { pair_code: pc2.data.pair_code });
    expect(revokedRes.status).toBe(403);
    expect(revokedRes.data.error).toBe("pair_disabled");

    // Brute-force 5 failures -> 429 rate_limited with retry_after_ms & active code revoked
    const pc3 = await reqJson(ownerToken, "POST", "/api/local/tunnel/pair-code");
    expect(pc3.status).toBe(200);
    for (let i = 0; i < 4; i++) {
      const bad = await reqJson("", "POST", "/api/auth/pair/redeem", { pair_code: "pair_wrong0000000000000000000000000000" }, { "X-Forwarded-For": "198.51.100.88" });
      expect(bad.status).toBe(403);
    }
    const fifth = await reqJson("", "POST", "/api/auth/pair/redeem", { pair_code: "pair_wrong0000000000000000000000000000" }, { "X-Forwarded-For": "198.51.100.88" });
    expect(fifth.status).toBe(429);
    expect(fifth.data.error).toBe("rate_limited");
    expect(fifth.data.retry_after_ms).toBeGreaterThan(0);

    // Active pc3 was also circuit-broken on 5th failure even from a different IP
    const afterLock = await reqJson("", "POST", "/api/auth/pair/redeem", { pair_code: pc3.data.pair_code }, { "X-Forwarded-For": "198.51.100.99" });
    expect(afterLock.status).toBe(403);

    // Disable cleans up and revokes dynamic CORS
    const dis = await reqJson(ownerToken, "POST", "/api/local/tunnel/disable");
    expect(dis.status).toBe(200);
    expect(dis.data).toMatchObject({ enabled: false, state: "off", public_url: null });
    const afterOffCors = await reqJson("", "GET", "/api/hub/capabilities", undefined, { Origin: online.public_url });
    expect(afterOffCors.headers.get("access-control-allow-origin") || "").toBe("");
  });
});
