// #6139 (parent #6136 PR 2) — Hub-side Git Worktree validation, pass-through
// for create_node / delete_node, dirty worktree error preservation, and
// read-only worktree metadata projection (zero DB migrations).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { db } from "./db.js";
import { addNetworkMember, createNetworkTokenForNode, login, register } from "./auth.js";
import { forgetDeleteRemoveWorktree } from "./create-node.js";
import { ValidationError } from "./create-node-validate.js";
import {
  extractPublicGitWorktreeLifecycleError,
  parseGitWorktreeSpec,
  sanitizeWorktreeMetadata,
  validateGitWorktreeBaseRef,
  validateGitWorktreeBranch,
  validateGitWorktreePath,
} from "./git-worktree-validate.js";

const STAMP = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
const PW = "WtHubTestPass!2026";
const ROOT = "/home/user";

let hub: ReturnType<typeof Bun.serve>;
let BASE = "";
let netA = "";
let netB = "";
let ownerAId = "";
let ownerAToken = "";
let memberAToken = "";
let restrictedAToken = "";
let ownerBToken = "";
let daemonAId = "";
let daemonAAlias = "";
let daemonAToken = "";
let daemonBId = "";
let daemonBAlias = "";
let daemonBToken = "";

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const raw = await res.text();
  const dataLine = raw.split("\n").filter((l) => l.startsWith("data:")).at(-1);
  const rpc = dataLine ? JSON.parse(dataLine.slice(5)) : JSON.parse(raw);
  const text = String(rpc?.result?.content?.[0]?.text ?? "");
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = { rawText: text, rpcError: rpc?.error };
  }
  return { httpStatus: res.status, rpc, body };
}

async function apiGet(path: string, token: string) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: await res.json() as any };
}

function createReqCount(daemonId: string): number {
  return Number(
    db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM node_create_requests WHERE daemon_node_id = ?1",
      daemonId,
    )?.n ?? 0,
  );
}

function tokenCount(networkId: string): number {
  return Number(
    db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM api_tokens WHERE network_id = ?1",
      networkId,
    )?.n ?? 0,
  );
}

beforeAll(async () => {
  process.env.HOST = "127.0.0.1";
  const ownerA = register(`wt_owner_a_${STAMP}`, PW, undefined, "WtOwnerA");
  if (!ownerA.ok || !ownerA.token || !ownerA.network_id) throw new Error("register ownerA failed");
  netA = ownerA.network_id;
  ownerAToken = ownerA.token;
  ownerAId = login(`wt_owner_a_${STAMP}`, PW).user!.user_id;

  const ownerB = register(`wt_owner_b_${STAMP}`, PW, undefined, "WtOwnerB");
  if (!ownerB.ok || !ownerB.token || !ownerB.network_id) throw new Error("register ownerB failed");
  netB = ownerB.network_id;
  ownerBToken = ownerB.token;
  const ownerBId = login(`wt_owner_b_${STAMP}`, PW).user!.user_id;

  const memberA = register(`wt_member_a_${STAMP}`, PW, undefined, "WtMemberA");
  if (!memberA.ok || !memberA.token) throw new Error("register memberA failed");
  memberAToken = memberA.token;
  const memberAId = login(`wt_member_a_${STAMP}`, PW).user!.user_id;
  const addM = addNetworkMember(netA, memberAId, "member", undefined, { agentAccess: "all" });
  if (!addM.ok) throw new Error(`add memberA failed: ${addM.error}`);

  const restrictedA = register(`wt_rest_a_${STAMP}`, PW, undefined, "WtRestA");
  if (!restrictedA.ok || !restrictedA.token) throw new Error("register restrictedA failed");
  restrictedAToken = restrictedA.token;
  const restrictedAId = login(`wt_rest_a_${STAMP}`, PW).user!.user_id;
  const addR = addNetworkMember(netA, restrictedAId, "viewer", undefined, { agentAccess: "granted" });
  if (!addR.ok) throw new Error(`add restrictedA failed: ${addR.error}`);

  // Ensure none of these test users carry global admin role.
  for (const uid of [ownerAId, ownerBId, memberAId, restrictedAId]) {
    db.run("UPDATE users SET role = 'user' WHERE user_id = ?1", [uid]);
  }

  daemonAId = `node_wt_daemon_a_${STAMP}`;
  daemonAAlias = `wt-daemon-a-${STAMP}`;
  daemonAToken = createNetworkTokenForNode(ownerAId, netA, daemonAAlias, daemonAId).token!;
  db.run(
    `UPDATE nodes SET config_snapshot = ?1, hostname = 'host-wt-a', lifecycle_state = 'active'
      WHERE node_id = ?2`,
    [
      JSON.stringify({
        role: "host_supervisor",
        daemon_capabilities: {
          runtimes_supported: ["claude-agent-sdk", "codex-sdk"],
          default_workdir_root: ROOT,
          can_create_nodes: true,
        },
      }),
      daemonAId,
    ],
  );

  daemonBId = `node_wt_daemon_b_${STAMP}`;
  daemonBAlias = `wt-daemon-b-${STAMP}`;
  daemonBToken = createNetworkTokenForNode(ownerBId, netB, daemonBAlias, daemonBId).token!;
  db.run(
    `UPDATE nodes SET config_snapshot = ?1, hostname = 'host-wt-b', lifecycle_state = 'active'
      WHERE node_id = ?2`,
    [
      JSON.stringify({
        role: "host_supervisor",
        daemon_capabilities: {
          runtimes_supported: ["claude-agent-sdk"],
          default_workdir_root: ROOT,
          can_create_nodes: true,
        },
      }),
      daemonBId,
    ],
  );

  const mod = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;
}, 60_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  for (const n of [netA, netB]) {
    if (!n) continue;
    for (const t of [
      "node_stop_requests",
      "node_create_requests",
      "audit_log",
      "sessions",
      "nodes",
      "api_tokens",
      "network_member_agent_grants",
      "network_members",
      "networks",
    ]) {
      try { db.run(`DELETE FROM ${t} WHERE network_id = ?1`, [n]); } catch {}
    }
  }
});

