// #6355 (parent #6289) — Integration & security tests for Hub trusted read-only proxy
// `/api/studio/mes/:source` backed by a local mock HTTP/SSE MES upstream.
//
// Run (SQLite): cd server && bun run test --file=server/src/studio-mes-proxy-http.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/studio-mes-proxy-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import {
  isValidMesScreenName,
  parseMesLegionUrl,
  STUDIO_MES_HTML_CSP,
} from "./studio-mes-proxy.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

let hubServer: ReturnType<typeof Bun.serve>;
let hubBase = "";

let mockMesServer: ReturnType<typeof Bun.serve>;
let mockMesBase = "";

let netA = "";
let netB = "";
let ownerAId = "";
let ownerAToken = "";
let memberAId = "";
let memberAToken = "";
let ownerBToken = "";
let nodeAToken = "";

type CapturedUpstreamReq = {
  method: string;
  pathname: string;
  search: string;
  authorization: string | null;
  cookie: string | null;
  accept: string | null;
};

let capturedRequests: CapturedUpstreamReq[] = [];
let mockSnapshotIncludesEvents = true;
let upstreamSseDisconnects = 0;

let savedMesUrl: string | undefined;
let savedMesNetId: string | undefined;

async function mcpRpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(`${hubBase}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const raw = await res.text();
  const line = raw.split("\n").filter((x) => x.startsWith("data:")).at(-1);
  const rpc = line ? JSON.parse(line.slice(5)) : JSON.parse(raw);
  return { status: res.status, rpc };
}

beforeAll(async () => {
  savedMesUrl = process.env.MES_LEGION_URL;
  savedMesNetId = process.env.MES_LEGION_NETWORK_ID;

  // 1. Start local mock MES upstream (JSON + HTML + infinite live SSE)
  mockMesServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      capturedRequests.push({
        method: req.method,
        pathname: url.pathname,
        search: url.search,
        authorization: req.headers.get("authorization"),
        cookie: req.headers.get("cookie"),
        accept: req.headers.get("accept"),
      });

      if (url.pathname === "/api/screen/snapshot") {
        const baseSnap: Record<string, unknown> = {
          hub_ok: true,
          nodes: [{ alias: "mes-1", state: "working", group: "core" }],
          groups: [{ name: "core" }],
          dev_ledger: { commits: 207, merges: 42 },
        };
        if (mockSnapshotIncludesEvents) {
          baseSnap.events = [
            { id: "ev-1", type: "commit", summary: "first event", ts: "2026-12-16 09:00" },
            { id: "ev-2", type: "merge", summary: "second event", ts: "2026-12-16 09:05" },
            { id: "ev-3", type: "test", summary: "third event", ts: "2026-12-16 09:10" },
          ];
        }
        return Response.json(baseSnap);
      }

      if (url.pathname === "/api/screen/pages") {
        return Response.json({
          screens: [
            {
              screen: "mes-home.html",
              revisions: [{ commit: "0123456789abcdef0123456789abcdef01234567", ts: "2026-12-16 09:00" }],
            },
          ],
        });
      }

      if (url.pathname === "/api/screen/now") {
        return Response.json({ display: "2026-12-16 09:30", mode: "live" });
      }

      if (url.pathname === "/api/screen/page-at" || url.pathname === "/api/screen/page") {
        const screen = url.searchParams.get("screen");
        if (screen === "missing.html") {
          return new Response("not found", { status: 404 });
        }
        return new Response(`<!doctype html><html><body><h1>${screen}</h1></body></html>`, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "X-Page-Commit": "0123456789abcdef0123456789abcdef01234567",
            "X-Page-Ts": "2026-12-16 09:00",
          },
        });
      }

      if (url.pathname === "/api/screen/events") {
        const encoder = new TextEncoder();
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
        let closed = false;
        const markClosed = () => {
          if (closed) return;
          closed = true;
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          upstreamSseDisconnects += 1;
        };
        req.signal.addEventListener("abort", markClosed, { once: true });

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'id: sse-1\nevent: activity\ndata: {"id":"sse-1","summary":"live sse event 1"}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'id: sse-2\ndata: {"id":"sse-2","summary":"live sse event 2"}\n\n',
              ),
            );
            // Keep connection open indefinitely like a real live SSE server until client aborts.
            heartbeatTimer = setInterval(() => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(": keepalive\n\n"));
              } catch {
                markClosed();
              }
            }, 5_000);
          },
          cancel() {
            markClosed();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
          },
        });
      }

      return new Response("not found", { status: 404 });
    },
  });
  mockMesBase = `http://127.0.0.1:${mockMesServer.port}`;

  // 2. Bootstrap Hub users/networks/tokens (boot admin first so ownerA/memberA/ownerB are ordinary users)
  const boot = register(`mes6355_boot_${stamp}`, "Mes6355-Boot-0!", undefined, "boot");
  expect(boot.ok).toBe(true);

  const regA = register(`mes6355_own_a_${stamp}`, "Mes6355-OwnA-1!", undefined, "ownerA");
  expect(regA.ok).toBe(true);
  netA = regA.network_id!;
  ownerAId = regA.user!.user_id;
  ownerAToken = regA.token!;

  const regMemA = register(`mes6355_mem_a_${stamp}`, "Mes6355-MemA-1!", undefined, "memberA");
  expect(regMemA.ok).toBe(true);
  memberAId = regMemA.user!.user_id;
  memberAToken = regMemA.token!;
  expect(addNetworkMember(netA, memberAId, "member", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regB = register(`mes6355_own_b_${stamp}`, "Mes6355-OwnB-1!", undefined, "ownerB");
  expect(regB.ok).toBe(true);
  netB = regB.network_id!;
  ownerBToken = regB.token!;

  const nTok = createNetworkTokenForNode(ownerAId, netA, `mes6355-node-${stamp}`, `n_mes6355_${stamp}`);
  expect(nTok.ok).toBe(true);
  nodeAToken = nTok.token!;

  const mod = await import("./server.js");
  hubServer = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  hubBase = `http://127.0.0.1:${hubServer.port}`;
}, 30_000);

beforeEach(() => {
  capturedRequests = [];
  mockSnapshotIncludesEvents = true;
  upstreamSseDisconnects = 0;
  process.env.MES_LEGION_URL = mockMesBase;
  process.env.MES_LEGION_NETWORK_ID = netA;
});

afterAll(() => {
  if (savedMesUrl === undefined) delete process.env.MES_LEGION_URL;
  else process.env.MES_LEGION_URL = savedMesUrl;
  if (savedMesNetId === undefined) delete process.env.MES_LEGION_NETWORK_ID;
  else process.env.MES_LEGION_NETWORK_ID = savedMesNetId;
  try { hubServer?.stop(true); } catch {}
  try { mockMesServer?.stop(true); } catch {}
});

describe("#6355 pure URL & screen filename validators", () => {
  test("parseMesLegionUrl only allows http/https origins", () => {
    expect(parseMesLegionUrl("http://127.0.0.1:8811")?.origin).toBe("http://127.0.0.1:8811");
    expect(parseMesLegionUrl("https://mes.internal.example.com/")?.origin).toBe("https://mes.internal.example.com");
    expect(parseMesLegionUrl("")).toBeNull();
    expect(parseMesLegionUrl(undefined)).toBeNull();
    expect(parseMesLegionUrl("file:///etc/passwd")).toBeNull();
    expect(parseMesLegionUrl("ftp://127.0.0.1:8811")).toBeNull();
    expect(parseMesLegionUrl("javascript:alert(1)")).toBeNull();
    expect(parseMesLegionUrl("not a url")).toBeNull();
  });

  test("isValidMesScreenName enforces strict .html filename without path traversal", () => {
    expect(isValidMesScreenName("mes-home.html")).toBe(true);
    expect(isValidMesScreenName("01_work_order.v2.html")).toBe(true);
    expect(isValidMesScreenName("../etc/passwd")).toBe(false);
    expect(isValidMesScreenName("../../mes-home.html")).toBe(false);
    expect(isValidMesScreenName("dir/mes-home.html")).toBe(false);
    expect(isValidMesScreenName("dir\\mes-home.html")).toBe(false);
    expect(isValidMesScreenName("a..b.html")).toBe(false);
    expect(isValidMesScreenName(".hidden.html")).toBe(false);
    expect(isValidMesScreenName("screen.js")).toBe(false);
    expect(isValidMesScreenName("mes-home.html%00")).toBe(false);
  });
});

describe("#6355 Hub /api/studio/mes/* auth, env gates, whitelist & pass-through", () => {
  test("enforces 401 anonymous, 403 ntok_, 403 cross-network, 404 unconfigured, 405 non-GET, and strips credentials", async () => {
    // 1. Anonymous -> 401
    const rAnon = await fetch(`${hubBase}/api/studio/mes/snapshot?network_id=${netA}`);
    expect(rAnon.status).toBe(401);

    // 2. Node token (ntok_) -> 403 user_token_required
    const rNode = await fetch(`${hubBase}/api/studio/mes/snapshot?network_id=${netA}`, {
      headers: { Authorization: `Bearer ${nodeAToken}` },
    });
    expect(rNode.status).toBe(403);
    expect((await rNode.json() as any).error).toBe("user_token_required");
    expect(rNode.headers.get("cache-control")).toBe("no-store");

    // 3. Cross-network user (ownerB) -> 403 on both netA and netB
    const rCrossA = await fetch(`${hubBase}/api/studio/mes/snapshot?network_id=${netA}`, {
      headers: { Authorization: `Bearer ${ownerBToken}` },
    });
    expect(rCrossA.status).toBe(403);
    const rCrossB = await fetch(`${hubBase}/api/studio/mes/snapshot?network_id=${netB}`, {
      headers: { Authorization: `Bearer ${ownerBToken}` },
    });
    expect(rCrossB.status).toBe(403);
    expect((await rCrossB.json() as any).error).toBe("mes_network_forbidden");

    // 4. MES_LEGION_NETWORK_ID unset -> 403
    delete process.env.MES_LEGION_NETWORK_ID;
    const rNoNetEnv = await fetch(`${hubBase}/api/studio/mes/snapshot?network_id=${netA}`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    expect(rNoNetEnv.status).toBe(403);
    expect(rNoNetEnv.headers.get("cache-control")).toBe("no-store");
    process.env.MES_LEGION_NETWORK_ID = netA;

    // 5. MES_LEGION_URL unset or non-http(s) -> 404
    delete process.env.MES_LEGION_URL;
    const rUnconf = await fetch(`${hubBase}/api/studio/mes/snapshot?network_id=${netA}`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    expect(rUnconf.status).toBe(404);
    expect(rUnconf.headers.get("cache-control")).toBe("no-store");
    expect((await rUnconf.json() as any).error).toBe("mes_proxy_unconfigured");

    process.env.MES_LEGION_URL = "ftp://127.0.0.1:8811";
    const rBadProto = await fetch(`${hubBase}/api/studio/mes/snapshot?network_id=${netA}`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    expect(rBadProto.status).toBe(404);
    process.env.MES_LEGION_URL = mockMesBase;

    // 6. Non-GET methods rejected -> 405
    const rPost = await fetch(`${hubBase}/api/studio/mes/pace/start?network_id=${netA}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    expect(rPost.status).toBe(405);

    // 7. Non-whitelisted sources & replay-plan -> 404; mode=replay -> 400
    for (const badPath of ["/api/studio/mes/replay-plan", "/api/studio/mes/pace/start", "/api/studio/mes/unknown"]) {
      const rBad = await fetch(`${hubBase}${badPath}?network_id=${netA}`, {
        headers: { Authorization: `Bearer ${ownerAToken}` },
      });
      expect(rBad.status).toBe(404);
    }
    for (const replayUrl of [
      `/api/studio/mes/events?network_id=${netA}&mode=replay`,
      `/api/studio/mes/snapshot?network_id=${netA}&mode=replay`,
      `/api/studio/mes/events?network_id=${netA}&mode=live&mode=replay`,
    ]) {
      const rRep = await fetch(`${hubBase}${replayUrl}`, {
        headers: { Authorization: `Bearer ${ownerAToken}` },
      });
      expect(rRep.status).toBe(400);
      expect((await rRep.json() as any).error).toBe("invalid_mode");
    }

    // Zero requests should have reached upstream so far!
    expect(capturedRequests.length).toBe(0);

    // 8. Valid member request passes through and NEVER forwards Authorization or Cookie to upstream!
    const rOk = await fetch(`${hubBase}/api/studio/mes/snapshot?network_id=${netA}`, {
      headers: {
        Authorization: `Bearer ${memberAToken}`,
        Cookie: "hub_session=must_never_leak_to_mes",
      },
    });
    expect(rOk.status).toBe(200);
    expect(rOk.headers.get("cache-control")).toBe("no-store");
    expect(rOk.headers.get("x-content-type-options")).toBe("nosniff");
    const snapBody = (await rOk.json()) as any;
    expect(snapBody.hub_ok).toBe(true);
    expect(snapBody.dev_ledger.commits).toBe(207);
    expect(capturedRequests.length).toBe(1);
    expect(capturedRequests[0]!.pathname).toBe("/api/screen/snapshot");
    expect(capturedRequests[0]!.authorization).toBeNull();
    expect(capturedRequests[0]!.cookie).toBeNull();
  });

  test("proxies pages, now, page-at, and page with sandbox CSP, X-Page-Commit/Ts pass-through, and path-traversal rejection", async () => {
    const auth = { Authorization: `Bearer ${ownerAToken}` };

    const rPages = await fetch(`${hubBase}/api/studio/mes/pages?network_id=${netA}`, { headers: auth });
    expect(rPages.status).toBe(200);
    expect(rPages.headers.get("cache-control")).toBe("no-store");
    expect(((await rPages.json()) as any).screens[0].screen).toBe("mes-home.html");

    const rNow = await fetch(`${hubBase}/api/studio/mes/now?network_id=${netA}`, { headers: auth });
    expect(rNow.status).toBe(200);
    expect(((await rNow.json()) as any).display).toBe("2026-12-16 09:30");

    // page-at valid pass-through
    const rPageAt = await fetch(
      `${hubBase}/api/studio/mes/page-at?network_id=${netA}&screen=mes-home.html&ts=${encodeURIComponent("2026-12-16 09:30")}`,
      { headers: auth },
    );
    expect(rPageAt.status).toBe(200);
    expect(rPageAt.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(rPageAt.headers.get("cache-control")).toBe("no-store");
    expect(rPageAt.headers.get("x-content-type-options")).toBe("nosniff");
    expect(rPageAt.headers.get("referrer-policy")).toBe("no-referrer");
    expect(rPageAt.headers.get("content-security-policy")).toBe(STUDIO_MES_HTML_CSP);
    expect(rPageAt.headers.get("x-page-commit")).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(rPageAt.headers.get("x-page-ts")).toBe("2026-12-16 09:00");
    expect(rPageAt.headers.get("access-control-expose-headers")).toContain("X-Page-Commit");
    expect(await rPageAt.text()).toContain("<h1>mes-home.html</h1>");

    // page valid pass-through
    const rPage = await fetch(
      `${hubBase}/api/studio/mes/page?network_id=${netA}&screen=mes-home.html&commit=0123456789abcdef0123456789abcdef01234567`,
      { headers: auth },
    );
    expect(rPage.status).toBe(200);
    expect(rPage.headers.get("x-page-commit")).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(await rPage.text()).toContain("<h1>mes-home.html</h1>");

    // Upstream 404 propagates as 404
    const rMissing = await fetch(
      `${hubBase}/api/studio/mes/page-at?network_id=${netA}&screen=missing.html`,
      { headers: auth },
    );
    expect(rMissing.status).toBe(404);

    // Path traversal & bad params rejected with 400 BEFORE hitting upstream
    const beforeBadCount = capturedRequests.length;
    for (const badQs of [
      `screen=${encodeURIComponent("../../etc/passwd")}`,
      `screen=${encodeURIComponent("sub/mes-home.html")}`,
      `screen=${encodeURIComponent("sub\\mes-home.html")}`,
      `screen=script.js`,
      `screen=mes-home.html&ts=bad-timestamp`,
    ]) {
      const rBad = await fetch(`${hubBase}/api/studio/mes/page-at?network_id=${netA}&${badQs}`, { headers: auth });
      expect(rBad.status).toBe(400);
    }
    const rBadCommit = await fetch(
      `${hubBase}/api/studio/mes/page?network_id=${netA}&screen=mes-home.html&commit=not-a-sha`,
      { headers: auth },
    );
    expect(rBadCommit.status).toBe(400);
    expect(capturedRequests.length).toBe(beforeBadCount);
  });

  test("events streams continuous unbuffered SSE and aborts upstream promptly on client disconnect", async () => {
    const clientAbort = new AbortController();
    const res = await fetch(`${hubBase}/api/studio/mes/events?network_id=${netA}&mode=live`, {
      headers: {
        Authorization: `Bearer ${ownerAToken}`,
        Cookie: "session=secret_cookie_no_forward",
        Accept: "text/event-stream",
      },
      signal: clientAbort.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-accel-buffering")).toBe("no");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes("live sse event 1")) {
      const { done, value } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    expect(received).toContain("live sse event 1");

    // Verify upstream saw mode=live and ZERO caller credentials
    expect(capturedRequests.length).toBe(1);
    expect(capturedRequests[0]!.pathname).toBe("/api/screen/events");
    expect(capturedRequests[0]!.search).toBe("?mode=live");
    expect(capturedRequests[0]!.authorization).toBeNull();
    expect(capturedRequests[0]!.cookie).toBeNull();

    // Disconnect client and verify upstream SSE connection is aborted/closed cleanly
    clientAbort.abort();
    await reader.cancel().catch(() => {});

    const deadline = Date.now() + 2_000;
    while (upstreamSseDisconnects === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(upstreamSseDisconnects).toBeGreaterThanOrEqual(1);
  });

  test("events returns bounded finite JSON (both from snapshot and from SSE-only upstream) without hanging", async () => {
    const auth = { Authorization: `Bearer ${ownerAToken}` };

    // Case A: snapshot includes events -> returns immediately with limit applied
    const t0 = Date.now();
    const rJsonSnap = await fetch(`${hubBase}/api/studio/mes/events?network_id=${netA}&format=json&limit=2`, {
      headers: auth,
    });
    expect(rJsonSnap.status).toBe(200);
    expect(rJsonSnap.headers.get("cache-control")).toBe("no-store");
    const bSnap = (await rJsonSnap.json()) as any;
    expect(bSnap.ok).toBe(true);
    expect(bSnap.mode).toBe("live");
    expect(bSnap.events.length).toBe(2);
    expect(bSnap.events[0].id).toBe("ev-2");
    expect(bSnap.events[1].id).toBe("ev-3");
    expect(Date.now() - t0).toBeLessThan(2_000);

    // Even when Accept: text/event-stream is sent, explicit format=json forces finite JSON!
    const rForceJson = await fetch(`${hubBase}/api/studio/mes/events?network_id=${netA}&format=json`, {
      headers: { ...auth, Accept: "text/event-stream" },
    });
    expect(rForceJson.status).toBe(200);
    expect(rForceJson.headers.get("content-type")).toContain("application/json");
    expect(((await rForceJson.json()) as any).events.length).toBe(3);

    // Case B: snapshot has NO events array -> falls back to short finite SSE burst and aborts upstream cleanly!
    mockSnapshotIncludesEvents = false;
    upstreamSseDisconnects = 0;
    const t1 = Date.now();
    const rJsonSse = await fetch(`${hubBase}/api/studio/mes/events?network_id=${netA}`, {
      headers: { ...auth, Accept: "application/json" },
    });
    expect(rJsonSse.status).toBe(200);
    const bSse = (await rJsonSse.json()) as any;
    expect(bSse.ok).toBe(true);
    expect(bSse.mode).toBe("live");
    expect(bSse.source).toBe("events");
    expect(bSse.events.length).toBe(2);
    expect(bSse.events[0].id).toBe("sse-1");
    expect(bSse.events[1].id).toBe("sse-2");
    // Must complete far faster than the 4.5s desktop abort threshold
    expect(Date.now() - t1).toBeLessThan(2_000);

    const deadline = Date.now() + 2_000;
    while (upstreamSseDisconnects === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(upstreamSseDisconnects).toBeGreaterThanOrEqual(1);

    // Invalid limit / format -> 400
    expect((await fetch(`${hubBase}/api/studio/mes/events?network_id=${netA}&format=xml`, { headers: auth })).status).toBe(400);
    expect((await fetch(`${hubBase}/api/studio/mes/events?network_id=${netA}&format=json&limit=0`, { headers: auth })).status).toBe(400);
    expect((await fetch(`${hubBase}/api/studio/mes/events?network_id=${netA}&format=json&limit=9999`, { headers: auth })).status).toBe(400);
  });

  test("adds ZERO new MCP tools (tools/list unchanged)", async () => {
    const res = await mcpRpc(ownerAToken, "tools/list", {});
    expect(res.status).toBe(200);
    const tools = (res.rpc?.result?.tools ?? []) as Array<{ name: string }>;
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.some((t) => /studio|mes_legion|screen_proxy/i.test(t.name))).toBe(false);
    const totalBytes = Buffer.byteLength(JSON.stringify({ tools }), "utf8");
    expect(totalBytes).toBeLessThanOrEqual(60_500);
  });
});
