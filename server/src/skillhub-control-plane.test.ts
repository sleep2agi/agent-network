// #5990 (parent #5989) — SkillHub full HTTP CRUD/review, per-node skill
// install/uninstall doorbell control plane, and network-wide Team Skills sync.
// Runs on local temp SQLite by default and supports real PostgreSQL via COMMHUB_TEST_PG_URL.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteToPostgres } from "./db-adapter.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-skillhub-cp-"));
if (!process.env.COMMHUB_TEST_PG_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}

const stamp = `${process.pid}_${Date.now()}`;
const PW = "SkillHubCpPassw0rd!9";

let server: any;
let base = "";
let dbMod: typeof import("./db.js");
let retentionMod: typeof import("./node-request-retention.js");

let netA = "";
let netB = "";
let ownerAToken = "";
let adminAToken = "";
let memberAToken = "";
let memberA2Token = "";
let viewerAToken = "";
let ownerBToken = "";

let ownerAId = "";
let memberAId = "";
let memberA2Id = "";

let nodeAId = "";
let nodeAAlias = "";
let nodeAToken = "";

let nodeMemberOwnedId = "";
let nodeMemberOwnedAlias = "";
let nodeMemberOwnedToken = "";

let nodeBId = "";
let nodeBAlias = "";
let nodeBToken = "";

async function api(token: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body: json, text, headers: res.headers };
}

async function mcpTool(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const dataLines = raw.split("\n").filter((x) => x.startsWith("data:"));
  const payload = dataLines.length
    ? JSON.parse(dataLines.at(-1)!.slice(5).trim())
    : JSON.parse(raw);
  return JSON.parse(payload.result.content[0].text);
}

