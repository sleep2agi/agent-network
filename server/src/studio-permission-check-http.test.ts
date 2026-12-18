// #6417 (parent #6412) — GET /api/studio/permission-check HTTP 回归与安全防探测单测。
//
// 覆盖：全网管理员、受限成员双端可见（放行 + allowlist/dept 拦截且零白名单泄露）、
// 受限成员缺任一端可见权 / 节点不存在 / 跨网节点返回逐字节一致的统一 403、
// 跨网越权隔离、节点令牌拒绝、非法参数与离线/停机状态。

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { db } from "./db.js";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { replaceAgentGrants } from "./agent-access.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-studio-perm-6417-"));
const PW = "StudioPerm6417!";
let BASE = "";
let hub: any = null;

let adminToken = "", adminId = "", netA = "";
let restrictedToken = "", restrictedId = "", netRestrictedHome = "";
let netB = "";
let nodeToken = "";

const DEPT_ROOT = "dept_sp6417_root";
const DEPT_CHILD = "dept_sp6417_child";
const SECRET_ALLOWLIST_ENTRY = "secret_boss_alias_do_not_leak";

const N_A = { id: "n_sp6417_a", alias: "sp6417_a" };
const N_B = { id: "n_sp6417_b", alias: "sp6417_b" };
const N_HIDDEN = { id: "n_sp6417_hidden", alias: "sp6417_hidden" };
const N_OFFLINE = { id: "n_sp6417_offline", alias: "sp6417_offline" };
const N_STOPPED = { id: "n_sp6417_stopped", alias: "sp6417_stopped" };
const N_OTHER_NET = { id: "n_sp6417_other", alias: "sp6417_other" };

async function call(token: string | null, path: string, method = "GET") {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, text, body, cacheControl: res.headers.get("cache-control") };
}

function seedNode(opts: {
  net: string; id: string; alias: string; owner: string;
  dept?: string | null; status?: string | null; lifecycle?: string;
  inboxAllowlist?: string[] | null; peerAllowlist?: string[] | null;
  toolAllowlist?: string[] | null; mode?: string;
}) {
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, department_id, lifecycle_state, permission_mode, inbox_allowlist, peer_allowlist, tool_allowlist)
     VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    [
      opts.id, opts.alias, opts.net, opts.owner, opts.dept ?? null,
      opts.lifecycle ?? "active", opts.mode ?? "normal",
      opts.inboxAllowlist ? JSON.stringify(opts.inboxAllowlist) : null,
      opts.peerAllowlist ? JSON.stringify(opts.peerAllowlist) : null,
      opts.toolAllowlist ? JSON.stringify(opts.toolAllowlist) : null,
    ],
  );
  if (opts.status !== null) {
    db.run(
      `INSERT INTO sessions (session_id, alias, node_id, status, network_id, updated_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'), datetime('now'))`,
      [`s_${opts.id}`, opts.alias, opts.id, opts.status ?? "idle", opts.net],
    );
  }
}

function cleanup() {
  for (const n of [netA, netB, netRestrictedHome].filter(Boolean)) {
    db.run("DELETE FROM network_member_agent_grants WHERE network_id = ?1", [n]);
    db.run("DELETE FROM network_departments WHERE network_id = ?1", [n]);
    db.run("DELETE FROM sessions WHERE network_id = ?1", [n]);
    db.run("DELETE FROM nodes WHERE network_id = ?1", [n]);
    db.run("DELETE FROM network_members WHERE network_id = ?1", [n]);
    db.run("DELETE FROM networks WHERE network_id = ?1", [n]);
  }
}

