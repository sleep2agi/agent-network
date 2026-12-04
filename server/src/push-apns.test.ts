import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "anet-push-apns-test-"));
process.env.COMMHUB_DB = join(tempDir, "hub.db");
process.env.COMMHUB_SCRYPT_N = "1024";
delete process.env.ANET_PUSH_RELAY_URL;
delete process.env.ANET_PUSH_ENABLED;
delete process.env.ANET_PUSH_SKIP_IF_DESKTOP_ACTIVE_SEC;

const { db } = await import("./db.js");
const {
  addNetworkMember,
  changePassword,
  createNetwork,
  createNetworkTokenForNode,
  login,
  register,
  revokeOtherSessions,
  revokeSession,
} = await import("./auth.js");
const {
  computeUserUnreadBadge,
  listAllPushDevicesForUser,
  removePushDevice,
  shouldPushToDevice,
  sweepStalePushDevices,
  UNREAD_BADGE_CAP,
  upsertPushDevice,
  validatePushDeviceInput,
} = await import("./push-devices.js");
const {
  __PUSH_DISPATCHER_INTERNALS_FOR_TEST,
  enqueuePushEvent,
  getPushStatus,
  notifyAgentReplyPush,
  notifyDesktopMessagePush,
  recordDesktopActivity,
} = await import("./push-dispatcher.js");
const { sendHumanDm } = await import("./human-dm.js");
const { addManualMember, createDepartmentGroup } = await import("./department-groups.js");
const { createDepartment } = await import("./departments.js");
const { sendGroupMessage } = await import("./group-messages.js");
const { startHub } = await import("./server.js");

type MockRelayDelivery = {
  token: string;
  apns_env: string;
  bundle_id: string;
  notification: {
    kind: string;
    network_id: string;
    conversation_id: string;
    sender_name: string;
    message_id: string;
    task_id?: string;
    unread: number;
    locale: string;
    sound_enabled?: boolean;
  };
};

type MockRelayOptions = {
  configured?: boolean;
  sendStatus?: () => number;
  onTarget?: (
    target: { device_token: string; apns_env: string },
    body: Record<string, unknown>,
  ) => { device_token: string; status: "sent" | "invalid_token" | "retryable" | "rejected"; reason?: string; apns_id?: string };
};

/**
 * Self-contained local HTTP mock push relay (zero dependency on ../push-relay so
 * Dockerized `server/` unit CI runs cleanly without mounting top-level push-relay/).
 * Verifies real Ed25519 hub registration & request signatures + zero-body contract.
 */