describe("#6139 unit — git-worktree-validate.ts", () => {
  test("parseGitWorktreeSpec returns null when omitted, null, or enabled=false", () => {
    expect(parseGitWorktreeSpec(undefined)).toBeNull();
    expect(parseGitWorktreeSpec(null)).toBeNull();
    expect(parseGitWorktreeSpec({ enabled: false })).toBeNull();
    expect(parseGitWorktreeSpec({ enabled: false, branch: "-ignored-when-off" })).toBeNull();
  });

  test("parseGitWorktreeSpec accepts valid full & partial specs and trims fields", () => {
    expect(parseGitWorktreeSpec({ enabled: true })).toEqual({ enabled: true });
    expect(parseGitWorktreeSpec({
      enabled: true,
      base_branch: "  origin/main  ",
      branch: "  feat/wt-6139  ",
      worktree_path: "  /home/user/repo-wt-1  ",
    })).toEqual({
      enabled: true,
      base_branch: "origin/main",
      branch: "feat/wt-6139",
      worktree_path: "/home/user/repo-wt-1",
    });
    expect(parseGitWorktreeSpec({
      enabled: true,
      base_branch: "HEAD",
      worktree_path: "C:\\Users\\alice\\repo-wt",
    })).toEqual({
      enabled: true,
      base_branch: "HEAD",
      worktree_path: "C:\\Users\\alice\\repo-wt",
    });
    expect(parseGitWorktreeSpec({
      enabled: true,
      worktree_path: "~/repo-wt",
      branch: "   ",
    })).toEqual({
      enabled: true,
      worktree_path: "~/repo-wt",
    });
  });

  test("parseGitWorktreeSpec rejects malformed envelopes and unknown keys with git_worktree_invalid", () => {
    const badEnvelopes: unknown[] = [
      "yes",
      42,
      [],
      {},
      { enabled: "true" },
      { enabled: 1 },
      { enabled: true, force: true },
      { enabled: true, branch: 123 },
      { enabled: true, base_branch: {} },
      { enabled: true, worktree_path: [] },
    ];
    for (const raw of badEnvelopes) {
      let code = "";
      try { parseGitWorktreeSpec(raw); } catch (e) { code = (e as ValidationError).code; }
      expect(code).toBe("git_worktree_invalid");
    }
  });

  test("validateGitWorktreeBranch rejects option injection, traversal, metachars, control chars, and overlong refs", () => {
    const badBranches = [
      "-b",
      "--upload-pack=evil",
      "feat/..secret",
      "feat@{0}",
      "feat.lock",
      "feat.",
      "/leading",
      "trailing/",
      "a//b",
      "a/.hidden",
      "@",
      "HEAD",
      "feat;rm",
      "feat$(id)",
      "feat`id`",
      "feat|cat",
      "feat&bg",
      "feat name",
      "feat\x00null",
      "feat\nnewline",
      "a".repeat(201),
    ];
    for (const b of badBranches) {
      let code = "";
      try { validateGitWorktreeBranch(b); } catch (e) { code = (e as ValidationError).code; }
      expect(code).toBe("git_worktree_invalid_branch");
    }
  });

  test("validateGitWorktreeBaseRef accepts valid refs and rejects unsafe base refs", () => {
    for (const ok of ["HEAD", "main", "origin/main", "v1.2.3", "0123456789abcdef"]) {
      expect(() => validateGitWorktreeBaseRef(ok)).not.toThrow();
    }
    for (const bad of ["-n", "--all", "main..dev", "HEAD@{1}", "main;id", "main\x00", "/main", "main/", "a".repeat(201)]) {
      let code = "";
      try { validateGitWorktreeBaseRef(bad); } catch (e) { code = (e as ValidationError).code; }
      expect(code).toBe("git_worktree_invalid_base");
    }
  });

  test("validateGitWorktreePath rejects traversal, relative paths, metachars, control chars, and >1024 length", () => {
    for (const ok of ["/home/user/wt", "~/wt-1", "~\\wt-1", "C:\\Users\\alice\\wt", "D:/work/wt"]) {
      expect(() => validateGitWorktreePath(ok)).not.toThrow();
    }
    const badPaths = [
      "../escape",
      "/home/user/../etc/passwd",
      "~/../etc",
      "C:\\Users\\..\\Windows",
      "relative/wt",
      "./wt",
      "~",
      "~alice/wt",
      "/tmp/wt;rm -rf /",
      "/tmp/wt$(id)",
      "/tmp/wt`id`",
      "/tmp/wt|cat",
      "/tmp/wt\x00evil",
      "/tmp/wt\nevil",
      "/" + "a".repeat(1025),
    ];
    for (const p of badPaths) {
      let code = "";
      try { validateGitWorktreePath(p); } catch (e) { code = (e as ValidationError).code; }
      expect(code).toBe("git_worktree_invalid_path");
    }
  });

  test("sanitizeWorktreeMetadata omits empty/invalid values and respects includeSourceRepo", () => {
    expect(sanitizeWorktreeMetadata(null)).toEqual({});
    expect(sanitizeWorktreeMetadata("{}")).toEqual({});
    expect(sanitizeWorktreeMetadata("{not json")).toEqual({});
    expect(sanitizeWorktreeMetadata({
      worktree_source_repo: "/home/user/repo",
      worktree_branch: "anet/worker-1",
      worktree_base_branch: "main",
    })).toEqual({
      worktree_source_repo: "/home/user/repo",
      worktree_branch: "anet/worker-1",
      worktree_base_branch: "main",
    });
    expect(sanitizeWorktreeMetadata({
      worktree_source_repo: "/home/user/repo",
      worktree_branch: "anet/worker-1",
      worktree_base_branch: "main",
    }, { includeSourceRepo: false })).toEqual({
      worktree_branch: "anet/worker-1",
      worktree_base_branch: "main",
    });
    expect(sanitizeWorktreeMetadata({
      worktree_source_repo: "~/must-be-resolved-abs",
      worktree_branch: "-evil",
      worktree_base_branch: "main;id",
    })).toEqual({});
  });

  test("extractPublicGitWorktreeLifecycleError returns closed-enum codes and strips paths", () => {
    expect(extractPublicGitWorktreeLifecycleError("git_worktree_dirty")).toBe("git_worktree_dirty");
    expect(extractPublicGitWorktreeLifecycleError(
      "git_worktree_dirty: refusing to remove worktree with uncommitted/untracked changes (2 item(s): M /secret/file.ts)",
    )).toBe("git_worktree_dirty");
    expect(extractPublicGitWorktreeLifecycleError(
      "git_worktree_in_use: refusing to remove worktree /home/user/wt while another node resides in it",
    )).toBe("git_worktree_in_use");
    expect(extractPublicGitWorktreeLifecycleError("git_worktree_not_registered: /home/user/wt")).toBe("git_worktree_not_registered");
    expect(extractPublicGitWorktreeLifecycleError("git_worktree_remove_failed: exit=1")).toBe("git_worktree_remove_failed");
    expect(extractPublicGitWorktreeLifecycleError(" git_worktree_dirty")).toBeNull();
    expect(extractPublicGitWorktreeLifecycleError("git_worktree_dirty_extra")).toBeNull();
    expect(extractPublicGitWorktreeLifecycleError("/private/path")).toBeNull();
    expect(extractPublicGitWorktreeLifecycleError(null)).toBeNull();
  });
});