/** Open a real SSE stream on /events/:alias and collect parsed JSON events. */
async function openSseStream(alias: string, token: string): Promise<{
  events: any[];
  waitFor: (pred: (ev: any) => boolean, timeoutMs?: number) => Promise<any>;
  close: () => void;
}> {
  const controller = new AbortController();
  const res = await fetch(`${base}/events/${encodeURIComponent(alias)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  expect(res.status).toBe(200);
  const events: any[] = [];
  const waiters: Array<{ pred: (ev: any) => boolean; resolve: (ev: any) => void }> = [];

  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              const ev = JSON.parse(raw);
              events.push(ev);
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i].pred(ev)) {
                  const w = waiters.splice(i, 1)[0];
                  w.resolve(ev);
                }
              }
            } catch {}
          }
        }
      }
    } catch {}
  })();

  const waitFor = (pred: (ev: any) => boolean, timeoutMs = 4000) => {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`SSE waitFor timeout (${timeoutMs}ms); received=${JSON.stringify(events)}`)), timeoutMs);
      waiters.push({
        pred,
        resolve: (ev) => {
          clearTimeout(timer);
          resolve(ev);
        },
      });
    });
  };

  // Wait for initial `connected` event so the subscriber is guaranteed registered before triggers fire.
  await waitFor((ev) => ev.type === "connected", 4000);
  return {
    events,
    waitFor,
    close: () => {
      try { controller.abort(); } catch {}
    },
  };
}

beforeAll(async () => {
  dbMod = await import("./db.js");
  retentionMod = await import("./node-request-retention.js");
  const authMod = await import("./auth.js");
  const { db } = dbMod;

  // Register a bootstrap Hub admin first so ownerA/ownerB are ordinary network owners (users.role='user'),
  // ensuring cross-network isolation tests exercise real tenant boundaries rather than Hub-admin bypass.
  authMod.register(`skcp_boot_${stamp}`, PW, undefined, "seed");

  const oA = authMod.register(`skcp_ownerA_${stamp}`, PW, undefined, "seed");
  const admA = authMod.register(`skcp_adminA_${stamp}`, PW, undefined, "seed");
  const memA = authMod.register(`skcp_memA_${stamp}`, PW, undefined, "seed");
  const memA2 = authMod.register(`skcp_memA2_${stamp}`, PW, undefined, "seed");
  const viewA = authMod.register(`skcp_viewA_${stamp}`, PW, undefined, "seed");
  const oB = authMod.register(`skcp_ownerB_${stamp}`, PW, undefined, "seed");
  expect(oA.ok && admA.ok && memA.ok && memA2.ok && viewA.ok && oB.ok).toBe(true);

  ownerAToken = oA.token!;
  adminAToken = admA.token!;
  memberAToken = memA.token!;
  memberA2Token = memA2.token!;
  viewerAToken = viewA.token!;
  ownerBToken = oB.token!;

  netA = oA.network_id!;
  netB = oB.network_id!;

  const uid = (uname: string) => db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", uname)!.user_id;
  ownerAId = uid(`skcp_ownerA_${stamp}`);
  const adminAId = uid(`skcp_adminA_${stamp}`);
  memberAId = uid(`skcp_memA_${stamp}`);
  memberA2Id = uid(`skcp_memA2_${stamp}`);
  const viewerAId = uid(`skcp_viewA_${stamp}`);
  const ownerBId = uid(`skcp_ownerB_${stamp}`);

  authMod.addNetworkMember(netA, adminAId, "admin");
  authMod.addNetworkMember(netA, memberAId, "member");
  authMod.addNetworkMember(netA, memberA2Id, "member");
  authMod.addNetworkMember(netA, viewerAId, "viewer");

  nodeAId = `node_skcp_a_${stamp}`;
  nodeAAlias = `skcp-node-a-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'), datetime('now'))`,
    [nodeAId, nodeAAlias, netA, ownerAId],
  );
  const ntA = authMod.createNetworkTokenForNode(ownerAId, netA, nodeAAlias, nodeAId);
  expect(ntA.ok).toBe(true);
  nodeAToken = ntA.token!;

  nodeMemberOwnedId = `node_skcp_mem_${stamp}`;
  nodeMemberOwnedAlias = `skcp-node-mem-${stamp}`;
  const ntMem = authMod.createNetworkTokenForNode(ownerAId, netA, nodeMemberOwnedAlias, nodeMemberOwnedId);
  expect(ntMem.ok).toBe(true);
  nodeMemberOwnedToken = ntMem.token!;
  db.run("UPDATE nodes SET owner_user_id = ?1 WHERE node_id = ?2", [memberAId, nodeMemberOwnedId]);

  nodeBId = `node_skcp_b_${stamp}`;
  nodeBAlias = `skcp-node-b-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'), datetime('now'))`,
    [nodeBId, nodeBAlias, netB, ownerBId],
  );
  const ntB = authMod.createNetworkTokenForNode(ownerBId, netB, nodeBAlias, nodeBId);
  expect(ntB.ok).toBe(true);
  nodeBToken = ntB.token!;

  const srvMod: any = await import("./server.js");
  server = srvMod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;

  // Register live sessions for nodes so skills_capable / report_status state exists.
  await mcpTool(nodeAToken, "report_status", { resume_id: `r_${nodeAId}`, alias: nodeAAlias, status: "idle", rules_file_capable: true, skills_capable: true });
  await mcpTool(nodeMemberOwnedToken, "report_status", { resume_id: `r_${nodeMemberOwnedId}`, alias: nodeMemberOwnedAlias, status: "idle", rules_file_capable: true, skills_capable: true });
  await mcpTool(nodeBToken, "report_status", { resume_id: `r_${nodeBId}`, alias: nodeBAlias, status: "idle", rules_file_capable: true, skills_capable: true });
}, 30_000);