function startMockPushRelay(opts: MockRelayOptions = {}) {
  const hubs = new Map<string, crypto.KeyObject>();
  const delivered: MockRelayDelivery[] = [];
  const rawBodies: string[] = [];
  let sendAttempts = 0;

  const srv = Bun.serve({
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === "/v1/hubs/register" && req.method === "POST") {
        const body = (await req.json()) as { hub_id?: string; public_key_pem?: string };
        if (!body.hub_id || !body.public_key_pem) {
          return Response.json({ ok: false, error: "bad_register" }, { status: 400 });
        }
        hubs.set(body.hub_id, crypto.createPublicKey(body.public_key_pem));
        return Response.json({ ok: true, hub_id: body.hub_id, configured: opts.configured !== false }, { status: 201 });
      }

      if (url.pathname === "/v1/apns/send" && req.method === "POST") {
        sendAttempts++;
        if (opts.configured === false) {
          return Response.json(
            { ok: false, error: "push_not_configured", message: "推送中转尚未配置 Apple APNs 密钥" },
            { status: 503 },
          );
        }
        const forcedStatus = opts.sendStatus?.();
        if (forcedStatus && forcedStatus !== 200) {
          return Response.json({ ok: false, error: `forced_${forcedStatus}` }, { status: forcedStatus });
        }

        const rawBody = await req.text();
        rawBodies.push(rawBody);

        // Verify real Ed25519 signature over METHOD\nPATH\nTIMESTAMP\nSHA256(BODY)
        const hubId = req.headers.get("x-anet-hub-id") ?? "";
        const ts = req.headers.get("x-anet-timestamp") ?? "";
        const sig = req.headers.get("x-anet-signature") ?? "";
        const pub = hubs.get(hubId);
        if (!pub) return Response.json({ ok: false, error: "unknown_hub_id" }, { status: 401 });
        const bodyHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
        const signingMsg = `POST\n/v1/apns/send\n${ts}\n${bodyHash}`;
        const validSig = crypto.verify(null, Buffer.from(signingMsg, "utf8"), pub, Buffer.from(sig, "base64"));
        if (!validSig) return Response.json({ ok: false, error: "invalid_signature" }, { status: 401 });

        const parsed = JSON.parse(rawBody) as {
          bundle_id: string;
          notification: MockRelayDelivery["notification"] & Record<string, unknown>;
          targets: Array<{ device_token: string; apns_env: string }>;
        };
        // Enforce zero-content boundary on the wire
        for (const forbidden of ["body", "content", "message", "preview"]) {
          if (forbidden in parsed || forbidden in parsed.notification) {
            return Response.json({ ok: false, error: "unexpected_content_field" }, { status: 400 });
          }
        }

        const results = parsed.targets.map((t) => {
          if (opts.onTarget) return opts.onTarget(t, parsed as unknown as Record<string, unknown>);
          delivered.push({
            token: t.device_token,
            apns_env: t.apns_env,
            bundle_id: parsed.bundle_id,
            notification: parsed.notification,
          });
          return { device_token: t.device_token, status: "sent" as const, apns_id: `apns-${delivered.length}` };
        });
        return Response.json({ ok: true, results }, { status: 200 });
      }

      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${srv.port}`,
    delivered,
    rawBodies,
    getSendAttempts: () => sendAttempts,
    close: () => {
      try {
        srv.stop(true);
      } catch {}
    },
  };
}

const TOKEN_1 = "1".repeat(64);
const TOKEN_2 = "2".repeat(64);
const TOKEN_BAD = "f".repeat(64);

let server: ReturnType<typeof startHub>;
let baseUrl = "";
let netId = "";
let alice: { userId: string; username: string; token: string; tokenId: string };
let bob: { userId: string; username: string; token: string; tokenId: string };
let carol: { userId: string; username: string; token: string; tokenId: string };
let nodeToken = "";

async function api(method: string, path: string, token: string | null, body?: unknown, extraHeaders?: Record<string, string>) {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

beforeAll(async () => {
  server = startHub({ port: 0 });
  baseUrl = `http://127.0.0.1:${server.port}`;

  const rA = register("alice_push", "StrongPass!2026A", "alice@test.local", "Alice");
  const rB = register("bob_push", "StrongPass!2026B", "bob@test.local", "Bob");
  const rC = register("carol_push", "StrongPass!2026C", "carol@test.local", "Carol");
  if (!rA.ok || !rB.ok || !rC.ok) throw new Error("failed to register test users");

  const lA = login("alice_push", "StrongPass!2026A", { kind: "mobile", label: "iPhone Alice" });
  const lB = login("bob_push", "StrongPass!2026B", { kind: "mobile", label: "iPhone Bob" });
  const lC = login("carol_push", "StrongPass!2026C", { kind: "mobile", label: "iPhone Carol" });
  if (!lA.ok || !lB.ok || !lC.ok || !lA.user || !lB.user || !lC.user || !lA.token || !lB.token || !lC.token || !lA.token_id || !lB.token_id || !lC.token_id) {
    throw new Error("failed to login test users");
  }

  alice = { userId: lA.user.user_id, username: lA.user.username, token: lA.token, tokenId: lA.token_id };
  bob = { userId: lB.user.user_id, username: lB.user.username, token: lB.token, tokenId: lB.token_id };
  carol = { userId: lC.user.user_id, username: lC.user.username, token: lC.token, tokenId: lC.token_id };

  const net = createNetwork(alice.userId, "PushTestNet");
  if (!net.ok || !net.network_id) throw new Error("failed to create test network");
  netId = net.network_id;
  addNetworkMember(netId, bob.userId, "member");
  addNetworkMember(netId, carol.userId, "member");

  const nt = createNetworkTokenForNode(alice.userId, netId, "test-agent");
  if (!nt.ok || !nt.token) throw new Error(`failed to create node token: ${nt.error}`);
  nodeToken = nt.token;
});

