// #5990 (parent #5989) — SkillHub full HTTP CRUD/review, per-node skill
// install/uninstall doorbell control plane, network-wide Team Skills sync,
// submit-time secret scanning, and full-lifecycle audit API.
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
  if (payload.error) return { ok: false, rpc_error: payload.error };
  const text = payload.result?.content?.[0]?.text;
  try { return JSON.parse(text); } catch { return { ok: false, raw: text, isError: !!payload.result?.isError }; }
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

  // Bootstrap Hub admin first so ownerA/ownerB are ordinary network owners (users.role='user'),
  // ensuring cross-network isolation tests exercise real tenant boundaries.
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

  await mcpTool(nodeAToken, "report_status", { resume_id: `r_${nodeAId}`, alias: nodeAAlias, status: "idle", rules_file_capable: true, skills_capable: true });
  await mcpTool(nodeMemberOwnedToken, "report_status", { resume_id: `r_${nodeMemberOwnedId}`, alias: nodeMemberOwnedAlias, status: "idle", rules_file_capable: true, skills_capable: true });
  await mcpTool(nodeBToken, "report_status", { resume_id: `r_${nodeBId}`, alias: nodeBAlias, status: "idle", rules_file_capable: true, skills_capable: true });
}, 30_000);

afterAll(() => {
  try { server?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#5990 Hub Skills HTTP CRUD, Review, Node Install/Uninstall, Secret Scan, Audit & Team Sync", () => {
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

  test("2. Strict slug (^[a-z0-9][a-z0-9-]{0,63}$), size/file caps, role rules, idempotency & immutable conflict", async () => {
    // Reject dots, underscores, uppercase, path traversal, leading hyphen, >64 chars
    for (const badSlug of ["", "UpperCase", "foo.bar", "foo_bar", "../escape", "a..b", "a/b", "-leading", ".dot", "x".repeat(65)]) {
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

    // MCP submit_skill enforces the same strict slug (rejects '.' and '_')
    const mcpDot = await mcpTool(nodeAToken, "submit_skill", {
      network_id: netA,
      slug: "bad.slug",
      name: "Bad",
      version: "1.0.0",
      content: "# ok",
    });
    expect(mcpDot.ok).toBe(false);

    // Multi-file payload > SKILL_MAX_FILES rejected
    const multiFile = await api(ownerAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "multi-file-bad",
      name: "Multi",
      content: "# ok",
      files: ["SKILL.md", "extra.sh"],
    });
    expect(multiFile.status).toBe(400);
    expect(multiFile.body.error).toBe("too_many_files");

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
      slug: "mem-skill-v1",
      name: "Member Skill",
      description: "Submitted by member",
      version: "1.0.0",
      content: "# Member Skill\n\nPending review.",
    });
    expect(memCreate.status).toBe(201);
    expect(memCreate.body.ok).toBe(true);
    expect(memCreate.body.status).toBe("pending");
    expect(memCreate.body.auto_sync_network).toBe(false);

    // Owner creates published skill directly (default version 1.0.0, auto_sync_network defaults false)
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

    // Different content under same slug+version → 409 immutable version conflict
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

  test("3. Submit-time secret scanning blocks credentials on HTTP & MCP with exact line numbers and zero secret echo", async () => {
    // Construct synthetic credential-shaped strings dynamically so static repo scanners stay clean.
    const fakeOpenAi = ["sk-", "TestKey9876543210AbCdEf"].join("");
    const fakeGh = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWx"].join("");
    const fakeAnet = ["ntok_", "TestSecretTokenValue99"].join("");
    const fakePem = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");

    const badBody = [
      "# Deploy Guide",
      "Step 1: configure env",
      `OPENAI_API_KEY=${fakeOpenAi}`,
      "Step 2: push",
      "safe text line",
      "another safe line",
      `GITHUB_TOKEN=${fakeGh}`,
    ].join("\n");

    // HTTP POST /api/skills rejects with 422 + exact line numbers [3, 7] and NEVER echoes secrets
    const httpRes = await api(ownerAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "secret-leak-http",
      name: "Leak HTTP",
      content: badBody,
    });
    expect(httpRes.status).toBe(422);
    expect(httpRes.body.error).toBe("skill_secret_detected");
    expect(httpRes.body.lines).toEqual([3, 7]);
    expect(httpRes.body.findings).toEqual([
      { line: 3, kind: "sk-" },
      { line: 7, kind: "ghp_" },
    ]);
    expect(httpRes.body.message).toContain("3, 7");
    expect(httpRes.text).not.toContain(fakeOpenAi);
    expect(httpRes.text).not.toContain(fakeGh);

    // MCP submit_skill rejects with exact line numbers & NEVER echoes secret
    const mcpRes = await mcpTool(nodeAToken, "submit_skill", {
      network_id: netA,
      slug: "secret-leak-mcp",
      name: "Leak MCP",
      version: "1.0.0",
      content: `line 1 ok\n${fakeAnet}\nline 3 ok\n${fakePem}\n`,
    });
    expect(mcpRes.ok).toBe(false);
    expect(mcpRes.error).toBe("skill_secret_detected");
    expect(mcpRes.lines).toEqual([2, 4]);
    expect(JSON.stringify(mcpRes)).not.toContain(fakeAnet);

    // Safe doc placeholders (e.g. ntok_<redacted>, short prefix sk-) are NOT false positives
    const safeRes = await api(ownerAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "secret-doc-safe",
      name: "Safe Docs",
      content: "# Auth Docs\nPass token via $COMMHUB_TOKEN (e.g. ntok_<redacted> or sk- prefix).",
    });
    expect(safeRes.status).toBe(201);
  });

  test("4. GET /api/skills & GET /api/skills/:id return target/online counts, previous_published_content diff & cross-net isolation", async () => {
    const bSkill = await api(ownerBToken, "POST", "/api/skills", {
      network_id: netB,
      slug: "netb-secret-skill",
      name: "NetB Secret Skill",
      content: "# Top secret in B",
    });
    expect(bSkill.status).toBe(201);

    // Create a pending v2 for `owner-direct` (v1 is already published) to test diff support
    const v2Pending = await api(memberAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "owner-direct",
      name: "Owner Direct v2",
      version: "2.0.0",
      content: "# Owner Skill v2\n\nProposed improvements.",
    });
    expect(v2Pending.status).toBe(201);
    expect(v2Pending.body.status).toBe("pending");

    const sseA = await openSseStream(nodeAAlias, nodeAToken);
    try {
      const ownerDefault = await api(ownerAToken, "GET", `/api/skills?network_id=${netA}`);
      expect(ownerDefault.status).toBe(200);
      expect(ownerDefault.body.reviewer).toBe(true);
      expect(ownerDefault.body.pending_count).toBeGreaterThanOrEqual(2);
      expect(ownerDefault.body.target_node_count).toBeGreaterThanOrEqual(2);
      expect(ownerDefault.body.online_node_count).toBeGreaterThanOrEqual(1);
      expect(ownerDefault.body.skills.some((s: any) => s.slug === "owner-direct" && s.version === "1.0.0")).toBe(true);
      expect(ownerDefault.body.skills.some((s: any) => s.slug === "mem-skill-v1")).toBe(false);
      for (const s of ownerDefault.body.skills) {
        expect(typeof s.auto_sync_network).toBe("boolean");
        expect(s.content).toBeUndefined();
      }

      // Detail of pending v2 includes previous_published_content from published v1 for review diff
      const v2Detail = await api(ownerAToken, "GET", `/api/skills/${v2Pending.body.skill_id}?network_id=${netA}`);
      expect(v2Detail.status).toBe(200);
      expect(v2Detail.body.skill.content).toContain("Proposed improvements.");
      expect(v2Detail.body.previous_published_version).toBe("1.0.0");
      expect(v2Detail.body.previous_published_content).toBe("# Owner Skill\n\nPublished directly.");
      expect(v2Detail.body.previous_published_skill_id).toMatch(/^skill_/);
      expect(v2Detail.body.target_node_count).toBeGreaterThanOrEqual(2);
      expect(v2Detail.body.online_node_count).toBeGreaterThanOrEqual(1);

      // Detail of a slug with no prior published version returns null previous_published_content
      const ownerWithPending = await api(ownerAToken, "GET", `/api/skills?network_id=${netA}&include_pending=1`);
      const pendingRow = ownerWithPending.body.skills.find((s: any) => s.slug === "mem-skill-v1");
      expect(pendingRow).toBeTruthy();
      const firstDetail = await api(ownerAToken, "GET", `/api/skills/${pendingRow.skill_id}?network_id=${netA}`);
      expect(firstDetail.status).toBe(200);
      expect(firstDetail.body.previous_published_content).toBeNull();
      expect(firstDetail.body.previous_published_version).toBeNull();
      expect(firstDetail.body.skill.content_hash).toMatch(/^[0-9a-f]{64}$/);

      // Plain member never sees pending items, pending_count, or node counts
      const memList = await api(memberAToken, "GET", `/api/skills?network_id=${netA}&include_pending=1`);
      expect(memList.status).toBe(200);
      expect(memList.body.reviewer).toBe(false);
      expect(memList.body.pending_count).toBe(0);
      expect(memList.body.target_node_count).toBe(0);
      expect(memList.body.online_node_count).toBe(0);
      expect(memList.body.skills.some((s: any) => s.slug === "mem-skill-v1")).toBe(false);

      const memStatusPending = await api(memberAToken, "GET", `/api/skills?network_id=${netA}&status=pending`);
      expect(memStatusPending.status).toBe(200);
      expect(memStatusPending.body.skills).toEqual([]);

      // Case-insensitive & escaped %/_ query
      expect((await api(memberAToken, "GET", `/api/skills?network_id=${netA}&query=OWNER`)).body.skills.some((s: any) => s.slug === "owner-direct")).toBe(true);
      expect((await api(memberAToken, "GET", `/api/skills?network_id=${netA}&query=%25`)).body.skills).toEqual([]);

      // Cross-network & pending isolation
      expect((await api(memberAToken, "GET", `/api/skills/${pendingRow.skill_id}?network_id=${netA}`)).status).toBe(404);
      expect((await api(ownerAToken, "GET", `/api/skills/${bSkill.body.skill_id}`)).status).toBe(404);
      expect((await api(ownerAToken, "GET", `/api/skills/${bSkill.body.skill_id}?network_id=${netA}`)).status).toBe(404);
      expect((await api(ownerAToken, "GET", `/api/skills/${bSkill.body.skill_id}?network_id=${netB}`)).status).toBe(403);
      expect((await api(ownerBToken, "GET", `/api/skills/${pendingRow.skill_id}`)).status).toBe(404);
      expect((await api(ownerBToken, "GET", `/api/skills/${pendingRow.skill_id}?network_id=${netA}`)).status).toBe(403);
      expect((await api(nodeAToken, "GET", `/api/skills/${pendingRow.skill_id}`)).status).toBe(403);
    } finally {
      sseA.close();
    }
  });

  test("5. Node submits pending only & cannot self-review; HTTP/MCP review share core logic", async () => {
    // Node submits via MCP -> always pending, and CANNOT review its own submission
    const nodeSub = await mcpTool(nodeAToken, "submit_skill", {
      network_id: netA,
      slug: "node-self-submitted",
      name: "Node Self Submitted",
      version: "1.0.0",
      content: "# Node submitted skill",
    });
    expect(nodeSub.ok).toBe(true);
    expect(nodeSub.status).toBe("pending");

    const selfRevMcp = await mcpTool(nodeAToken, "review_skill", {
      network_id: netA,
      skill_id: nodeSub.skill_id,
      decision: "published",
    });
    expect(selfRevMcp).toEqual({ ok: false, error: "skill_review_admin_required" });

    const selfRevHttp = await api(nodeAToken, "POST", `/api/skills/${nodeSub.skill_id}/review`, {
      decision: "published",
    });
    expect(selfRevHttp.status).toBe(403);

    // Plain member & foreign owner refused
    const memRev = await api(memberAToken, "POST", `/api/skills/${nodeSub.skill_id}/review`, {
      network_id: netA,
      decision: "published",
    });
    expect(memRev.status).toBe(403);
    expect(memRev.body.error).toBe("skill_review_admin_required");
    expect((await api(ownerBToken, "POST", `/api/skills/${nodeSub.skill_id}/review`, { decision: "published" })).status).toBe(404);

    // Admin approves
    const approved = await api(adminAToken, "POST", `/api/skills/${nodeSub.skill_id}/review`, {
      network_id: netA,
      decision: "published",
      review_note: "Audited and approved",
    });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("published");
    expect(approved.body.review_note).toBe("Audited and approved");

    // Re-reviewing published skill via HTTP → 409 and via MCP → skill_not_pending
    expect((await api(ownerAToken, "POST", `/api/skills/${nodeSub.skill_id}/review`, { network_id: netA, decision: "rejected" })).status).toBe(409);
    expect(await mcpTool(ownerAToken, "review_skill", { network_id: netA, skill_id: nodeSub.skill_id, decision: "rejected" })).toEqual({
      ok: false,
      error: "skill_not_pending",
      status: "published",
    });

    // Reject path
    const sub2 = await api(memberAToken, "POST", "/api/skills", {
      network_id: netA,
      slug: "review-reject-test",
      name: "Reject Test",
      content: "# Rejected skill",
    });
    const rejected = await api(ownerAToken, "POST", `/api/skills/${sub2.body.skill_id}/review`, {
      network_id: netA,
      decision: "rejected",
      review_note: "Needs examples",
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body.status).toBe("rejected");
    expect((await api(memberAToken, "GET", `/api/skills/${sub2.body.skill_id}?network_id=${netA}`)).status).toBe(404);
  });

  test("6. PATCH /api/skills/:id toggles auto_sync_network, deduplicates slug versions, archives & pushes team_skills_updated SSE", async () => {
    const sseA = await openSseStream(nodeAAlias, nodeAToken);
    const sseB = await openSseStream(nodeBAlias, nodeBToken);
    try {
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

      expect((await api(memberAToken, "PATCH", `/api/skills/${v1.body.skill_id}`, { network_id: netA, auto_sync_network: true })).status).toBe(403);
      expect((await api(nodeAToken, "PATCH", `/api/skills/${v1.body.skill_id}`, { auto_sync_network: true })).status).toBe(403);
      expect((await api(ownerBToken, "PATCH", `/api/skills/${v1.body.skill_id}`, { auto_sync_network: true })).status).toBe(404);

      const ts0 = await api(nodeAToken, "GET", "/api/network/team-skills");
      expect(ts0.status).toBe(200);
      expect(ts0.body.skills).toEqual([]);

      const p1 = await api(ownerAToken, "PATCH", `/api/skills/${v1.body.skill_id}`, {
        network_id: netA,
        auto_sync_network: true,
      });
      expect(p1.status).toBe(200);
      expect(p1.body.skill.auto_sync_network).toBe(true);
      expect(p1.body.notified_nodes).toBeGreaterThanOrEqual(1);
      expect(p1.body.target_node_count).toBeGreaterThanOrEqual(2);
      expect(p1.body.online_node_count).toBeGreaterThanOrEqual(1);

      const ev1 = await sseA.waitFor((ev) => ev.type === "team_skills_updated" && ev.skill_id === v1.body.skill_id);
      expect(ev1.slug).toBe("team-deploy");
      expect(ev1.revision).toBe(p1.body.team_skills_revision);
      expect(ev1.content).toBeUndefined();

      const ts1 = await api(nodeAToken, "GET", "/api/network/team-skills");
      expect(ts1.body.revision).toBe(ev1.revision);
      expect(ts1.body.skills).toHaveLength(1);
      expect(ts1.body.skills[0]).toMatchObject({ skill_id: v1.body.skill_id, slug: "team-deploy", version: "1.0.0", content: "# Team Deploy v1" });

      // Enable v2 → atomically turns off v1
      const p2 = await api(adminAToken, "PATCH", `/api/skills/${v2.body.skill_id}`, { network_id: netA, auto_sync_network: true });
      expect(p2.status).toBe(200);
      const ev2 = await sseA.waitFor((ev) => ev.type === "team_skills_updated" && ev.skill_id === v2.body.skill_id);
      expect(ev2.revision).not.toBe(ev1.revision);
      expect((await api(ownerAToken, "GET", `/api/skills/${v1.body.skill_id}?network_id=${netA}`)).body.skill.auto_sync_network).toBe(false);

      const ts2 = await api(nodeAToken, "GET", "/api/network/team-skills");
      expect(ts2.body.skills).toHaveLength(1);
      expect(ts2.body.skills[0].skill_id).toBe(v2.body.skill_id);

      // Archive v2 → clears auto_sync_network & notifies
      const arch = await api(ownerAToken, "PATCH", `/api/skills/${v2.body.skill_id}`, { network_id: netA, status: "archived" });
      expect(arch.status).toBe(200);
      expect(arch.body.skill.status).toBe("archived");
      expect(arch.body.skill.auto_sync_network).toBe(false);
      const ev3 = await sseA.waitFor((ev) => ev.type === "team_skills_updated" && ev.reason === "skill_archived");
      expect(ev3.revision).toBe(ts0.body.revision);
      expect((await api(nodeAToken, "GET", "/api/network/team-skills")).body.skills).toEqual([]);
      expect(sseB.events.some((ev) => ev.type === "team_skills_updated")).toBe(false);
    } finally {
      sseA.close();
      sseB.close();
    }
  });

  test("7. GET /api/network/team-skills enforces node-token auth and strict network isolation", async () => {
    expect((await api(ownerAToken, "GET", "/api/network/team-skills")).status).toBe(403);
    expect((await api(null, "GET", "/api/network/team-skills")).status).toBe(401);

    const bAuto = await api(ownerBToken, "POST", "/api/skills", {
      network_id: netB,
      slug: "netb-team-only",
      name: "NetB Team Only",
      content: "# NetB only",
      auto_sync_network: true,
    });
    expect(bAuto.status).toBe(201);

    expect((await api(nodeAToken, "GET", `/api/network/team-skills?network_id=${netB}`)).status).toBe(403);
    expect((await api(nodeAToken, "GET", "/api/network/team-skills")).body.skills.some((s: any) => s.slug === "netb-team-only")).toBe(false);
    expect((await api(nodeBToken, "GET", "/api/network/team-skills")).body.skills.some((s: any) => s.slug === "netb-team-only")).toBe(true);
  });

  test("8. Per-node install/uninstall enforces owner/admin human-only + node self-install only, doorbell round-trip, isolation & retention", async () => {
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

    // Security gates: reject client-supplied path/content, non-published skill, cross-network skill, bad slugs
    expect((await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pubSkill.body.skill_id, path: "/etc/passwd" })).status).toBe(400);
    expect((await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pubSkill.body.skill_id, content: "evil" })).status).toBe(400);
    expect((await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pendSkill.body.skill_id })).status).toBe(409);
    expect((await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: netBSkill.body.skill_id })).status).toBe(404);
    for (const badSlug of ["../evil", "bad.slug", "bad_slug", "UPPER"]) {
      expect((await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/uninstall`, { slug: badSlug })).status).toBe(400);
    }

    // Strict human permission (Red Line ②): plain member is refused EVEN on a node they own; foreign owner → 404
    expect((await api(memberAToken, "POST", `/api/nodes/${nodeMemberOwnedId}/skills/install`, { skill_id: pubSkill.body.skill_id })).status).toBe(403);
    expect((await api(memberAToken, "POST", `/api/nodes/${nodeMemberOwnedId}/skills/uninstall`, { slug: "install-me" })).status).toBe(403);
    expect((await api(memberA2Token, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pubSkill.body.skill_id })).status).toBe(403);
    expect((await api(ownerBToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pubSkill.body.skill_id })).status).toBe(404);

    // Node token permission (Red Line ②):
    // - CANNOT install/uninstall on ANOTHER node (403)
    expect((await api(nodeAToken, "POST", `/api/nodes/${nodeMemberOwnedId}/skills/install`, { skill_id: pubSkill.body.skill_id })).status).toBe(403);
    // - CANNOT uninstall even on ITSELF (403)
    expect((await api(nodeAToken, "POST", `/api/nodes/${nodeAId}/skills/uninstall`, { slug: "install-me" })).status).toBe(403);
    // - CANNOT self-install a pending skill (409)
    expect((await api(nodeAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pendSkill.body.skill_id })).status).toBe(409);
    // - Readonly node CANNOT self-install (403 node_permission_mode_readonly)
    dbMod.db.run("UPDATE nodes SET permission_mode = 'readonly' WHERE node_id = ?1", [nodeAId]);
    const roSelf = await api(nodeAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pubSkill.body.skill_id });
    expect(roSelf.status).toBe(403);
    expect(roSelf.body.error).toBe("node_permission_mode_readonly");
    dbMod.db.run("UPDATE nodes SET permission_mode = 'normal' WHERE node_id = ?1", [nodeAId]);

    // - Non-readonly node CAN request self-install of a published skill and poll its own request
    const selfEnq = await api(nodeAToken, "POST", `/api/nodes/${nodeAId}/skills/install`, { skill_id: pubSkill.body.skill_id });
    expect(selfEnq.status).toBe(200);
    expect(selfEnq.body.self_install).toBe(true);
    const selfPoll = await api(nodeAToken, "GET", `/api/nodes/${nodeAId}/skills/requests/${selfEnq.body.request_id}`);
    expect(selfPoll.status).toBe(200);
    expect(selfPoll.body.status).toBe("pending");
    // Drain the self-install request cleanly so nodeA queue is empty
    const selfPulled = await mcpTool(nodeAToken, "get_rules_file_request", {});
    expect(selfPulled.request.request_id).toBe(selfEnq.body.request_id);
    await mcpTool(nodeAToken, "ack_rules_file_request", { request_id: selfEnq.body.request_id, status: "done", file_name: "install-me", exists: true, content: "{\"installed\":true}" });

    // Network admin installs onto nodeMemberOwnedId -> full doorbell + ack + retention round-trip
    const sseMem = await openSseStream(nodeMemberOwnedAlias, nodeMemberOwnedToken);
    try {
      const enq = await api(adminAToken, "POST", `/api/nodes/${nodeMemberOwnedId}/skills/install`, {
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

      const door = await sseMem.waitFor((ev) => ev.type === "rules_file" && ev.request_id === reqId);
      expect(door.op).toBe("skill_install");

      // Node cannot poll an admin-initiated request via HTTP (404); plain member cannot poll (403)
      expect((await api(nodeMemberOwnedToken, "GET", `/api/nodes/${nodeMemberOwnedId}/skills/requests/${reqId}`)).status).toBe(404);
      expect((await api(memberAToken, "GET", `/api/nodes/${nodeMemberOwnedId}/skills/requests/${reqId}`)).status).toBe(403);

      // Peer/foreign nodes cannot pull or ack
      expect((await mcpTool(nodeAToken, "get_rules_file_request", {})).request).toBeNull();
      expect((await mcpTool(nodeBToken, "get_rules_file_request", {})).request).toBeNull();
      expect((await mcpTool(nodeAToken, "ack_rules_file_request", { request_id: reqId, status: "done" })).ignored).toBe("unknown_or_foreign_request");

      const pulled = await mcpTool(nodeMemberOwnedToken, "get_rules_file_request", {});
      expect(pulled.request.request_id).toBe(reqId);
      expect(pulled.request.op).toBe("skill_install");
      expect(JSON.parse(pulled.request.content)).toMatchObject({
        skill_id: pubSkill.body.skill_id,
        slug: "install-me",
        version: "1.2.0",
        content: "# Install Me\n\nFollow steps.",
        content_hash: pubSkill.body.skill.content_hash,
      });

      expect((await api(adminAToken, "GET", `/api/nodes/${nodeMemberOwnedId}/skills/requests/${reqId}`)).body.status).toBe("in_progress");

      await mcpTool(nodeMemberOwnedToken, "ack_rules_file_request", {
        request_id: reqId,
        status: "done",
        file_name: "install-me",
        exists: true,
        content: JSON.stringify({ installed: true, slug: "install-me", linked_runtimes: ["antigravity-acp"] }),
      });

      const done = await api(adminAToken, "GET", `/api/nodes/${nodeMemberOwnedId}/skills/requests/${reqId}`);
      expect(done.status).toBe(200);
      expect(done.body.status).toBe("done");
      expect(done.body.result).toEqual({ installed: true, slug: "install-me", linked_runtimes: ["antigravity-acp"] });

      // Retention sweeps skill_install payload bytes after grace window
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
      expect(unPoll.body.status).toBe("failed");
      expect(unPoll.body.error).toBe("user_managed_skill_refused");

      // Stale timeout (> 60s)
      const staleEnq = await api(ownerAToken, "POST", `/api/nodes/${nodeAId}/skills/uninstall`, { slug: "stale-slug" });
      const staleId = staleEnq.body.request_id as string;
      dbMod.db.run("UPDATE node_rules_requests SET created_at = ?1 WHERE request_id = ?2", [Date.now() - 120_000, staleId]);
      const timedOut = await api(ownerAToken, "GET", `/api/nodes/${nodeAId}/skills/requests/${staleId}`);
      expect(timedOut.body.status).toBe("timeout");
      expect(timedOut.body.timeout_reason).toBe("not_pulled");

      // Request-type isolation: cannot read non-skill rules/logs requests via /skills/requests/:id
      const rulesEnq = await mcpTool(ownerAToken, "read_node_rules_file", { node_id: nodeAId, network_id: netA });
      expect(rulesEnq.ok).toBe(true);
      expect((await api(ownerAToken, "GET", `/api/nodes/${nodeAId}/skills/requests/${rulesEnq.request_id}`)).status).toBe(404);
    } finally {
      sseMem.close();
    }
  });

  test("9. GET /api/skills/audit exposes full-lifecycle audit to owner/admin only with filtering & cross-network isolation", async () => {
    // Plain member, viewer, node token, and foreign owner all refused
    expect((await api(memberAToken, "GET", `/api/skills/audit?network_id=${netA}`)).status).toBe(403);
    expect((await api(viewerAToken, "GET", `/api/skills/audit?network_id=${netA}`)).status).toBe(403);
    expect((await api(nodeAToken, "GET", `/api/skills/audit?network_id=${netA}`)).status).toBe(403);
    expect((await api(ownerBToken, "GET", `/api/skills/audit?network_id=${netA}`)).status).toBe(403);

    // Owner in netA sees full lifecycle actions (submit, review, update, archive, install, install_result, uninstall, uninstall_result)
    const allAudit = await api(ownerAToken, "GET", `/api/skills/audit?network_id=${netA}&limit=200`);
    expect(allAudit.status).toBe(200);
    expect(allAudit.body.ok).toBe(true);
    expect(allAudit.body.network_id).toBe(netA);
    const actions = new Set(allAudit.body.audits.map((a: any) => a.action));
    for (const expectedAction of [
      "skill_submit",
      "skill_review",
      "skill_update",
      "skill_archive",
      "node_skill_install",
      "node_skill_install_result",
      "node_skill_uninstall",
      "node_skill_uninstall_result",
    ]) {
      expect(actions.has(expectedAction)).toBe(true);
    }
    // Cross-network isolation: netB slugs never appear in netA audit
    expect(allAudit.body.audits.some((a: any) => a.slug === "netb-secret-skill" || a.slug === "netb-team-only")).toBe(false);

    // Filter by node_id and action
    const byNode = await api(adminAToken, "GET", `/api/skills/audit?network_id=${netA}&node_id=${encodeURIComponent(nodeMemberOwnedId)}&action=node_skill_install`);
    expect(byNode.status).toBe(200);
    expect(byNode.body.count).toBeGreaterThanOrEqual(1);
    for (const rec of byNode.body.audits) {
      expect(rec.node_id).toBe(nodeMemberOwnedId);
      expect(rec.action).toBe("node_skill_install");
    }
  });

  test("10. PostgreSQL dual-DB migration SQL translates cleanly without SQLite-only artifacts", () => {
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
