// #7003 PR 1/4 — Open-source Hub logical export & import core API (`anet-hub-bundle.v1`).
// Enables zero-lock-in bidirectional migration & disaster recovery between self-hosted open-source
// Hubs and managed cloud Hubs (platform.anet.sh), with strict fail-closed auth, zero secret/token
// leakage, streaming gunzip bomb protection, SHA-256 integrity verification, dry-run preview,
// and single-transaction atomic import with deterministic cross-network ID remapping.

import { createHash, timingSafeEqual } from "node:crypto";
import { createGunzip, gzipSync } from "node:zlib";
import type { DbAdapter } from "./db-adapter.js";
import { getUserNetworkRole } from "./auth.js";
import { redactTokens } from "./redact-tokens.js";
import { ensureNetworkRules } from "./network-rules.js";
import { ensureRequirementEvents } from "./requirement-events.js";
import {
  ensureNetworkTagNodes,
  ensureNetworkTags,
  ensureRequirementCompletedAt,
  ensureRequirementIndexes,
  ensureRequirementProjects,
  ensureRequirementSeq,
} from "./requirements-migrate.js";

export const BUNDLE_FORMAT = "anet-hub-bundle.v1" as const;
export const BUNDLE_SCHEMA_VERSION = 1 as const;
export const MAX_HUB_BUNDLE_BYTES = 50 * 1024 * 1024; // 50 MiB uncompressed & compressed ceiling
export const DEFAULT_MAX_TASKS_EXPORT = 10_000;
export const MAX_TASKS_EXPORT_CAP = 50_000;

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;
const EXPORT_OPTION_BODY_MAX_BYTES = 16 * 1024;
const VALID_MEMBER_ROLES = new Set(["admin", "member", "viewer"]);
const VALID_REQ_COLUMNS = new Set(["pool", "doing", "done", "abandoned"]);
const VALID_REQ_PRIORITIES = new Set(["high", "normal", "low", "lowest"]);
const VALID_SKILL_STATUS = new Set(["pending", "published", "rejected", "archived"]);
const VALID_SKILL_SOURCE = new Set(["node", "user"]);
const VALID_ORG_GOAL_ACTIONS = new Set(["create", "update", "clear"]);
const VALID_GRANT_TARGETS = new Set(["node", "daemon"]);

export const BUNDLE_REDACTED_NOTICES: readonly string[] = [
  "users.password_hash, email, TOTP/MFA secrets, OAuth credentials, and login session tokens are NEVER exported.",
  "api_tokens (including node ntok_ tokens and token hashes) and network_invites are NEVER exported; re-issue or reconnect node tokens on the target Hub.",
  "network_secrets ciphertext/iv/tag/plaintext values and .vault-master-key are NEVER exported; only key names, metadata, and declarative secret_grants are exported for post-import refill.",
  "Free-text fields (tasks, requirements, comments, skills, rules, goals) are passed through token-shape redaction before export.",
];

export interface HubBundleNetwork {
  network_id: string;
  network_name: string;
  description: string | null;
  settings: string | null;
  visibility: string | null;
  max_members: number | null;
  owner_username: string | null;
  created_at: string;
  updated_at: string;
}

export interface HubBundleDepartment {
  network_id: string;
  department_id: string;
  name: string;
  parent_id: string | null;
  leader_username: string | null;
  sort: number;
  created_at: string;
  updated_at: string;
}

export interface HubBundleOrgGoal {
  network_id: string;
  scope_id: string;
  goal: string | null;
  doc: string | null;
  updated_by_username: string | null;
  updated_at: string;
}

export interface HubBundleOrgGoalHistory {
  network_id: string;
  scope_id: string;
  action: string;
  actor_username: string | null;
  before_goal: string | null;
  after_goal: string | null;
  before_doc_len: number;
  after_doc_len: number;
  created_at: string;
}

export interface HubBundleProject {
  project_id: string;
  network_id: string;
  name: string;
  color: string;
  sort: number;
  archived: number;
  parent_id: string | null;
  goal: string | null;
  doc: string | null;
  doc_updated_at: string | null;
  created_at: string;
}

export interface HubBundleTag {
  network_id: string;
  name: string;
  color: string;
  updated_at: string;
}

export interface HubBundleTagNode {
  network_id: string;
  name: string;
  parent_name: string | null;
  created_at: string;
  updated_at: string;
  created_by_json: string | null;
}

export interface HubBundleMember {
  network_id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  role: string;
  department_id: string | null;
  agent_access: string;
  task_access: string;
  joined_at: string;
}

export interface HubBundleNode {
  node_id: string;
  network_id: string;
  node_name: string;
  alias: string | null;
  runtime: string | null;
  model: string | null;
  channels: string | null;
  hostname: string | null;
  department_id: string | null;
  display_name: string | null;
  team: string | null;
  tags: string | null;
  description: string | null;
  avatar_url: string | null;
  runtimes_supported: string | null;
  lifecycle_state: string | null;
  permission_mode: string | null;
  inbox_allowlist: string | null;
  rest_allowlist: string | null;
  tool_allowlist: string | null;
  peer_allowlist: string | null;
  config_summary: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

export interface HubBundleRequirement {
  requirement_id: string;
  network_id: string;
  title: string;
  column_name: string;
  priority: string;
  due_on: string | null;
  start_on: string | null;
  assignee: string | null;
  client_id: string | null;
  issues_json: string | null;
  tags_json: string;
  owner_json: string | null;
  participants_json: string;
  agent_owner_json: string | null;
  description: string | null;
  checklist_json: string | null;
  project_id: string | null;
  external_ref: string | null;
  external_url: string | null;
  archived: number;
  created_by: string | null;
  created_by_json: string | null;
  updated_by_json: string | null;
  parent_id: string | null;
  seq: number | null;
  completed_at: string | null;
  completed_by_json: string | null;
  completed_at_approx: number;
  created_at: string;
  updated_at: string;
}

export interface HubBundleChecklistItem {
  network_id: string;
  requirement_id: string;
  id: string;
  text: string;
  done: boolean;
}

export interface HubBundleRequirementEvent {
  network_id: string;
  requirement_id: string;
  seq: number | null;
  title: string | null;
  actor_json: string | null;
  kind: string;
  field: string | null;
  old_json: string | null;
  new_json: string | null;
  created_at: string;
}

export interface HubBundleTask {
  task_id: string;
  network_id: string;
  from_node_id: string | null;
  from_name: string;
  to_node_id: string | null;
  to_name: string;
  priority: string;
  status: string;
  content: string;
  result: string | null;
  in_reply_to: string | null;
  requires_response: string | null;
  scope: string | null;
  parent_task_id: string | null;
  meta_json: string | null;
  thread_id: string | null;
  turn_id: string | null;
  created_at: string;
  delivered_at: string | null;
  started_at: string | null;
  runtime_submitted_at: string | null;
  consumed_at: string | null;
  last_activity_at: string | null;
  completed_at: string | null;
  expires_at: string | null;
}

export interface HubBundleScheduledTask {
  schedule_id: string;
  network_id: string;
  created_by: string | null;
  created_by_node_id: string | null;
  name: string;
  target_node_id: string;
  target_alias: string;
  task_content: string;
  priority: string;
  schedule_type: string;
  schedule_json: string;
  timezone: string;
  overlap_policy: string;
  misfire_policy: string;
  status: string;
  next_run_at: string | null;
  last_run_at: string | null;
  revision: number;
  no_change_backoff: number;
  requirement_wake_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface HubBundleSkill {
  skill_id: string;
  network_id: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  content: string;
  content_hash: string;
  status: string;
  auto_sync_network: number;
  source_type: string;
  source_alias: string | null;
  created_by_user: string | null;
  reviewed_by_user: string | null;
  review_note: string | null;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

export interface HubBundleTeamRule {
  network_id: string;
  content: string;
  revision: number;
  updated_at: string;
  updated_by_json: string | null;
}

export interface HubBundleSecretKeyMeta {
  network_id: string;
  key_name: string;
  delivery_mode: string;
  description: string | null;
  group_name: string | null;
  version: number;
  created_at: number;
  updated_at: number;
}

export interface HubBundleSecretGrantMeta {
  grant_id: string;
  network_id: string;
  key_name: string;
  target_type: "node" | "daemon";
  target_id: string;
  target_env_name: string;
  delivery_mode: string | null;
  usage_scope: string;
  status: string;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface HubBundleData {
  networks: HubBundleNetwork[];
  departments: HubBundleDepartment[];
  org_goals: HubBundleOrgGoal[];
  org_goals_history: HubBundleOrgGoalHistory[];
  projects: HubBundleProject[];
  network_tags: HubBundleTag[];
  network_tag_nodes: HubBundleTagNode[];
  members: HubBundleMember[];
  nodes: HubBundleNode[];
  requirements: HubBundleRequirement[];
  requirement_checklists: HubBundleChecklistItem[];
  requirement_comments: HubBundleRequirementEvent[];
  requirement_events: HubBundleRequirementEvent[];
  tasks: HubBundleTask[];
  scheduled_tasks: HubBundleScheduledTask[];
  skills: HubBundleSkill[];
  team_rules: HubBundleTeamRule[];
  secret_inventory: {
    keys: HubBundleSecretKeyMeta[];
    grants: HubBundleSecretGrantMeta[];
  };
}

export interface HubBundleV1 {
  format: typeof BUNDLE_FORMAT;
  schema_version: typeof BUNDLE_SCHEMA_VERSION;
  exported_at: string;
  hub_version: string;
  scope: "network" | "hub";
  network_id: string | null;
  sha256: string;
  counts: Record<string, number>;
  redacted_notices: string[];
  data: HubBundleData;
}

export interface SecretKeyToRefill {
  key_name: string;
  delivery_mode: string;
  description: string | null;
  group_name: string | null;
  grant_targets: string[];
}

export interface ImportConflict {
  entity: string;
  id: string;
  reason: string;
}

export type ImportMode = "merge" | "replace";

export interface HubImportResult {
  ok: true;
  dry_run: boolean;
  mode: ImportMode;
  target_network_id: string;
  source_scope: "network" | "hub";
  source_network_id: string | null;
  bundle_format: typeof BUNDLE_FORMAT;
  bundle_sha256: string;
  summary: Record<string, number>;
  imported?: Record<string, number>;
  skipped?: Record<string, number>;
  plan?: {
    to_import: Record<string, number>;
    to_skip: Record<string, number>;
  };
  secret_keys_to_refill: SecretKeyToRefill[];
  conflicts: ImportConflict[];
  warnings: string[];
}

export interface ResolvedHubToken {
  user: { user_id: string; username: string; role: string };
  networkId: string | null;
  isNodeChild?: boolean;
}

export interface HubExportImportDeps {
  req: Request;
  url: URL;
  rawToken: string;
  hubVersion: string;
  db: DbAdapter;
  resolveToken: (token: string) => ResolvedHubToken | null;
  isHubAdminCredential: (resolved: ResolvedHubToken | null | undefined) => boolean;
  logAudit?: (
    userId: string | null,
    username: string | null,
    action: string,
    targetType?: string,
    targetId?: string,
    detail?: string,
    ip?: string,
    networkId?: string,
  ) => void;
  clientIP?: string;
  maxBundleBytes?: number;
}

// ── Utilities ────────────────────────────────────────────────────────────────

function jsonResp(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(body, {
    status,
    headers: { ...NO_STORE_HEADERS, ...(extraHeaders ?? {}) },
  });
}

function tableExists(database: DbAdapter, name: string): boolean {
  return database.dialect === "postgres"
    ? !!database.get("SELECT 1 AS x FROM information_schema.tables WHERE table_name = ?1", name)
    : !!database.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?1", name);
}

function tableColumns(database: DbAdapter, name: string): Set<string> {
  if (!tableExists(database, name)) return new Set();
  if (database.dialect === "postgres") {
    const rows = database.all<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = ?1",
      name,
    );
    return new Set(rows.map((r) => r.column_name));
  }
  const rows = database.all<{ name: string }>(`PRAGMA table_info(${name})`);
  return new Set(rows.map((r) => r.name));
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

export function computeBundleDataSha256(data: unknown): string {
  return createHash("sha256").update(canonicalJson(data), "utf8").digest("hex");
}

function safeDigestEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  try {
    return timingSafeEqual(Buffer.from(aHex, "hex"), Buffer.from(bHex, "hex"));
  } catch {
    return false;
  }
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "network";
}

function redactOpt(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return redactTokens(value);
}

function extractNodeConfigSummary(rawSnapshot: string | null | undefined): Record<string, unknown> | null {
  if (!rawSnapshot) return null;
  try {
    const parsed = JSON.parse(rawSnapshot);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const summary: Record<string, unknown> = {};
    for (const key of ["runtime", "model", "role", "version", "channels", "capabilities"]) {
      if (parsed[key] !== undefined && parsed[key] !== null) {
        const val = parsed[key];
        summary[key] = typeof val === "string" ? redactTokens(val) : val;
      }
    }
    return Object.keys(summary).length > 0 ? summary : null;
  } catch {
    return null;
  }
}

function parseChecklistItems(
  rawJson: string | null | undefined,
  networkId: string,
  requirementId: string,
): { sanitizedJson: string | null; items: HubBundleChecklistItem[] } {
  if (!rawJson) return { sanitizedJson: null, items: [] };
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return { sanitizedJson: null, items: [] };
    const clean: Array<{ id: string; text: string; done: boolean }> = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const id = typeof (entry as any).id === "string" ? (entry as any).id : "";
      const text = typeof (entry as any).text === "string" ? redactTokens((entry as any).text) : "";
      if (!id || !text) continue;
      clean.push({ id, text, done: Boolean((entry as any).done) });
    }
    return {
      sanitizedJson: JSON.stringify(clean),
      items: clean.map((c) => ({ network_id: networkId, requirement_id: requirementId, ...c })),
    };
  } catch {
    return { sanitizedJson: null, items: [] };
  }
}

function isGzipBuffer(buf: Uint8Array): boolean {
  return buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

async function readBoundedBytes(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: 413 | 400; error: string }> {
  const cl = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(cl) && cl > maxBytes) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  try {
    if (!req.body) {
      const ab = await req.arrayBuffer();
      if (ab.byteLength > maxBytes) return { ok: false, status: 413, error: "payload_too_large" };
      return { ok: true, bytes: Buffer.from(ab) };
    }
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 413, error: "payload_too_large" };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return { ok: true, bytes: Buffer.concat(chunks, total) };
  } catch (err: any) {
    if (err?.status === 413 || err?.message === "payload_too_large") {
      return { ok: false, status: 413, error: "payload_too_large" };
    }
    return { ok: false, status: 400, error: "invalid_request_body" };
  }
}

