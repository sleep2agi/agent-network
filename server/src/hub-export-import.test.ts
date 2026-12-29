// #7003 PR 1/4 — Hub logical export & import core API tests (auth, redaction, round-trip, idempotency, tamper & gzip bomb).
import "./require-explicit-test-db";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Database } from "bun:sqlite";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";
import { SQLiteAdapter } from "./db-adapter.js";
import { ensureNetworkRulesOnce, writeNetworkRules } from "./network-rules.js";
import { ensureRequirementEvents } from "./requirement-events.js";
import {
  ensureNetworkTagNodes,
  ensureNetworkTags,
  ensureRequirementCompletedAt,
  ensureRequirementIndexes,
  ensureRequirementProjects,
  ensureRequirementSeq,
} from "./requirements-migrate.js";
import {
  BUNDLE_FORMAT,
  BUNDLE_SCHEMA_VERSION,
  buildHubExportBundle,
  computeBundleDataSha256,
  executeHubImport,
  gunzipBounded,
  MAX_HUB_BUNDLE_BYTES,
  type HubBundleV1,
} from "./hub-export-import.js";

const PW = "HubBundlePass0rd!9";
let hub: ReturnType<typeof Bun.serve> | null = null;
let BASE = "";

let hubAdminTok = "";
let ownerATok = "";
let ownerAId = "";
let ownerAUsername = "";
let memberATok = "";
let memberAId = "";
let memberAUsername = "";
let viewerATok = "";
let ownerBTok = "";
let ownerBId = "";
let nodeATok = "";

let netA = "";
let netB = "";
let netReplace = "";

const RAW_SECRET_PLAINTEXT = "SUPER_SECRET_VAULT_VALUE_9876543210_DO_NOT_LEAK";
const RAW_CIPHERTEXT_HEX = "deadbeefcafebabe11223344556677889900aabbccddeeff";
const RAW_IV_HEX = "0102030405060708090a0b0c";
const RAW_TAG_HEX = "ffeeddccbbaa99887766554433221100";
const RAW_FINGERPRINT = "fp_unique_secret_fingerprint_998877";
const LEAKED_SK_IN_TASK = "sk-proj-secretKeyValueThatMustBeRedacted99999";