describe("#6139 HTTP — create_node validation & pass-through", () => {
  test("valid git_worktree passes Hub validation and is forwarded verbatim to daemon via get_create_request", async () => {
    const childName = `wt-ok-${STAMP}`;
    const createRes = await mcpCall(ownerAToken, "create_node", {
      daemon_node_id: daemonAId,
      network_id: netA,
      node_spec: {
        name: childName,
        runtime: "claude-agent-sdk",
        model: "claude-sonnet-4-5",
        workdir: `${ROOT}/repo-src`,
        git_worktree: {
          enabled: true,
          base_branch: "  main ",
          branch: " feat/wt-child ",
          worktree_path: ` ${ROOT}/repo-wt-child `,
        },
      },
    });
    expect(createRes.body.ok).toBe(true);
    const reqId = createRes.body.request_id as string;
    expect(reqId).toMatch(/^cr_/);

    // Foreign daemon cannot pull this request (cross-network isolation).
    const foreignPull = await mcpCall(daemonBToken, "get_create_request", { request_id: reqId });
    expect(foreignPull.body.ok).toBe(false);
    expect(foreignPull.body.error).toBe("not_your_request");

    // Authoritative daemon pulls exact normalized git_worktree + workdir.
    const pull = await mcpCall(daemonAToken, "get_create_request", { request_id: reqId });
    expect(pull.body.ok).toBe(true);
    expect(pull.body.node_spec.workdir).toBe(`${ROOT}/repo-src`);
    expect(pull.body.node_spec.git_worktree).toEqual({
      enabled: true,
      base_branch: "main",
      branch: "feat/wt-child",
      worktree_path: `${ROOT}/repo-wt-child`,
    });

    // Audit records safe normalized git_worktree metadata.
    const audit = db.get<{ detail: string }>(
      "SELECT detail FROM audit_log WHERE action = 'create_node_dispatch_attempted' AND target_id = ?1",
      reqId,
    );
    expect(JSON.parse(audit?.detail || "{}").git_worktree).toEqual({
      enabled: true,
      base_branch: "main",
      branch: "feat/wt-child",
      worktree_path: `${ROOT}/repo-wt-child`,
    });
  });

  test("omitted git_worktree and enabled=false preserve 100% legacy node_spec shape (no git_worktree key)", async () => {
    for (const [tag, extra] of [
      ["omitted", {}],
      ["disabled", { git_worktree: { enabled: false, branch: "-ignored" } }],
    ] as const) {
      const createRes = await mcpCall(ownerAToken, "create_node", {
        daemon_node_id: daemonAId,
        network_id: netA,
        node_spec: {
          name: `wt-leg-${tag}-${STAMP}`,
          runtime: "claude-agent-sdk",
          ...extra,
        },
      });
      expect(createRes.body.ok).toBe(true);
      const pull = await mcpCall(daemonAToken, "get_create_request", { request_id: createRes.body.request_id });
      expect(pull.body.ok).toBe(true);
      expect("git_worktree" in pull.body.node_spec).toBe(false);
    }
  });

  test("invalid git_worktree inputs fail fast at Hub without writing DB rows or minting child tokens", async () => {
    const reqsBefore = createReqCount(daemonAId);
    const toksBefore = tokenCount(netA);

    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["leading dash branch", { git_worktree: { enabled: true, branch: "--upload-pack=pwn" } }, "git_worktree_invalid_branch"],
      ["metachar branch", { git_worktree: { enabled: true, branch: "feat;rm -rf /" } }, "git_worktree_invalid_branch"],
      ["null byte branch", { git_worktree: { enabled: true, branch: "feat\u0000x" } }, "git_worktree_invalid_branch"],
      ["overlong branch", { git_worktree: { enabled: true, branch: "b".repeat(201) } }, "git_worktree_invalid_branch"],
      ["leading dash base_branch", { git_worktree: { enabled: true, base_branch: "-v" } }, "git_worktree_invalid_base"],
      ["traversal worktree_path", { git_worktree: { enabled: true, worktree_path: `${ROOT}/../etc/shadow` } }, "git_worktree_invalid_path"],
      ["relative worktree_path", { git_worktree: { enabled: true, worktree_path: "rel/wt" } }, "git_worktree_invalid_path"],
      ["metachar worktree_path", { git_worktree: { enabled: true, worktree_path: `${ROOT}/wt$(id)` } }, "git_worktree_invalid_path"],
      ["null byte worktree_path", { git_worktree: { enabled: true, worktree_path: `${ROOT}/wt\u0000` } }, "git_worktree_invalid_path"],
      ["overlong worktree_path", { git_worktree: { enabled: true, worktree_path: "/" + "x".repeat(1025) } }, "git_worktree_invalid_path"],
      ["traversal workdir when worktree enabled", { workdir: `${ROOT}/repo/../escape`, git_worktree: { enabled: true } }, "git_worktree_invalid_path"],
      ["non-boolean enabled", { git_worktree: { enabled: "true" } }, "git_worktree_invalid"],
      ["unknown key", { git_worktree: { enabled: true, extra: "nope" } }, "git_worktree_invalid"],
    ];

    for (const [label, specExtra, expectedError] of cases) {
      const res = await mcpCall(ownerAToken, "create_node", {
        daemon_node_id: daemonAId,
        network_id: netA,
        node_spec: {
          name: `wt-bad-${STAMP}`,
          runtime: "claude-agent-sdk",
          ...specExtra,
        },
      });
      expect(res.body.ok, label).toBe(false);
      expect(res.body.error, label).toBe(expectedError);
    }

    expect(createReqCount(daemonAId)).toBe(reqsBefore);
    expect(tokenCount(netA)).toBe(toksBefore);
  });

  test("permission & cross-network isolation remain intact on create_node with git_worktree", async () => {
    const memberRes = await mcpCall(memberAToken, "create_node", {
      daemon_node_id: daemonAId,
      network_id: netA,
      node_spec: { name: `wt-mem-${STAMP}`, runtime: "claude-agent-sdk", git_worktree: { enabled: true } },
    });
    expect(memberRes.body.ok).toBe(false);
    expect(memberRes.body.error).toBe("insufficient_role_for_create_node");

    const crossRes = await mcpCall(ownerBToken, "create_node", {
      daemon_node_id: daemonAId,
      network_id: netB,
      node_spec: { name: `wt-cross-${STAMP}`, runtime: "claude-agent-sdk", git_worktree: { enabled: true } },
    });
    expect(crossRes.body.ok).toBe(false);
    expect(crossRes.body.error).toBe("cross_network_node");
  });
});