export async function gunzipBounded(
  compressed: Uint8Array,
  maxUncompressedBytes: number,
): Promise<{ ok: true; text: string; bytes: number } | { ok: false; status: 413 | 400; error: string }> {
  return new Promise((resolve) => {
    const gunzip = createGunzip();
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (res: { ok: true; text: string; bytes: number } | { ok: false; status: 413 | 400; error: string }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    gunzip.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxUncompressedBytes) {
        gunzip.destroy();
        finish({ ok: false, status: 413, error: "bundle_too_large" });
        return;
      }
      chunks.push(chunk);
    });
    gunzip.on("end", () => {
      finish({ ok: true, text: Buffer.concat(chunks, total).toString("utf8"), bytes: total });
    });
    gunzip.on("error", () => {
      finish({ ok: false, status: 400, error: "invalid_gzip" });
    });

    // Feed compressed input in bounded slices so huge expansion ratios abort promptly.
    const SLICE = 64 * 1024;
    let offset = 0;
    const pump = () => {
      while (!settled && offset < compressed.byteLength) {
        const end = Math.min(offset + SLICE, compressed.byteLength);
        const slice = compressed.subarray(offset, end);
        offset = end;
        if (!gunzip.write(slice)) {
          gunzip.once("drain", pump);
          return;
        }
      }
      if (!settled) gunzip.end();
    };
    pump();
  });
}