beforeAll(async () => {
  process.env.COMMHUB_DATA_DIR = DIR;
  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, startWatchers: false });
  BASE = `http://127.0.0.1:${hub.port}`;

  const suffix = Math.random().toString(36).slice(2, 8);
  const aReg = await register(`sp6417_admin_${suffix}`, PW);
  if (!aReg.ok) throw new Error(aReg.error);
  adminId = aReg.user.user_id;
  adminToken = aReg.token;
  netA = aReg.network_id;

  const rReg = await register(`sp6417_member_${suffix}`, PW);
  if (!rReg.ok) throw new Error(rReg.error);
  restrictedId = rReg.user.user_id;
  restrictedToken = rReg.token;
  netRestrictedHome = rReg.network_id;

  addNetworkMember(netA, restrictedId, "member");
  db.run("UPDATE network_members SET agent_access = 'granted' WHERE network_id = ?1 AND user_id = ?2", [netA, restrictedId]);

  netB = `net_sp6417_b_${suffix}`;
  db.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES (?1, 'SP6417 B', ?2)", [netB, adminId]);
  addNetworkMember(netB, adminId, "owner");

  db.run("INSERT INTO network_departments (department_id, network_id, name, parent_id) VALUES (?1, ?2, 'Root', NULL)", [DEPT_ROOT, netA]);
  db.run("INSERT INTO network_departments (department_id, network_id, name, parent_id) VALUES (?1, ?2, 'Child', ?3)", [DEPT_CHILD, netA, DEPT_ROOT]);

  // N_A is in DEPT_CHILD and restricts inbox to SECRET_ALLOWLIST_ENTRY only.
  // N_B restricts inbox to dept:DEPT_ROOT (so N_A in DEPT_CHILD is allowed, while N_OFFLINE outside dept is blocked).
  seedNode({ net: netA, id: N_A.id, alias: N_A.alias, owner: adminId, dept: DEPT_CHILD, inboxAllowlist: [SECRET_ALLOWLIST_ENTRY] });
  seedNode({ net: netA, id: N_B.id, alias: N_B.alias, owner: adminId, inboxAllowlist: [`dept:${DEPT_ROOT}`] });
  seedNode({ net: netA, id: N_HIDDEN.id, alias: N_HIDDEN.alias, owner: adminId });
  seedNode({ net: netA, id: N_OFFLINE.id, alias: N_OFFLINE.alias, owner: adminId, status: "offline" });
  seedNode({ net: netA, id: N_STOPPED.id, alias: N_STOPPED.alias, owner: adminId, lifecycle: "stopped" });
  seedNode({ net: netB, id: N_OTHER_NET.id, alias: N_OTHER_NET.alias, owner: adminId });

  const grant = replaceAgentGrants({
    networkId: netA,
    userId: restrictedId,
    grants: [
      { node_id: N_A.id, can_message: true },
      { node_id: N_B.id, can_message: true },
    ],
    actorUserId: adminId,
  });
  if (!grant.ok) throw new Error(grant.error);

  const nt = createNetworkTokenForNode(adminId, netA, N_A.alias, N_A.id);
  if (!nt.ok || !nt.token) throw new Error(nt.error ?? "failed to mint node token");
  nodeToken = nt.token;
});