describe("#6139 HTTP — delete_node remove_worktree & git_worktree_dirty pass-through", () => {
  function seedManagedChild(aliasSuffix: string) {
    const childId = `node_wt_ch_${aliasSuffix}_${STAMP}`;
    const childAlias = `wt-ch-${aliasSuffix}-${STAMP}`;
    const reqId = `cr_${childId.slice(5)}`;
    const tok = createNetworkTokenForNode(ownerAId, netA, childAlias, childId);
    db.run(
      `INSERT INTO node_create_requests
         (request_id, daemon_node_id, child_name, network_id, runtime, model, flags_json, env_keys, status, child_token_id, created_at, created_by_token, child_node_id)
       VALUES (?1, ?2, ?3, ?4, 'claude-agent-sdk', 'claude-sonnet-4-5', '{}', '[]', 'succeeded', ?5, ?6, 'tok_seed', ?7)`,
      [reqId, daemonAId, childAlias, netA, tok.token_id, Date.now(), childId],
    );
    return { childId, childAlias, childTokenId: tok.token_id!, childToken: tok.token! };
  }

  test("delete_node omits remove_worktree by default and when explicitly false; stop_node never sets it", async () => {
    const c1 = seedManagedChild("def");
    const delDef = await mcpCall(ownerAToken, "delete_node", {
      node_id: c1.childId,
      confirm_alias: c1.childAlias,
      network_id: netA,
    });
    expect(delDef.body.ok).toBe(true);
    const pullDef = await mcpCall(daemonAToken, "get_stop_request", { request_id: delDef.body.request_id });
    expect(pullDef.body.ok).toBe(true);
    expect(pullDef.body.action).toBe("delete");
    expect("remove_worktree" in pullDef.body).toBe(false);

    const c2 = seedManagedChild("false");
    const delFalse = await mcpCall(ownerAToken, "delete_node", {
      node_id: c2.childId,
      confirm_alias: c2.childAlias,
      remove_worktree: false,
      network_id: netA,
    });
    expect(delFalse.body.ok).toBe(true);
    const pullFalse = await mcpCall(daemonAToken, "get_stop_request", { request_id: delFalse.body.request_id });
    expect(pullFalse.body.ok).toBe(true);
    expect("remove_worktree" in pullFalse.body).toBe(false);

    const c3 = seedManagedChild("stop");
    const stopRes = await mcpCall(ownerAToken, "stop_node", {
      node_id: c3.childId,
      network_id: netA,
    });
    expect(stopRes.body.ok).toBe(true);
    const pullStop = await mcpCall(daemonAToken, "get_stop_request", { request_id: stopRes.body.request_id });
    expect(pullStop.body.ok).toBe(true);
    expect(pullStop.body.action).toBe("stop");
    expect("remove_worktree" in pullStop.body).toBe(false);
  });

  test("delete_node(remove_worktree: true) forwards flag (incl. restart fallback) and finalizes cleanly on ack", async () => {
    const c = seedManagedChild("rmtrue");
    const del = await mcpCall(ownerAToken, "delete_node", {
      node_id: c.childId,
      confirm_alias: c.childAlias,
      remove_worktree: true,
      network_id: netA,
    });
    expect(del.body.ok).toBe(true);
    const reqId = del.body.request_id as string;

    // Fast path (in-memory) returns remove_worktree: true.
    const pull1 = await mcpCall(daemonAToken, "get_stop_request", { request_id: reqId });
    expect(pull1.body.ok).toBe(true);
    expect(pull1.body.remove_worktree).toBe(true);

    // Simulate Hub restart by evicting in-memory cache; audit_log fallback still returns remove_worktree: true.
    forgetDeleteRemoveWorktree(reqId);
    const pull2 = await mcpCall(daemonAToken, "get_stop_request", { request_id: reqId });
    expect(pull2.body.ok).toBe(true);
    expect(pull2.body.remove_worktree).toBe(true);

    // Daemon confirms deletion with worktree_removed: true.
    const ack = await mcpCall(daemonAToken, "ack_stop_request", {
      request_id: reqId,
      status: "stopped",
      exit_signal: "SIGTERM",
      worktree_removed: true,
    });
    expect(ack.body.ok).toBe(true);
    expect(ack.body.status).toBe("stopped");

    // Node row is gone, token revoked, audit records worktree_removed: true.
    expect(db.get("SELECT node_id FROM nodes WHERE node_id = ?1", c.childId)).toBeNull();
    const tokRow = db.get<{ revoked_at: string | null }>("SELECT revoked_at FROM api_tokens WHERE token_id = ?1", c.childTokenId);
    expect(tokRow?.revoked_at).not.toBeNull();
    const doneAudit = db.get<{ detail: string }>(
      "SELECT detail FROM audit_log WHERE action = 'delete_node_completed' AND target_id = ?1",
      reqId,
    );
    expect(JSON.parse(doneAudit?.detail || "{}").worktree_removed).toBe(true);

    // Owner can read terminal delete receipt; cross-network & restricted viewer get 404; daemon gets 403.
    const receipt = await apiGet(`/api/node-lifecycle-requests?kind=delete&request_id=${encodeURIComponent(reqId)}`, ownerAToken);
    expect(receipt.status).toBe(200);
    expect(receipt.body.request).toMatchObject({ kind: "delete", request_id: reqId, status: "stopped", error: null });
    expect((await apiGet(`/api/node-lifecycle-requests?kind=delete&request_id=${encodeURIComponent(reqId)}`, ownerBToken)).status).toBe(404);
    expect((await apiGet(`/api/node-lifecycle-requests?kind=delete&request_id=${encodeURIComponent(reqId)}`, restrictedAToken)).status).toBe(404);
    expect((await apiGet(`/api/node-lifecycle-requests?kind=delete&request_id=${encodeURIComponent(reqId)}`, daemonAToken)).status).toBe(403);
  });

  test("dirty worktree refusal preserves node & surfaces git_worktree_dirty without leaking host paths", async () => {
    const c = seedManagedChild("dirty");
    const del = await mcpCall(ownerAToken, "delete_node", {
      node_id: c.childId,
      confirm_alias: c.childAlias,
      remove_worktree: true,
      network_id: netA,
    });
    expect(del.body.ok).toBe(true);
    const reqId = del.body.request_id as string;

    const dirtyMsg = "git_worktree_dirty: refusing to remove worktree /private/host/repo-wt with uncommitted/untracked changes (2 item(s): M secret.env, ?? draft.ts)";
    const ack = await mcpCall(daemonAToken, "ack_stop_request", {
      request_id: reqId,
      status: "stop_failed",
      error: dirtyMsg,
    });
    expect(ack.body.ok).toBe(true);
    expect(ack.body.status).toBe("stop_failed");
    expect(ack.body.error_code).toBe("git_worktree_dirty");

    // Node stays alive with lifecycle_state='stop_failed' and token unrevoked so user code is never lost.
    const nodeRow = db.get<{ lifecycle_state: string }>("SELECT lifecycle_state FROM nodes WHERE node_id = ?1", c.childId);
    expect(nodeRow?.lifecycle_state).toBe("stop_failed");
    const tokRow = db.get<{ revoked_at: string | null }>("SELECT revoked_at FROM api_tokens WHERE token_id = ?1", c.childTokenId);
    expect(tokRow?.revoked_at).toBeNull();

    // Lifecycle read surfaces clean closed-enum code without leaking local file paths or filenames.
    const byReq = await apiGet(`/api/node-lifecycle-requests?kind=delete&request_id=${encodeURIComponent(reqId)}`, ownerAToken);
    expect(byReq.status).toBe(200);
    expect(byReq.body.request).toMatchObject({ kind: "delete", status: "stop_failed", error: "git_worktree_dirty" });
    expect(JSON.stringify(byReq.body)).not.toContain("/private/host");
    expect(JSON.stringify(byReq.body)).not.toContain("secret.env");

    const byNode = await apiGet(`/api/node-lifecycle-requests?kind=delete&node_id=${encodeURIComponent(c.childId)}`, ownerAToken);
    expect(byNode.status).toBe(200);
    expect(byNode.body.request).toMatchObject({ kind: "delete", status: "stop_failed", error: "git_worktree_dirty" });

    // Cross-network user & ungranted restricted viewer cannot read the failed delete request.
    expect((await apiGet(`/api/node-lifecycle-requests?kind=delete&request_id=${encodeURIComponent(reqId)}`, ownerBToken)).status).toBe(404);
    expect((await apiGet(`/api/node-lifecycle-requests?kind=delete&request_id=${encodeURIComponent(reqId)}`, restrictedAToken)).status).toBe(404);

    // Cross-network delete_node is still blocked.
    const crossDel = await mcpCall(ownerBToken, "delete_node", {
      node_id: c.childId,
      confirm_alias: c.childAlias,
      remove_worktree: true,
      network_id: netB,
    });
    expect(crossDel.body.ok).toBe(false);
    expect(crossDel.body.error).toBe("forbidden_cross_tenant");
  });
});