function deterministicRemapId(targetNetworkId: string, kind: string, originalId: string): string {
  const hash = createHash("sha256")
    .update(`${targetNetworkId}:${kind}:${originalId}`, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `imp_${kind}_${hash}`;
}

function topoSortByParent<T>(items: T[], getId: (item: T) => string, getParent: (item: T) => string | null): T[] {
  const byId = new Map<string, T>();
  for (const item of items) byId.set(getId(item), item);
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const out: T[] = [];
  const visit = (item: T) => {
    const id = getId(item);
    if (visited.has(id) || visiting.has(id)) return;
    visiting.add(id);
    const parentId = getParent(item);
    if (parentId && byId.has(parentId)) visit(byId.get(parentId)!);
    visiting.delete(id);
    visited.add(id);
    out.push(item);
  };
  for (const item of items) visit(item);
  return out;
}

// ── Export ───────────────────────────────────────────────────────────────────

export interface BuildBundleOptions {
  db: DbAdapter;
  scope: "network" | "hub";
  networkId: string | null;
  hubVersion: string;
  includeTasks: boolean;
  maxTasks?: number;
  maxUncompressedBytes?: number;
}

export function buildHubExportBundle(
  opts: BuildBundleOptions,
): { ok: true; bundle: HubBundleV1; json: string } | { ok: false; status: number; error: string } {
  const { db, scope, networkId, hubVersion, includeTasks } = opts;
  const maxTasks = Math.max(0, Math.min(MAX_TASKS_EXPORT_CAP, Math.trunc(opts.maxTasks ?? DEFAULT_MAX_TASKS_EXPORT)));
  const maxBytes = opts.maxUncompressedBytes ?? MAX_HUB_BUNDLE_BYTES;

  const netRows = scope === "hub"
    ? db.all<any>(
        `SELECT n.network_id, n.network_name, n.description, n.settings, n.visibility, n.max_members,
                n.created_at, n.updated_at, u.username AS owner_username
           FROM networks n
           LEFT JOIN users u ON u.user_id = n.owner_id
          ORDER BY n.created_at ASC, n.network_id ASC`,
      )
    : db.all<any>(
        `SELECT n.network_id, n.network_name, n.description, n.settings, n.visibility, n.max_members,
                n.created_at, n.updated_at, u.username AS owner_username
           FROM networks n
           LEFT JOIN users u ON u.user_id = n.owner_id
          WHERE n.network_id = ?1`,
        networkId,
      );

  if (scope === "network" && netRows.length === 0) {
    return { ok: false, status: 404, error: "network_not_found" };
  }

  const networkIds = netRows.map((r) => String(r.network_id));
  const networks: HubBundleNetwork[] = netRows.map((r) => ({
    network_id: String(r.network_id),
    network_name: String(r.network_name),
    description: redactOpt(r.description),
    settings: redactOpt(r.settings),
    visibility: r.visibility ?? null,
    max_members: r.max_members == null ? null : Number(r.max_members),
    owner_username: r.owner_username ?? null,
    created_at: String(r.created_at ?? ""),
    updated_at: String(r.updated_at ?? ""),
  }));

  const departments: HubBundleDepartment[] = [];
  const orgGoals: HubBundleOrgGoal[] = [];
  const orgGoalsHistory: HubBundleOrgGoalHistory[] = [];
  const projects: HubBundleProject[] = [];
  const networkTags: HubBundleTag[] = [];
  const networkTagNodes: HubBundleTagNode[] = [];
  const members: HubBundleMember[] = [];
  const nodes: HubBundleNode[] = [];
  const requirements: HubBundleRequirement[] = [];
  const requirementChecklists: HubBundleChecklistItem[] = [];
  const requirementComments: HubBundleRequirementEvent[] = [];
  const requirementEvents: HubBundleRequirementEvent[] = [];
  const tasks: HubBundleTask[] = [];
  const scheduledTasks: HubBundleScheduledTask[] = [];
  const skills: HubBundleSkill[] = [];
  const teamRules: HubBundleTeamRule[] = [];
  const secretKeys: HubBundleSecretKeyMeta[] = [];
  const secretGrants: HubBundleSecretGrantMeta[] = [];

  const hasDepartments = tableExists(db, "network_departments");
  const hasOrgGoals = tableExists(db, "network_org_goals");
  const hasOrgGoalsAudit = tableExists(db, "network_org_goals_audit");
  const hasProjects = tableExists(db, "requirement_projects");
  const hasTags = tableExists(db, "network_tags");
  const hasTagNodes = tableExists(db, "network_tag_nodes");
  const hasReqEvents = tableExists(db, "requirement_events");
  const hasRules = tableExists(db, "network_rules");
  const hasSecrets = tableExists(db, "network_secrets");
  const hasSecretGrants = tableExists(db, "secret_grants");
  const hasSkills = tableExists(db, "skillhub_skills");
  const hasSchedules = tableExists(db, "scheduled_tasks");

  const nmCols = tableColumns(db, "network_members");
  const nodeCols = tableColumns(db, "nodes");
  const reqCols = tableColumns(db, "requirements");
  const projCols = hasProjects ? tableColumns(db, "requirement_projects") : new Set<string>();

  for (const nid of networkIds) {
    if (hasDepartments) {
      const rows = db.all<any>(
        `SELECT d.network_id, d.department_id, d.name, d.parent_id, u.username AS leader_username,
                d.sort, d.created_at, d.updated_at
           FROM network_departments d
           LEFT JOIN users u ON u.user_id = d.leader_user_id
          WHERE d.network_id = ?1
          ORDER BY d.sort ASC, d.created_at ASC, d.department_id ASC`,
        nid,
      );
      for (const r of rows) {
        departments.push({
          network_id: nid,
          department_id: String(r.department_id),
          name: String(r.name),
          parent_id: r.parent_id ?? null,
          leader_username: r.leader_username ?? null,
          sort: Number(r.sort ?? 0),
          created_at: String(r.created_at ?? ""),
          updated_at: String(r.updated_at ?? ""),
        });
      }
    }

    if (hasOrgGoals) {
      const rows = db.all<any>(
        `SELECT g.scope_id, g.goal, g.doc, u.username AS updated_by_username, g.updated_at
           FROM network_org_goals g
           LEFT JOIN users u ON u.user_id = g.updated_by
          WHERE g.network_id = ?1
          ORDER BY g.scope_id ASC`,
        nid,
      );
      for (const r of rows) {
        orgGoals.push({
          network_id: nid,
          scope_id: String(r.scope_id),
          goal: redactOpt(r.goal),
          doc: redactOpt(r.doc),
          updated_by_username: r.updated_by_username ?? null,
          updated_at: String(r.updated_at ?? ""),
        });
      }
    }

    if (hasOrgGoalsAudit) {
      const rows = db.all<any>(
        `SELECT a.scope_id, a.action, u.username AS actor_username, a.before_goal, a.after_goal,
                a.before_doc_len, a.after_doc_len, a.created_at
           FROM network_org_goals_audit a
           LEFT JOIN users u ON u.user_id = a.actor_user_id
          WHERE a.network_id = ?1
          ORDER BY a.created_at ASC, a.id ASC`,
        nid,
      );
      for (const r of rows) {
        orgGoalsHistory.push({
          network_id: nid,
          scope_id: String(r.scope_id),
          action: String(r.action),
          actor_username: r.actor_username ?? null,
          before_goal: redactOpt(r.before_goal),
          after_goal: redactOpt(r.after_goal),
          before_doc_len: Number(r.before_doc_len ?? 0),
          after_doc_len: Number(r.after_doc_len ?? 0),
          created_at: String(r.created_at ?? ""),
        });
      }
    }

    if (hasProjects) {
      const selParent = projCols.has("parent_id") ? "parent_id" : "NULL AS parent_id";
      const selGoal = projCols.has("goal") ? "goal" : "NULL AS goal";
      const selDoc = projCols.has("doc") ? "doc" : "NULL AS doc";
      const selDocAt = projCols.has("doc_updated_at") ? "doc_updated_at" : "NULL AS doc_updated_at";
      const rows = db.all<any>(
        `SELECT project_id, name, color, sort, archived, ${selParent}, ${selGoal}, ${selDoc}, ${selDocAt}, created_at
           FROM requirement_projects
          WHERE network_id = ?1
          ORDER BY sort ASC, created_at ASC, project_id ASC`,
        nid,
      );
      for (const r of rows) {
        projects.push({
          project_id: String(r.project_id),
          network_id: nid,
          name: String(r.name),
          color: String(r.color ?? "#0071E3"),
          sort: Number(r.sort ?? 0),
          archived: Number(r.archived ?? 0),
          parent_id: r.parent_id ?? null,
          goal: redactOpt(r.goal),
          doc: redactOpt(r.doc),
          doc_updated_at: r.doc_updated_at ?? null,
          created_at: String(r.created_at ?? ""),
        });
      }
    }

    if (hasTags) {
      const rows = db.all<any>(
        "SELECT name, color, updated_at FROM network_tags WHERE network_id = ?1 ORDER BY name ASC",
        nid,
      );
      for (const r of rows) {
        networkTags.push({
          network_id: nid,
          name: String(r.name),
          color: String(r.color),
          updated_at: String(r.updated_at ?? ""),
        });
      }
    }

    if (hasTagNodes) {
      const rows = db.all<any>(
        "SELECT name, parent_name, created_at, updated_at, created_by_json FROM network_tag_nodes WHERE network_id = ?1 ORDER BY name ASC",
        nid,
      );
      for (const r of rows) {
        networkTagNodes.push({
          network_id: nid,
          name: String(r.name),
          parent_name: r.parent_name ?? null,
          created_at: String(r.created_at ?? ""),
          updated_at: String(r.updated_at ?? ""),
          created_by_json: r.created_by_json ?? null,
        });
      }
    }

    // Members — NEVER select password_hash, email, totp, OAuth, or tokens.
    {
      const selDept = nmCols.has("department_id") ? "nm.department_id" : "NULL AS department_id";
      const selAgentAccess = nmCols.has("agent_access") ? "nm.agent_access" : "'all' AS agent_access";
      const selTaskAccess = nmCols.has("task_access") ? "nm.task_access" : "'all' AS task_access";
      const rows = db.all<any>(
        `SELECT u.username, u.display_name, u.avatar_url, nm.role, ${selDept}, ${selAgentAccess}, ${selTaskAccess}, nm.joined_at
           FROM network_members nm
           JOIN users u ON u.user_id = nm.user_id
          WHERE nm.network_id = ?1
          ORDER BY nm.joined_at ASC, u.username ASC`,
        nid,
      );
      for (const r of rows) {
        members.push({
          network_id: nid,
          username: String(r.username),
          display_name: r.display_name ?? null,
          avatar_url: r.avatar_url ?? null,
          role: String(r.role ?? "member"),
          department_id: r.department_id ?? null,
          agent_access: String(r.agent_access ?? "granted"),
          task_access: String(r.task_access ?? "scoped"),
          joined_at: String(r.joined_at ?? ""),
        });
      }
    }

    // Nodes — metadata & safe config summary ONLY (ZERO api_tokens / ntok_).
    {
      const optCol = (c: string) => (nodeCols.has(c) ? c : `NULL AS ${c}`);
      const rows = db.all<any>(
        `SELECT node_id, node_name, alias, runtime, model, channels, hostname,
                ${optCol("department_id")}, ${optCol("display_name")}, ${optCol("team")}, ${optCol("tags")},
                ${optCol("description")}, ${optCol("avatar_url")}, ${optCol("runtimes_supported")},
                ${optCol("lifecycle_state")}, ${optCol("permission_mode")},
                ${optCol("inbox_allowlist")}, ${optCol("rest_allowlist")}, ${optCol("tool_allowlist")},
                ${optCol("peer_allowlist")}, ${optCol("config_snapshot")}, created_at, updated_at
           FROM nodes
          WHERE network_id = ?1
          ORDER BY created_at ASC, node_id ASC`,
        nid,
      );
      for (const r of rows) {
        nodes.push({
          node_id: String(r.node_id),
          network_id: nid,
          node_name: String(r.node_name),
          alias: r.alias ?? null,
          runtime: r.runtime ?? null,
          model: r.model ?? null,
          channels: r.channels ?? null,
          hostname: r.hostname ?? null,
          department_id: r.department_id ?? null,
          display_name: r.display_name ?? null,
          team: r.team ?? null,
          tags: r.tags ?? null,
          description: redactOpt(r.description),
          avatar_url: r.avatar_url ?? null,
          runtimes_supported: r.runtimes_supported ?? null,
          lifecycle_state: r.lifecycle_state ?? "active",
          permission_mode: r.permission_mode ?? "normal",
          inbox_allowlist: r.inbox_allowlist ?? null,
          rest_allowlist: r.rest_allowlist ?? null,
          tool_allowlist: r.tool_allowlist ?? null,
          peer_allowlist: r.peer_allowlist ?? null,
          config_summary: extractNodeConfigSummary(r.config_snapshot),
          created_at: String(r.created_at ?? ""),
          updated_at: String(r.updated_at ?? ""),
        });
      }
    }

    // Requirements + extracted checklist items
    {
      const optReq = (c: string, fallback = "NULL") => (reqCols.has(c) ? c : `${fallback} AS ${c}`);
      const rows = db.all<any>(
        `SELECT requirement_id, title, column_name, priority, due_on, ${optReq("start_on")}, assignee,
                ${optReq("client_id")}, ${optReq("issues_json")}, ${optReq("tags_json", "'[]'")},
                ${optReq("owner_json")}, ${optReq("participants_json", "'[]'")}, ${optReq("agent_owner_json")},
                ${optReq("description")}, ${optReq("checklist_json")}, ${optReq("project_id")},
                ${optReq("external_ref")}, ${optReq("external_url")}, ${optReq("archived", "0")},
                created_by, ${optReq("created_by_json")}, ${optReq("updated_by_json")}, ${optReq("parent_id")},
                ${optReq("seq")}, ${optReq("completed_at")}, ${optReq("completed_by_json")},
                ${optReq("completed_at_approx", "0")}, created_at, updated_at
           FROM requirements
          WHERE network_id = ?1
          ORDER BY created_at ASC, requirement_id ASC`,
        nid,
      );
      for (const r of rows) {
        const reqId = String(r.requirement_id);
        const { sanitizedJson, items } = parseChecklistItems(r.checklist_json, nid, reqId);
        for (const item of items) requirementChecklists.push(item);
        requirements.push({
          requirement_id: reqId,
          network_id: nid,
          title: redactTokens(String(r.title)),
          column_name: String(r.column_name ?? "pool"),
          priority: String(r.priority ?? "normal"),
          due_on: r.due_on ?? null,
          start_on: r.start_on ?? null,
          assignee: r.assignee ?? null,
          client_id: r.client_id ?? null,
          issues_json: redactOpt(r.issues_json),
          tags_json: String(r.tags_json ?? "[]"),
          owner_json: r.owner_json ?? null,
          participants_json: String(r.participants_json ?? "[]"),
          agent_owner_json: r.agent_owner_json ?? null,
          description: redactOpt(r.description),
          checklist_json: sanitizedJson,
          project_id: r.project_id ?? null,
          external_ref: r.external_ref ?? null,
          external_url: redactOpt(r.external_url),
          archived: Number(r.archived ?? 0),
          created_by: r.created_by ?? null,
          created_by_json: r.created_by_json ?? null,
          updated_by_json: r.updated_by_json ?? null,
          parent_id: r.parent_id ?? null,
          seq: r.seq == null ? null : Number(r.seq),
          completed_at: r.completed_at ?? null,
          completed_by_json: r.completed_by_json ?? null,
          completed_at_approx: Number(r.completed_at_approx ?? 0),
          created_at: String(r.created_at ?? ""),
          updated_at: String(r.updated_at ?? ""),
        });
      }
    }

    // Requirement comments & lifecycle events
    if (hasReqEvents) {
      const rows = db.all<any>(
        `SELECT requirement_id, seq, title, actor_json, kind, field, old_json, new_json, created_at
           FROM requirement_events
          WHERE network_id = ?1
          ORDER BY created_at ASC, id ASC`,
        nid,
      );
      for (const r of rows) {
        const entry: HubBundleRequirementEvent = {
          network_id: nid,
          requirement_id: String(r.requirement_id),
          seq: r.seq == null ? null : Number(r.seq),
          title: redactOpt(r.title),
          actor_json: r.actor_json ?? null,
          kind: String(r.kind),
          field: r.field ?? null,
          old_json: redactOpt(r.old_json),
          new_json: redactOpt(r.new_json),
          created_at: String(r.created_at ?? ""),
        };
        if (entry.kind === "comment") requirementComments.push(entry);
        else requirementEvents.push(entry);
      }
    }

    // Tasks (optional, bounded)
    if (includeTasks && maxTasks > 0) {
      const remaining = Math.max(0, maxTasks - tasks.length);
      if (remaining > 0) {
        const rows = db.all<any>(
          `SELECT task_id, from_node_id, from_name, to_node_id, to_name, priority, status, content, result,
                  in_reply_to, requires_response, scope, parent_task_id, meta_json, thread_id, turn_id,
                  created_at, delivered_at, started_at, runtime_submitted_at, consumed_at,
                  last_activity_at, completed_at, expires_at
             FROM tasks
            WHERE network_id = ?1
            ORDER BY created_at DESC, task_id DESC
            LIMIT ?2`,
          nid,
          remaining,
        ).reverse();
        for (const r of rows) {
          tasks.push({
            task_id: String(r.task_id),
            network_id: nid,
            from_node_id: r.from_node_id ?? null,
            from_name: String(r.from_name ?? "hub"),
            to_node_id: r.to_node_id ?? null,
            to_name: String(r.to_name ?? ""),
            priority: String(r.priority ?? "normal"),
            status: String(r.status ?? "created"),
            content: redactTokens(String(r.content ?? "")),
            result: redactOpt(r.result),
            in_reply_to: r.in_reply_to ?? null,
            requires_response: r.requires_response ?? "reply",
            scope: r.scope ?? "single",
            parent_task_id: r.parent_task_id ?? null,
            meta_json: redactOpt(r.meta_json),
            thread_id: r.thread_id ?? null,
            turn_id: r.turn_id ?? null,
            created_at: String(r.created_at ?? ""),
            delivered_at: r.delivered_at ?? null,
            started_at: r.started_at ?? null,
            runtime_submitted_at: r.runtime_submitted_at ?? null,
            consumed_at: r.consumed_at ?? null,
            last_activity_at: r.last_activity_at ?? null,
            completed_at: r.completed_at ?? null,
            expires_at: r.expires_at ?? null,
          });
        }
      }
    }

    // Scheduled tasks
    if (hasSchedules) {
      const rows = db.all<any>(
        `SELECT schedule_id, created_by, created_by_node_id, name, target_node_id, target_alias,
                task_content, priority, schedule_type, schedule_json, timezone, overlap_policy,
                misfire_policy, status, next_run_at, last_run_at, revision, no_change_backoff,
                requirement_wake_json, created_at, updated_at
           FROM scheduled_tasks
          WHERE network_id = ?1
          ORDER BY created_at ASC, schedule_id ASC`,
        nid,
      );
      for (const r of rows) {
        scheduledTasks.push({
          schedule_id: String(r.schedule_id),
          network_id: nid,
          created_by: r.created_by ?? null,
          created_by_node_id: r.created_by_node_id ?? null,
          name: String(r.name),
          target_node_id: String(r.target_node_id),
          target_alias: String(r.target_alias),
          task_content: redactTokens(String(r.task_content ?? "")),
          priority: String(r.priority ?? "normal"),
          schedule_type: String(r.schedule_type),
          schedule_json: String(r.schedule_json),
          timezone: String(r.timezone ?? "UTC"),
          overlap_policy: String(r.overlap_policy ?? "skip"),
          misfire_policy: String(r.misfire_policy ?? "catch_up_once"),
          status: String(r.status ?? "active"),
          next_run_at: r.next_run_at ?? null,
          last_run_at: r.last_run_at ?? null,
          revision: Number(r.revision ?? 1),
          no_change_backoff: Number(r.no_change_backoff ?? 0),
          requirement_wake_json: r.requirement_wake_json ?? null,
          created_at: String(r.created_at ?? ""),
          updated_at: String(r.updated_at ?? ""),
        });
      }
    }

    // Skills
    if (hasSkills) {
      const rows = db.all<any>(
        `SELECT skill_id, slug, name, description, version, content, content_hash, status,
                auto_sync_network, source_type, source_alias, created_by_user, reviewed_by_user,
                review_note, created_at, updated_at, reviewed_at
           FROM skillhub_skills
          WHERE network_id = ?1
          ORDER BY created_at ASC, skill_id ASC`,
        nid,
      );
      for (const r of rows) {
        const rawContent = String(r.content ?? "");
        const safeContent = redactTokens(rawContent);
        const contentHash = safeContent === rawContent
          ? String(r.content_hash ?? "")
          : createHash("sha256").update(safeContent, "utf8").digest("hex");
        skills.push({
          skill_id: String(r.skill_id),
          network_id: nid,
          slug: String(r.slug),
          name: String(r.name),
          description: redactTokens(String(r.description ?? "")),
          version: String(r.version),
          content: safeContent,
          content_hash: contentHash,
          status: String(r.status ?? "pending"),
          auto_sync_network: Number(r.auto_sync_network ?? 0),
          source_type: String(r.source_type ?? "user"),
          source_alias: r.source_alias ?? null,
          created_by_user: r.created_by_user ?? null,
          reviewed_by_user: r.reviewed_by_user ?? null,
          review_note: redactOpt(r.review_note),
          created_at: String(r.created_at ?? ""),
          updated_at: String(r.updated_at ?? ""),
          reviewed_at: r.reviewed_at ?? null,
        });
      }
    }

    // Team rules
    if (hasRules) {
      const row = db.get<any>(
        "SELECT content, revision, updated_at, updated_by_json FROM network_rules WHERE network_id = ?1",
        nid,
      );
      if (row) {
        teamRules.push({
          network_id: nid,
          content: redactTokens(String(row.content ?? "")),
          revision: Number(row.revision ?? 1),
          updated_at: String(row.updated_at ?? ""),
          updated_by_json: row.updated_by_json ?? null,
        });
      }
    }

    // Secret inventory — METADATA ONLY (strictly zero ciphertext / iv / tag / fingerprint / plaintext!)
    if (hasSecrets) {
      const rows = db.all<any>(
        `SELECT key, delivery_mode, description, group_name, version, created_at, updated_at
           FROM network_secrets
          WHERE network_id = ?1
          ORDER BY key ASC`,
        nid,
      );
      for (const r of rows) {
        secretKeys.push({
          network_id: nid,
          key_name: String(r.key),
          delivery_mode: String(r.delivery_mode ?? "disk_0600"),
          description: redactOpt(r.description),
          group_name: r.group_name ?? null,
          version: Number(r.version ?? 1),
          created_at: Number(r.created_at ?? 0),
          updated_at: Number(r.updated_at ?? 0),
        });
      }
    }

    if (hasSecretGrants) {
      const rows = db.all<any>(
        `SELECT grant_id, vault_key, target_type, target_id, target_env_name, delivery_mode,
                usage_scope, status, expires_at, created_at, updated_at
           FROM secret_grants
          WHERE network_id = ?1 AND status = 'active'
          ORDER BY created_at ASC, grant_id ASC`,
        nid,
      );
      for (const r of rows) {
        secretGrants.push({
          grant_id: String(r.grant_id),
          network_id: nid,
          key_name: String(r.vault_key),
          target_type: r.target_type === "daemon" ? "daemon" : "node",
          target_id: String(r.target_id),
          target_env_name: String(r.target_env_name),
          delivery_mode: r.delivery_mode ?? null,
          usage_scope: String(r.usage_scope ?? "runtime_env"),
          status: "active",
          expires_at: r.expires_at == null ? null : Number(r.expires_at),
          created_at: Number(r.created_at ?? 0),
          updated_at: Number(r.updated_at ?? 0),
        });
      }
    }
  }

  const data: HubBundleData = {
    networks,
    departments,
    org_goals: orgGoals,
    org_goals_history: orgGoalsHistory,
    projects,
    network_tags: networkTags,
    network_tag_nodes: networkTagNodes,
    members,
    nodes,
    requirements,
    requirement_checklists: requirementChecklists,
    requirement_comments: requirementComments,
    requirement_events: requirementEvents,
    tasks,
    scheduled_tasks: scheduledTasks,
    skills,
    team_rules: teamRules,
    secret_inventory: {
      keys: secretKeys,
      grants: secretGrants,
    },
  };

  const counts: Record<string, number> = {
    networks: networks.length,
    departments: departments.length,
    org_goals: orgGoals.length,
    org_goals_history: orgGoalsHistory.length,
    projects: projects.length,
    network_tags: networkTags.length,
    network_tag_nodes: networkTagNodes.length,
    members: members.length,
    nodes: nodes.length,
    requirements: requirements.length,
    requirement_checklists: requirementChecklists.length,
    requirement_comments: requirementComments.length,
    requirement_events: requirementEvents.length,
    tasks: tasks.length,
    scheduled_tasks: scheduledTasks.length,
    skills: skills.length,
    team_rules: teamRules.length,
    secret_keys: secretKeys.length,
    secret_grants: secretGrants.length,
  };

  const bundle: HubBundleV1 = {
    format: BUNDLE_FORMAT,
    schema_version: BUNDLE_SCHEMA_VERSION,
    exported_at: new Date().toISOString(),
    hub_version: hubVersion,
    scope,
    network_id: scope === "network" ? networkId : null,
    sha256: computeBundleDataSha256(data),
    counts,
    redacted_notices: [...BUNDLE_REDACTED_NOTICES],
    data,
  };

  const json = JSON.stringify(bundle);
  if (Buffer.byteLength(json, "utf8") > maxBytes) {
    return { ok: false, status: 413, error: "export_too_large" };
  }
  return { ok: true, bundle, json };
}

// ── Bundle Validation ────────────────────────────────────────────────────────

export function validateHubBundle(raw: unknown): { ok: true; bundle: HubBundleV1 } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_bundle_json" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== BUNDLE_FORMAT) {
    return { ok: false, error: "unsupported_bundle_format" };
  }
  if (obj.schema_version !== BUNDLE_SCHEMA_VERSION) {
    return { ok: false, error: "unsupported_schema_version" };
  }
  if (obj.scope !== "network" && obj.scope !== "hub") {
    return { ok: false, error: "invalid_bundle_scope" };
  }
  if (typeof obj.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(obj.sha256)) {
    return { ok: false, error: "invalid_bundle_checksum" };
  }
  if (!obj.data || typeof obj.data !== "object" || Array.isArray(obj.data)) {
    return { ok: false, error: "invalid_bundle_structure" };
  }
  const data = obj.data as Record<string, unknown>;
  const arrayKeys = [
    "networks",
    "departments",
    "org_goals",
    "org_goals_history",
    "projects",
    "network_tags",
    "network_tag_nodes",
    "members",
    "nodes",
    "requirements",
    "requirement_checklists",
    "requirement_comments",
    "requirement_events",
    "tasks",
    "scheduled_tasks",
    "skills",
    "team_rules",
  ];
  for (const key of arrayKeys) {
    if (data[key] !== undefined && !Array.isArray(data[key])) {
      return { ok: false, error: "invalid_bundle_structure" };
    }
  }
  if (data.secret_inventory !== undefined) {
    const si = data.secret_inventory as Record<string, unknown>;
    if (!si || typeof si !== "object" || Array.isArray(si)) {
      return { ok: false, error: "invalid_bundle_structure" };
    }
    if ((si.keys !== undefined && !Array.isArray(si.keys)) || (si.grants !== undefined && !Array.isArray(si.grants))) {
      return { ok: false, error: "invalid_bundle_structure" };
    }
  }

  const expectedSha = computeBundleDataSha256(obj.data);
  if (!safeDigestEqual(expectedSha, obj.sha256.toLowerCase())) {
    return { ok: false, error: "checksum_mismatch" };
  }

  return { ok: true, bundle: obj as unknown as HubBundleV1 };
}

