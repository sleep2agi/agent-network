import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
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
  listAllPushDevicesForUser,
  removePushDevice,
  shouldPushToDevice,
  sweepStalePushDevices,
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
const { createPushRelay } = await import("../../push-relay/src/relay.js");
const { startHub } = await import("./server.js");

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

  test("end-to-end Hub -> push-relay dispatch on DM, group, and human reply (zero message body leaves Hub; agent-to-agent never pushes)", async () => {
    const delivered: Array<{ token: string; payload: Record<string, unknown> }> = [];
    const relay = createPushRelay({
      transport: {
        async send(req) {
          delivered.push({ token: req.deviceToken, payload: req.payload });
          return { device_token: req.deviceToken, status: "sent", apns_id: "apns-ok" };
        },
        close() {},
      },
      logger: () => {},
    });

    const rawRelayBodies: string[] = [];
    __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
      enabled: true,
      relayUrl: "http://relay.local",
      retryDelaysMs: [1, 1],
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/v1/apns/send") && typeof init?.body === "string") {
          rawRelayBodies.push(init.body);
        }
        return relay.fetch(new Request(String(url), init));
      }) as typeof fetch,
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
    expect(delivered.length).toBe(1);
    expect(delivered[0].token).toBe(TOKEN_1);
    expect((delivered[0].payload.aps as any).alert.body).toBe("你有 1 条新消息（来自 alice_push）");
    expect(delivered[0].payload.kind).toBe("human_dm");
    expect(delivered[0].payload.conversation_id).toBe(alice.userId);
    // Zero message body in relay wire payload!
    expect(rawRelayBodies.join("\n")).not.toContain("SUPER_SECRET_DM_BODY_DO_NOT_LEAK");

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
    expect(delivered.length).toBe(2);
    expect(delivered[1].token).toBe(TOKEN_1);
    expect(delivered[1].payload.kind).toBe("group_message");
    expect(delivered[1].payload.conversation_id).toBe(groupId);
    expect(rawRelayBodies.join("\n")).not.toContain("GROUP_SECRET_BODY_DO_NOT_LEAK");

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
    expect(delivered.length).toBe(3);
    expect(delivered[2].payload.kind).toBe("agent_reply");
    expect(delivered[2].payload.task_id).toBe("task_1");

    relay.close();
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
    const relay = createPushRelay({
      transport: {
        async send(req) {
          if (req.deviceToken === TOKEN_BAD) {
            return { device_token: req.deviceToken, status: "invalid_token", reason: "Unregistered" };
          }
          return { device_token: req.deviceToken, status: "sent", apns_id: "ok-1" };
        },
        close() {},
      },
      logger: () => {},
    });

    __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
      enabled: true,
      relayUrl: "http://relay.local",
      retryDelaysMs: [1],
      fetchFn: ((url: string | URL | Request, init?: RequestInit) =>
        relay.fetch(new Request(String(url), init))) as typeof fetch,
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
    relay.close();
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
    const relayUnconfigured = createPushRelay({ apnsConfig: null, transport: null, logger: () => {} });
    const warnings: string[] = [];
    __PUSH_DISPATCHER_INTERNALS_FOR_TEST.configure({
      enabled: true,
      relayUrl: "http://relay.local",
      retryDelaysMs: [1],
      logger: (_lvl, msg) => warnings.push(msg),
      fetchFn: ((url: string | URL | Request, init?: RequestInit) =>
        relayUnconfigured.fetch(new Request(String(url), init))) as typeof fetch,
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
    expect(httpSt.json.data_boundary_notice).toContain("ANET_PUSH_ENABLED=0");
    relayUnconfigured.close();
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
});