describe("#6139 HTTP — read-only worktree metadata projection (zero migration, legacy byte-compat)", () => {
  test("projects sanitized worktree metadata on /api/nodes, /api/nodes?light=1, /api/nodes/:id/config & /api/status while hiding source repo path from plain members", async () => {
    const wtNodeId = `node_wt_meta_${STAMP}`;
    const wtAlias = `wt-meta-${STAMP}`;
    const wtTok = createNetworkTokenForNode(ownerAId, netA, wtAlias, wtNodeId).token!;

    const legacyNodeId = `node_wt_legacy_${STAMP}`;
    const legacyAlias = `wt-legacy-${STAMP}`;
    const legacyTok = createNetworkTokenForNode(ownerAId, netA, legacyAlias, legacyNodeId).token!;

    const poisonedNodeId = `node_wt_poison_${STAMP}`;
    const poisonedAlias = `wt-poison-${STAMP}`;
    const poisonedTok = createNetworkTokenForNode(ownerAId, netA, poisonedAlias, poisonedNodeId).token!;

    const repWt = await mcpCall(wtTok, "report_status", {
      resume_id: `res_${wtNodeId}`,
      alias: wtAlias,
      node_id: wtNodeId,
      status: "idle",
      network_id: netA,
      config_snapshot: {
        model: "claude-sonnet-4-5",
        worktree_source_repo: `${ROOT}/source-repo`,
        worktree_branch: "anet/wt-meta",
        worktree_base_branch: "origin/main",
      },
    });
    expect(repWt.body.ok).toBe(true);

    const repLegacy = await mcpCall(legacyTok, "report_status", {
      resume_id: `res_${legacyNodeId}`,
      alias: legacyAlias,
      node_id: legacyNodeId,
      status: "idle",
      network_id: netA,
      config_snapshot: { model: "claude-sonnet-4-5" },
    });
    expect(repLegacy.body.ok).toBe(true);

    // Malicious worktree metadata must NOT reject heartbeat and must be stripped on write.
    const repPoison = await mcpCall(poisonedTok, "report_status", {
      resume_id: `res_${poisonedNodeId}`,
      alias: poisonedAlias,
      node_id: poisonedNodeId,
      status: "idle",
      network_id: netA,
      config_snapshot: {
        model: "claude-sonnet-4-5",
        worktree_source_repo: `${ROOT}/../etc/passwd`,
        worktree_branch: "--evil-flag",
        worktree_base_branch: "main;rm -rf /",
      },
    });
    expect(repPoison.body.ok).toBe(true);
    const storedPoison = JSON.parse(
      db.get<{ config_snapshot: string }>("SELECT config_snapshot FROM nodes WHERE node_id = ?1", poisonedNodeId)!.config_snapshot,
    );
    expect("worktree_source_repo" in storedPoison).toBe(false);
    expect("worktree_branch" in storedPoison).toBe(false);
    expect("worktree_base_branch" in storedPoison).toBe(false);

    // Owner on GET /api/nodes (full and light=1) sees all 3 fields on worktree node, zero extra keys on legacy/poisoned.
    for (const qs of [`network_id=${netA}`, `network_id=${netA}&light=1`]) {
      const res = await apiGet(`/api/nodes?${qs}`, ownerAToken);
      expect(res.status).toBe(200);
      const wtRow = res.body.nodes.find((n: any) => n.node_id === wtNodeId);
      expect(wtRow).toMatchObject({
        worktree_source_repo: `${ROOT}/source-repo`,
        worktree_branch: "anet/wt-meta",
        worktree_base_branch: "origin/main",
      });
      for (const id of [legacyNodeId, poisonedNodeId]) {
        const row = res.body.nodes.find((n: any) => n.node_id === id);
        expect(row).toBeDefined();
        expect("worktree_source_repo" in row).toBe(false);
        expect("worktree_branch" in row).toBe(false);
        expect("worktree_base_branch" in row).toBe(false);
      }
    }

    // Plain member & node token NEVER receive host filesystem path `worktree_source_repo`,
    // while still receiving safe branch/base_branch labels.
    for (const tok of [memberAToken, wtTok]) {
      const listRes = await apiGet(`/api/nodes?network_id=${netA}`, tok);
      expect(listRes.status).toBe(200);
      const row = listRes.body.nodes.find((n: any) => n.node_id === wtNodeId);
      expect(row.worktree_branch).toBe("anet/wt-meta");
      expect(row.worktree_base_branch).toBe("origin/main");
      expect("worktree_source_repo" in row).toBe(false);

      const cfgRes = await apiGet(`/api/nodes/${wtNodeId}/config?network_id=${netA}`, tok);
      expect(cfgRes.status).toBe(200);
      expect(cfgRes.body.worktree_branch).toBe("anet/wt-meta");
      expect(cfgRes.body.worktree_base_branch).toBe("origin/main");
      expect("worktree_source_repo" in cfgRes.body).toBe(false);
    }

    // Owner on GET /api/nodes/:id/config sees all 3 fields for worktree node, zero extra keys for legacy.
    const cfgOwnerWt = await apiGet(`/api/nodes/${wtNodeId}/config?network_id=${netA}`, ownerAToken);
    expect(cfgOwnerWt.status).toBe(200);
    expect(cfgOwnerWt.body).toMatchObject({
      worktree_source_repo: `${ROOT}/source-repo`,
      worktree_branch: "anet/wt-meta",
      worktree_base_branch: "origin/main",
    });
    const cfgOwnerLegacy = await apiGet(`/api/nodes/${legacyNodeId}/config?network_id=${netA}`, ownerAToken);
    expect(cfgOwnerLegacy.status).toBe(200);
    expect("worktree_source_repo" in cfgOwnerLegacy.body).toBe(false);
    expect("worktree_branch" in cfgOwnerLegacy.body).toBe(false);
    expect("worktree_base_branch" in cfgOwnerLegacy.body).toBe(false);

    // Full GET /api/status projects branch/base_branch only (no host path), omitted on legacy nodes.
    const statusRes = await apiGet(`/api/status?network_id=${netA}`, ownerAToken);
    expect(statusRes.status).toBe(200);
    const stWt = statusRes.body.sessions.find((s: any) => s.node_id === wtNodeId);
    expect(stWt).toMatchObject({ worktree_branch: "anet/wt-meta", worktree_base_branch: "origin/main" });
    expect("worktree_source_repo" in stWt).toBe(false);
    const stLeg = statusRes.body.sessions.find((s: any) => s.node_id === legacyNodeId);
    expect("worktree_branch" in stLeg).toBe(false);
    expect("worktree_base_branch" in stLeg).toBe(false);
    expect("worktree_source_repo" in stLeg).toBe(false);

    // Defense-in-depth read sanitization: even if DB row was poisoned directly, read endpoints drop bad fields.
    db.run(
      "UPDATE nodes SET config_snapshot = ?1 WHERE node_id = ?2",
      [
        JSON.stringify({
          worktree_source_repo: `${ROOT}/../etc/shadow`,
          worktree_branch: "-pwn",
          worktree_base_branch: "HEAD@{1}",
        }),
        poisonedNodeId,
      ],
    );
    const readPoison = await apiGet(`/api/nodes/${poisonedNodeId}/config?network_id=${netA}`, ownerAToken);
    expect(readPoison.status).toBe(200);
    expect("worktree_source_repo" in readPoison.body).toBe(false);
    expect("worktree_branch" in readPoison.body).toBe(false);
    expect("worktree_base_branch" in readPoison.body).toBe(false);
  });
});