// ── Import (Dry-Run & Atomic Commit) ─────────────────────────────────────────

function sliceBundleForSourceNetwork(
  bundle: HubBundleV1,
  requestedSourceNetworkId: string | null,
): { ok: true; sourceNetworkId: string | null; data: HubBundleData } | { ok: false; status: number; error: string; available_networks?: string[] } {
  const raw = bundle.data;
  const nets = Array.isArray(raw.networks) ? raw.networks : [];
  let sourceNetworkId: string | null = requestedSourceNetworkId;

  if (!sourceNetworkId) {
    if (bundle.scope === "network" && bundle.network_id) {
      sourceNetworkId = bundle.network_id;
    } else if (nets.length === 1) {
      sourceNetworkId = String(nets[0].network_id);
    } else if (nets.length > 1) {
      return {
        ok: false,
        status: 400,
        error: "source_network_id_required",
        available_networks: nets.map((n) => String(n.network_id)),
      };
    }
  }

  const matches = <T extends { network_id?: string | null }>(arr: T[] | undefined): T[] => {
    const list = Array.isArray(arr) ? arr : [];
    if (!sourceNetworkId) return list;
    return list.filter((row) => !row.network_id || row.network_id === sourceNetworkId);
  };

  return {
    ok: true,
    sourceNetworkId,
    data: {
      networks: matches(raw.networks),
      departments: matches(raw.departments),
      org_goals: matches(raw.org_goals),
      org_goals_history: matches(raw.org_goals_history),
      projects: matches(raw.projects),
      network_tags: matches(raw.network_tags),
      network_tag_nodes: matches(raw.network_tag_nodes),
      members: matches(raw.members),
      nodes: matches(raw.nodes),
      requirements: matches(raw.requirements),
      requirement_checklists: matches(raw.requirement_checklists),
      requirement_comments: matches(raw.requirement_comments),
      requirement_events: matches(raw.requirement_events),
      tasks: matches(raw.tasks),
      scheduled_tasks: matches(raw.scheduled_tasks),
      skills: matches(raw.skills),
      team_rules: matches(raw.team_rules),
      secret_inventory: {
        keys: matches(raw.secret_inventory?.keys),
        grants: matches(raw.secret_inventory?.grants),
      },
    },
  };
}

export interface ExecuteImportOptions {
  db: DbAdapter;
  bundle: HubBundleV1;
  targetNetworkId: string;
  sourceNetworkId?: string | null;
  mode: ImportMode;
  dryRun: boolean;
  actor: { userId: string; username: string; isHubAdmin: boolean; targetRole: string | null };
}