afterAll(() => {
  try { hub?.stop(true); } catch {}
  cleanup();
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6417 — GET /api/studio/permission-check", () => {
  test("auth, method, network_id, and query param validation", async () => {
    expect((await call(null, `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_B.id}`)).status).toBe(401);
    const rNode = await call(nodeToken, `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_B.id}`);
    expect(rNode.status).toBe(403);
    expect(rNode.body.error).toBe("user_token_required");

    expect((await call(adminToken, `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_B.id}`, "POST")).status).toBe(405);
    expect((await call(adminToken, `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}`)).status).toBe(400);
    expect((await call(adminToken, `/api/studio/permission-check?network_id=${netA}&from=&to=${N_B.id}`)).status).toBe(400);
    expect((await call(adminToken, `/api/studio/permission-check?network_id=${netA}&from=bad%20id&to=${N_B.id}`)).status).toBe(400);
    // Restricted user belongs to 2 networks (netRestrictedHome + netA) -> omitting network_id => 400
    expect((await call(restrictedToken, `/api/studio/permission-check?from=${N_A.id}&to=${N_B.id}`)).status).toBe(400);
  });

  test("admin & restricted member with both nodes visible: bidirectional verdicts honor dept/inbox/peer/mode/tool/offline rules with ZERO allowlist leakage", async () => {
    for (const tok of [adminToken, restrictedToken]) {
      const r = await call(tok, `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_B.id}`);
      expect(r.status).toBe(200);
      expect(r.cacheControl).toBe("no-store");
      expect(r.body).toEqual({
        ok: true,
        network_id: netA,
        from_node_id: N_A.id,
        to_node_id: N_B.id,
        forward: { status: "allowed", reason: "allowed" },
        reverse: { status: "restricted", reason: "allowlist_restricted" },
      });
      // Security red-line: response must NEVER leak allowlist entries, member names, or dept IDs
      expect(r.text).not.toContain(SECRET_ALLOWLIST_ENTRY);
      expect(r.text).not.toContain(DEPT_ROOT);
      expect(r.text).not.toContain("inbox_allowlist");
      expect(r.text).not.toContain("peer_allowlist");
    }

    // Self-dispatch is always allowed
    const rSelf = await call(restrictedToken, `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_A.id}`);
    expect(rSelf.status).toBe(200);
    expect(rSelf.body.forward).toEqual({ status: "allowed", reason: "self_dispatch" });
    expect(rSelf.body.reverse).toEqual({ status: "allowed", reason: "self_dispatch" });

    // Target offline / stopped -> unverified; allowlist restriction still takes precedence
    const rOff = await call(adminToken, `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_OFFLINE.id}`);
    expect(rOff.status).toBe(200);
    expect(rOff.body.forward).toEqual({ status: "unverified", reason: "target_offline" });
    expect(rOff.body.reverse).toEqual({ status: "restricted", reason: "allowlist_restricted" });

    const rStop = await call(adminToken, `/api/studio/permission-check?network_id=${netA}&from=${N_B.id}&to=${N_STOPPED.id}`);
    expect(rStop.status).toBe(200);
    expect(rStop.body.forward).toEqual({ status: "unverified", reason: "target_stopped" });
    expect(rStop.body.reverse).toEqual({ status: "restricted", reason: "allowlist_restricted" });

    // Sender-side peer_allowlist, readonly mode, and tool_allowlist restrictions
    try {
      db.run("UPDATE nodes SET peer_allowlist = ?1 WHERE node_id = ?2", [JSON.stringify([SECRET_ALLOWLIST_ENTRY]), N_A.id]);
      const rPeer = await call(restrictedToken, `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_B.id}`);
      expect(rPeer.status).toBe(200);
      expect(rPeer.body.forward).toEqual({ status: "restricted", reason: "peer_allowlist_restricted" });
      expect(rPeer.text).not.toContain(SECRET_ALLOWLIST_ENTRY);

      db.run("UPDATE nodes SET peer_allowlist = NULL, permission_mode = 'readonly' WHERE node_id = ?1", [N_A.id]);
      const rRo = await call(restrictedToken, `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_B.id}`);
      expect(rRo.body.forward).toEqual({ status: "restricted", reason: "sender_readonly" });

      db.run("UPDATE nodes SET permission_mode = 'normal', tool_allowlist = ?1 WHERE node_id = ?2", [JSON.stringify(["get_inbox"]), N_A.id]);
      const rTool = await call(restrictedToken, `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_B.id}`);
      expect(rTool.body.forward).toEqual({ status: "restricted", reason: "tool_allowlist_restricted" });
    } finally {
      db.run("UPDATE nodes SET peer_allowlist = NULL, permission_mode = 'normal', tool_allowlist = NULL WHERE node_id = ?1", [N_A.id]);
    }
  });

  test("anti-enumeration: invisible endpoint, nonexistent node, and cross-network node return byte-identical 403", async () => {
    const cases = [
      `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_HIDDEN.id}`,
      `/api/studio/permission-check?network_id=${netA}&from=${N_HIDDEN.id}&to=${N_A.id}`,
      `/api/studio/permission-check?network_id=${netA}&from=${N_HIDDEN.id}&to=${N_OFFLINE.id}`,
      `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=n_sp6417_does_not_exist`,
      `/api/studio/permission-check?network_id=${netA}&from=n_sp6417_does_not_exist&to=${N_B.id}`,
      `/api/studio/permission-check?network_id=${netA}&from=${N_A.id}&to=${N_OTHER_NET.id}`,
    ];
    const responses = await Promise.all(cases.map((p) => call(restrictedToken, p)));
    for (const r of responses) {
      expect(r.status).toBe(403);
      expect(r.text).toBe(responses[0].text);
      expect(r.body).toEqual({ ok: false, error: "nodes_not_accessible" });
    }

    // Cross-network request to netB (where restricted member has no membership) -> 403
    const rCrossNet = await call(restrictedToken, `/api/studio/permission-check?network_id=${netB}&from=${N_OTHER_NET.id}&to=${N_OTHER_NET.id}`);
    expect(rCrossNet.status).toBe(403);
  });
});