afterAll(() => {
  try { server?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#5990 Hub Skills HTTP CRUD, Review, Node Install/Uninstall & Team Sync", () => {
  test("1. /health advertises skillhub_control and CORS allows PATCH", async () => {
    const health = await api(ownerAToken, "GET", "/health");
    expect(health.status).toBe(200);
    expect(health.body.capabilities).toContain("skillhub_control");

    const preflight = await fetch(`${base}/api/skills/skill_probe`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:3000" },
    });
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("PATCH");
  });

  test("2. POST /api/skills enforces slug/content validation, role rules, idempotency & conflict", async () => {
    // Bad slugs
    for (const badSlug of ["", "UpperCase", "../escape", "a..b", "a/b", "-leading", ".dot", "x".repeat(65)]) {
      const r = await api(ownerAToken, "POST", "/api/skills", {
        network_id: netA,
        slug: badSlug,
        name: "Bad",
        version: "1.0.0",
        content: "# ok",
      });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("invalid_slug");
    }

    // NUL byte & >256 KiB rejected
    const nul = await api(ownerAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "nul-check",
      name: "Nul",
      content: "hello\0world",
    });
    expect(nul.status).toBe(400);
    expect(nul.body.error).toBe("invalid_content");

    const tooBig = await api(ownerAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "big-check",
      name: "Big",
      content: "a".repeat(256 * 1024 + 1),
    });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error).toBe("content_too_large");

    // Node token & viewer refused; foreign user refused
    expect((await api(nodeAToken, "POST", "/api/skills", { network_id: netA, slug: "node-denied", name: "N", content: "# x" })).status).toBe(403);
    expect((await api(viewerAToken, "POST", "/api/skills", { network_id: netA, slug: "viewer-denied", name: "V", content: "# x" })).status).toBe(403);
    expect((await api(ownerBToken, "POST", "/api/skills", { network_id: netA, slug: "foreign-denied", name: "F", content: "# x" })).status).toBe(403);

    // Plain member cannot enable auto_sync_network
    const memSync = await api(memberAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "mem-autosync",
      name: "MemSync",
      content: "# mem",
      auto_sync_network: true,
    });
    expect(memSync.status).toBe(403);
    expect(memSync.body.error).toBe("skill_admin_required");

    // Plain member creates pending skill
    const memCreate = await api(memberAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "mem.skill_v1",
      name: "Member Skill",
      description: "Submitted by member",
      version: "1.0.0",
      content: "# Member Skill\n\nPending review.",
    });
    expect(memCreate.status).toBe(201);
    expect(memCreate.body.ok).toBe(true);
    expect(memCreate.body.status).toBe("pending");
    expect(memCreate.body.auto_sync_network).toBe(false);

    // Owner creates published skill directly (default version 1.0.0)
    const ownerBody = "# Owner Skill\n\nPublished directly.";
    const ownerCreate = await api(ownerAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "owner-direct",
      name: "Owner Direct",
      description: "Direct publish by owner",
      content: ownerBody,
    });
    expect(ownerCreate.status).toBe(201);
    expect(ownerCreate.body.status).toBe("published");
    expect(ownerCreate.body.auto_sync_network).toBe(false);
    expect(ownerCreate.body.skill.content_hash).toBe(createHash("sha256").update(ownerBody, "utf8").digest("hex"));

    // Idempotent replay with same content → 200 idempotent
    const replay = await api(ownerAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "owner-direct",
      name: "Owner Direct",
      version: "1.0.0",
      content: ownerBody,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotent).toBe(true);
    expect(replay.body.skill_id).toBe(ownerCreate.body.skill_id);

    // Different content under same slug+version → 409 conflict
    const conflict = await api(ownerAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "owner-direct",
      name: "Owner Direct",
      version: "1.0.0",
      content: "# Different body",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe("skill_version_conflict");
  });

  test("3. GET /api/skills & GET /api/skills/:id isolate pending skills, search safely & enforce cross-network isolation", async () => {
    // Seed a published skill in network B
    const bSkill = await api(ownerBToken, "POST", "/api/skills", {
      network_id: netB,
      slug: "netb-secret-skill",
      name: "NetB Secret Skill",
      content: "# Top secret in B",
    });
    expect(bSkill.status).toBe(201);

    // Owner in netA sees pending_count >= 1 and pending item only with include_pending=1
    const ownerDefault = await api(ownerAToken, "GET", `/api/skills?network_id=${netA}`);
    expect(ownerDefault.status).toBe(200);
    expect(ownerDefault.body.reviewer).toBe(true);
    expect(ownerDefault.body.pending_count).toBeGreaterThanOrEqual(1);
    expect(ownerDefault.body.skills.some((s: any) => s.slug === "owner-direct")).toBe(true);
    expect(ownerDefault.body.skills.some((s: any) => s.slug === "mem.skill_v1")).toBe(false);
    for (const s of ownerDefault.body.skills) {
      expect(typeof s.auto_sync_network).toBe("boolean");
      expect(s.content).toBeUndefined();
    }

    const ownerWithPending = await api(ownerAToken, "GET", `/api/skills?network_id=${netA}&include_pending=1`);
    expect(ownerWithPending.status).toBe(200);
    const pendingRow = ownerWithPending.body.skills.find((s: any) => s.slug === "mem.skill_v1");
    expect(pendingRow).toBeTruthy();
    expect(pendingRow.status).toBe("pending");

    // Plain member never sees pending items or pending_count, even when requesting include_pending=1 or status=pending
    const memList = await api(memberAToken, "GET", `/api/skills?network_id=${netA}&include_pending=1`);
    expect(memList.status).toBe(200);
    expect(memList.body.reviewer).toBe(false);
    expect(memList.body.pending_count).toBe(0);
    expect(memList.body.skills.some((s: any) => s.slug === "mem.skill_v1")).toBe(false);
    expect(memList.body.skills.some((s: any) => s.slug === "owner-direct")).toBe(true);

    const memStatusPending = await api(memberAToken, "GET", `/api/skills?network_id=${netA}&status=pending`);
    expect(memStatusPending.status).toBe(200);
    expect(memStatusPending.body.skills).toEqual([]);

    // Query search is case-insensitive & escapes % and _
    const qCase = await api(memberAToken, "GET", `/api/skills?network_id=${netA}&query=OWNER`);
    expect(qCase.body.skills.some((s: any) => s.slug === "owner-direct")).toBe(true);
    const qWild = await api(memberAToken, "GET", `/api/skills?network_id=${netA}&query=%25`);
    expect(qWild.body.skills).toEqual([]);

    // Detail endpoint: member cannot read pending skill; owner can; cross-network returns 404/403
    const memPendingDetail = await api(memberAToken, "GET", `/api/skills/${pendingRow.skill_id}?network_id=${netA}`);
    expect(memPendingDetail.status).toBe(404);
    expect(memPendingDetail.body.error).toBe("skill_not_found");

    const ownerPendingDetail = await api(ownerAToken, "GET", `/api/skills/${pendingRow.skill_id}?network_id=${netA}`);
    expect(ownerPendingDetail.status).toBe(200);
    expect(ownerPendingDetail.body.skill.content).toContain("Pending review.");
    expect(ownerPendingDetail.body.skill.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(ownerPendingDetail.body.skill.auto_sync_network).toBe(false);

    // Cross-network read of netB skill by netA owner → 404 (without query net), 404 (with netA), 403 (with netB)
    expect((await api(ownerAToken, "GET", `/api/skills/${bSkill.body.skill_id}`)).status).toBe(404);
    expect((await api(ownerAToken, "GET", `/api/skills/${bSkill.body.skill_id}?network_id=${netA}`)).status).toBe(404);
    expect((await api(ownerAToken, "GET", `/api/skills/${bSkill.body.skill_id}?network_id=${netB}`)).status).toBe(403);
    expect((await api(ownerBToken, "GET", `/api/skills/${pendingRow.skill_id}`)).status).toBe(404);
    expect((await api(ownerBToken, "GET", `/api/skills/${pendingRow.skill_id}?network_id=${netA}`)).status).toBe(403);
    expect((await api(nodeAToken, "GET", `/api/skills/${pendingRow.skill_id}`)).status).toBe(403);
  });

  test("4. POST /api/skills/:id/review shares core logic with MCP review_skill & enforces permissions", async () => {
    const sub1 = await api(memberAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "review-approve-test",
      name: "Approve Test",
      content: "# Approved skill",
    });
    const sub2 = await api(memberAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "review-reject-test",
      name: "Reject Test",
      content: "# Rejected skill",
    });
    expect(sub1.status).toBe(201);
    expect(sub2.status).toBe(201);

    // Member, node token, foreign owner all refused
    const memRev = await api(memberAToken, "POST", `/api/skills/${sub1.body.skill_id}/review`, {
      network_id: netA,
      decision: "published",
    });
    expect(memRev.status).toBe(403);
    expect(memRev.body.error).toBe("skill_review_admin_required");

    expect((await api(nodeAToken, "POST", `/api/skills/${sub1.body.skill_id}/review`, { decision: "published" })).status).toBe(403);
    expect((await api(ownerBToken, "POST", `/api/skills/${sub1.body.skill_id}/review`, { decision: "published" })).status).toBe(404);

    // Admin approves sub1
    const approved = await api(adminAToken, "POST", `/api/skills/${sub1.body.skill_id}/review`, {
      network_id: netA,
      decision: "published",
      review_note: "Looks solid",
    });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("published");
    expect(approved.body.review_note).toBe("Looks solid");
    expect(approved.body.skill.status).toBe("published");

    // Re-reviewing published skill via HTTP → 409 skill_not_pending, and via MCP → skill_not_pending
    const twiceHttp = await api(ownerAToken, "POST", `/api/skills/${sub1.body.skill_id}/review`, {
      network_id: netA,
      decision: "rejected",
    });
    expect(twiceHttp.status).toBe(409);
    expect(twiceHttp.body.error).toBe("skill_not_pending");

    const twiceMcp = await mcpTool(ownerAToken, "review_skill", {
      network_id: netA,
      skill_id: sub1.body.skill_id,
      decision: "rejected",
    });
    expect(twiceMcp).toEqual({ ok: false, error: "skill_not_pending", status: "published" });

    // Owner rejects sub2 → still invisible to member
    const rejected = await api(ownerAToken, "POST", `/api/skills/${sub2.body.skill_id}/review`, {
      network_id: netA,
      decision: "rejected",
      review_note: "Needs examples",
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body.status).toBe("rejected");
    expect((await api(memberAToken, "GET", `/api/skills/${sub2.body.skill_id}?network_id=${netA}`)).status).toBe(404);
  });

  test("5. PATCH /api/skills/:id toggles auto_sync_network, deduplicates slug versions, archives & pushes team_skills_updated SSE", async () => {
    const sseA = await openSseStream(nodeAAlias, nodeAToken);
    const sseB = await openSseStream(nodeBAlias, nodeBToken);
    try {
      // Create pending skill -> cannot enable auto_sync_network
      const pend = await api(memberAToken, "POST", "/api/skills", {
        network_id: netA,
        slug: "sync-pending-block",
        name: "Pending Block",
        content: "# Not published",
      });
      const blockSync = await api(ownerAToken, "PATCH", `/api/skills/${pend.body.skill_id}`, {
        network_id: netA,
        auto_sync_network: true,
      });
      expect(blockSync.status).toBe(409);
      expect(blockSync.body.error).toBe("skill_not_published");

      // Create v1 and v2 published under same slug
      const v1 = await api(ownerAToken, "POST", "/api/skills", {
        network_id: netA,
        slug: "team-deploy",
        name: "Team Deploy",
        version: "1.0.0",
        content: "# Team Deploy v1",
      });
      const v2 = await api(ownerAToken, "POST", "/api/skills", {
        network_id: netA,
        slug: "team-deploy",
        name: "Team Deploy",
        version: "2.0.0",
        content: "# Team Deploy v2",
      });
      expect(v1.status).toBe(201);
      expect(v2.status).toBe(201);

      // Member cannot PATCH
      expect((await api(memberAToken, "PATCH", `/api/skills/${v1.body.skill_id}`, { network_id: netA, auto_sync_network: true })).status).toBe(403);
      // Node token cannot PATCH
      expect((await api(nodeAToken, "PATCH", `/api/skills/${v1.body.skill_id}`, { auto_sync_network: true })).status).toBe(403);
      // Foreign owner cannot PATCH
      expect((await api(ownerBToken, "PATCH", `/api/skills/${v1.body.skill_id}`, { auto_sync_network: true })).status).toBe(404);

      // Initial team-skills for nodeA is empty
      const ts0 = await api(nodeAToken, "GET", "/api/network/team-skills");
      expect(ts0.status).toBe(200);
      expect(ts0.body.network_id).toBe(netA);
      expect(ts0.body.skills).toEqual([]);
      expect(ts0.body.revision).toMatch(/^[0-9a-f]{64}$/);

      // Enable auto_sync_network on v1 → SSE doorbell fires on nodeA (NOT nodeB)
      const p1 = await api(ownerAToken, "PATCH", `/api/skills/${v1.body.skill_id}`, {
        network_id: netA,
        auto_sync_network: true,
      });
      expect(p1.status).toBe(200);
      expect(p1.body.skill.auto_sync_network).toBe(true);
      expect(p1.body.notified_nodes).toBeGreaterThanOrEqual(1);

      const ev1 = await sseA.waitFor((ev) => ev.type === "team_skills_updated" && ev.skill_id === v1.body.skill_id);
      expect(ev1.slug).toBe("team-deploy");
      expect(ev1.revision).toBe(p1.body.team_skills_revision);
      expect(ev1.content).toBeUndefined(); // lightweight doorbell, never carries body

      // Node A pulls GET /api/network/team-skills -> gets v1 with content & matching revision
      const ts1 = await api(nodeAToken, "GET", "/api/network/team-skills");
      expect(ts1.status).toBe(200);
      expect(ts1.body.revision).toBe(ev1.revision);
      expect(ts1.body.revision).not.toBe(ts0.body.revision);
      expect(ts1.body.skills).toHaveLength(1);
      expect(ts1.body.skills[0]).toMatchObject({
        skill_id: v1.body.skill_id,
        slug: "team-deploy",
        version: "1.0.0",
        content: "# Team Deploy v1",
      });

      // Enable auto_sync_network on v2 -> atomically turns off v1, team-skills returns only v2
      const p2 = await api(adminAToken, "PATCH", `/api/skills/${v2.body.skill_id}`, {
        network_id: netA,
        auto_sync_network: true,
      });
      expect(p2.status).toBe(200);
      const ev2 = await sseA.waitFor((ev) => ev.type === "team_skills_updated" && ev.skill_id === v2.body.skill_id);
      expect(ev2.revision).not.toBe(ev1.revision);

      const v1Check = await api(ownerAToken, "GET", `/api/skills/${v1.body.skill_id}?network_id=${netA}`);
      expect(v1Check.body.skill.auto_sync_network).toBe(false);

      const ts2 = await api(nodeAToken, "GET", "/api/network/team-skills");
      expect(ts2.body.skills).toHaveLength(1);
      expect(ts2.body.skills[0].skill_id).toBe(v2.body.skill_id);
      expect(ts2.body.skills[0].version).toBe("2.0.0");

      // Archive v2 -> automatically disables auto_sync_network & pushes team_skills_updated
      const arch = await api(ownerAToken, "PATCH", `/api/skills/${v2.body.skill_id}`, {
        network_id: netA,
        status: "archived",
      });
      expect(arch.status).toBe(200);
      expect(arch.body.skill.status).toBe("archived");
      expect(arch.body.skill.auto_sync_network).toBe(false);

      const ev3 = await sseA.waitFor((ev) => ev.type === "team_skills_updated" && ev.reason === "skill_archived");
      expect(ev3.revision).toBe(ts0.body.revision);

      const ts3 = await api(nodeAToken, "GET", "/api/network/team-skills");
      expect(ts3.body.skills).toEqual([]);

      // Node B in network B never received netA's team_skills_updated events
      expect(sseB.events.some((ev) => ev.type === "team_skills_updated")).toBe(false);
    } finally {
      sseA.close();
      sseB.close();
    }
  });

  test("6. GET /api/network/team-skills enforces node-token auth and strict network isolation", async () => {
    // Human token rejected
    const humanRes = await api(ownerAToken, "GET", "/api/network/team-skills");
    expect(humanRes.status).toBe(403);
    expect(humanRes.body.error).toBe("node_token_required");

    // Unauthenticated rejected
    expect((await api(null, "GET", "/api/network/team-skills")).status).toBe(401);

    // Enable a team skill in netB
    const bAuto = await api(ownerBToken, "POST", "/api/skills", {
      network_id: netB,
      slug: "netb-team-only",
      name: "NetB Team Only",
      content: "# NetB only",
      auto_sync_network: true,
    });
    expect(bAuto.status).toBe(201);
    expect(bAuto.body.auto_sync_network).toBe(true);

    // Node A cannot query netB via query param (403), and its own call never sees netB's skill
    expect((await api(nodeAToken, "GET", `/api/network/team-skills?network_id=${netB}`)).status).toBe(403);
    const nodeATeam = await api(nodeAToken, "GET", "/api/network/team-skills");
    expect(nodeATeam.status).toBe(200);
    expect(nodeATeam.body.skills.some((s: any) => s.slug === "netb-team-only")).toBe(false);

    // Node B sees its own netB skill
    const nodeBTeam = await api(nodeBToken, "GET", "/api/network/team-skills");
    expect(nodeBTeam.status).toBe(200);
    expect(nodeBTeam.body.skills.some((s: any) => s.slug === "netb-team-only")).toBe(true);
  });

  test("7. Per-node install/uninstall enforces security gates, ownership, doorbell round-trip, isolation & retention", async () => {
    const pubSkill = await api(ownerAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "install-me",
      name: "Install Me",
      version: "1.2.0",
      description: "Installable skill",
      content: "# Install Me\n\nFollow steps.",
    });
    const pendSkill = await api(memberAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "install-pending",
      name: "Pending",
      content: "# Not published",
    });
    const netBSkill = await api(ownerBToken, "POST", "/api/skills", {
      network_id: netB,
      slug: "netb-install-forbid",
      name: "Foreign",
      content: "# Foreign",
    });
    expect(pubSkill.status).toBe(201);
    expect(pendSkill.status).toBe(201);
    expect(netBSkill.status).toBe(201);

    // Security gates: reject client-supplied path/content, non-published skill, cross-network skill, bad slug
    const withPath = await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, {
      skill_id: pubSkill.body.skill_id,
      path: "/etc/passwd",
    });
    expect(withPath.status).toBe(400);
    expect(withPath.body.error).toBe("unexpected_payload_fields");

    const withContent = await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, {
      skill_id: pubSkill.body.skill_id,
      content: "evil override",
    });
    expect(withContent.status).toBe(400);
    expect(withContent.body.error).toBe("unexpected_payload_fields");

    const installPending = await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, {
      skill_id: pendSkill.body.skill_id,
    });
    expect(installPending.status).toBe(409);
    expect(installPending.body.error).toBe("skill_not_published");

    const installForeignSkill = await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, {
      skill_id: netBSkill.body.skill_id,
    });
    expect(installForeignSkill.status).toBe(404);
    expect(installForeignSkill.body.error).toBe("skill_not_found");

    const badUninstall = await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/uninstall`, { slug: "../evil" });
    expect(badUninstall.status).toBe(400);
    expect(badUninstall.body.error).toBe("invalid_slug");

    // Permissions: node token refused, unrelated member refused, foreign user refused
    expect((await api(nodeAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pubSkill.body.skill_id })).status).toBe(403);
    expect((await api(memberAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pubSkill.body.skill_id })).status).toBe(403);
    expect((await api(memberA2Token, "POST", `/api/nodes/${nodeMemberOwnedId}/skills/install`, { skill_id: pubSkill.body.skill_id })).status).toBe(403);
    expect((await api(ownerBToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pubSkill.body.skill_id })).status).toBe(404);

    // Node owner (memberA) CAN install onto their OWN node (nodeMemberOwnedId)
    const sseMem = await openSseStream(nodeMemberOwnedAlias, nodeMemberOwnedToken);
    try {
      const enq = await api(memberAToken, "POST", `/api/nodes/${nodeMemberOwnedId}/skills/install`, {
        skill_id: pubSkill.body.skill_id,
      });
      expect(enq.status).toBe(200);
      expect(enq.body).toMatchObject({
        ok: true,
        node_id: nodeMemberOwnedId,
        op: "skill_install",
        skill_id: pubSkill.body.skill_id,
        slug: "install-me",
        status: "pending",
      });
      const reqId = enq.body.request_id as string;

      // SSE doorbell received
      const door = await sseMem.waitFor((ev) => ev.type === "rules_file" && ev.request_id === reqId);
      expect(door.op).toBe("skill_install");

      // Peer node & foreign node cannot pull or ack this request
      expect((await mcpTool(nodeAToken, "get_rules_file_request", {})).request).toBeNull();
      expect((await mcpTool(nodeBToken, "get_rules_file_request", {})).request).toBeNull();
      expect((await mcpTool(nodeAToken, "ack_rules_file_request", { request_id: reqId, status: "done" })).ignored).toBe("unknown_or_foreign_request");

      // Target node pulls via MCP get_rules_file_request and gets DB-sourced JSON payload
      const pulled = await mcpTool(nodeMemberOwnedToken, "get_rules_file_request", {});
      expect(pulled.ok).toBe(true);
      expect(pulled.request.request_id).toBe(reqId);
      expect(pulled.request.op).toBe("skill_install");
      const parsed = JSON.parse(pulled.request.content);
      expect(parsed).toMatchObject({
        skill_id: pubSkill.body.skill_id,
        slug: "install-me",
        name: "Install Me",
        version: "1.2.0",
        description: "Installable skill",
        content: "# Install Me\n\nFollow steps.",
        content_hash: pubSkill.body.skill.content_hash,
      });

      // Poll while in_progress
      const mid = await api(memberAToken, "GET", `/api/nodes/${nodeMemberOwnedId}/skills/requests/${reqId}`);
      expect(mid.status).toBe(200);
      expect(mid.body.status).toBe("in_progress");

      // Unrelated member cannot poll request
      expect((await api(memberA2Token, "GET", `/api/nodes/${nodeMemberOwnedId}/skills/requests/${reqId}`)).status).toBe(403);

      // Target node acks done with structured JSON result
      const ackRes = await mcpTool(nodeMemberOwnedToken, "ack_rules_file_request", {
        request_id: reqId,
        status: "done",
        file_name: "install-me",
        exists: true,
        content: JSON.stringify({ installed: true, slug: "install-me", linked_runtimes: ["antigravity-acp"] }),
      });
      expect(ackRes).toMatchObject({ ok: true, status: "done" });

      // Poll terminal done
      const done = await api(memberAToken, "GET", `/api/nodes/${nodeMemberOwnedId}/skills/requests/${reqId}`);
      expect(done.status).toBe(200);
      expect(done.body.status).toBe("done");
      expect(done.body.file_name).toBe("install-me");
      expect(done.body.exists).toBe(true);
      expect(done.body.result).toEqual({ installed: true, slug: "install-me", linked_runtimes: ["antigravity-acp"] });
      expect(done.body.error).toBeNull();

      // Retention: after grace window, sweep purges skill_install content & result_content while keeping metadata
      retentionMod.sweepNodeRequestContent(Date.now() + retentionMod.CONTENT_GRACE_MS + 5_000);
      const purgedRow = dbMod.db.get<any>("SELECT content, result_content, content_purged_at FROM node_rules_requests WHERE request_id = ?1", reqId);
      expect(purgedRow.content).toBeNull();
      expect(purgedRow.result_content).toBeNull();
      expect(purgedRow.content_purged_at).not.toBeNull();

      // Uninstall round-trip with failure ack
      const unEnq = await api(ownerAToken, "POST", `/api/nodes/${nodeMemberOwnedId}/skills/uninstall`, { slug: "install-me" });
      expect(unEnq.status).toBe(200);
      const unReqId = unEnq.body.request_id as string;
      const unPull = await mcpTool(nodeMemberOwnedToken, "get_rules_file_request", {});
      expect(unPull.request.op).toBe("skill_uninstall");
      expect(JSON.parse(unPull.request.content)).toEqual({ slug: "install-me" });
      await mcpTool(nodeMemberOwnedToken, "ack_rules_file_request", {
        request_id: unReqId,
        status: "failed",
        file_name: "install-me",
        error: "user_managed_skill_refused",
      });
      const unPoll = await api(ownerAToken, "GET", `/api/nodes/${nodeMemberOwnedId}/skills/requests/${unReqId}`);
      expect(unPoll.status).toBe(200);
      expect(unPoll.body.status).toBe("failed");
      expect(unPoll.body.error).toBe("user_managed_skill_refused");

      // Stale timeout test (> 60s)
      const staleEnq = await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/uninstall`, { slug: "stale-slug" });
      expect(staleEnq.status).toBe(200);
      const staleId = staleEnq.body.request_id as string;
      dbMod.db.run("UPDATE node_rules_requests SET created_at = ?1 WHERE request_id = ?2", [Date.now() - 120_000, staleId]);
      const timedOut = await api(ownerAToken, "GET", `/api/nodes/${nodeAId}/skills/requests/${staleId}`);
      expect(timedOut.status).toBe(200);
      expect(timedOut.body.status).toBe("timeout");
      expect(timedOut.body.timeout_reason).toBe("not_pulled");

      // Request-type isolation: cannot read non-skill rules/logs requests via /skills/requests/:id
      const rulesEnq = await mcpTool(ownerAToken, "read_node_rules_file", { node_id: nodeAId, network_id: netA });
      expect(rulesEnq.ok).toBe(true);
      const crossOp = await api(ownerAToken, "GET", `/api/nodes/${nodeAId}/skills/requests/${rulesEnq.request_id}`);
      expect(crossOp.status).toBe(404);
      expect(crossOp.body.error).toBe("request_not_found");
    } finally {
      sseMem.close();
    }
  });

  test("8. PostgreSQL dual-DB migration SQL translates cleanly without SQLite-only artifacts", () => {
    const alterPg = sqliteToPostgres("ALTER TABLE skillhub_skills ADD COLUMN auto_sync_network INTEGER NOT NULL DEFAULT 0");
    expect(alterPg).toBe("ALTER TABLE skillhub_skills ADD COLUMN auto_sync_network BIGINT NOT NULL DEFAULT 0");

    const idxPg = sqliteToPostgres(
      "CREATE INDEX IF NOT EXISTS idx_skillhub_network_autosync ON skillhub_skills(network_id, status, auto_sync_network, updated_at DESC)",
    );
    expect(idxPg).toContain("CREATE INDEX IF NOT EXISTS idx_skillhub_network_autosync");

    const updatePg = sqliteToPostgres(
      "UPDATE skillhub_skills SET status = ?1, auto_sync_network = ?2, updated_at = datetime('now') WHERE skill_id = ?3 AND network_id = ?4",
    );
    expect(updatePg).toContain("$1");
    expect(updatePg).toContain("$4");
    expect(updatePg).toContain("to_char((NOW()) AT TIME ZONE 'UTC'");
  });
});
