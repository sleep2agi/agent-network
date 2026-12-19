// admin 2026-11-15 —— 节点职责介绍要让「其他节点」也看得到。HTTP 集成(真实 Bun.serve,私有端口,临时库)。
//
// 钉住:
//   1. 网络 owner 经 PUT /api/nodes/:id/attrs 写 description(和 display_name 同一把 attrs_revision 锁);
//   2. 另一个节点用自己的节点令牌调 MCP get_all_status:目标那一行带 description(一行摘要,≤ 120 字);
//      没写的节点行里没有这个键(不给全网每行加一个 null);
//   3. MCP get_session_status:profile.description 是整段(含换行),另带 display_name / team / tags。
//   4. 自助:节点用**自己的**节点令牌能写**自己的** description(谁最清楚自己干什么);写别的节点 → 403(只有人能改别人)。
//
// 跑法:cd server && bun test src/node-description-http.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-node-desc-"));
process.env.COMMHUB_DB ||= join(DIR, "hub.db");
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
process.env.HOST = "127.0.0.1";
const stamp = Date.now();

let db: any;
let hub: any = null;
let BASE = "";
let NET = "";
let bossToken = "";
type Node = { alias: string; nodeId: string; token: string };
const nodes: Record<"reader" | "target" | "blank", Node> = {} as any;

async function tool(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const data = raw.split("\n").filter((x) => x.startsWith("data:"));
  const payload = data.length ? JSON.parse(data.at(-1)!.slice(5).trim()) : JSON.parse(raw);
  return JSON.parse(payload.result.content[0].text);
}