export function executeHubImport(
  opts: ExecuteImportOptions,
): HubImportResult | { ok: false; status: number; error: string; available_networks?: string[] } {
  const { db, bundle, targetNetworkId, mode, dryRun, actor } = opts;
  const targetNet = db.get<{ network_id: string; owner_id: string }>(
    "SELECT network_id, owner_id FROM networks WHERE network_id = ?1",
    targetNetworkId,
  );
  if (!targetNet) return { ok: false, status: 404, error: "network_not_found" };

  const sliced = sliceBundleForSourceNetwork(bundle, opts.sourceNetworkId ?? null);
  if (!sliced.ok) return sliced;
  const data = sliced.data;

  // On actual write (not dry_run), make sure optional schema tables exist before opening transaction.
  if (!dryRun) {
    ensureRequirementProjects(db);
    ensureNetworkTags(db);
    ensureNetworkTagNodes(db);
    ensureRequirementEvents(db);
    ensureRequirementSeq(db);
    ensureRequirementCompletedAt(db);
    ensureRequirementIndexes(db);
    ensureNetworkRules(db);
  }

  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  const conflicts: ImportConflict[] = [];
  const warnings: string[] = [];

  // Pre-compute secret refill list (zero DB mutation, works identically for dry_run & commit)
  const existingSecretKeys = new Set<string>(
    tableExists(db, "network_secrets")
      ? db.all<{ key: string }>("SELECT key FROM network_secrets WHERE network_id = ?1", targetNetworkId).map((r) => r.key)
      : [],
  );
  const grantTargetsByKey = new Map<string, Set<string>>();
  for (const g of data.secret_inventory.grants) {
    const set = grantTargetsByKey.get(g.key_name) ?? new Set<string>();
    set.add(`${g.target_type}:${g.target_id}`);
    grantTargetsByKey.set(g.key_name, set);
  }
  const secretKeysToRefill: SecretKeyToRefill[] = [];
  for (const k of data.secret_inventory.keys) {
    if (!existingSecretKeys.has(k.key_name)) {
      secretKeysToRefill.push({
        key_name: k.key_name,
        delivery_mode: k.delivery_mode || "disk_0600",
        description: k.description ?? null,
        group_name: k.group_name ?? null,
        grant_targets: Array.from(grantTargetsByKey.get(k.key_name) ?? []).sort(),
      });
    }
  }
  if (secretKeysToRefill.length > 0) {
    warnings.push(`${secretKeysToRefill.length} secret key(s) require manual value refill in Vault before nodes can sync them.`);
  }

  // Helper: map globally-keyed entity IDs cleanly across networks on same Hub while preserving IDs on fresh Hub.
  const resolveGlobalId = (table: string, idCol: string, kind: string, rawId: string): { id: string; existsInTarget: boolean } => {
    if (!tableExists(db, table)) return { id: rawId, existsInTarget: false };
    const existing = db.get<{ network_id: string }>(`SELECT network_id FROM ${table} WHERE ${idCol} = ?1`, rawId);
    if (!existing) return { id: rawId, existsInTarget: false };
    if (existing.network_id === targetNetworkId) return { id: rawId, existsInTarget: true };
    const remapped = deterministicRemapId(targetNetworkId, kind, rawId);
    const remappedRow = db.get<{ network_id: string }>(`SELECT network_id FROM ${table} WHERE ${idCol} = ?1`, remapped);
    return { id: remapped, existsInTarget: !!remappedRow && remappedRow.network_id === targetNetworkId };
  };

  // Build deterministic ID maps first so every cross-entity FK stays consistent.
  const projectIdMap = new Map<string, { id: string; existsInTarget: boolean }>();
  for (const p of data.projects) {
    projectIdMap.set(p.project_id, resolveGlobalId("requirement_projects", "project_id", "prj", p.project_id));
  }
  const nodeIdMap = new Map<string, { id: string; existsInTarget: boolean }>();
  for (const n of data.nodes) {
    nodeIdMap.set(n.node_id, resolveGlobalId("nodes", "node_id", "nod", n.node_id));
  }
  const reqIdMap = new Map<string, { id: string; existsInTarget: boolean }>();
  for (const r of data.requirements) {
    reqIdMap.set(r.requirement_id, resolveGlobalId("requirements", "requirement_id", "req", r.requirement_id));
  }
  const taskIdMap = new Map<string, { id: string; existsInTarget: boolean }>();
  for (const t of data.tasks) {
    taskIdMap.set(t.task_id, resolveGlobalId("tasks", "task_id", "tsk", t.task_id));
  }
  const scheduleIdMap = new Map<string, { id: string; existsInTarget: boolean }>();
  for (const s of data.scheduled_tasks) {
    scheduleIdMap.set(s.schedule_id, resolveGlobalId("scheduled_tasks", "schedule_id", "sch", s.schedule_id));
  }
  const skillIdMap = new Map<string, { id: string; existsInTarget: boolean }>();
  for (const sk of data.skills) {
    skillIdMap.set(sk.skill_id, resolveGlobalId("skillhub_skills", "skill_id", "skl", sk.skill_id));
  }
  const grantIdMap = new Map<string, { id: string; existsInTarget: boolean }>();
  for (const g of data.secret_inventory.grants) {
    grantIdMap.set(g.grant_id, resolveGlobalId("secret_grants", "grant_id", "grt", g.grant_id));
  }

  // Group extracted checklists by original requirement_id (fallback if checklist_json omitted).
  const checklistsByReqId = new Map<string, Array<{ id: string; text: string; done: boolean }>>();
  for (const item of data.requirement_checklists) {
    const arr = checklistsByReqId.get(item.requirement_id) ?? [];
    arr.push({ id: item.id, text: item.text, done: Boolean(item.done) });
    checklistsByReqId.set(item.requirement_id, arr);
  }

  // Lookup existing target users by username (never create users or escalate Hub admin role).
  const targetUserByUsername = new Map<string, string>();
  const allUserRows = db.all<{ user_id: string; username: string }>("SELECT user_id, username FROM users");
  for (const u of allUserRows) targetUserByUsername.set(u.username, u.user_id);

  const importedCounts: Record<string, number> = {
    departments: 0,
    org_goals: 0,
    org_goals_history: 0,
    projects: 0,
    network_tags: 0,
    network_tag_nodes: 0,
    members: 0,
    nodes: 0,
    requirements: 0,
    requirement_checklists: 0,
    requirement_comments: 0,
    requirement_events: 0,
    tasks: 0,
    scheduled_tasks: 0,
    skills: 0,
    team_rules: 0,
    secret_grants: 0,
  };
  const skippedCounts: Record<string, number> = { ...importedCounts };

  // Pre-query existing sets in target network for merge checks & dry-run planning.
  const existingDepts = new Set<string>(
    mode === "replace" || !tableExists(db, "network_departments")
      ? []
      : db.all<{ department_id: string }>("SELECT department_id FROM network_departments WHERE network_id = ?1", targetNetworkId).map((r) => r.department_id),
  );
  const existingGoals = new Set<string>(
    mode === "replace" || !tableExists(db, "network_org_goals")
      ? []
      : db.all<{ scope_id: string }>("SELECT scope_id FROM network_org_goals WHERE network_id = ?1", targetNetworkId).map((r) => r.scope_id),
  );
  const existingTags = new Set<string>(
    mode === "replace" || !tableExists(db, "network_tags")
      ? []
      : db.all<{ name: string }>("SELECT name FROM network_tags WHERE network_id = ?1", targetNetworkId).map((r) => r.name),
  );
  const existingTagNodes = new Set<string>(
    mode === "replace" || !tableExists(db, "network_tag_nodes")
      ? []
      : db.all<{ name: string }>("SELECT name FROM network_tag_nodes WHERE network_id = ?1", targetNetworkId).map((r) => r.name),
  );
  const existingSkillSlugVers = new Set<string>(
    mode === "replace" || !tableExists(db, "skillhub_skills")
      ? []
      : db.all<{ slug: string; version: string }>("SELECT slug, version FROM skillhub_skills WHERE network_id = ?1", targetNetworkId).map((r) => `${r.slug}\u0000${r.version}`),
  );
  const existingRule = mode === "replace" || !tableExists(db, "network_rules")
    ? false
    : !!db.get("SELECT 1 FROM network_rules WHERE network_id = ?1", targetNetworkId);
  const existingMembers = new Map<string, { role: string; department_id: string | null }>();
  const nmCols = tableColumns(db, "network_members");
  for (const m of db.all<any>(
    `SELECT user_id, role, ${nmCols.has("department_id") ? "department_id" : "NULL AS department_id"} FROM network_members WHERE network_id = ?1`,
    targetNetworkId,
  )) {
    existingMembers.set(m.user_id, { role: m.role, department_id: m.department_id ?? null });
  }
  const existingActiveGrantKeys = new Set<string>(
    mode === "replace" || !tableExists(db, "secret_grants")
      ? []
      : db.all<{ target_type: string; target_id: string; target_env_name: string }>(
          "SELECT target_type, target_id, target_env_name FROM secret_grants WHERE network_id = ?1 AND status = 'active'",
          targetNetworkId,
        ).map((r) => `${r.target_type}\u0000${r.target_id}\u0000${r.target_env_name}`),
  );
  const existingReqExternalRefs = new Set<string>(
    mode === "replace" || !tableExists(db, "requirements")
      ? []
      : db.all<{ external_ref: string }>("SELECT external_ref FROM requirements WHERE network_id = ?1 AND external_ref IS NOT NULL", targetNetworkId).map((r) => r.external_ref),
  );
  const existingReqClientIds = new Set<string>(
    mode === "replace" || !tableExists(db, "requirements")
      ? []
      : db.all<{ client_id: string }>("SELECT client_id FROM requirements WHERE network_id = ?1 AND client_id IS NOT NULL AND client_id != ''", targetNetworkId).map((r) => r.client_id),
  );
  const usedReqSeqs = new Set<number>(
    mode === "replace" || !tableExists(db, "requirements")
      ? []
      : db.all<{ seq: number }>("SELECT seq FROM requirements WHERE network_id = ?1 AND seq IS NOT NULL", targetNetworkId).map((r) => Number(r.seq)),
  );
  let maxSeqInTarget = 0;
  for (const s of usedReqSeqs) if (s > maxSeqInTarget) maxSeqInTarget = s;
  if (mode !== "replace" && tableExists(db, "requirement_seq_counters")) {
    const c = db.get<{ last_seq: number }>("SELECT last_seq FROM requirement_seq_counters WHERE network_id = ?1", targetNetworkId);
    if (c && Number(c.last_seq) > maxSeqInTarget) maxSeqInTarget = Number(c.last_seq);
  }

  const orderedDepts = topoSortByParent(data.departments, (d) => d.department_id, (d) => d.parent_id);
  const orderedProjects = topoSortByParent(data.projects, (p) => p.project_id, (p) => p.parent_id);
  const orderedReqs = topoSortByParent(data.requirements, (r) => r.requirement_id, (r) => r.parent_id);
  const orderedTasks = topoSortByParent(data.tasks, (t) => t.task_id, (t) => t.parent_task_id);
  const allBundleEvents = [...data.requirement_comments, ...data.requirement_events];

  const runImportPass = (commit: boolean) => {
    if (commit && mode === "replace") {
      // Strictly scoped to targetNetworkId; NEVER touches users, networks, api_tokens, network_secrets, or audit_log.
      for (const tbl of [
        "requirement_events",
        "requirements",
        "requirement_projects",
        "network_tags",
        "network_tag_nodes",
        "tasks",
        "scheduled_tasks",
        "skillhub_skills",
        "network_rules",
        "network_org_goals_audit",
        "network_org_goals",
        "network_departments",
        "nodes",
        "secret_grants",
      ]) {
        if (tableExists(db, tbl)) db.run(`DELETE FROM ${tbl} WHERE network_id = ?1`, [targetNetworkId]);
      }
      if (tableExists(db, "requirement_seq_counters")) {
        db.run("DELETE FROM requirement_seq_counters WHERE network_id = ?1", [targetNetworkId]);
      }
    }

    // 1. Departments
    const validDeptIds = new Set<string>(existingDepts);
    const pendingDeptLeaders: Array<{ departmentId: string; leaderUsername: string }> = [];
    for (const d of orderedDepts) {
      if (mode === "merge" && existingDepts.has(d.department_id)) {
        skippedCounts.departments++;
        conflicts.push({ entity: "department", id: d.department_id, reason: "already_exists" });
        continue;
      }
      const parentId = d.parent_id && validDeptIds.has(d.parent_id) ? d.parent_id : null;
      if (d.parent_id && !parentId) warnings.push(`department:${d.department_id}:missing_parent_cleared`);
      const leaderId = d.leader_username ? (targetUserByUsername.get(d.leader_username) ?? null) : null;
      const safeLeader = leaderId && existingMembers.has(leaderId) ? leaderId : null;
      if (d.leader_username && !safeLeader) {
        pendingDeptLeaders.push({ departmentId: d.department_id, leaderUsername: d.leader_username });
      }
      if (commit) {
        db.run(
          `INSERT INTO network_departments (network_id, department_id, name, parent_id, leader_user_id, sort, created_by, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
          [targetNetworkId, d.department_id, d.name, parentId, safeLeader, Number(d.sort ?? 0), actor.userId, d.created_at || nowIso, d.updated_at || nowIso],
        );
      }
      validDeptIds.add(d.department_id);
      importedCounts.departments++;
    }

    // 2. Members (NEVER create users, NEVER modify users.role, NEVER assign owner)
    const canAssignNetAdmin = actor.isHubAdmin || actor.targetRole === "owner";
    for (const m of data.members) {
      const uid = targetUserByUsername.get(m.username);
      if (!uid) {
        skippedCounts.members++;
        warnings.push(`member_not_found_in_target:${m.username}`);
        continue;
      }
      const mappedDept = m.department_id && validDeptIds.has(m.department_id) ? m.department_id : null;
      const cur = existingMembers.get(uid);
      if (cur) {
        if (mappedDept && (mode === "replace" || !cur.department_id)) {
          if (commit && nmCols.has("department_id")) {
            db.run("UPDATE network_members SET department_id = ?1 WHERE network_id = ?2 AND user_id = ?3", [mappedDept, targetNetworkId, uid]);
          }
          importedCounts.members++;
        } else {
          skippedCounts.members++;
        }
        continue;
      }
      // Cap imported membership role safely (never owner; admin only if actor is owner or hub admin).
      const safeRole = m.role === "admin" && canAssignNetAdmin
        ? "admin"
        : VALID_MEMBER_ROLES.has(m.role) && m.role !== "admin"
          ? m.role
          : "member";
      const safeAgentAccess = m.agent_access === "all" && safeRole === "admin" ? "all" : "granted";
      const safeTaskAccess = m.task_access === "all" && safeRole === "admin" ? "all" : "scoped";
      if (commit) {
        db.run(
          `INSERT INTO network_members (network_id, user_id, role, invited_by, joined_at, agent_access, task_access${nmCols.has("department_id") ? ", department_id" : ""})
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7${nmCols.has("department_id") ? ", ?8" : ""})`,
          nmCols.has("department_id")
            ? [targetNetworkId, uid, safeRole, actor.userId, m.joined_at || nowIso, safeAgentAccess, safeTaskAccess, mappedDept]
            : [targetNetworkId, uid, safeRole, actor.userId, m.joined_at || nowIso, safeAgentAccess, safeTaskAccess],
        );
      }
      existingMembers.set(uid, { role: safeRole, department_id: mappedDept });
      importedCounts.members++;
    }

    // Backfill department leaders for members who were added in step 2.
    if (commit) {
      for (const pending of pendingDeptLeaders) {
        const uid = targetUserByUsername.get(pending.leaderUsername);
        if (uid && existingMembers.has(uid)) {
          db.run(
            "UPDATE network_departments SET leader_user_id = ?1 WHERE network_id = ?2 AND department_id = ?3",
            [uid, targetNetworkId, pending.departmentId],
          );
        }
      }
    }

    // 3. Org goals & history
    for (const g of data.org_goals) {
      if (mode === "merge" && existingGoals.has(g.scope_id)) {
        skippedCounts.org_goals++;
        conflicts.push({ entity: "org_goal", id: g.scope_id, reason: "already_exists" });
        continue;
      }
      const updatedBy = (g.updated_by_username && targetUserByUsername.get(g.updated_by_username)) || actor.userId;
      if (commit) {
        db.run(
          `INSERT INTO network_org_goals (network_id, scope_id, goal, doc, updated_by, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT(network_id, scope_id) DO UPDATE SET
             goal = excluded.goal, doc = excluded.doc, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
          [targetNetworkId, g.scope_id, g.goal ?? null, g.doc ?? null, updatedBy, g.updated_at || nowIso],
        );
      }
      existingGoals.add(g.scope_id);
      importedCounts.org_goals++;
    }

    for (const h of data.org_goals_history) {
      if (!VALID_ORG_GOAL_ACTIONS.has(h.action)) continue;
      if (mode === "merge" && tableExists(db, "network_org_goals_audit")) {
        const dup = db.get(
          `SELECT 1 FROM network_org_goals_audit
            WHERE network_id = ?1 AND scope_id = ?2 AND action = ?3 AND created_at = ?4
              AND COALESCE(after_goal, '') = COALESCE(?5, '') LIMIT 1`,
          targetNetworkId,
          h.scope_id,
          h.action,
          h.created_at || nowIso,
          h.after_goal ?? "",
        );
        if (dup) {
          skippedCounts.org_goals_history++;
          continue;
        }
      }
      const actorId = (h.actor_username && targetUserByUsername.get(h.actor_username)) || actor.userId;
      if (commit) {
        db.run(
          `INSERT INTO network_org_goals_audit
             (network_id, scope_id, action, actor_user_id, before_goal, after_goal, before_doc_len, after_doc_len, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
          [targetNetworkId, h.scope_id, h.action, actorId, h.before_goal ?? null, h.after_goal ?? null, Number(h.before_doc_len ?? 0), Number(h.after_doc_len ?? 0), h.created_at || nowIso],
        );
      }
      importedCounts.org_goals_history++;
    }

    // 4. Projects & tags
    const validProjectIds = new Set<string>(
      mode === "replace" || !tableExists(db, "requirement_projects")
        ? []
        : db.all<{ project_id: string }>("SELECT project_id FROM requirement_projects WHERE network_id = ?1", targetNetworkId).map((r) => r.project_id),
    );
    for (const p of orderedProjects) {
      const mapped = projectIdMap.get(p.project_id)!;
      if (mode === "merge" && mapped.existsInTarget) {
        skippedCounts.projects++;
        conflicts.push({ entity: "project", id: p.project_id, reason: "already_exists" });
        validProjectIds.add(mapped.id);
        continue;
      }
      const mappedParent = p.parent_id ? (projectIdMap.get(p.parent_id)?.id ?? (validProjectIds.has(p.parent_id) ? p.parent_id : null)) : null;
      if (commit) {
        db.run(
          `INSERT INTO requirement_projects (project_id, network_id, name, color, sort, archived, parent_id, goal, doc, doc_updated_at, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
          [mapped.id, targetNetworkId, p.name, p.color || "#0071E3", Number(p.sort ?? 0), Number(p.archived ?? 0), mappedParent, p.goal ?? null, p.doc ?? null, p.doc_updated_at ?? null, p.created_at || nowIso],
        );
      }
      validProjectIds.add(mapped.id);
      importedCounts.projects++;
    }

    for (const t of data.network_tags) {
      if (mode === "merge" && existingTags.has(t.name)) {
        skippedCounts.network_tags++;
        continue;
      }
      if (commit) {
        db.run(
          `INSERT INTO network_tags (network_id, name, color, updated_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(network_id, name) DO UPDATE SET color = excluded.color, updated_at = excluded.updated_at`,
          [targetNetworkId, t.name, t.color, t.updated_at || nowIso],
        );
      }
      existingTags.add(t.name);
      importedCounts.network_tags++;
    }

    for (const tn of data.network_tag_nodes) {
      if (mode === "merge" && existingTagNodes.has(tn.name)) {
        skippedCounts.network_tag_nodes++;
        continue;
      }
      if (commit) {
        db.run(
          `INSERT INTO network_tag_nodes (network_id, name, parent_name, created_at, updated_at, created_by_json)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT(network_id, name) DO UPDATE SET parent_name = excluded.parent_name, updated_at = excluded.updated_at`,
          [targetNetworkId, tn.name, tn.parent_name ?? null, tn.created_at || nowIso, tn.updated_at || nowIso, tn.created_by_json ?? null],
        );
      }
      existingTagNodes.add(tn.name);
      importedCounts.network_tag_nodes++;
    }

    // 5. Nodes (metadata only — zero tokens created)
    for (const n of data.nodes) {
      const mapped = nodeIdMap.get(n.node_id)!;
      if (mode === "merge" && mapped.existsInTarget) {
        skippedCounts.nodes++;
        conflicts.push({ entity: "node", id: n.node_id, reason: "already_exists" });
        continue;
      }
      const mappedDept = n.department_id && validDeptIds.has(n.department_id) ? n.department_id : null;
      if (commit) {
        db.run(
          `INSERT INTO nodes
             (node_id, network_id, node_name, alias, runtime, model, channels, hostname, department_id,
              display_name, team, tags, description, avatar_url, runtimes_supported, lifecycle_state,
              permission_mode, inbox_allowlist, rest_allowlist, tool_allowlist, peer_allowlist, owner_user_id,
              created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)`,
          [
            mapped.id, targetNetworkId, n.node_name, n.alias ?? null, n.runtime ?? null, n.model ?? null,
            n.channels ?? null, n.hostname ?? null, mappedDept, n.display_name ?? null, n.team ?? null,
            n.tags ?? null, n.description ?? null, n.avatar_url ?? null, n.runtimes_supported ?? null,
            n.lifecycle_state ?? "active", n.permission_mode ?? "normal", n.inbox_allowlist ?? null,
            n.rest_allowlist ?? null, n.tool_allowlist ?? null, n.peer_allowlist ?? null, actor.userId,
            n.created_at || nowIso, n.updated_at || nowIso,
          ],
        );
      }
      importedCounts.nodes++;
    }

    // 6. Requirements (+ checklists & seq counter alignment)
    const validReqIds = new Set<string>(
      mode === "replace" || !tableExists(db, "requirements")
        ? []
        : db.all<{ requirement_id: string }>("SELECT requirement_id FROM requirements WHERE network_id = ?1", targetNetworkId).map((r) => r.requirement_id),
    );
    const seqMap = new Map<string, number>();
    for (const r of orderedReqs) {
      const mapped = reqIdMap.get(r.requirement_id)!;
      if (mode === "merge" && mapped.existsInTarget) {
        skippedCounts.requirements++;
        conflicts.push({ entity: "requirement", id: r.requirement_id, reason: "already_exists" });
        validReqIds.add(mapped.id);
        continue;
      }
      if (mode === "merge" && r.external_ref && existingReqExternalRefs.has(r.external_ref)) {
        skippedCounts.requirements++;
        conflicts.push({ entity: "requirement", id: r.requirement_id, reason: `external_ref_conflict:${r.external_ref}` });
        continue;
      }
      let safeClientId = r.client_id ?? null;
      if (safeClientId && existingReqClientIds.has(safeClientId)) {
        warnings.push(`requirement:${r.requirement_id}:client_id_cleared_on_conflict`);
        safeClientId = null;
      }
      const mappedProj = r.project_id ? (projectIdMap.get(r.project_id)?.id ?? (validProjectIds.has(r.project_id) ? r.project_id : null)) : null;
      const mappedParent = r.parent_id ? (reqIdMap.get(r.parent_id)?.id ?? (validReqIds.has(r.parent_id) ? r.parent_id : null)) : null;
      const safeCol = VALID_REQ_COLUMNS.has(r.column_name) ? r.column_name : "pool";
      const safePrio = VALID_REQ_PRIORITIES.has(r.priority) ? r.priority : "normal";

      // Allocate seq safely without violating UNIQUE(network_id, seq)
      let assignedSeq: number;
      if (typeof r.seq === "number" && Number.isSafeInteger(r.seq) && r.seq > 0 && !usedReqSeqs.has(r.seq)) {
        assignedSeq = r.seq;
      } else {
        assignedSeq = maxSeqInTarget + 1;
      }
      usedReqSeqs.add(assignedSeq);
      if (assignedSeq > maxSeqInTarget) maxSeqInTarget = assignedSeq;
      seqMap.set(r.requirement_id, assignedSeq);

      const checklistJson = r.checklist_json ?? (checklistsByReqId.has(r.requirement_id) ? JSON.stringify(checklistsByReqId.get(r.requirement_id)) : null);
      let checklistCount = 0;
      if (checklistJson) {
        try {
          const arr = JSON.parse(checklistJson);
          if (Array.isArray(arr)) checklistCount = arr.length;
        } catch {}
      }

      if (commit) {
        db.run(
          `INSERT INTO requirements
             (requirement_id, network_id, title, column_name, priority, due_on, start_on, assignee,
              client_id, issues_json, tags_json, owner_json, participants_json, agent_owner_json,
              description, checklist_json, project_id, external_ref, external_url, archived,
              created_by, created_by_json, updated_by_json, parent_id, seq,
              completed_at, completed_by_json, completed_at_approx, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30)`,
          [
            mapped.id, targetNetworkId, r.title, safeCol, safePrio, r.due_on ?? null, r.start_on ?? null,
            r.assignee ?? null, safeClientId, r.issues_json ?? null, r.tags_json || "[]", r.owner_json ?? null,
            r.participants_json || "[]", r.agent_owner_json ?? null, r.description ?? null, checklistJson,
            mappedProj, r.external_ref ?? null, r.external_url ?? null, Number(r.archived ?? 0),
            r.created_by ?? actor.userId, r.created_by_json ?? null, r.updated_by_json ?? null, mappedParent,
            assignedSeq, r.completed_at ?? null, r.completed_by_json ?? null, Number(r.completed_at_approx ?? 0),
            r.created_at || nowIso, r.updated_at || nowIso,
          ],
        );
      }
      if (r.external_ref) existingReqExternalRefs.add(r.external_ref);
      if (safeClientId) existingReqClientIds.add(safeClientId);
      validReqIds.add(mapped.id);
      importedCounts.requirements++;
      importedCounts.requirement_checklists += checklistCount;
    }

    if (commit && maxSeqInTarget > 0) {
      db.run(
        `INSERT INTO requirement_seq_counters (network_id, last_seq) VALUES (?1, ?2)
         ON CONFLICT(network_id) DO UPDATE SET last_seq = CASE WHEN excluded.last_seq > requirement_seq_counters.last_seq THEN excluded.last_seq ELSE requirement_seq_counters.last_seq END`,
        [targetNetworkId, maxSeqInTarget],
      );
    }

    // 7. Requirement comments & events
    for (const ev of allBundleEvents) {
      const isComment = ev.kind === "comment";
      const mappedReqId = reqIdMap.get(ev.requirement_id)?.id ?? ev.requirement_id;
      if (!validReqIds.has(mappedReqId)) {
        if (isComment) skippedCounts.requirement_comments++;
        else skippedCounts.requirement_events++;
        continue;
      }
      if (mode === "merge" && tableExists(db, "requirement_events")) {
        const dup = db.get(
          `SELECT 1 FROM requirement_events
            WHERE network_id = ?1 AND requirement_id = ?2 AND kind = ?3
              AND COALESCE(field, '') = COALESCE(?4, '')
              AND created_at = ?5
              AND COALESCE(new_json, '') = COALESCE(?6, '')
            LIMIT 1`,
          targetNetworkId,
          mappedReqId,
          ev.kind,
          ev.field ?? "",
          ev.created_at || nowIso,
          ev.new_json ?? "",
        );
        if (dup) {
          if (isComment) skippedCounts.requirement_comments++;
          else skippedCounts.requirement_events++;
          continue;
        }
      }
      const mappedSeq = seqMap.get(ev.requirement_id) ?? ev.seq ?? null;
      if (commit) {
        db.run(
          `INSERT INTO requirement_events (network_id, requirement_id, seq, title, actor_json, kind, field, old_json, new_json, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
          [targetNetworkId, mappedReqId, mappedSeq, ev.title ?? null, ev.actor_json ?? null, ev.kind, ev.field ?? null, ev.old_json ?? null, ev.new_json ?? null, ev.created_at || nowIso],
        );
      }
      if (isComment) importedCounts.requirement_comments++;
      else importedCounts.requirement_events++;
    }

    // 8. Tasks
    for (const t of orderedTasks) {
      const mapped = taskIdMap.get(t.task_id)!;
      if (mode === "merge" && mapped.existsInTarget) {
        skippedCounts.tasks++;
        conflicts.push({ entity: "task", id: t.task_id, reason: "already_exists" });
        continue;
      }
      const mappedFromNode = t.from_node_id ? (nodeIdMap.get(t.from_node_id)?.id ?? t.from_node_id) : null;
      const mappedToNode = t.to_node_id ? (nodeIdMap.get(t.to_node_id)?.id ?? t.to_node_id) : null;
      const mappedParent = t.parent_task_id ? (taskIdMap.get(t.parent_task_id)?.id ?? t.parent_task_id) : null;
      const mappedReply = t.in_reply_to ? (taskIdMap.get(t.in_reply_to)?.id ?? t.in_reply_to) : null;
      if (commit) {
        db.run(
          `INSERT INTO tasks
             (task_id, network_id, from_node_id, from_name, to_node_id, to_name, priority, status, content, result,
              in_reply_to, requires_response, scope, parent_task_id, meta_json, thread_id, turn_id,
              created_at, delivered_at, started_at, runtime_submitted_at, consumed_at,
              last_activity_at, completed_at, expires_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)`,
          [
            mapped.id, targetNetworkId, mappedFromNode, t.from_name || "hub", mappedToNode, t.to_name,
            t.priority || "normal", t.status || "completed", t.content ?? "", t.result ?? null,
            mappedReply, t.requires_response ?? "reply", t.scope ?? "single", mappedParent,
            t.meta_json ?? null, t.thread_id ?? null, t.turn_id ?? null,
            t.created_at || nowIso, t.delivered_at ?? null, t.started_at ?? null,
            t.runtime_submitted_at ?? null, t.consumed_at ?? null, t.last_activity_at ?? null,
            t.completed_at ?? null, t.expires_at ?? null,
          ],
        );
      }
      importedCounts.tasks++;
    }

    // 9. Scheduled tasks
    for (const s of data.scheduled_tasks) {
      const mapped = scheduleIdMap.get(s.schedule_id)!;
      if (mode === "merge" && mapped.existsInTarget) {
        skippedCounts.scheduled_tasks++;
        conflicts.push({ entity: "scheduled_task", id: s.schedule_id, reason: "already_exists" });
        continue;
      }
      const mappedTargetNode = nodeIdMap.get(s.target_node_id)?.id ?? s.target_node_id;
      const mappedCreatorNode = s.created_by_node_id ? (nodeIdMap.get(s.created_by_node_id)?.id ?? s.created_by_node_id) : null;
      if (commit) {
        db.run(
          `INSERT INTO scheduled_tasks
             (schedule_id, network_id, created_by, created_by_node_id, name, target_node_id, target_alias,
              task_content, priority, schedule_type, schedule_json, timezone, overlap_policy, misfire_policy,
              status, next_run_at, last_run_at, revision, no_change_backoff, requirement_wake_json,
              created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)`,
          [
            mapped.id, targetNetworkId, actor.userId, mappedCreatorNode, s.name, mappedTargetNode, s.target_alias,
            s.task_content ?? "", s.priority || "normal", s.schedule_type, s.schedule_json, s.timezone || "UTC",
            s.overlap_policy || "skip", s.misfire_policy || "catch_up_once", s.status || "paused",
            s.next_run_at ?? null, s.last_run_at ?? null, Number(s.revision ?? 1), Number(s.no_change_backoff ?? 0),
            s.requirement_wake_json ?? null, s.created_at || nowIso, s.updated_at || nowIso,
          ],
        );
      }
      importedCounts.scheduled_tasks++;
    }

    // 10. Skills
    for (const sk of data.skills) {
      const mapped = skillIdMap.get(sk.skill_id)!;
      const slugVerKey = `${sk.slug}\u0000${sk.version}`;
      if (mode === "merge" && (mapped.existsInTarget || existingSkillSlugVers.has(slugVerKey))) {
        skippedCounts.skills++;
        conflicts.push({ entity: "skill", id: `${sk.slug}@${sk.version}`, reason: "already_exists" });
        continue;
      }
      const safeStatus = VALID_SKILL_STATUS.has(sk.status) ? sk.status : "pending";
      const safeSource = VALID_SKILL_SOURCE.has(sk.source_type) ? sk.source_type : "user";
      const safeHash = sk.content_hash || createHash("sha256").update(sk.content ?? "", "utf8").digest("hex");
      if (commit) {
        db.run(
          `INSERT INTO skillhub_skills
             (skill_id, network_id, slug, name, description, version, content, content_hash, status,
              auto_sync_network, source_type, source_alias, created_by_user, reviewed_by_user, review_note,
              created_at, updated_at, reviewed_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)`,
          [
            mapped.id, targetNetworkId, sk.slug, sk.name, sk.description ?? "", sk.version, sk.content ?? "",
            safeHash, safeStatus, Number(sk.auto_sync_network ?? 0), safeSource, sk.source_alias ?? null,
            actor.userId, sk.reviewed_by_user ? actor.userId : null, sk.review_note ?? null,
            sk.created_at || nowIso, sk.updated_at || nowIso, sk.reviewed_at ?? null,
          ],
        );
      }
      existingSkillSlugVers.add(slugVerKey);
      importedCounts.skills++;
    }

    // 11. Team rules
    if (data.team_rules.length > 0) {
      const rule = data.team_rules[0];
      if (mode === "merge" && existingRule) {
        skippedCounts.team_rules++;
        conflicts.push({ entity: "team_rules", id: targetNetworkId, reason: "already_exists" });
      } else {
        if (commit) {
          db.run(
            `INSERT INTO network_rules (network_id, content, revision, updated_at, updated_by_json)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(network_id) DO UPDATE SET
               content = excluded.content, revision = excluded.revision,
               updated_at = excluded.updated_at, updated_by_json = excluded.updated_by_json`,
            [
              targetNetworkId,
              rule.content ?? "",
              Math.max(1, Number(rule.revision ?? 1)),
              rule.updated_at || nowIso,
              JSON.stringify({ user_id: actor.userId, username: actor.username }),
            ],
          );
        }
        importedCounts.team_rules++;
      }
    }

    // 12. Declarative secret_grants ONLY (NEVER write network_secrets values!)
    for (const g of data.secret_inventory.grants) {
      if (!VALID_GRANT_TARGETS.has(g.target_type)) continue;
      const mapped = grantIdMap.get(g.grant_id)!;
      const mappedTargetId = nodeIdMap.get(g.target_id)?.id ?? g.target_id;
      const activeKey = `${g.target_type}\u0000${mappedTargetId}\u0000${g.target_env_name}`;
      if (mode === "merge" && (mapped.existsInTarget || existingActiveGrantKeys.has(activeKey))) {
        skippedCounts.secret_grants++;
        conflicts.push({ entity: "secret_grant", id: `${g.key_name}->${g.target_env_name}`, reason: "already_exists" });
        continue;
      }
      if (commit) {
        db.run(
          `INSERT INTO secret_grants
             (grant_id, network_id, vault_key, target_type, target_id, target_env_name, delivery_mode,
              usage_scope, status, synced_version, dispatched_version, granted_by, expires_at, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'active', 0, 0, ?9, ?10, ?11, ?12)`,
          [
            mapped.id, targetNetworkId, g.key_name, g.target_type, mappedTargetId, g.target_env_name,
            g.delivery_mode ?? null, g.usage_scope === "broker_deploy_vercel" ? "broker_deploy_vercel" : "runtime_env",
            actor.userId, g.expires_at ?? null, Number(g.created_at || nowMs), Number(g.updated_at || nowMs),
          ],
        );
      }
      existingActiveGrantKeys.add(activeKey);
      importedCounts.secret_grants++;
    }
  };

  if (dryRun) {
    runImportPass(false);
  } else {
    db.transaction(() => {
      runImportPass(true);
    });
  }

  const summary: Record<string, number> = {
    departments: data.departments.length,
    org_goals: data.org_goals.length,
    org_goals_history: data.org_goals_history.length,
    projects: data.projects.length,
    network_tags: data.network_tags.length,
    network_tag_nodes: data.network_tag_nodes.length,
    members: data.members.length,
    nodes: data.nodes.length,
    requirements: data.requirements.length,
    requirement_checklists: data.requirement_checklists.length,
    requirement_comments: data.requirement_comments.length,
    requirement_events: data.requirement_events.length,
    tasks: data.tasks.length,
    scheduled_tasks: data.scheduled_tasks.length,
    skills: data.skills.length,
    team_rules: data.team_rules.length,
    secret_grants: data.secret_inventory.grants.length,
    secret_keys_to_refill: secretKeysToRefill.length,
  };

  return {
    ok: true,
    dry_run: dryRun,
    mode,
    target_network_id: targetNetworkId,
    source_scope: bundle.scope,
    source_network_id: sliced.sourceNetworkId,
    bundle_format: BUNDLE_FORMAT,
    bundle_sha256: bundle.sha256,
    summary,
    ...(dryRun
      ? { plan: { to_import: importedCounts, to_skip: skippedCounts } }
      : { imported: importedCounts, skipped: skippedCounts }),
    secret_keys_to_refill: secretKeysToRefill,
    conflicts,
    warnings,
  };
}

// ── HTTP Route Handler ───────────────────────────────────────────────────────

function resolveManagedNetwork(args: {
  db: DbAdapter;
  userId: string;
  isHubAdmin: boolean;
  requestedNetworkId: string | null;
}): { ok: true; networkId: string; role: string | null; networkName: string } | { ok: false; status: number; error: string } {
  const { db, userId, isHubAdmin, requestedNetworkId } = args;
  if (requestedNetworkId) {
    const role = getUserNetworkRole(userId, requestedNetworkId);
    if (!isHubAdmin && role !== "owner" && role !== "admin") {
      return { ok: false, status: 403, error: "network_admin_required" };
    }
    const net = db.get<{ network_id: string; network_name: string }>(
      "SELECT network_id, network_name FROM networks WHERE network_id = ?1",
      requestedNetworkId,
    );
    if (!net) return { ok: false, status: 404, error: "network_not_found" };
    return { ok: true, networkId: net.network_id, role, networkName: net.network_name };
  }

  const managed = db.all<{ network_id: string; network_name: string; role: string }>(
    `SELECT n.network_id, n.network_name, nm.role
       FROM network_members nm
       JOIN networks n ON n.network_id = nm.network_id
      WHERE nm.user_id = ?1 AND nm.role IN ('owner', 'admin')
      ORDER BY CASE WHEN nm.role = 'owner' THEN 0 ELSE 1 END, n.created_at ASC`,
    userId,
  );
  if (managed.length === 1) {
    return { ok: true, networkId: managed[0].network_id, role: managed[0].role, networkName: managed[0].network_name };
  }
  if (managed.length === 0) {
    if (isHubAdmin) {
      const allNets = db.all<{ network_id: string; network_name: string }>("SELECT network_id, network_name FROM networks ORDER BY created_at ASC LIMIT 2");
      if (allNets.length === 1) {
        return { ok: true, networkId: allNets[0].network_id, role: null, networkName: allNets[0].network_name };
      }
      return { ok: false, status: 400, error: "network_id_required" };
    }
    return { ok: false, status: 403, error: "network_admin_required" };
  }
  return { ok: false, status: 400, error: "network_id_required" };
}

export async function handleHubExportImportRequest(deps: HubExportImportDeps): Promise<Response> {
  const { req, url, rawToken, hubVersion, db, resolveToken, isHubAdminCredential, logAudit, clientIP } = deps;
  const maxBytes = deps.maxBundleBytes ?? MAX_HUB_BUNDLE_BYTES;

  if (req.method !== "POST") {
    return jsonResp({ ok: false, error: "method_not_allowed" }, 405);
  }

  const resolved = rawToken ? resolveToken(rawToken) : null;
  if (!resolved) {
    return jsonResp({ ok: false, error: rawToken ? "invalid_token" : "auth_required" }, 401);
  }
  if (resolved.networkId || resolved.isNodeChild) {
    return jsonResp({ ok: false, error: "user_token_required" }, 403);
  }

  const isHubAdmin = isHubAdminCredential(resolved);

  if (url.pathname === "/api/hub/export") {
    const rawBody = await readBoundedBytes(req, EXPORT_OPTION_BODY_MAX_BYTES);
    if (!rawBody.ok) return jsonResp({ ok: false, error: rawBody.error }, rawBody.status);
    let bodyObj: Record<string, unknown> = {};
    const text = rawBody.bytes.toString("utf8").trim();
    if (text) {
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return jsonResp({ ok: false, error: "invalid_json" }, 400);
        }
        bodyObj = parsed as Record<string, unknown>;
      } catch {
        return jsonResp({ ok: false, error: "invalid_json" }, 400);
      }
    }

    const scopeParam = bodyObj.scope === undefined ? "network" : String(bodyObj.scope);
    if (scopeParam !== "network" && scopeParam !== "hub") {
      return jsonResp({ ok: false, error: "invalid_scope" }, 400);
    }
    const includeTasks = bodyObj.include_tasks === undefined ? true : Boolean(bodyObj.include_tasks);
    const useGzip = bodyObj.gzip === undefined ? true : Boolean(bodyObj.gzip);
    const maxTasks = bodyObj.max_tasks === undefined ? DEFAULT_MAX_TASKS_EXPORT : Number(bodyObj.max_tasks);
    if (!Number.isFinite(maxTasks) || maxTasks < 0) {
      return jsonResp({ ok: false, error: "invalid_max_tasks" }, 400);
    }

    let targetNetworkId: string | null = null;
    let slug = "hub";
    if (scopeParam === "hub") {
      if (!isHubAdmin) return jsonResp({ ok: false, error: "hub_admin_required" }, 403);
    } else {
      const reqNetId = typeof bodyObj.network_id === "string" && bodyObj.network_id.trim()
        ? bodyObj.network_id.trim()
        : (url.searchParams.get("network_id")?.trim() || null);
      const managed = resolveManagedNetwork({
        db,
        userId: resolved.user.user_id,
        isHubAdmin,
        requestedNetworkId: reqNetId,
      });
      if (!managed.ok) return jsonResp({ ok: false, error: managed.error }, managed.status);
      targetNetworkId = managed.networkId;
      slug = sanitizeSlug(managed.networkName || managed.networkId);
    }

    const built = buildHubExportBundle({
      db,
      scope: scopeParam,
      networkId: targetNetworkId,
      hubVersion,
      includeTasks,
      maxTasks,
      maxUncompressedBytes: maxBytes,
    });
    if (!built.ok) return jsonResp({ ok: false, error: built.error }, built.status);

    const dateTag = built.bundle.exported_at.slice(0, 10).replace(/-/g, "");
    const ext = useGzip ? "anet-hub.json.gz" : "anet-hub.json";
    const filename = `anet-hub-${slug}-${dateTag}.${ext}`;
    const payload = useGzip ? gzipSync(Buffer.from(built.json, "utf8")) : Buffer.from(built.json, "utf8");

    logAudit?.(
      resolved.user.user_id,
      resolved.user.username,
      "hub_export",
      scopeParam,
      targetNetworkId ?? "hub",
      JSON.stringify({ scope: scopeParam, include_tasks: includeTasks, gzip: useGzip, counts: built.bundle.counts }),
      clientIP,
      targetNetworkId ?? undefined,
    );

    return new Response(payload, {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        "Content-Type": useGzip ? "application/gzip" : "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "X-ANet-Bundle-Format": BUNDLE_FORMAT,
        "X-ANet-Bundle-Sha256": built.bundle.sha256,
        "Access-Control-Expose-Headers": "Content-Disposition, X-ANet-Bundle-Format, X-ANet-Bundle-Sha256",
      },
    });
  }

  if (url.pathname === "/api/hub/import") {
    const dryRunParam = (url.searchParams.get("dry_run") ?? "0").trim().toLowerCase();
    const dryRun = dryRunParam === "1" || dryRunParam === "true";
    const modeParam = (url.searchParams.get("mode") ?? "merge").trim().toLowerCase();
    if (modeParam !== "merge" && modeParam !== "replace") {
      return jsonResp({ ok: false, error: "invalid_mode" }, 400);
    }
    const reqNetId = url.searchParams.get("network_id")?.trim()
      || req.headers.get("x-anet-target-network-id")?.trim()
      || null;
    const sourceNetId = url.searchParams.get("source_network_id")?.trim() || null;

    const managed = resolveManagedNetwork({
      db,
      userId: resolved.user.user_id,
      isHubAdmin,
      requestedNetworkId: reqNetId,
    });
    if (!managed.ok) return jsonResp({ ok: false, error: managed.error }, managed.status);

    const rawBody = await readBoundedBytes(req, maxBytes);
    if (!rawBody.ok) return jsonResp({ ok: false, error: rawBody.error }, rawBody.status);
    if (rawBody.bytes.byteLength === 0) {
      return jsonResp({ ok: false, error: "empty_bundle" }, 400);
    }

    const ct = (req.headers.get("content-type") ?? "").toLowerCase();
    const ce = (req.headers.get("content-encoding") ?? "").toLowerCase();
    const treatAsGzip =
      ct.includes("application/gzip") ||
      ct.includes("application/x-gzip") ||
      ce.includes("gzip") ||
      isGzipBuffer(rawBody.bytes);

    let jsonText: string;
    if (treatAsGzip) {
      const gunzipped = await gunzipBounded(rawBody.bytes, maxBytes);
      if (!gunzipped.ok) return jsonResp({ ok: false, error: gunzipped.error }, gunzipped.status);
      jsonText = gunzipped.text;
    } else {
      if (rawBody.bytes.byteLength > maxBytes) {
        return jsonResp({ ok: false, error: "bundle_too_large" }, 413);
      }
      jsonText = rawBody.bytes.toString("utf8");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      return jsonResp({ ok: false, error: "invalid_bundle_json" }, 400);
    }

    const validated = validateHubBundle(parsed);
    if (!validated.ok) return jsonResp({ ok: false, error: validated.error }, 400);

    const result = executeHubImport({
      db,
      bundle: validated.bundle,
      targetNetworkId: managed.networkId,
      sourceNetworkId: sourceNetId,
      mode: modeParam,
      dryRun,
      actor: {
        userId: resolved.user.user_id,
        username: resolved.user.username,
        isHubAdmin,
        targetRole: managed.role,
      },
    });
    if (!result.ok) {
      return jsonResp(
        { ok: false, error: result.error, ...(result.available_networks ? { available_networks: result.available_networks } : {}) },
        result.status,
      );
    }

    if (!dryRun) {
      logAudit?.(
        resolved.user.user_id,
        resolved.user.username,
        "hub_import",
        "network",
        managed.networkId,
        JSON.stringify({
          mode: modeParam,
          bundle_sha256: result.bundle_sha256,
          imported: result.imported,
          skipped: result.skipped,
          secret_keys_to_refill: result.secret_keys_to_refill.length,
        }),
        clientIP,
        managed.networkId,
      );
    }

    return jsonResp(result, 200);
  }

  return jsonResp({ ok: false, error: "not_found" }, 404);
}