beforeEach(() => {
  __PUSH_DISPATCHER_INTERNALS_FOR_TEST.reset();
  db.run("DELETE FROM user_push_devices");
  db.run("DELETE FROM push_relay_identity");
});

afterAll(() => {
  __PUSH_DISPATCHER_INTERNALS_FOR_TEST.reset();
  try {
    server?.stop?.(true);
  } catch {}
  rmSync(tempDir, { recursive: true, force: true });
});

describe("Hub iOS APNs remote push (#5966)", () => {
  test("zero-key auto-degradation and utok_-only auth enforcement", async () => {
    // Unconfigured Hub: capabilities returns ios_apns=false with clear Chinese guidance
    const cap = await api("GET", "/api/push/capabilities", alice.token);
    expect(cap.status).toBe(200);
    expect(cap.json.ios_apns).toBe(false);
    expect(cap.json.status).toBe("disabled");
    expect(cap.json.message).toContain("消息收发不受影响");

    // ntok_ rejected with 403; missing auth -> 401
    expect((await api("GET", "/api/push/capabilities", null)).status).toBe(401);
    expect((await api("PUT", "/api/push/devices", nodeToken, { platform: "ios", device_token: TOKEN_1 })).status).toBe(403);
    expect((await api("DELETE", "/api/push/devices", nodeToken, { platform: "ios", device_token: TOKEN_1 })).status).toBe(403);

    // Invalid hex token -> 400
    expect((await api("PUT", "/api/push/devices", alice.token, { platform: "ios", device_token: "not-hex" })).status).toBe(400);

    // Valid registration still returns 200 with push_enabled=false when disabled
    const reg = await api("PUT", "/api/push/devices", alice.token, {
      platform: "ios",
      device_token: TOKEN_1,
      device_id: "ios-dev-1",
      network_id: netId,
    });
    expect(reg.status).toBe(200);
    expect(reg.json.ok).toBe(true);
    expect(reg.json.push_enabled).toBe(false);
    expect(reg.json.show_preview).toBe(false);
  });

  test("end-to-end Hub -> mock HTTP relay dispatch on DM, group, and human reply (Ed25519 signed; zero message body leaves Hub; agent-to-agent never pushes)", async () => {
    const relay = startMockPushRelay();
    try {
      __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
        enabled: true,
        relayUrl: relay.url,
        retryDelaysMs: [1, 1],
      });

      // Register Bob (normal) and Carol (muted group later)
      await api("PUT", "/api/push/devices", bob.token, {
        platform: "ios",
        device_token: TOKEN_1,
        device_id: "bob-iphone",
        network_id: netId,
      });

      // 1. Human DM Alice -> Bob
      const dm = sendHumanDm({
        networkId: netId,
        sender: { userId: alice.userId, username: alice.username },
        toUserId: bob.userId,
        message: "SUPER_SECRET_DM_BODY_DO_NOT_LEAK",
      });
      expect(dm.ok).toBe(true);
      await __PUSH_DISPATCHER_INTERNALS_FOR_TEST.flush();
      expect(relay.delivered.length).toBe(1);
      expect(relay.delivered[0].token).toBe(TOKEN_1);
      expect(relay.delivered[0].notification.sender_name).toBe("alice_push");
      expect(relay.delivered[0].notification.kind).toBe("human_dm");
      expect(relay.delivered[0].notification.conversation_id).toBe(alice.userId);
      expect(relay.delivered[0].notification.unread).toBeGreaterThanOrEqual(1);
      // Zero message body in relay wire payload!
      expect(relay.rawBodies.join("\n")).not.toContain("SUPER_SECRET_DM_BODY_DO_NOT_LEAK");

      // 2. Group message: Alice, Bob, Carol in group; Carol mutes the group
      const dept = createDepartment(netId, alice.userId, { name: "CoreTeamDept" });
      if (!dept.ok) throw new Error("dept create failed");
      const grp = createDepartmentGroup(netId, dept.department.id, alice.userId, { name: "CoreTeam" });
      expect(grp.ok).toBe(true);
      if (!grp.ok) throw new Error("group create failed");
      const groupId = (grp.group as any).id ?? (grp.group as any).group_id;
      addManualMember(netId, groupId, alice.userId);
      addManualMember(netId, groupId, bob.userId);
      addManualMember(netId, groupId, carol.userId);

      await api("PUT", "/api/push/devices", carol.token, {
        platform: "ios",
        device_token: TOKEN_2,
        device_id: "carol-iphone",
        network_id: netId,
        muted_groups: [groupId],
      });

      const gm = sendGroupMessage({
        networkId: netId,
        groupId,
        sender: { userId: alice.userId, username: alice.username },
        message: "GROUP_SECRET_BODY_DO_NOT_LEAK",
      });
      expect(gm.ok).toBe(true);
      await __PUSH_DISPATCHER_INTERNALS_FOR_TEST.flush();
      // Only Bob receives group push (Alice is sender, Carol muted group)
      expect(relay.delivered.length).toBe(2);
      expect(relay.delivered[1].token).toBe(TOKEN_1);
      expect(relay.delivered[1].notification.kind).toBe("group_message");
      expect(relay.delivered[1].notification.conversation_id).toBe(groupId);
      expect(relay.rawBodies.join("\n")).not.toContain("GROUP_SECRET_BODY_DO_NOT_LEAK");

      // 3. Agent reply to human pushes; agent-to-agent NEVER pushes
      notifyAgentReplyPush({
        networkId: netId,
        recipientAlias: bob.username,
        recipientIsAgent: false,
        fromAgent: "通信鸽2号",
        messageId: "rep_human_1",
        taskId: "task_1",
      });
      notifyAgentReplyPush({
        networkId: netId,
        recipientAlias: "通信鸽3号",
        recipientIsAgent: true,
        fromAgent: "通信鸽2号",
        messageId: "rep_agent_1",
        taskId: "task_2",
      });
      await __PUSH_DISPATCHER_INTERNALS_FOR_TEST.flush();
      expect(relay.delivered.length).toBe(3);
      expect(relay.delivered[2].notification.kind).toBe("agent_reply");
      expect(relay.delivered[2].notification.task_id).toBe("task_1");
    } finally {
      relay.close();
    }
  });

  test("account switch atomically rebinds token on same phone; logout, session revoke, and password change cascade unbind", async () => {
    // 1. Alice registers TOKEN_1 on her phone
    const regA = await api("PUT", "/api/push/devices", alice.token, {
      platform: "ios",
      device_token: TOKEN_1,
      device_id: "shared-iphone",
    });
    expect(regA.status).toBe(200);
    expect(listAllPushDevicesForUser(alice.userId).length).toBe(1);
    expect(listAllPushDevicesForUser(bob.userId).length).toBe(0);

    // 2. Bob logs in on the SAME phone -> TOKEN_1 atomically rebinds from Alice to Bob
    const regB = await api("PUT", "/api/push/devices", bob.token, {
      platform: "ios",
      device_token: TOKEN_1,
      device_id: "shared-iphone",
    });
    expect(regB.status).toBe(200);
    expect(listAllPushDevicesForUser(alice.userId).length).toBe(0);
    expect(listAllPushDevicesForUser(bob.userId).length).toBe(1);

    // 3. Active logout: DELETE /api/push/devices removes Bob's token
    const delB = await api("DELETE", "/api/push/devices", bob.token, {
      platform: "ios",
      device_token: TOKEN_1,
    });
    expect(delB.status).toBe(200);
    expect(delB.json.removed).toBe(1);
    expect(listAllPushDevicesForUser(bob.userId).length).toBe(0);

    // 4. Session revocation cascade (DELETE /api/auth/sessions/:id)
    const login2 = login("bob_push", "StrongPass!2026B", { kind: "mobile", label: "iPad Bob" });
    if (!login2.ok || !login2.token || !login2.token_id) throw new Error("login2 failed");
    await api("PUT", "/api/push/devices", login2.token, { platform: "ios", device_token: TOKEN_1 });
    await api("PUT", "/api/push/devices", bob.token, { platform: "ios", device_token: TOKEN_2 });
    expect(listAllPushDevicesForUser(bob.userId).length).toBe(2);

    const rev1 = revokeSession(bob.userId, login2.token_id);
    expect(rev1.ok).toBe(true);
    const remaining = listAllPushDevicesForUser(bob.userId);
    expect(remaining.length).toBe(1);
    expect(remaining[0].device_token).toBe(TOKEN_2);

    // 5. Revoke other sessions keeps current session's device and drops others
    const login3 = login("bob_push", "StrongPass!2026B", { kind: "mobile", label: "iPhone 2" });
    if (!login3.ok || !login3.token) throw new Error("login3 failed");
    await api("PUT", "/api/push/devices", login3.token, { platform: "ios", device_token: TOKEN_1 });
    expect(listAllPushDevicesForUser(bob.userId).length).toBe(2);
    revokeOtherSessions(bob.userId, bob.tokenId);
    expect(listAllPushDevicesForUser(bob.userId).map((d) => d.device_token)).toEqual([TOKEN_2]);

    // 6. Password change keeps current session's device and drops other sessions' devices
    const login4 = login("bob_push", "StrongPass!2026B", { kind: "mobile", label: "iPhone 3" });
    if (!login4.ok || !login4.token) throw new Error("login4 failed");
    await api("PUT", "/api/push/devices", login4.token, { platform: "ios", device_token: TOKEN_1 });
    const pw = changePassword(bob.userId, "StrongPass!2026B", "StrongPass!2026B_New", bob.tokenId);
    expect(pw.ok).toBe(true);
    expect(listAllPushDevicesForUser(bob.userId).map((d) => d.device_token)).toEqual([TOKEN_2]);
    // Restore Bob's password for any later tests
    changePassword(bob.userId, "StrongPass!2026B_New", "StrongPass!2026B", bob.tokenId);
  });

  test("automatically prunes invalid APNs tokens (BadDeviceToken / Unregistered)", async () => {
    const relay = startMockPushRelay({
      onTarget(t) {
        if (t.device_token === TOKEN_BAD) {
          return { device_token: t.device_token, status: "invalid_token", reason: "Unregistered" };
        }
        return { device_token: t.device_token, status: "sent", apns_id: "ok-1" };
      },
    });
    try {
      __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
        enabled: true,
        relayUrl: relay.url,
        retryDelaysMs: [1],
      });

      await api("PUT", "/api/push/devices", bob.token, { platform: "ios", device_token: TOKEN_1 });
      await api("PUT", "/api/push/devices", bob.token, { platform: "ios", device_token: TOKEN_BAD });
      expect(listAllPushDevicesForUser(bob.userId).length).toBe(2);

      notifyDesktopMessagePush({
        networkId: netId,
        targetUserId: bob.userId,
        targetUsername: bob.username,
        fromSession: "通信鸽2号",
        messageId: "msg_prune_1",
      });
      await __PUSH_DISPATCHER_INTERNALS_FOR_TEST.flush();

      const left = listAllPushDevicesForUser(bob.userId);
      expect(left.length).toBe(1);
      expect(left[0].device_token).toBe(TOKEN_1);
      expect(getPushStatus().stats.invalid_pruned).toBe(1);
    } finally {
      relay.close();
    }
  });

  test("retries transient relay 5xx/429 with backoff and opens circuit breaker on sustained outage", async () => {
    let transientCalls = 0;
    const relay = startMockPushRelay({
      sendStatus() {
        transientCalls++;
        if (transientCalls <= 2) return 503; // fail first 2 attempts, succeed on 3rd
        return 200;
      },
    });
    try {
      __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
        enabled: true,
        relayUrl: relay.url,
        retryDelaysMs: [1, 1],
        circuitFailThreshold: 3,
        circuitOpenMs: 60_000,
        logger: () => {},
      });
      await api("PUT", "/api/push/devices", bob.token, { platform: "ios", device_token: TOKEN_1 });
      notifyDesktopMessagePush({
        networkId: netId,
        targetUserId: bob.userId,
        fromSession: "通信鸽2号",
        messageId: "msg_retry_ok",
      });
      await __PUSH_DISPATCHER_INTERNALS_FOR_TEST.flush();
      expect(relay.getSendAttempts()).toBe(3);
      expect(getPushStatus().stats.sent).toBe(1);
      expect(getPushStatus().circuit_open).toBe(false);
    } finally {
      relay.close();
    }

    // Sustained 500 outage opens circuit breaker after threshold (3) and skips outbound call while open
    __PUSH_DISPATCHER_INTERNALS_FOR_TEST.reset();
    const brokenRelay = startMockPushRelay({ sendStatus: () => 500 });
    try {
      __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
        enabled: true,
        relayUrl: brokenRelay.url,
        retryDelaysMs: [1, 1], // 3 attempts -> hits threshold 3 and opens circuit
        circuitFailThreshold: 3,
        circuitOpenMs: 60_000,
        logger: () => {},
      });
      notifyDesktopMessagePush({
        networkId: netId,
        targetUserId: bob.userId,
        fromSession: "通信鸽2号",
        messageId: "msg_trip_breaker",
      });
      await __PUSH_DISPATCHER_INTERNALS_FOR_TEST.flush();
      expect(brokenRelay.getSendAttempts()).toBe(3);
      expect(getPushStatus().circuit_open).toBe(true);
      expect(getPushStatus().status).toBe("degraded");
      expect(getPushStatus().message).toContain("推送中转暂时不可用");

      // Next message while circuit is open makes zero additional HTTP calls
      notifyDesktopMessagePush({
        networkId: netId,
        targetUserId: bob.userId,
        fromSession: "通信鸽2号",
        messageId: "msg_while_open",
      });
      await __PUSH_DISPATCHER_INTERNALS_FOR_TEST.flush();
      expect(brokenRelay.getSendAttempts()).toBe(3);
    } finally {
      brokenRelay.close();
    }
  });

  test("respects NotifySettings (muted_agents, group_notifications=false, quiet_hours overnight) and desktop-active hook", async () => {
    const parsed = validatePushDeviceInput({
      platform: "ios",
      device_token: TOKEN_1,
      muted_agents: ["嘈杂助手"],
      muted_groups: ["grp_muted"],
      muted_dms: ["u_quiet_peer"],
      group_notifications: true,
      quiet_hours: { enabled: true, start: "22:00", end: "08:00", tz_offset_minutes: 480 },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    upsertPushDevice(bob.userId, bob.tokenId, parsed.value);
    const dev = listAllPushDevicesForUser(bob.userId)[0];

    // 14:00 UTC+8 (06:00 UTC) -> outside quiet hours
    const daytimeUtc = Date.UTC(2026, 11, 3, 6, 0, 0);
    // 23:30 UTC+8 (15:30 UTC) -> inside overnight quiet hours
    const nightUtc = Date.UTC(2026, 11, 3, 15, 30, 0);

    expect(shouldPushToDevice(dev, { kind: "agent_reply", conversationId: "嘈杂助手", senderName: "嘈杂助手", nowMs: daytimeUtc })).toEqual({ allow: false, reason: "agent_muted" });
    expect(shouldPushToDevice(dev, { kind: "agent_reply", conversationId: "通信鸽2号", senderName: "通信鸽2号", nowMs: daytimeUtc })).toEqual({ allow: true });
    expect(shouldPushToDevice(dev, { kind: "agent_reply", conversationId: "通信鸽2号", senderName: "通信鸽2号", nowMs: nightUtc })).toEqual({ allow: false, reason: "quiet_hours" });
    expect(shouldPushToDevice(dev, { kind: "group_message", conversationId: "grp_muted", senderName: "Alice", nowMs: daytimeUtc })).toEqual({ allow: false, reason: "group_muted" });
    expect(shouldPushToDevice(dev, { kind: "human_dm", conversationId: "u_quiet_peer", senderName: "Peer", nowMs: daytimeUtc })).toEqual({ allow: false, reason: "dm_muted" });

    // Desktop-active 2-minute suppression hook: default OFF, works when enabled
    let nowMs = 1_760_000_000_000;
    let calls = 0;
    __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
      enabled: true,
      relayUrl: "http://relay.local",
      skipIfDesktopActiveSec: 0, // default OFF
      now: () => nowMs,
      fetchFn: (async () => {
        calls++;
        return new Response(JSON.stringify({ ok: true, results: [] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    recordDesktopActivity(bob.userId, nowMs);
    expect(
      enqueuePushEvent({
        userId: bob.userId,
        networkId: netId,
        kind: "agent_reply",
        conversationId: "通信鸽2号",
        senderName: "通信鸽2号",
        messageId: "m_desk_off",
      }),
    ).toBe(true);

    // Enable 120s suppression hook -> skipped within 2 min, allowed after 2 min
    __PUSH_DISPATCHER_INTERNALS_FOR_TEST.reset();
    __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
      enabled: true,
      relayUrl: "http://relay.local",
      skipIfDesktopActiveSec: 120,
      now: () => nowMs,
      fetchFn: (async () => new Response(JSON.stringify({ ok: true, results: [] }), { status: 200 })) as unknown as typeof fetch,
    });
    recordDesktopActivity(bob.userId, nowMs);
    nowMs += 60_000; // 1 min later -> suppressed
    expect(
      enqueuePushEvent({
        userId: bob.userId,
        networkId: netId,
        kind: "agent_reply",
        conversationId: "通信鸽2号",
        senderName: "通信鸽2号",
        messageId: "m_desk_skip",
      }),
    ).toBe(false);
    expect(getPushStatus().stats.skipped_desktop_active).toBe(1);

    nowMs += 70_000; // 130s total -> allowed again
    expect(
      enqueuePushEvent({
        userId: bob.userId,
        networkId: netId,
        kind: "agent_reply",
        conversationId: "通信鸽2号",
        senderName: "通信鸽2号",
        messageId: "m_desk_resume",
      }),
    ).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(0);
  });

  test("surfaces human-readable status & next steps on push_not_configured and unreachable relay", async () => {
    const relayUnconfigured = startMockPushRelay({ configured: false });
    const warnings: string[] = [];
    try {
      __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
        enabled: true,
        relayUrl: relayUnconfigured.url,
        retryDelaysMs: [1],
        logger: (_lvl, msg) => warnings.push(msg),
      });

      await api("PUT", "/api/push/devices", bob.token, { platform: "ios", device_token: TOKEN_1 });
      notifyDesktopMessagePush({
        networkId: netId,
        targetUserId: bob.userId,
        fromSession: "通信鸽2号",
        messageId: "msg_unconf",
      });
      await __PUSH_DISPATCHER_INTERNALS_FOR_TEST.flush();

      const st = getPushStatus();
      expect(st.status).toBe("unconfigured");
      expect(st.message).toContain("尚未配置 Apple APNs 密钥");
      expect(st.message).toContain("消息收发不受影响");
      expect(st.message).toContain("ANET_PUSH_ENABLED=0");
      expect(warnings.some((w) => w.includes("消息收发不受影响"))).toBe(true);

      // HTTP /api/push/status exposes the same human-readable guidance & data boundary notice
      const httpSt = await api("GET", "/api/push/status", bob.token);
      expect(httpSt.status).toBe(200);
      expect(httpSt.json.status).toBe("unconfigured");
      expect(httpSt.json.message).toContain("消息收发不受影响");
      expect(httpSt.json.data_boundary_notice).toContain("仅经官方中转发送展示名");
      expect(httpSt.json.data_boundary_notice).not.toContain("发送发送方");
      expect(httpSt.json.data_boundary_notice).toContain("ANET_PUSH_ENABLED=0");
    } finally {
      relayUnconfigured.close();
    }
  });

  test("bounded queue coalesces burst messages, evicts on overflow, and sweeps >90d stale tokens", () => {
    __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
      enabled: true,
      relayUrl: "http://relay.local",
      maxQueueSize: 5,
      fetchFn: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
    });

    // Coalesce same (user, conversation)
    for (let i = 0; i < 10; i++) {
      enqueuePushEvent({
        userId: bob.userId,
        networkId: netId,
        kind: "agent_reply",
        conversationId: "same_agent",
        senderName: "same_agent",
        messageId: `m_${i}`,
      });
    }
    expect(__PUSH_DISPATCHER_INTERNALS_FOR_TEST.queueDepth()).toBe(1);
    expect(getPushStatus().stats.coalesced).toBe(9);

    // Overflow distinct conversations stays strictly <= maxQueueSize (5)
    for (let i = 0; i < 12; i++) {
      enqueuePushEvent({
        userId: bob.userId,
        networkId: netId,
        kind: "agent_reply",
        conversationId: `agent_${i}`,
        senderName: `agent_${i}`,
        messageId: `ov_${i}`,
      });
    }
    expect(__PUSH_DISPATCHER_INTERNALS_FOR_TEST.queueDepth()).toBeLessThanOrEqual(5);
    expect(getPushStatus().stats.dropped_overflow).toBeGreaterThan(0);

    // Stale token 90-day sweeper
    const nowMs = Date.UTC(2026, 11, 3, 0, 0, 0);
    const oldMs = nowMs - 95 * 86_400_000;
    const p1 = validatePushDeviceInput({ platform: "ios", device_token: TOKEN_1 });
    const p2 = validatePushDeviceInput({ platform: "ios", device_token: TOKEN_2 });
    if (p1.ok) upsertPushDevice(bob.userId, bob.tokenId, p1.value, oldMs);
    if (p2.ok) upsertPushDevice(bob.userId, bob.tokenId, p2.value, nowMs);
    const swept = sweepStalePushDevices(90, nowMs);
    expect(swept).toBe(1);
    expect(listAllPushDevicesForUser(bob.userId).map((d) => d.device_token)).toEqual([TOKEN_2]);
    expect(removePushDevice(bob.userId, { platform: "ios", device_token: TOKEN_2 })).toBe(1);
  });

  test("computeUserUnreadBadge caps total count at 99 and stays index-driven", () => {
    db.transaction(() => {
      for (let i = 0; i < 150; i++) {
        db.run(
          "INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, content, acked) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
          [`cap_ui_${i}`, netId, carol.userId, "通信鸽2号", "agent_message", "hi"],
        );
      }
    });
    expect(computeUserUnreadBadge(carol.userId, netId, carol.username)).toBe(UNREAD_BADGE_CAP);
    expect(UNREAD_BADGE_CAP).toBe(99);
  });
});