beforeAll(async () => {
  ({ db } = await import("./db.js"));
  const { createNetworkTokenForNode, register } = await import("./auth.js");
  const boss = register(`desc_boss_${stamp}`, "NodeDesc123!x");
  expect(boss.ok).toBe(true);
  bossToken = boss.token!; NET = boss.network_id!;
  for (const key of ["reader", "target", "blank"] as const) {
    const alias = `desc-${key}-${stamp}`;
    const nodeId = `n_desc_${key}_${stamp}`;
    const minted = createNetworkTokenForNode(boss.user!.user_id, NET, alias, nodeId);
    expect(minted.ok).toBe(true);
    nodes[key] = { alias, nodeId, token: minted.token! };
    db.run(`INSERT OR IGNORE INTO nodes (node_id, node_name, alias, runtime, network_id) VALUES (?1, ?2, ?2, 'claude-agent-sdk', ?3)`, [nodeId, alias, NET]);
  }
  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;
  for (const n of Object.values(nodes)) {
    expect((await tool(n.token, "report_status", { resume_id: `sdk-${n.nodeId}`, alias: n.alias, status: "idle", node_id: n.nodeId, network_id: NET })).ok).toBe(true);
  }
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

const DESC = `负责 App 发版：派发 release-desktop / ios-build，跑 finish-release 与 verify。${"细节".repeat(80)}\n\n找我：发版、签名、TestFlight。\n不做：Hub 改动。`;

describe("node description is visible to other nodes", () => {
  test("owner writes it through PUT /api/nodes/:id/attrs", async () => {
    const res = await fetch(`${BASE}/api/nodes/${encodeURIComponent(nodes.target.nodeId)}/attrs?network_id=${NET}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${bossToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ base_attrs_revision: 0, description: DESC, team: "发版" }),
    });
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body.description).toBe(DESC);
  });

  test("get_all_status (another node's token): target row carries a one-line summary; unwritten nodes carry no key", async () => {
    const r = await tool(nodes.reader.token, "get_all_status", {});
    expect(r.ok).toBe(true);
    const target = r.sessions.find((s: any) => s.alias === nodes.target.alias);
    const blank = r.sessions.find((s: any) => s.alias === nodes.blank.alias);
    expect(target).toBeDefined();
    expect(typeof target.description).toBe("string");
    expect(target.description.startsWith("负责 App 发版")).toBe(true);
    expect([...target.description].length).toBeLessThanOrEqual(120);
    expect(target.description.endsWith("…")).toBe(true);
    expect(target.description).not.toContain("\n");
    expect(blank).toBeDefined();
    expect("description" in blank).toBe(false);
  });

  test("self-service: a node writes its OWN description with its node token; writing another node is refused", async () => {
    const put = (token: string, ref: string, rev: number, description: string) => fetch(`${BASE}/api/nodes/${encodeURIComponent(ref)}/attrs?network_id=${NET}`, {
      method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ base_attrs_revision: rev, description }),
    });
    const own = await put(nodes.reader.token, nodes.reader.nodeId, 0, "负责读别人的名片。");
    expect(own.status).toBe(200);
    expect(((await own.json()) as any).description).toBe("负责读别人的名片。");
    const other = await put(nodes.reader.token, nodes.blank.nodeId, 0, "冒名顶替");
    expect(other.status).toBe(403);
    expect(((await other.json()) as any).error).toBe("description_self_only");
    expect(db.get("SELECT description FROM nodes WHERE node_id = ?1", nodes.blank.nodeId)?.description ?? null).toBeNull();
  });

  test("get_session_status: profile carries the full text plus team", async () => {
    const r = await tool(nodes.reader.token, "get_session_status", { alias: nodes.target.alias });
    expect(r.ok).toBe(true);
    expect(r.profile.description).toBe(DESC);
    expect(r.profile.team).toBe("发版");
    expect(Array.isArray(r.profile.tags)).toBe(true);
    const blank = await tool(nodes.reader.token, "get_session_status", { alias: nodes.blank.alias });
    expect(blank.profile.description).toBeNull();
  });
});

describe("#5945 get_session_status network_id isolation and legacy compatibility", () => {
  const sharedAlias = `shared-node-${stamp}`;
  const onlyInBAlias = `only-b-node-${stamp}`;
  const uniqueInBAlias = `unique-b-node-${stamp}`;
  const onlyInCAlias = `only-c-node-${stamp}`;
  let multiUserToken = "";
  let singleNetBUserToken = "";
  let netA = "";
  let netB = "";
  let netC = "";
  let nodeA: Node;
  let nodeB: Node;
  let nodeOnlyB: Node;
  let nodeUniqueB: Node;
  let nodeOnlyC: Node;

  beforeAll(async () => {
    const { addNetworkMember, createNetwork, createNetworkTokenForNode, register } = await import("./auth.js");

    // Multi-network user owns netA (default) and netB (created).
    const multi = register(`multi_5945_${stamp}`, "Multi5945!x");
    expect(multi.ok).toBe(true);
    multiUserToken = multi.token!;
    netA = multi.network_id!;
    const createdB = createNetwork(multi.user!.user_id, `netB-${stamp}`);
    expect(createdB.ok).toBe(true);
    netB = (createdB as any).network?.network_id ?? (createdB as any).network_id;
    expect(typeof netB).toBe("string");

    // Single-network user belongs ONLY to netB (for legacy auto-resolve check).
    // Register creates a personal network; create a fresh member user and remove its own or use addNetworkMember?
    // Wait: register() auto-creates a personal network, so remove that personal network or verify single-network membership!
    const single = register(`single_5945_${stamp}`, "Single5945!x");
    expect(single.ok).toBe(true);
    singleNetBUserToken = single.token!;
    const singleOwnNet = single.network_id!;
    expect(addNetworkMember(netB, single.user!.user_id, "member", multi.user!.user_id, { agentAccess: "all" }).ok).toBe(true);
    // Remove singleUser from its auto-created personal network so it belongs ONLY to netB.
    db.run("DELETE FROM network_members WHERE user_id = ?1 AND network_id = ?2", [single.user!.user_id, singleOwnNet]);

    // Unauthorized network netC owned by an unrelated user.
    const outsider = register(`outsider_5945_${stamp}`, "Outsider5945!x");
    expect(outsider.ok).toBe(true);
    netC = outsider.network_id!;

    const seedNode = async (ownerId: string, netId: string, alias: string, suffix: string, status: string, task: string, desc: string): Promise<Node> => {
      const nodeId = `n_5945_${suffix}_${stamp}`;
      const minted = createNetworkTokenForNode(ownerId, netId, alias, nodeId);
      expect(minted.ok).toBe(true);
      db.run(
        `INSERT OR IGNORE INTO nodes (node_id, node_name, alias, runtime, network_id) VALUES (?1, ?2, ?2, 'claude-agent-sdk', ?3)`,
        [nodeId, alias, netId],
      );
      db.run(`UPDATE nodes SET description = ?1 WHERE node_id = ?2`, [desc, nodeId]);
      const rep = await tool(minted.token!, "report_status", {
        resume_id: `sdk-${nodeId}`,
        alias,
        status,
        task,
        server: `srv-${suffix}`,
        node_id: nodeId,
        network_id: netId,
      });
      expect(rep.ok).toBe(true);
      return { alias, nodeId, token: minted.token! };
    };

    nodeA = await seedNode(multi.user!.user_id, netA, sharedAlias, "a", "working", "task-in-netA", "desc-in-netA");
    nodeB = await seedNode(multi.user!.user_id, netB, sharedAlias, "b", "blocked", "task-in-netB", "desc-in-netB");
    // Also seed the same sharedAlias in unauthorized netC to verify ambiguity never leaks netC.
    await seedNode(outsider.user!.user_id, netC, sharedAlias, "c_shared", "working", "task-in-netC", "desc-in-netC");
    nodeOnlyB = await seedNode(multi.user!.user_id, netB, onlyInBAlias, "onlyb", "working", "task-only-B", "desc-only-B");
    nodeUniqueB = await seedNode(multi.user!.user_id, netB, uniqueInBAlias, "uniq_b", "working", "task-uniq-B", "desc-uniq-B");
    nodeOnlyC = await seedNode(outsider.user!.user_id, netC, onlyInCAlias, "onlyc", "working", "task-only-C", "desc-only-C");

    // Seed distinct inbox_pending counts & completions per network for sharedAlias.
    expect((await tool(multiUserToken, "send_task", { alias: sharedAlias, task: "a-msg-1", network_id: netA })).ok).toBe(true);
    expect((await tool(multiUserToken, "send_task", { alias: sharedAlias, task: "a-msg-2", network_id: netA })).ok).toBe(true);
    for (let i = 1; i <= 5; i++) {
      expect((await tool(multiUserToken, "send_task", { alias: sharedAlias, task: `b-msg-${i}`, network_id: netB })).ok).toBe(true);
    }
    expect((await tool(nodeA.token, "report_completion", { alias: sharedAlias, task: "comp-netA", result: "doneA", network_id: netA })).ok).toBe(true);
    expect((await tool(nodeB.token, "report_completion", { alias: sharedAlias, task: "comp-netB-1", result: "doneB1", network_id: netB })).ok).toBe(true);
    expect((await tool(nodeB.token, "report_completion", { alias: sharedAlias, task: "comp-netB-2", result: "doneB2", network_id: netB })).ok).toBe(true);

    // Seed uniqueInBAlias in netB (1 real inbox + 1 completion), PLUS cross-network & wrong-node_id contamination traps:
    // - stale inbox + completion under netA with the same alias (no session in netA);
    // - stale inbox under netB with a DIFFERENT node_id.
    expect((await tool(multiUserToken, "send_task", { alias: uniqueInBAlias, task: "uniqb-msg-1", network_id: netB })).ok).toBe(true);
    expect((await tool(nodeUniqueB.token, "report_completion", { alias: uniqueInBAlias, task: "comp-uniqB", result: "doneUniqB", network_id: netB })).ok).toBe(true);
    db.run(
      `INSERT INTO inbox (id, session_name, node_id, type, priority, content, from_session, acked, network_id)
       VALUES (?1, ?2, ?3, 'task', 'normal', 'stale-in-netA', 'hub', 0, ?4)`,
      [`stale_inbox_a_${stamp}`, uniqueInBAlias, `n_old_a_${stamp}`, netA],
    );
    db.run(
      `INSERT INTO inbox (id, session_name, node_id, type, priority, content, from_session, acked, network_id)
       VALUES (?1, ?2, ?3, 'task', 'normal', 'stale-other-node-in-netB', 'hub', 0, ?4)`,
      [`stale_inbox_b_other_${stamp}`, uniqueInBAlias, `n_other_b_${stamp}`, netB],
    );
    db.run(
      `INSERT INTO completions (id, session_name, task, result, network_id)
       VALUES (?1, ?2, 'stale-comp-netA', 'oldA', ?3)`,
      [`stale_comp_a_${stamp}`, uniqueInBAlias, netA],
    );
  }, 30_000);

  test("multi-network user token with explicit network_id targets the exact network without cross-network bleed", async () => {
    const rA = await tool(multiUserToken, "get_session_status", { alias: sharedAlias, network_id: netA });
    expect(rA.ok).toBe(true);
    expect(rA.session?.network_id).toBe(netA);
    expect(rA.session?.node_id).toBe(nodeA.nodeId);
    expect(rA.session?.server).toBe("srv-a");
    expect(rA.profile?.description).toBe("desc-in-netA");
    expect(rA.inbox_pending).toBe(2);
    expect(rA.recent_completions.map((c: any) => c.task)).toEqual(["comp-netA"]);

    const rB = await tool(multiUserToken, "get_session_status", { alias: sharedAlias, network_id: netB });
    expect(rB.ok).toBe(true);
    expect(rB.session?.network_id).toBe(netB);
    expect(rB.session?.node_id).toBe(nodeB.nodeId);
    expect(rB.session?.server).toBe("srv-b");
    expect(rB.profile?.description).toBe("desc-in-netB");
    expect(rB.inbox_pending).toBe(5);
    expect(rB.recent_completions.map((c: any) => c.task).sort()).toEqual(["comp-netB-1", "comp-netB-2"]);
  });

  test("unauthorized network_id is denied (SEC-1) and non-existent alias in target network does not leak sibling network", async () => {
    const denied = await tool(multiUserToken, "get_session_status", { alias: onlyInCAlias, network_id: netC });
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe("access denied to requested network");

    const missInA = await tool(multiUserToken, "get_session_status", { alias: onlyInBAlias, network_id: netA });
    expect(missInA.ok).toBe(true);
    expect(missInA.session ?? null).toBeNull();
    expect(missInA.profile).toBeNull();
    expect(missInA.inbox_pending).toBe(0);
    expect(missInA.recent_completions).toEqual([]);
  });

  test("#824 compact status cannot see a sibling network or distinguish hidden from absent aliases", async () => {
    const r = await tool(nodeA.token, "get_all_status", {
      filter_alias: [sharedAlias, onlyInBAlias, "missing"].join(","), compact: true,
    });
    expect(r.ok).toBe(true);
    expect(r.sessions.map((x: any) => x.node_id)).toEqual([nodeA.nodeId]);
    expect(r.missing_aliases).toEqual([onlyInBAlias, "missing"]);
    const own = await tool(multiUserToken, "get_all_status", { compact: true, filter_alias: sharedAlias, network_id: netB });
    expect(own.sessions.map((x: any) => x.node_id)).toEqual([nodeB.nodeId]);
  });

  test("node token remains strictly bound to its own network even if a foreign network_id is passed", async () => {
    // nodeA (bound to netA) passes netB: must stay pinned to netA, never leak netB's same-alias node.
    const sameAlias = await tool(nodeA.token, "get_session_status", { alias: sharedAlias, network_id: netB });
    expect(sameAlias.ok).toBe(true);
    expect(sameAlias.session?.network_id).toBe(netA);
    expect(sameAlias.session?.node_id).toBe(nodeA.nodeId);
    expect(sameAlias.profile?.description).toBe("desc-in-netA");
    expect(sameAlias.inbox_pending).toBe(2);

    // nodeA (bound to netA) queries an alias that only exists in netB: must return empty, zero cross-network leak.
    const foreignOnly = await tool(nodeA.token, "get_session_status", { alias: onlyInBAlias, network_id: netB });
    expect(foreignOnly.ok).toBe(true);
    expect(foreignOnly.session ?? null).toBeNull();
    expect(foreignOnly.profile).toBeNull();
    expect(foreignOnly.inbox_pending).toBe(0);
    expect(foreignOnly.recent_completions).toEqual([]);
  });

  test("legacy callers omitting network_id: ambiguous multi-network returns error+networks; unique-network scopes counts to that session; single-net & node tokens unchanged", async () => {
    // 1) Multi-network user token omitting network_id when alias exists in >1 readable network → ambiguity error listing ONLY authorized networks (never netC).
    const ambig = await tool(multiUserToken, "get_session_status", { alias: sharedAlias });
    expect(ambig.ok).toBe(false);
    expect(ambig.error).toBe("这个名字在多个网络里都有，请带上 network_id");
    expect(Array.isArray(ambig.networks)).toBe(true);
    expect(ambig.networks.map((n: any) => n.network_id).sort()).toEqual([netA, netB].sort());
    for (const item of ambig.networks) {
      expect(typeof item.network_id).toBe("string");
      expect(typeof item.name).toBe("string");
      expect(item.name.length).toBeGreaterThan(0);
    }
    expect(ambig.networks.some((n: any) => n.network_id === netC)).toBe(false);

    // 2) Multi-network user token omitting network_id when alias exists in ONLY ONE readable network (netB):
    // returns normally AND scopes inbox_pending & recent_completions strictly to netB (+ session.node_id), ignoring netA/other-node rows.
    const uniqueRes = await tool(multiUserToken, "get_session_status", { alias: uniqueInBAlias });
    expect(uniqueRes.ok).toBe(true);
    expect(uniqueRes.session?.network_id).toBe(netB);
    expect(uniqueRes.session?.node_id).toBe(nodeUniqueB.nodeId);
    expect(uniqueRes.profile?.description).toBe("desc-uniq-B");
    expect(uniqueRes.inbox_pending).toBe(1);
    expect(uniqueRes.recent_completions.map((c: any) => c.task)).toEqual(["comp-uniqB"]);

    // 3) Single-network user token omitting network_id automatically resolves to netB.
    const singleRes = await tool(singleNetBUserToken, "get_session_status", { alias: sharedAlias });
    expect(singleRes.ok).toBe(true);
    expect(singleRes.session?.network_id).toBe(netB);
    expect(singleRes.session?.node_id).toBe(nodeB.nodeId);
    expect(singleRes.profile?.description).toBe("desc-in-netB");
    expect(singleRes.inbox_pending).toBe(5);

    // 4) Node token omitting network_id stays bound to netA.
    const nodeRes = await tool(nodeA.token, "get_session_status", { alias: sharedAlias });
    expect(nodeRes.ok).toBe(true);
    expect(nodeRes.session?.network_id).toBe(netA);
    expect(nodeRes.session?.node_id).toBe(nodeA.nodeId);

    // 5) Unauthorized network netC is never visible even when omitting network_id.
    const noLeakC = await tool(multiUserToken, "get_session_status", { alias: onlyInCAlias });
    expect(noLeakC.ok).toBe(true);
    expect(noLeakC.session ?? null).toBeNull();
    expect(noLeakC.profile).toBeNull();
  });
});

describe("#824 bounded exact-alias MCP status", () => {
  test("three requested aliases stay under 2 KB even with 100+ long outputs in the same network", async () => {
    const marker = "private-output-".repeat(200);
    db.run("UPDATE sessions SET agent='agent-node:codex', model='test-model', process_in_flight_count=2, output=?1 WHERE network_id=?2", [marker, NET]);
    for (let i = 0; i < 100; i++) {
      const id = `extra-${stamp}-${i}`;
      db.run("INSERT INTO sessions (resume_id, alias, status, network_id, output) VALUES (?1, ?1, 'working', ?2, ?3)", [id, NET, marker]);
    }
    const call = (args: Record<string, unknown>) => tool(nodes.reader.token, "get_all_status", args);
    const names = Object.values(nodes).map(n => n.alias);
    const filter_alias = names.join(",");
    const full = await call({ filter_status: "working" });
    expect(full.sessions.length).toBeGreaterThanOrEqual(100);
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(256_000);
    const detail = await call({ filter_alias });
    expect(detail.sessions.length).toBe(3);
    expect(detail.sessions[0].output).toBe(marker);
    const r = await call({ filter_alias, compact: true });
    expect(r.ok).toBe(true);
    expect(r.compact).toBe(true);
    expect(r.sessions_returned).toBe(3);
    expect(r.missing_aliases).toEqual([]);
    expect(r.sessions.map((v: any) => v.alias).sort()).toEqual([...names].sort());
    for (const row of r.sessions) {
      expect(Object.keys(row).sort()).toEqual([
        "agent", "alias", "last_seen_at", "model", "network_id", "node_id", "process_in_flight_count", "status",
      ]);
      expect(row).toMatchObject({ agent: "agent-node:codex", model: "test-model", process_in_flight_count: 2 });
    }
    const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
    console.log("compact-status bytes", size(full), size(r));
    expect(size(r)).toBeLessThan(2_000);
    const mixed = await call({ compact: true, filter_alias: ` ${names[1]},${names[1]}, absent,absent` });
    expect(mixed.sessions.map((v: any) => v.alias)).toEqual([names[1]]);
    expect(mixed.missing_aliases).toEqual(["absent"]);
    const legacy = await call({ filter_alias });
    expect(legacy.sessions[0].output).toBe(marker);
    expect(legacy.compact).toBeUndefined();
  });

  test("compact status never falls back to dumping the whole fleet", async () => {
    for (const filter_alias of [undefined, " , ", Array.from({ length: 11 }, (_, i) => "n" + i).join(",")]) {
      const r = await tool(nodes.reader.token, "get_all_status", { compact: true, filter_alias });
      expect(r).toEqual({ ok: false, error: "compact_requires_1_to_10_aliases" });
    }
  });
});