async function postExport(token: string | null, body?: unknown, extraQuery = "") {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}/api/hub/export${extraQuery}`, {
    method: "POST",
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json: any = null;
  if ((res.headers.get("content-type") || "").includes("application/json")) {
    try { json = JSON.parse(bytes.toString("utf8")); } catch {}
  }
  return { status: res.status, headers: res.headers, bytes, json };
}

async function postImport(
  token: string | null,
  payload: Uint8Array | string,
  contentType: string,
  query = "",
) {
  const headers: Record<string, string> = { "Content-Type": contentType };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}/api/hub/import${query}`, {
    method: "POST",
    headers,
    body: payload as BodyInit,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

beforeAll(async () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;

  // Ensure optional tables exist before seeding rich fixtures.
  ensureRequirementProjects(db);
  ensureNetworkTags(db);
  ensureNetworkTagNodes(db);
  ensureRequirementEvents(db);
  ensureRequirementSeq(db);
  ensureRequirementCompletedAt(db);
  ensureRequirementIndexes(db);
  ensureNetworkRulesOnce(db);

  // First registered user is Hub admin
  const adminReg = register(`bundle_admin_${suffix}`, PW, `admin_${suffix}@example.com`, "Hub Admin");
  hubAdminTok = adminReg.token!;

  // Owner A + Network A (rich source network)
  ownerAUsername = `bundle_owner_a_${suffix}`;
  const ownerAReg = register(ownerAUsername, PW, `ownera_${suffix}@secretmail.test`, "Owner A");
  ownerATok = ownerAReg.token!;
  ownerAId = ownerAReg.user!.user_id;
  netA = ownerAReg.network_id!;

  // Member A & Viewer A in Network A
  memberAUsername = `bundle_member_a_${suffix}`;
  const memberAReg = register(memberAUsername, PW, `membera_${suffix}@secretmail.test`, "Member A");
  memberATok = memberAReg.token!;
  memberAId = memberAReg.user!.user_id;
  addNetworkMember(netA, memberAId, "member");

  const viewerAReg = register(`bundle_viewer_a_${suffix}`, PW, undefined, "Viewer A");
  viewerATok = viewerAReg.token!;
  addNetworkMember(netA, viewerAReg.user!.user_id, "viewer");

  // Owner B + Network B (empty migration target)
  const ownerBReg = register(`bundle_owner_b_${suffix}`, PW, undefined, "Owner B");
  ownerBTok = ownerBReg.token!;
  ownerBId = ownerBReg.user!.user_id;
  netB = ownerBReg.network_id!;

  // Separate network for replace-mode test (owned by Owner B)
  const ownerCReg = register(`bundle_owner_c_${suffix}`, PW, undefined, "Owner C");
  netReplace = ownerCReg.network_id!;
  addNetworkMember(netReplace, ownerBId, "admin");

  // Node token on Network A
  const nodeIdA = `node_export_${suffix}`;
  const nodeTokenRes = createNetworkTokenForNode(ownerAId, netA, `node:pigeon_${suffix}`, nodeIdA);
  nodeATok = nodeTokenRes.token!;

  const nowIso = "2026-12-29T05:00:00.000Z";
  const nowMs = Date.parse(nowIso);

  // 1. Departments (parent + child)
  db.run(
    `INSERT INTO network_departments (network_id, department_id, name, parent_id, leader_user_id, sort, created_by, created_at, updated_at)
     VALUES (?1, 'dept_eng', 'Engineering', NULL, ?2, 1, ?2, ?3, ?3)`,
    [netA, ownerAId, nowIso],
  );
  db.run(
    `INSERT INTO network_departments (network_id, department_id, name, parent_id, leader_user_id, sort, created_by, created_at, updated_at)
     VALUES (?1, 'dept_sec', 'Security', 'dept_eng', ?2, 2, ?3, ?4, ?4)`,
    [netA, memberAId, ownerAId, nowIso],
  );
  db.run("UPDATE network_members SET department_id = 'dept_sec' WHERE network_id = ?1 AND user_id = ?2", [netA, memberAId]);

  // 2. Org goals + audit history
  db.run(
    `INSERT INTO network_org_goals (network_id, scope_id, goal, doc, updated_by, updated_at)
     VALUES (?1, '__root__', 'Ship ANet Zero Lock-in', '# Vision\nBidirectional Hub migration', ?2, ?3)`,
    [netA, ownerAId, nowIso],
  );
  db.run(
    `INSERT INTO network_org_goals (network_id, scope_id, goal, doc, updated_by, updated_at)
     VALUES (?1, 'dept_sec', 'Zero plaintext secret leakage', 'Vault security baseline', ?2, ?3)`,
    [netA, ownerAId, nowIso],
  );
  db.run(
    `INSERT INTO network_org_goals_audit (network_id, scope_id, action, actor_user_id, before_goal, after_goal, before_doc_len, after_doc_len, created_at)
     VALUES (?1, '__root__', 'create', ?2, NULL, 'Ship ANet Zero Lock-in', 0, 36, ?3)`,
    [netA, ownerAId, nowIso],
  );

  // 3. Projects (parent + child) + tags + tag tree
  db.run(
    `INSERT INTO requirement_projects (project_id, network_id, name, color, sort, archived, parent_id, goal, doc, doc_updated_at, created_at)
     VALUES ('prj_core', ?1, 'ANet Core', '#0071E3', 1, 0, NULL, 'Core platform', 'Core architecture doc', ?2, ?2)`,
    [netA, nowIso],
  );
  db.run(
    `INSERT INTO requirement_projects (project_id, network_id, name, color, sort, archived, parent_id, goal, doc, doc_updated_at, created_at)
     VALUES ('prj_mig', ?1, 'Migration', '#34C759', 2, 0, 'prj_core', 'Export/Import', NULL, NULL, ?2)`,
    [netA, nowIso],
  );
  db.run("INSERT INTO network_tags (network_id, name, color, updated_at) VALUES (?1, 'security', '#FF3B30', ?2)", [netA, nowIso]);
  db.run(
    "INSERT INTO network_tag_nodes (network_id, name, parent_name, created_at, updated_at, created_by_json) VALUES (?1, 'security', NULL, ?2, ?2, NULL)",
    [netA, nowIso],
  );

  // 4. Node metadata (with config_snapshot containing a secret-like field that must NOT leak)
  db.run(
    `INSERT INTO nodes (node_id, network_id, node_name, alias, runtime, model, channels, hostname, department_id, display_name, team, tags, description, config_snapshot, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, 'pigeon-node', 'pigeon4', 'codex-app-server', 'gpt-5', '["mcp"]', 'host-a', 'dept_sec', 'Pigeon 4', 'sec', '["p0"]', 'Security architect node', ?3, ?4, ?5, ?5)
     ON CONFLICT(node_id) DO UPDATE SET
       alias = excluded.alias, runtime = excluded.runtime, model = excluded.model, channels = excluded.channels,
       hostname = excluded.hostname, department_id = excluded.department_id, display_name = excluded.display_name,
       team = excluded.team, tags = excluded.tags, description = excluded.description, config_snapshot = excluded.config_snapshot`,
    [
      nodeIdA,
      netA,
      JSON.stringify({ runtime: "codex-app-server", model: "gpt-5", apiKey: RAW_SECRET_PLAINTEXT, token: nodeATok }),
      ownerAId,
      nowIso,
    ],
  );

  // 5. Requirements (parent + child + checklists + comments + events)
  const checklist = JSON.stringify([
    { id: "ck_1", text: "Verify SHA-256 checksum", done: true },
    { id: "ck_2", text: "Block gzip bombs", done: false },
  ]);
  db.run(
    `INSERT INTO requirements
       (requirement_id, network_id, title, column_name, priority, due_on, assignee, tags_json, description, checklist_json, project_id, external_ref, archived, created_by, parent_id, seq, created_at, updated_at)
     VALUES ('req_parent', ?1, 'Hub Export/Import Epic', 'doing', 'high', '2026-12-31', 'pigeon4', '["security"]', 'Main epic card', ?2, 'prj_core', 'gh#7003', 0, ?3, NULL, 10, ?4, ?4)`,
    [netA, checklist, ownerAId, nowIso],
  );
  db.run(
    `INSERT INTO requirements
       (requirement_id, network_id, title, column_name, priority, tags_json, description, project_id, archived, created_by, parent_id, seq, created_at, updated_at)
     VALUES ('req_child', ?1, 'PR 1 Core API', 'doing', 'high', '["security"]', 'Sub-task card', 'prj_mig', 0, ?2, 'req_parent', 11, ?3, ?3)`,
    [netA, ownerAId, nowIso],
  );
  db.run(
    `INSERT INTO requirement_events (network_id, requirement_id, seq, title, actor_json, kind, field, old_json, new_json, created_at)
     VALUES (?1, 'req_parent', 10, 'Hub Export/Import Epic', '{"kind":"user","id":"u1"}', 'comment', NULL, NULL, '{"text":"Looks solid!"}', ?2)`,
    [netA, nowIso],
  );
  db.run(
    `INSERT INTO requirement_events (network_id, requirement_id, seq, title, actor_json, kind, field, old_json, new_json, created_at)
     VALUES (?1, 'req_parent', 10, 'Hub Export/Import Epic', '{"kind":"user","id":"u1"}', 'changed', 'column', '"pool"', '"doing"', ?2)`,
    [netA, nowIso],
  );

  // 6. Tasks (parent + reply, including an accidentally pasted ntok_ & sk- token to prove redaction)
  db.run(
    `INSERT INTO tasks (task_id, network_id, from_node_id, from_name, to_node_id, to_name, priority, status, content, result, created_at, completed_at)
     VALUES ('tsk_1', ?1, NULL, 'hub', ?2, 'pigeon4', 'high', 'completed', ?3, ?4, ?5, ?5)`,
    [netA, nodeIdA, `Run security check with ${LEAKED_SK_IN_TASK}`, `Done (ignored ${nodeATok})`, nowIso],
  );
  db.run(
    `INSERT INTO tasks (task_id, network_id, from_node_id, from_name, to_node_id, to_name, priority, status, content, result, in_reply_to, parent_task_id, created_at)
     VALUES ('tsk_2', ?1, ?2, 'pigeon4', NULL, 'hub', 'normal', 'completed', 'Follow-up report', 'All green', 'tsk_1', 'tsk_1', ?3)`,
    [netA, nodeIdA, "2026-12-29T05:05:00.000Z"],
  );

  // 7. Scheduled task
  db.run(
    `INSERT INTO scheduled_tasks
       (schedule_id, network_id, created_by, name, target_node_id, target_alias, task_content, priority, schedule_type, schedule_json, timezone, status, created_at, updated_at)
     VALUES ('sch_daily', ?1, ?2, 'Nightly Backup Check', ?3, 'pigeon4', 'Verify bundle integrity', 'normal', 'cron', '{"expr":"0 2 * * *"}', 'UTC', 'active', ?4, ?4)`,
    [netA, ownerAId, nodeIdA, nowIso],
  );

  // 8. SkillHub skill
  const skillContent = "# Security Audit Skill\nAlways verify checksums.";
  db.run(
    `INSERT INTO skillhub_skills
       (skill_id, network_id, slug, name, description, version, content, content_hash, status, auto_sync_network, source_type, created_by_user, created_at, updated_at)
     VALUES ('skl_audit', ?1, 'sec-audit', 'Security Audit', 'Verify hub bundles', '1.0.0', ?2, ?3, 'published', 1, 'user', ?4, ?5, ?5)`,
    [netA, skillContent, createHash("sha256").update(skillContent).digest("hex"), ownerAId, nowIso],
  );

  // 9. Team rules
  writeNetworkRules(db, netA, "# Team Rules\nNever leak secrets.", 0, { user_id: ownerAId, username: ownerAUsername }, nowIso);

  // 10. Secret vault entry (with ciphertext/iv/tag/fingerprint) + declarative secret_grant
  db.run(
    `INSERT INTO network_secrets (network_id, key, ciphertext, iv, tag, version, fingerprint, delivery_mode, description, group_name, created_at, updated_at)
     VALUES (?1, 'GITHUB_PAT', ?2, ?3, ?4, 3, ?5, 'disk_0600', 'GitHub automation token', 'ci', ?6, ?6)`,
    [
      netA,
      Buffer.from(RAW_CIPHERTEXT_HEX, "hex"),
      Buffer.from(RAW_IV_HEX, "hex"),
      Buffer.from(RAW_TAG_HEX, "hex"),
      RAW_FINGERPRINT,
      nowMs,
    ],
  );
  db.run(
    `INSERT INTO secret_grants
       (grant_id, network_id, vault_key, target_type, target_id, target_env_name, delivery_mode, usage_scope, status, granted_by, created_at, updated_at)
     VALUES ('grt_gh', ?1, 'GITHUB_PAT', 'node', ?2, 'S2AGI_GITHUB_PAT', 'disk_0600', 'runtime_env', 'active', ?3, ?4, ?4)`,
    [netA, nodeIdA, ownerAId, nowMs],
  );

  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub!.port}`;
});

afterAll(() => {
  hub?.stop(true);
});

describe("#7003 authorization & isolation gates", () => {
  test("rejects anonymous (401), query token (401), member/viewer (403), node token (403), and cross-network owner (403)", async () => {
    // Anonymous
    expect((await postExport(null, { network_id: netA })).status).toBe(401);
    expect((await postImport(null, "{}", "application/json", `?network_id=${netA}`)).status).toBe(401);

    // Query token rejected (allowQueryToken: false)
    expect((await postExport(null, { network_id: netA }, `?token=${encodeURIComponent(ownerATok)}`)).status).toBe(401);
    expect((await postImport(null, "{}", "application/json", `?network_id=${netA}&token=${encodeURIComponent(ownerATok)}`)).status).toBe(401);

    // Regular member & viewer
    expect((await postExport(memberATok, { network_id: netA })).status).toBe(403);
    expect((await postExport(viewerATok, { network_id: netA })).status).toBe(403);
    expect((await postImport(memberATok, "{}", "application/json", `?network_id=${netA}`)).status).toBe(403);

    // Node token (ntok_)
    const nodeExp = await postExport(nodeATok, { network_id: netA });
    expect(nodeExp.status).toBe(403);
    expect(nodeExp.json?.error).toBe("user_token_required");
    const nodeImp = await postImport(nodeATok, "{}", "application/json", `?network_id=${netA}`);
    expect(nodeImp.status).toBe(403);
    expect(nodeImp.json?.error).toBe("user_token_required");

    // Cross-network owner (ownerB trying to touch netA)
    const crossExp = await postExport(ownerBTok, { network_id: netA });
    expect(crossExp.status).toBe(403);
    expect(crossExp.json?.error).toBe("network_admin_required");
    const crossImp = await postImport(ownerBTok, "{}", "application/json", `?network_id=${netA}`);
    expect(crossImp.status).toBe(403);
    expect(crossImp.json?.error).toBe("network_admin_required");

    // Non-hub-admin requesting scope="hub"
    const hubScopeDenied = await postExport(ownerATok, { scope: "hub" });
    expect(hubScopeDenied.status).toBe(403);
    expect(hubScopeDenied.json?.error).toBe("hub_admin_required");

    // Hub admin CAN request scope="hub"
    const hubScopeOk = await postExport(hubAdminTok, { scope: "hub", gzip: false });
    expect(hubScopeOk.status).toBe(200);
    expect(hubScopeOk.json?.scope).toBe("hub");
    expect(hubScopeOk.json?.network_id).toBeNull();
  });
});

describe("#7003 zero-secret-leakage redaction gate", () => {
  test("exported bundle contains ZERO password hashes, emails, vault ciphertexts/values, or ntok_/utok_/sk- tokens", async () => {
    const exp = await postExport(ownerATok, { network_id: netA, include_tasks: true, gzip: true });
    expect(exp.status).toBe(200);
    expect(exp.headers.get("content-type")).toBe("application/gzip");
    expect(exp.headers.get("cache-control")).toBe("private, no-store");
    expect(exp.headers.get("content-disposition")).toContain(".anet-hub.json.gz");
    expect(exp.headers.get("x-anet-bundle-format")).toBe(BUNDLE_FORMAT);

    const rawJson = gunzipSync(exp.bytes).toString("utf8");
    const bundle = JSON.parse(rawJson) as HubBundleV1;

    // Fetch actual sensitive DB values to assert 0 presence in the entire serialized bundle text.
    const ownerRow = db.get<{ password_hash: string; email: string }>(
      "SELECT password_hash, email FROM users WHERE user_id = ?1",
      ownerAId,
    )!;
    const tokRows = db.all<{ token_hash: string }>("SELECT token_hash FROM api_tokens WHERE network_id = ?1 OR user_id = ?2", netA, ownerAId);

    expect(rawJson).not.toContain(ownerRow.password_hash);
    expect(rawJson).not.toContain("scrypt:");
    expect(rawJson).not.toContain(ownerRow.email);
    expect(rawJson).not.toContain(RAW_SECRET_PLAINTEXT);
    expect(rawJson).not.toContain(RAW_CIPHERTEXT_HEX);
    expect(rawJson).not.toContain(Buffer.from(RAW_CIPHERTEXT_HEX, "hex").toString("base64"));
    expect(rawJson).not.toContain(RAW_IV_HEX);
    expect(rawJson).not.toContain(RAW_TAG_HEX);
    expect(rawJson).not.toContain(RAW_FINGERPRINT);
    expect(rawJson).not.toContain(nodeATok);
    expect(rawJson).not.toContain(ownerATok);
    expect(rawJson).not.toContain(LEAKED_SK_IN_TASK);
    for (const r of tokRows) {
      expect(rawJson).not.toContain(r.token_hash);
    }

    // Confirm token-shape redaction preserved task while scrubbing token value
    const exportedTask = bundle.data.tasks.find((t) => t.task_id === "tsk_1");
    expect(exportedTask?.content).toContain("sk-***redacted***");
    expect(exportedTask?.result).toContain("ntok_***redacted***");

    // Confirm secret inventory contains key metadata & grant ONLY
    expect(bundle.data.secret_inventory.keys).toHaveLength(1);
    expect(bundle.data.secret_inventory.keys[0].key_name).toBe("GITHUB_PAT");
    expect((bundle.data.secret_inventory.keys[0] as any).ciphertext).toBeUndefined();
    expect(bundle.data.secret_inventory.grants).toHaveLength(1);
    expect(bundle.data.secret_inventory.grants[0].key_name).toBe("GITHUB_PAT");
    expect(bundle.redacted_notices.length).toBeGreaterThanOrEqual(3);
    expect(bundle.sha256).toBe(computeBundleDataSha256(bundle.data));
  });

  test("include_tasks=false omits tasks cleanly", async () => {
    const exp = await postExport(ownerATok, { network_id: netA, include_tasks: false, gzip: false });
    expect(exp.status).toBe(200);
    expect(exp.json?.data?.tasks).toEqual([]);
    expect(exp.json?.counts?.tasks).toBe(0);
  });
});

describe("#7003 end-to-end round-trip, dry-run, merge idempotency & replace mode", () => {
  test("Hub A export -> Hub B dry_run preview -> Hub B commit -> full fidelity + merge idempotency + zero privilege escalation", async () => {
    const exp = await postExport(ownerATok, { network_id: netA, include_tasks: true, gzip: true });
    expect(exp.status).toBe(200);
    const gzBundle = exp.bytes;

    // 1. Dry-run preview on empty netB (zero writes!)
    const dry = await postImport(ownerBTok, gzBundle, "application/gzip", `?dry_run=1&network_id=${netB}`);
    expect(dry.status).toBe(200);
    expect(dry.json?.ok).toBe(true);
    expect(dry.json?.dry_run).toBe(true);
    expect(dry.json?.target_network_id).toBe(netB);
    expect(dry.json?.summary?.departments).toBe(2);
    expect(dry.json?.summary?.org_goals).toBe(2);
    expect(dry.json?.summary?.projects).toBe(2);
    expect(dry.json?.summary?.requirements).toBe(2);
    expect(dry.json?.summary?.requirement_checklists).toBe(2);
    expect(dry.json?.summary?.requirement_comments).toBe(1);
    expect(dry.json?.summary?.requirement_events).toBe(1);
    expect(dry.json?.summary?.tasks).toBe(2);
    expect(dry.json?.summary?.scheduled_tasks).toBe(1);
    expect(dry.json?.summary?.skills).toBe(1);
    expect(dry.json?.summary?.team_rules).toBe(1);
    expect(dry.json?.summary?.secret_keys_to_refill).toBe(1);
    expect(dry.json?.secret_keys_to_refill?.[0]?.key_name).toBe("GITHUB_PAT");

    // Verify dry_run made ZERO writes to netB
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM network_departments WHERE network_id = ?1", netB)?.c).toBe(0);
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM requirements WHERE network_id = ?1", netB)?.c).toBe(0);
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM tasks WHERE network_id = ?1", netB)?.c).toBe(0);

    // 2. Formal import into netB (mode=merge)
    const imp = await postImport(ownerBTok, gzBundle, "application/gzip", `?dry_run=0&mode=merge&network_id=${netB}`);
    expect(imp.status).toBe(200);
    expect(imp.json?.ok).toBe(true);
    expect(imp.json?.dry_run).toBe(false);
    expect(imp.json?.imported?.departments).toBe(2);
    expect(imp.json?.imported?.org_goals).toBe(2);
    expect(imp.json?.imported?.org_goals_history).toBe(1);
    expect(imp.json?.imported?.projects).toBe(2);
    expect(imp.json?.imported?.nodes).toBe(1);
    expect(imp.json?.imported?.requirements).toBe(2);
    expect(imp.json?.imported?.requirement_checklists).toBe(2);
    expect(imp.json?.imported?.requirement_comments).toBe(1);
    expect(imp.json?.imported?.requirement_events).toBe(1);
    expect(imp.json?.imported?.tasks).toBe(2);
    expect(imp.json?.imported?.scheduled_tasks).toBe(1);
    expect(imp.json?.imported?.skills).toBe(1);
    expect(imp.json?.imported?.team_rules).toBe(1);
    expect(imp.json?.imported?.secret_grants).toBe(1);
    expect(imp.json?.secret_keys_to_refill).toHaveLength(1);

    // Verify 100% logical restoration in netB + zero orphan foreign keys
    const deptsB = db.all<any>("SELECT department_id, name, parent_id, leader_user_id FROM network_departments WHERE network_id = ?1 ORDER BY sort", netB);
    expect(deptsB.map((d) => d.department_id)).toEqual(["dept_eng", "dept_sec"]);
    expect(deptsB[1].parent_id).toBe("dept_eng");
    expect(deptsB[1].leader_user_id).toBe(memberAId);

    const goalsB = db.all<any>("SELECT scope_id, goal FROM network_org_goals WHERE network_id = ?1 ORDER BY scope_id", netB);
    expect(goalsB).toHaveLength(2);
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM network_org_goals_audit WHERE network_id = ?1", netB)?.c).toBe(1);

    const reqsB = db.all<any>("SELECT requirement_id, title, parent_id, project_id, checklist_json FROM requirements WHERE network_id = ?1 ORDER BY seq", netB);
    expect(reqsB).toHaveLength(2);
    const parentReqB = reqsB.find((r) => r.title === "Hub Export/Import Epic")!;
    const childReqB = reqsB.find((r) => r.title === "PR 1 Core API")!;
    expect(childReqB.parent_id).toBe(parentReqB.requirement_id);
    expect(JSON.parse(parentReqB.checklist_json)).toHaveLength(2);
    // Project FK resolves within netB
    expect(db.get("SELECT 1 FROM requirement_projects WHERE network_id = ?1 AND project_id = ?2", netB, parentReqB.project_id)).toBeTruthy();

    // Events & comments linked to remapped parent requirement_id in netB
    const evsB = db.all<any>("SELECT requirement_id, kind FROM requirement_events WHERE network_id = ?1", netB);
    expect(evsB).toHaveLength(2);
    expect(evsB.every((e) => e.requirement_id === parentReqB.requirement_id)).toBe(true);

    // Tasks, schedule, skill, rules, declarative grant restored; network_secrets remains EMPTY (0 values written)
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM tasks WHERE network_id = ?1", netB)?.c).toBe(2);
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM scheduled_tasks WHERE network_id = ?1", netB)?.c).toBe(1);
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM skillhub_skills WHERE network_id = ?1", netB)?.c).toBe(1);
    expect(db.get<{ content: string }>("SELECT content FROM network_rules WHERE network_id = ?1", netB)?.content).toContain("Never leak secrets.");
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM secret_grants WHERE network_id = ?1 AND status = 'active'", netB)?.c).toBe(1);
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM network_secrets WHERE network_id = ?1", netB)?.c).toBe(0);

    // Zero privilege escalation: ownerA & memberA are NOT hub admins; netB owner is still ownerB
    expect(db.get<{ role: string }>("SELECT role FROM users WHERE user_id = ?1", ownerAId)?.role).toBe("user");
    expect(db.get<{ role: string }>("SELECT role FROM users WHERE user_id = ?1", memberAId)?.role).toBe("user");
    expect(db.get<{ owner_id: string }>("SELECT owner_id FROM networks WHERE network_id = ?1", netB)?.owner_id).toBe(ownerBId);
    expect(db.get<{ role: string }>("SELECT role FROM network_members WHERE network_id = ?1 AND user_id = ?2", netB, ownerAId)?.role).toBe("member");

    // 3. Repeat merge import (both gzip and raw application/json) -> 100% idempotent, zero duplicates!
    const rawJsonText = gunzipSync(gzBundle).toString("utf8");
    const imp2 = await postImport(ownerBTok, rawJsonText, "application/json", `?mode=merge&network_id=${netB}`);
    expect(imp2.status).toBe(200);
    expect(imp2.json?.imported?.departments).toBe(0);
    expect(imp2.json?.imported?.org_goals).toBe(0);
    expect(imp2.json?.imported?.org_goals_history).toBe(0);
    expect(imp2.json?.imported?.projects).toBe(0);
    expect(imp2.json?.imported?.nodes).toBe(0);
    expect(imp2.json?.imported?.requirements).toBe(0);
    expect(imp2.json?.imported?.requirement_comments).toBe(0);
    expect(imp2.json?.imported?.requirement_events).toBe(0);
    expect(imp2.json?.imported?.tasks).toBe(0);
    expect(imp2.json?.imported?.scheduled_tasks).toBe(0);
    expect(imp2.json?.imported?.skills).toBe(0);
    expect(imp2.json?.imported?.team_rules).toBe(0);
    expect(imp2.json?.imported?.secret_grants).toBe(0);
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM requirements WHERE network_id = ?1", netB)?.c).toBe(2);
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM requirement_events WHERE network_id = ?1", netB)?.c).toBe(2);
  });

  test("mode=replace replaces only target network while leaving source network untouched", async () => {
    // Seed a pre-existing department & rule in netReplace
    db.run(
      "INSERT INTO network_departments (network_id, department_id, name, sort, created_at, updated_at) VALUES (?1, 'dept_old', 'Old Dept', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
      [netReplace],
    );
    writeNetworkRules(db, netReplace, "Old stale rule", 0, { user_id: ownerBId, username: "owner_b" }, "2026-01-01T00:00:00Z");

    const exp = await postExport(ownerATok, { network_id: netA, include_tasks: true, gzip: false });
    expect(exp.status).toBe(200);

    const rep = await postImport(ownerBTok, exp.bytes, "application/json", `?mode=replace&network_id=${netReplace}`);
    expect(rep.status).toBe(200);
    expect(rep.json?.mode).toBe("replace");
    expect(rep.json?.imported?.departments).toBe(2);

    // Old dept gone, new depts present, netA still intact
    const deptsRep = db.all<{ department_id: string }>("SELECT department_id FROM network_departments WHERE network_id = ?1", netReplace).map((d) => d.department_id);
    expect(deptsRep).not.toContain("dept_old");
    expect(deptsRep.sort()).toEqual(["dept_eng", "dept_sec"]);
    expect(db.get<{ content: string }>("SELECT content FROM network_rules WHERE network_id = ?1", netReplace)?.content).toContain("Never leak secrets.");
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM requirements WHERE network_id = ?1", netA)?.c).toBe(2);
  });

  test("cross-Hub separate SQLite DB round-trip preserves original entity IDs 1:1", () => {
    const built = buildHubExportBundle({
      db,
      scope: "network",
      networkId: netA,
      hubVersion: "0.9.22-test",
      includeTasks: true,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    // Spin up a brand-new isolated SQLite DB simulating Hub B
    const rawB = new Database(":memory:");
    const dbB = new SQLiteAdapter(rawB);
    try {
      dbB.exec(`
        CREATE TABLE users (user_id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT DEFAULT 'user');
        CREATE TABLE networks (network_id TEXT PRIMARY KEY, network_name TEXT NOT NULL, owner_id TEXT NOT NULL, description TEXT, settings TEXT, visibility TEXT, max_members INTEGER, created_at TEXT, updated_at TEXT);
        CREATE TABLE network_members (network_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, invited_by TEXT, joined_at TEXT, agent_access TEXT DEFAULT 'all', task_access TEXT DEFAULT 'all', department_id TEXT, PRIMARY KEY (network_id, user_id));
        CREATE TABLE network_departments (network_id TEXT NOT NULL, department_id TEXT NOT NULL, name TEXT NOT NULL, parent_id TEXT, leader_user_id TEXT, sort INTEGER DEFAULT 0, created_by TEXT, created_at TEXT, updated_at TEXT, PRIMARY KEY (network_id, department_id));
        CREATE TABLE network_org_goals (network_id TEXT NOT NULL, scope_id TEXT NOT NULL, goal TEXT, doc TEXT, updated_by TEXT, updated_at TEXT, PRIMARY KEY (network_id, scope_id));
        CREATE TABLE network_org_goals_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, network_id TEXT NOT NULL, scope_id TEXT NOT NULL, action TEXT NOT NULL, actor_user_id TEXT NOT NULL, before_goal TEXT, after_goal TEXT, before_doc_len INTEGER NOT NULL, after_doc_len INTEGER NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE nodes (node_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, node_name TEXT NOT NULL, alias TEXT, runtime TEXT, model TEXT, channels TEXT, hostname TEXT, department_id TEXT, display_name TEXT, team TEXT, tags TEXT, description TEXT, avatar_url TEXT, runtimes_supported TEXT, lifecycle_state TEXT, permission_mode TEXT, inbox_allowlist TEXT, rest_allowlist TEXT, tool_allowlist TEXT, peer_allowlist TEXT, owner_user_id TEXT, created_at TEXT, updated_at TEXT);
        CREATE TABLE requirements (requirement_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, title TEXT NOT NULL, column_name TEXT NOT NULL DEFAULT 'pool', priority TEXT NOT NULL DEFAULT 'normal', due_on TEXT, start_on TEXT, assignee TEXT, client_id TEXT, issues_json TEXT, tags_json TEXT NOT NULL DEFAULT '[]', owner_json TEXT, participants_json TEXT NOT NULL DEFAULT '[]', agent_owner_json TEXT, description TEXT, checklist_json TEXT, project_id TEXT, external_ref TEXT, external_url TEXT, archived INTEGER NOT NULL DEFAULT 0, created_by TEXT, created_by_json TEXT, updated_by_json TEXT, parent_id TEXT, seq INTEGER, completed_at TEXT, completed_by_json TEXT, completed_at_approx INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE tasks (task_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, from_node_id TEXT, from_name TEXT NOT NULL, to_node_id TEXT, to_name TEXT NOT NULL, priority TEXT NOT NULL, status TEXT NOT NULL, content TEXT NOT NULL, result TEXT, in_reply_to TEXT, requires_response TEXT, scope TEXT, parent_task_id TEXT, meta_json TEXT, thread_id TEXT, turn_id TEXT, created_at TEXT, delivered_at TEXT, started_at TEXT, runtime_submitted_at TEXT, consumed_at TEXT, last_activity_at TEXT, completed_at TEXT, expires_at TEXT);
        CREATE TABLE scheduled_tasks (schedule_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, created_by TEXT, created_by_node_id TEXT, name TEXT NOT NULL, target_node_id TEXT NOT NULL, target_alias TEXT NOT NULL, task_content TEXT NOT NULL, priority TEXT NOT NULL, schedule_type TEXT NOT NULL, schedule_json TEXT NOT NULL, timezone TEXT NOT NULL, overlap_policy TEXT NOT NULL, misfire_policy TEXT NOT NULL, status TEXT NOT NULL, next_run_at TEXT, last_run_at TEXT, revision INTEGER NOT NULL DEFAULT 1, no_change_backoff INTEGER NOT NULL DEFAULT 0, requirement_wake_json TEXT, created_at TEXT, updated_at TEXT);
        CREATE TABLE skillhub_skills (skill_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, slug TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, version TEXT NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL, status TEXT NOT NULL, auto_sync_network INTEGER NOT NULL DEFAULT 0, source_type TEXT NOT NULL, source_alias TEXT, created_by_user TEXT, reviewed_by_user TEXT, review_note TEXT, created_at TEXT, updated_at TEXT, reviewed_at TEXT, UNIQUE(network_id, slug, version));
        CREATE TABLE network_secrets (network_id TEXT NOT NULL, key TEXT NOT NULL, ciphertext BLOB NOT NULL, iv BLOB NOT NULL, tag BLOB NOT NULL, version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (network_id, key));
        CREATE TABLE secret_grants (grant_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, vault_key TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, target_env_name TEXT NOT NULL, delivery_mode TEXT, usage_scope TEXT NOT NULL DEFAULT 'runtime_env', status TEXT NOT NULL, synced_version INTEGER NOT NULL DEFAULT 0, dispatched_version INTEGER NOT NULL DEFAULT 0, granted_by TEXT NOT NULL, expires_at BIGINT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);
      `);
      dbB.run("INSERT INTO users (user_id, username, password_hash, role) VALUES ('u_hub_b', 'hub_b_owner', 'scrypt:dummy', 'admin')");
      dbB.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES ('net_cloud_target', 'Cloud Target', 'u_hub_b')");
      dbB.run("INSERT INTO network_members (network_id, user_id, role) VALUES ('net_cloud_target', 'u_hub_b', 'owner')");

      const res = executeHubImport({
        db: dbB,
        bundle: built.bundle,
        targetNetworkId: "net_cloud_target",
        mode: "merge",
        dryRun: false,
        actor: { userId: "u_hub_b", username: "hub_b_owner", isHubAdmin: true, targetRole: "owner" },
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      // On a fresh target Hub, original IDs are preserved 1:1 while network_id is remapped to net_cloud_target
      expect(dbB.get<{ network_id: string }>("SELECT network_id FROM requirements WHERE requirement_id = 'req_parent'")?.network_id).toBe("net_cloud_target");
      expect(dbB.get<{ network_id: string }>("SELECT network_id FROM requirement_projects WHERE project_id = 'prj_core'")?.network_id).toBe("net_cloud_target");
      expect(dbB.get<{ network_id: string }>("SELECT network_id FROM tasks WHERE task_id = 'tsk_1'")?.network_id).toBe("net_cloud_target");
      expect(dbB.get<{ network_id: string }>("SELECT network_id FROM skillhub_skills WHERE skill_id = 'skl_audit'")?.network_id).toBe("net_cloud_target");
      expect(res.secret_keys_to_refill.map((k) => k.key_name)).toEqual(["GITHUB_PAT"]);
    } finally {
      dbB.close();
    }
  });
});

describe("#7003 malformed bundles, SHA-256 tamper & gzip bomb defense", () => {
  test("rejects malformed JSON, corrupt gzip, wrong format/version, and tampered SHA-256 with zero DB writes", async () => {
    const beforeReqs = db.get<{ c: number }>("SELECT COUNT(*) AS c FROM requirements WHERE network_id = ?1", netB)?.c ?? 0;

    // Malformed JSON
    const badJson = await postImport(ownerBTok, "{not valid json", "application/json", `?network_id=${netB}`);
    expect(badJson.status).toBe(400);
    expect(badJson.json?.error).toBe("invalid_bundle_json");

    // Corrupt gzip
    const badGzip = await postImport(ownerBTok, randomBytes(128), "application/gzip", `?network_id=${netB}`);
    expect(badGzip.status).toBe(400);
    expect(badGzip.json?.error).toBe("invalid_gzip");

    // Unsupported format & schema_version
    const badFmt = await postImport(
      ownerBTok,
      JSON.stringify({ format: "wrong.v1", schema_version: 1, scope: "network", sha256: "0".repeat(64), data: {} }),
      "application/json",
      `?network_id=${netB}`,
    );
    expect(badFmt.status).toBe(400);
    expect(badFmt.json?.error).toBe("unsupported_bundle_format");

    const badVer = await postImport(
      ownerBTok,
      JSON.stringify({ format: BUNDLE_FORMAT, schema_version: BUNDLE_SCHEMA_VERSION + 1, scope: "network", sha256: "0".repeat(64), data: {} }),
      "application/json",
      `?network_id=${netB}`,
    );
    expect(badVer.status).toBe(400);
    expect(badVer.json?.error).toBe("unsupported_schema_version");

    // SHA-256 tamper: export real bundle, mutate one field without updating sha256
    const exp = await postExport(ownerATok, { network_id: netA, include_tasks: false, gzip: false });
    const tampered = JSON.parse(exp.bytes.toString("utf8")) as HubBundleV1;
    tampered.data.requirements[0].title = "TAMPERED TITLE";
    const tamperRes = await postImport(ownerBTok, JSON.stringify(tampered), "application/json", `?network_id=${netB}`);
    expect(tamperRes.status).toBe(400);
    expect(tamperRes.json?.error).toBe("checksum_mismatch");

    // Zero DB pollution
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM requirements WHERE network_id = ?1", netB)?.c ?? 0).toBe(beforeReqs);
  });

  test("blocks gzip bomb exceeding 50 MiB uncompressed limit with 413 bundle_too_large", async () => {
    // 51 MiB of zeros compresses to ~52 KiB — tests the real 50 MiB ceiling fast & cleanly!
    const fiftyOneMiB = Buffer.alloc(MAX_HUB_BUNDLE_BYTES + 1024 * 1024, 0x20);
    const bombGz = gzipSync(fiftyOneMiB, { level: 9 });
    expect(bombGz.byteLength).toBeLessThan(256 * 1024);

    // Direct helper check
    const bounded = await gunzipBounded(bombGz, MAX_HUB_BUNDLE_BYTES);
    expect(bounded.ok).toBe(false);
    if (!bounded.ok) {
      expect(bounded.status).toBe(413);
      expect(bounded.error).toBe("bundle_too_large");
    }

    // Full HTTP endpoint check
    const httpRes = await postImport(ownerBTok, bombGz, "application/gzip", `?network_id=${netB}`);
    expect(httpRes.status).toBe(413);
    expect(httpRes.json?.error).toBe("bundle_too_large");
  });

  test("atomic transaction rollback leaves DB 100% clean if an insert fails mid-import", () => {
    const rawC = new Database(":memory:");
    const dbC = new SQLiteAdapter(rawC);
    try {
      dbC.exec(`
        CREATE TABLE users (user_id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT DEFAULT 'user');
        CREATE TABLE networks (network_id TEXT PRIMARY KEY, network_name TEXT NOT NULL, owner_id TEXT NOT NULL);
        CREATE TABLE network_members (network_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, department_id TEXT, PRIMARY KEY (network_id, user_id));
        CREATE TABLE network_departments (network_id TEXT NOT NULL, department_id TEXT NOT NULL, name TEXT NOT NULL, parent_id TEXT, leader_user_id TEXT, sort INTEGER DEFAULT 0, created_by TEXT, created_at TEXT, updated_at TEXT, PRIMARY KEY (network_id, department_id));
        CREATE TABLE requirements (requirement_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, title TEXT NOT NULL, column_name TEXT NOT NULL, priority TEXT NOT NULL, due_on TEXT, start_on TEXT, assignee TEXT, client_id TEXT, issues_json TEXT, tags_json TEXT NOT NULL DEFAULT '[]', owner_json TEXT, participants_json TEXT NOT NULL DEFAULT '[]', agent_owner_json TEXT, description TEXT, checklist_json TEXT, project_id TEXT, external_ref TEXT, external_url TEXT, archived INTEGER NOT NULL DEFAULT 0, created_by TEXT, created_by_json TEXT, updated_by_json TEXT, parent_id TEXT, seq INTEGER, completed_at TEXT, completed_by_json TEXT, completed_at_approx INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TRIGGER fail_on_req_insert BEFORE INSERT ON requirements BEGIN SELECT RAISE(ABORT, 'simulated_mid_txn_failure'); END;
      `);
      dbC.run("INSERT INTO users (user_id, username, password_hash, role) VALUES ('u1', 'owner1', 'scrypt:x', 'admin')");
      dbC.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES ('net_txn', 'TxnNet', 'u1')");
      dbC.run("INSERT INTO network_members (network_id, user_id, role) VALUES ('net_txn', 'u1', 'owner')");

      const data: any = {
        networks: [{ network_id: "net_src", network_name: "Src", description: null, settings: null, visibility: "private", max_members: 50, owner_username: "owner1", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }],
        departments: [{ network_id: "net_src", department_id: "dept_should_rollback", name: "RollbackMe", parent_id: null, leader_username: null, sort: 0, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }],
        org_goals: [],
        org_goals_history: [],
        projects: [],
        network_tags: [],
        network_tag_nodes: [],
        members: [],
        nodes: [],
        requirements: [{ requirement_id: "req_boom", network_id: "net_src", title: "Boom", column_name: "pool", priority: "normal", due_on: null, start_on: null, assignee: null, client_id: null, issues_json: null, tags_json: "[]", owner_json: null, participants_json: "[]", agent_owner_json: null, description: null, checklist_json: null, project_id: null, external_ref: null, external_url: null, archived: 0, created_by: null, created_by_json: null, updated_by_json: null, parent_id: null, seq: 1, completed_at: null, completed_by_json: null, completed_at_approx: 0, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }],
        requirement_checklists: [],
        requirement_comments: [],
        requirement_events: [],
        tasks: [],
        scheduled_tasks: [],
        skills: [],
        team_rules: [],
        secret_inventory: { keys: [], grants: [] },
      };
      const bundle: HubBundleV1 = {
        format: BUNDLE_FORMAT,
        schema_version: BUNDLE_SCHEMA_VERSION,
        exported_at: "2026-12-29T00:00:00.000Z",
        hub_version: "0.9.22",
        scope: "network",
        network_id: "net_src",
        sha256: computeBundleDataSha256(data),
        counts: {},
        redacted_notices: [],
        data,
      };

      expect(() =>
        executeHubImport({
          db: dbC,
          bundle,
          targetNetworkId: "net_txn",
          mode: "merge",
          dryRun: false,
          actor: { userId: "u1", username: "owner1", isHubAdmin: true, targetRole: "owner" },
        }),
      ).toThrow("simulated_mid_txn_failure");

      // Department inserted earlier in the SAME transaction MUST be completely rolled back!
      expect(dbC.get<{ c: number }>("SELECT COUNT(*) AS c FROM network_departments WHERE network_id = 'net_txn'")?.c).toBe(0);
    } finally {
      dbC.close();
    }
  });
});
