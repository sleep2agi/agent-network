// #5990 (parent #5989) — SkillHub full read/write/review, per-node skill
// install/uninstall doorbell control plane, network-wide Team Skills sync,
// submit-time secret scanning, and full-lifecycle audit query API.
//
// Shared single source of truth used by both HTTP routes (server.ts) and MCP
// tools (tools.ts). Supply-chain security invariants (ANet负责人 red lines):
//   1. Strict slug: ^[a-z0-9][a-z0-9-]{0,63}$ (lowercase alphanumeric + hyphen only; no '.' or '_').
//   2. Publishing requires human review; node tokens can ONLY submit `pending` and
//      cannot review ANY skill (including their own). Review, auto_sync_network,
//      archive, and install/uninstall on other nodes require human owner/admin;
//      a non-readonly node token may at most request self-install of a published skill.
//   3. Immutable versions with sha256 (`content_hash`); editing content requires a
//      new version; install & team-sync ONLY ever deliver `published` skills.
//   4. auto_sync_network defaults to 0 (off); APIs return target_node_count &
//      online_node_count so clients can confirm blast radius before enabling.
//   5. Submit-time secret scan (reusing redact-tokens.ts TOKEN_PATTERNS + extra
//      credential shapes) rejects secrets with exact 1-based line numbers (never
//      echoing secret values); enforces ≤ 256 KiB and SKILL_MAX_FILES = 1.
//   6. Full-lifecycle audit (submit / review / update / archive / install / uninstall
//      / node ack results) queryable via owner/admin read-only API.
//   7. Detail endpoint includes previous_published_content for review diffing.
import { createHash } from "node:crypto";
import { db, uuidv4 } from "./db.js";
import { countNetworkSessionSubscribers, pushEvent, pushEventToNetworkSessions } from "./push.js";
import { TOKEN_PATTERNS } from "./redact-tokens.js";
import { expireRulesFileRequest } from "./rules-file-timeout.js";
import { noteTerminalResultRead, sweepNodeRequestContent } from "./node-request-retention.js";

export const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SKILL_ID_RE = /^skill_[A-Za-z0-9_-]+$/;
export const SKILL_VERSION_RE = /^[0-9A-Za-z]+(?:[._-][0-9A-Za-z]+)*$/;
export const SKILL_CONTENT_MAX_BYTES = 256 * 1024;
export const SKILL_MAX_FILES = 1;
export const SKILL_NAME_MAX_CHARS = 120;
export const SKILL_DESC_MAX_CHARS = 1000;
export const SKILL_REVIEW_NOTE_MAX_CHARS = 1000;
export const SKILL_INSTALL_STALE_MS = 60_000;
export const SKILL_INSTALL_MAX_IN_FLIGHT = 8;

export type SkillStatus = "pending" | "published" | "rejected" | "archived";
export type SkillManageOp = "skill_install" | "skill_uninstall";

export const SKILLHUB_AUDIT_ACTIONS = [
  "skill_submit",
  "skill_review",
  "skill_update",
  "skill_archive",
  "node_skill_install",
  "node_skill_uninstall",
  "node_skill_install_result",
  "node_skill_uninstall_result",
] as const;

export type SkillHubAuditAction = (typeof SKILLHUB_AUDIT_ACTIONS)[number];

export interface SkillListItem {
  skill_id: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  status: SkillStatus;
  auto_sync_network: boolean;
  source_type: string;
  source_alias: string | null;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
  review_note: string | null;
}

export interface SkillDetailItem extends SkillListItem {
  content: string;
  content_hash: string;
}

export interface TeamSkillEntry {
  skill_id: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  content_hash: string;
  content: string;
  updated_at: string;
}

export interface NodeSkillTarget {
  node_id: string;
  alias: string;
  network_id: string;
  owner_user_id: string | null;
  created_by_grant_by: string | null;
}

export interface SecretScanFinding {
  line: number;
  kind: string;
  field?: "content" | "description";
}

export interface SkillHubAuditRecord {
  id: number;
  action: string;
  target_type: string | null;
  target_id: string | null;
  actor_user_id: string | null;
  actor_username: string | null;
  skill_id: string | null;
  slug: string | null;
  version: string | null;
  node_id: string | null;
  node_alias: string | null;
  decision: string | null;
  status: string | null;
  request_id: string | null;
  detail: Record<string, unknown>;
  created_at: string;
}

// High-signal credential shapes layered on top of redact-tokens.ts TOKEN_PATTERNS.
// Each regex captures a safe prefix/kind label in group 1 so errors name what was
// found + exact line number without EVER echoing the secret value itself.
const EXTRA_SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; label?: string }> = [
  { re: /\b(ctok_|dtok_)[A-Za-z0-9_-]{6,}/g },
  { re: /\b(gh[ousr]_)[A-Za-z0-9]{20,}/g },
  { re: /\b(glpat-)[A-Za-z0-9_-]{16,}/g },
  { re: /\b(AKIA)[0-9A-Z]{16}\b/g, label: "AWS_AKIA" },
  { re: /\b(AIza)[0-9A-Za-z_-]{35}\b/g, label: "GOOGLE_AIza" },
  { re: /(-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----)/g, label: "PRIVATE_KEY" },
];

function isObviousPlaceholderToken(fullMatch: string, prefix: string): boolean {
  const suffix = fullMatch.slice(prefix.length);
  if (!suffix) return true;
  if (/(.)\1{7,}/.test(suffix)) return true;
  const lower = suffix.toLowerCase();
  if (lower.includes("1234567890abcdef") || lower.includes("0123456789abcdef")) return true;
  if (/^(?:x+|example|placeholder|redacted|your[_-]?token|dummy|fake[_-]?key)$/i.test(suffix)) return true;
  return false;
}

/**
 * Scan skill text line-by-line for suspected credentials.
 * Reuses redact-tokens.ts TOKEN_PATTERNS + supply-chain credential shapes.
 * Returns exact 1-based line numbers and safe kind labels (never secret values).
 */
export function scanSkillContentForSecrets(content: string, description?: string): SecretScanFinding[] {
  const findings: SecretScanFinding[] = [];
  const seen = new Set<string>();
  const allPatterns: Array<{ re: RegExp; label?: string }> = [
    ...TOKEN_PATTERNS.map((re) => ({ re })),
    ...EXTRA_SECRET_PATTERNS,
  ];

  const scanText = (text: string, field: "content" | "description") => {
    const lines = text.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const lineNo = idx + 1;
      const line = lines[idx];
      for (const { re, label } of allPatterns) {
        const clone = new RegExp(re.source, re.flags);
        let match: RegExpExecArray | null;
        while ((match = clone.exec(line)) !== null) {
          const full = match[0];
          const prefix = match[1] ?? "";
          if (!label && isObviousPlaceholderToken(full, prefix)) continue;
          const kind = label ?? (prefix || "secret");
          const key = `${field}:${lineNo}:${kind}`;
          if (!seen.has(key)) {
            seen.add(key);
            findings.push(field === "content" ? { line: lineNo, kind } : { line: lineNo, kind, field });
          }
          if (findings.length >= 20) return;
        }
      }
    }
  };

  scanText(content, "content");
  if (findings.length < 20 && description) {
    scanText(description, "description");
  }
  return findings;
}

export function formatSecretRejection(findings: SecretScanFinding[]): {
  error: "skill_secret_detected";
  lines: number[];
  findings: SecretScanFinding[];
  message: string;
} {
  const lines = [...new Set(findings.map((f) => f.line))].sort((a, b) => a - b);
  const kinds = [...new Set(findings.map((f) => f.kind))];
  const message = `Skill content contains suspected secret(s) on line(s) ${lines.join(", ")} (${kinds.join(", ")}); remove credentials before submitting`;
  return { error: "skill_secret_detected", lines, findings, message };
}

export function isValidSkillSlug(raw: unknown): raw is string {
  return typeof raw === "string" && SKILL_SLUG_RE.test(raw);
}

export function isValidSkillId(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 200 && SKILL_ID_RE.test(raw);
}

export function isValidSkillVersion(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length >= 1 && raw.length <= 40 && SKILL_VERSION_RE.test(raw);
}

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function escapeLike(raw: string): string {
  return `%${raw.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export function getNetworkSyncNodeCounts(networkId: string): {
  target_node_count: number;
  online_node_count: number;
} {
  const onlineCount = countNetworkSessionSubscribers(networkId);
  const registeredCount = Number(
    db.get<{ cnt: number | string }>(
      "SELECT COUNT(*) AS cnt FROM nodes WHERE network_id = ?1",
      networkId,
    )?.cnt ?? 0,
  );
  return {
    target_node_count: Math.max(registeredCount, onlineCount),
    online_node_count: onlineCount,
  };
}

function toSkillListItem(r: any): SkillListItem {
  return {
    skill_id: String(r.skill_id),
    slug: String(r.slug),
    name: String(r.name),
    description: String(r.description ?? ""),
    version: String(r.version),
    status: r.status as SkillStatus,
    auto_sync_network: Boolean(Number(r.auto_sync_network ?? 0)),
    source_type: String(r.source_type),
    source_alias: r.source_alias ?? null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    reviewed_at: r.reviewed_at ?? null,
    review_note: r.review_note ?? null,
  };
}

function toSkillDetailItem(r: any): SkillDetailItem {
  return {
    ...toSkillListItem(r),
    content: String(r.content ?? ""),
    content_hash: String(r.content_hash ?? ""),
  };
}

const VALID_STATUS_FILTERS = new Set<SkillStatus>(["pending", "published", "rejected", "archived"]);

export function listSkillsHttp(opts: {
  networkId: string;
  reviewer: boolean;
  includePending?: boolean;
  statusFilter?: string | null;
  query?: string | null;
  limit?: number;
}): {
  ok: true;
  network_id: string;
  reviewer: boolean;
  pending_count: number;
  target_node_count: number;
  online_node_count: number;
  skills: SkillListItem[];
} {
  const { networkId, reviewer } = opts;
  const rawLimit = Number(opts.limit ?? 100);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 100;
  const includePending = !!opts.includePending && reviewer;
  const statusFilter = opts.statusFilter?.trim() || "";
  const query = opts.query?.trim() || "";

  const pendingCount = reviewer
    ? Number(
        db.get<{ cnt: number | string }>(
          "SELECT COUNT(*) AS cnt FROM skillhub_skills WHERE network_id = ?1 AND status = 'pending'",
          networkId,
        )?.cnt ?? 0,
      )
    : 0;
  const counts = reviewer
    ? getNetworkSyncNodeCounts(networkId)
    : { target_node_count: 0, online_node_count: 0 };

  // Plain members asking specifically for non-published statuses get empty list (never leak pending).
  if (!reviewer && statusFilter && statusFilter !== "published") {
    return {
      ok: true,
      network_id: networkId,
      reviewer,
      pending_count: 0,
      target_node_count: 0,
      online_node_count: 0,
      skills: [],
    };
  }

  const params: unknown[] = [networkId];
  let sql = `SELECT skill_id, slug, name, description, version, status, auto_sync_network,
                    source_type, source_alias, created_at, updated_at, reviewed_at, review_note
               FROM skillhub_skills WHERE network_id = ?1`;

  if (reviewer && statusFilter && VALID_STATUS_FILTERS.has(statusFilter as SkillStatus)) {
    params.push(statusFilter);
    sql += ` AND status = ?${params.length}`;
  } else if (!includePending) {
    sql += ` AND status = 'published'`;
  }

  if (query) {
    params.push(escapeLike(query));
    const like = db.dialect === "postgres" ? "ILIKE" : "LIKE";
    sql += ` AND (slug ${like} ?${params.length} ESCAPE '\\' OR name ${like} ?${params.length} ESCAPE '\\' OR description ${like} ?${params.length} ESCAPE '\\')`;
  }

  sql += ` ORDER BY updated_at DESC LIMIT ${limit}`;
  const rows = db.all<any>(sql, ...params).map(toSkillListItem);
  return {
    ok: true,
    network_id: networkId,
    reviewer,
    pending_count: pendingCount,
    target_node_count: counts.target_node_count,
    online_node_count: counts.online_node_count,
    skills: rows,
  };
}

export function findSkillNetwork(skillId: string): string | null {
  if (!isValidSkillId(skillId)) return null;
  const row = db.get<{ network_id: string }>(
    "SELECT network_id FROM skillhub_skills WHERE skill_id = ?1",
    skillId,
  );
  return row?.network_id ?? null;
}

export function getSkillDetailHttp(opts: {
  skillId: string;
  networkId: string;
  reviewer: boolean;
}):
  | {
      ok: true;
      network_id: string;
      reviewer: boolean;
      target_node_count: number;
      online_node_count: number;
      previous_published_content: string | null;
      previous_published_version: string | null;
      previous_published_skill_id: string | null;
      skill: SkillDetailItem;
    }
  | { ok: false; status: number; error: "skill_not_found" } {
  if (!isValidSkillId(opts.skillId)) {
    return { ok: false, status: 404, error: "skill_not_found" };
  }
  const row = db.get<any>(
    `SELECT skill_id, slug, name, description, version, content, content_hash, status, auto_sync_network,
            source_type, source_alias, created_at, updated_at, reviewed_at, review_note
       FROM skillhub_skills WHERE skill_id = ?1 AND network_id = ?2`,
    opts.skillId,
    opts.networkId,
  );
  if (!row) return { ok: false, status: 404, error: "skill_not_found" };
  if (row.status !== "published" && !opts.reviewer) {
    return { ok: false, status: 404, error: "skill_not_found" };
  }
  const prev = db.get<{ skill_id: string; version: string; content: string }>(
    `SELECT skill_id, version, content
       FROM skillhub_skills
      WHERE network_id = ?1 AND slug = ?2 AND status = 'published' AND skill_id != ?3
      ORDER BY updated_at DESC, skill_id DESC
      LIMIT 1`,
    opts.networkId,
    row.slug,
    opts.skillId,
  );
  const counts = opts.reviewer
    ? getNetworkSyncNodeCounts(opts.networkId)
    : { target_node_count: 0, online_node_count: 0 };
  return {
    ok: true,
    network_id: opts.networkId,
    reviewer: opts.reviewer,
    target_node_count: counts.target_node_count,
    online_node_count: counts.online_node_count,
    previous_published_content: prev ? String(prev.content) : null,
    previous_published_version: prev ? String(prev.version) : null,
    previous_published_skill_id: prev ? String(prev.skill_id) : null,
    skill: toSkillDetailItem(row),
  };
}

export type CreateSkillHttpResult =
  | {
      ok: true;
      httpStatus: 200 | 201;
      idempotent?: true;
      network_id: string;
      skill_id: string;
      status: SkillStatus;
      auto_sync_network: boolean;
      source_type: "user";
      source_alias: string | null;
      skill: SkillDetailItem;
      team_skills_revision?: string;
      notified_nodes?: number;
    }
  | {
      ok: false;
      httpStatus: number;
      error: string;
      message?: string;
      hint?: string;
      bytes?: number;
      max_bytes?: number;
      max_files?: number;
      lines?: number[];
      findings?: SecretScanFinding[];
    };

export function createSkillHttp(opts: {
  networkId: string;
  userId: string;
  username: string | null;
  reviewer: boolean;
  body: Record<string, unknown>;
}): CreateSkillHttpResult {
  const { networkId, userId, username, reviewer, body } = opts;

  if (body.files !== undefined) {
    if (!Array.isArray(body.files) || body.files.length > SKILL_MAX_FILES) {
      return {
        ok: false,
        httpStatus: 400,
        error: "too_many_files",
        max_files: SKILL_MAX_FILES,
        message: `SkillHub accepts at most ${SKILL_MAX_FILES} SKILL.md file per skill version`,
      };
    }
  }

  const rawSlug = typeof body.slug === "string" ? body.slug.trim() : "";
  if (!isValidSkillSlug(rawSlug)) {
    return {
      ok: false,
      httpStatus: 400,
      error: "invalid_slug",
      message: "slug must match ^[a-z0-9][a-z0-9-]{0,63}$ (lowercase letters, digits, hyphens only)",
    };
  }
  const rawName = typeof body.name === "string" ? body.name.trim() : "";
  if (!rawName || rawName.length > SKILL_NAME_MAX_CHARS) {
    return {
      ok: false,
      httpStatus: 400,
      error: "invalid_name",
      message: `name is required and must be at most ${SKILL_NAME_MAX_CHARS} characters`,
    };
  }
  if (body.description !== undefined && body.description !== null && typeof body.description !== "string") {
    return { ok: false, httpStatus: 400, error: "invalid_description", message: "description must be a string" };
  }
  const description = typeof body.description === "string" ? body.description.trim() : "";
  if (description.length > SKILL_DESC_MAX_CHARS) {
    return {
      ok: false,
      httpStatus: 400,
      error: "invalid_description",
      message: `description must be at most ${SKILL_DESC_MAX_CHARS} characters`,
    };
  }
  let version = "1.0.0";
  if (body.version !== undefined && body.version !== null) {
    if (typeof body.version !== "string") {
      return { ok: false, httpStatus: 400, error: "invalid_version", message: "version must be a string" };
    }
    const trimmedVer = body.version.trim();
    if (trimmedVer) {
      if (!isValidSkillVersion(trimmedVer)) {
        return {
          ok: false,
          httpStatus: 400,
          error: "invalid_version",
          message: "version must match ^[0-9A-Za-z]+(?:[._-][0-9A-Za-z]+)*$ (max 40 chars)",
        };
      }
      version = trimmedVer;
    }
  }
  if (typeof body.content !== "string" || body.content.trim().length === 0 || body.content.includes("\0")) {
    return {
      ok: false,
      httpStatus: 400,
      error: "invalid_content",
      message: "content must be a non-empty UTF-8 string without NUL bytes",
    };
  }
  const content = body.content;
  const contentBytes = Buffer.byteLength(content, "utf8");
  if (contentBytes > SKILL_CONTENT_MAX_BYTES) {
    return {
      ok: false,
      httpStatus: 413,
      error: "content_too_large",
      bytes: contentBytes,
      max_bytes: SKILL_CONTENT_MAX_BYTES,
    };
  }
  const secretFindings = scanSkillContentForSecrets(content, description);
  if (secretFindings.length > 0) {
    const rej = formatSecretRejection(secretFindings);
    return { ok: false, httpStatus: 422, ...rej };
  }
  if (body.auto_sync_network !== undefined && typeof body.auto_sync_network !== "boolean") {
    return { ok: false, httpStatus: 400, error: "invalid_auto_sync_network", message: "auto_sync_network must be a boolean" };
  }
  const wantAutoSync = body.auto_sync_network === true;
  if (wantAutoSync && !reviewer) {
    return {
      ok: false,
      httpStatus: 403,
      error: "skill_admin_required",
      message: "only network owners/admins can enable auto_sync_network",
    };
  }

  const contentHash = sha256Hex(content);
  const readExisting = () =>
    db.get<any>(
      `SELECT skill_id, slug, name, description, version, content, content_hash, status, auto_sync_network,
              source_type, source_alias, created_at, updated_at, reviewed_at, review_note
         FROM skillhub_skills WHERE network_id = ?1 AND slug = ?2 AND version = ?3`,
      networkId,
      rawSlug,
      version,
    );

  const existing = readExisting();
  if (existing) {
    if (existing.content_hash === contentHash) {
      const detail = toSkillDetailItem(existing);
      return {
        ok: true,
        httpStatus: 200,
        idempotent: true,
        network_id: networkId,
        skill_id: detail.skill_id,
        status: detail.status,
        auto_sync_network: detail.auto_sync_network,
        source_type: "user",
        source_alias: detail.source_alias,
        skill: detail,
      };
    }
    return {
      ok: false,
      httpStatus: 409,
      error: "skill_version_conflict",
      hint: "publish changed content under a new version",
    };
  }

  const skillId = `skill_${uuidv4()}`;
  const initialStatus: SkillStatus = reviewer ? "published" : "pending";
  const initialAutoSync = reviewer && wantAutoSync ? 1 : 0;

  try {
    db.transaction(() => {
      if (initialAutoSync === 1) {
        db.run(
          `UPDATE skillhub_skills SET auto_sync_network = 0, updated_at = datetime('now')
            WHERE network_id = ?1 AND slug = ?2 AND auto_sync_network = 1`,
          [networkId, rawSlug],
        );
      }
      db.run(
        `INSERT INTO skillhub_skills
         (skill_id, network_id, slug, name, description, version, content, content_hash, status, auto_sync_network,
          source_type, source_alias, created_by_user, reviewed_by_user, reviewed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'user', ?11, ?12, ?13, ${reviewer ? "datetime('now')" : "NULL"})`,
        [
          skillId,
          networkId,
          rawSlug,
          rawName,
          description,
          version,
          content,
          contentHash,
          initialStatus,
          initialAutoSync,
          username,
          userId,
          reviewer ? userId : null,
        ],
      );
      db.run(
        `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, network_id)
         VALUES (?1, ?2, 'skill_submit', 'skill', ?3, ?4, ?5)`,
        [
          userId,
          username,
          skillId,
          JSON.stringify({
            skill_id: skillId,
            slug: rawSlug,
            version,
            source_type: "user",
            status: initialStatus,
            auto_sync_network: initialAutoSync === 1,
          }),
          networkId,
        ],
      );
    });
  } catch (error: any) {
    if (!/unique|duplicate key/i.test(error?.message || "")) throw error;
    const winner = readExisting();
    if (!winner) throw error;
    if (winner.content_hash === contentHash) {
      const detail = toSkillDetailItem(winner);
      return {
        ok: true,
        httpStatus: 200,
        idempotent: true,
        network_id: networkId,
        skill_id: detail.skill_id,
        status: detail.status,
        auto_sync_network: detail.auto_sync_network,
        source_type: "user",
        source_alias: detail.source_alias,
        skill: detail,
      };
    }
    return {
      ok: false,
      httpStatus: 409,
      error: "skill_version_conflict",
      hint: "publish changed content under a new version",
    };
  }

  const created = db.get<any>(
    `SELECT skill_id, slug, name, description, version, content, content_hash, status, auto_sync_network,
            source_type, source_alias, created_at, updated_at, reviewed_at, review_note
       FROM skillhub_skills WHERE skill_id = ?1 AND network_id = ?2`,
    skillId,
    networkId,
  );
  const detail = toSkillDetailItem(created);

  let notifyMeta: { team_skills_revision?: string; notified_nodes?: number } = {};
  if (initialStatus === "published" && initialAutoSync === 1) {
    const pushed = notifyNetworkTeamSkillsUpdated(networkId, {
      skill_id: skillId,
      slug: rawSlug,
      reason: "skill_created",
    });
    notifyMeta = { team_skills_revision: pushed.revision, notified_nodes: pushed.notified_nodes };
  }

  return {
    ok: true,
    httpStatus: 201,
    network_id: networkId,
    skill_id: skillId,
    status: initialStatus,
    auto_sync_network: initialAutoSync === 1,
    source_type: "user",
    source_alias: username,
    skill: detail,
    ...notifyMeta,
  };
}

export type ReviewSkillCoreResult =
  | {
      ok: true;
      skill_id: string;
      status: "published" | "rejected";
      skill: SkillDetailItem;
    }
  | {
      ok: false;
      httpStatus: number;
      error: "skill_review_admin_required" | "invalid_decision" | "invalid_review_note" | "skill_not_found" | "skill_not_pending";
      status?: string;
    };

/** Shared by MCP `review_skill` and HTTP `POST /api/skills/:skill_id/review`. */
export function reviewSkillCore(opts: {
  networkId: string;
  skillId: string;
  decision: unknown;
  note?: unknown;
  userId: string | null;
  username: string | null;
  reviewer: boolean;
}): ReviewSkillCoreResult {
  if (!opts.reviewer) {
    return { ok: false, httpStatus: 403, error: "skill_review_admin_required" };
  }
  if (opts.decision !== "published" && opts.decision !== "rejected") {
    return { ok: false, httpStatus: 400, error: "invalid_decision" };
  }
  if (opts.note !== undefined && opts.note !== null && typeof opts.note !== "string") {
    return { ok: false, httpStatus: 400, error: "invalid_review_note" };
  }
  const cleanNote = typeof opts.note === "string" ? opts.note.trim() : "";
  if (cleanNote.length > SKILL_REVIEW_NOTE_MAX_CHARS) {
    return { ok: false, httpStatus: 400, error: "invalid_review_note" };
  }
  if (!isValidSkillId(opts.skillId)) {
    return { ok: false, httpStatus: 404, error: "skill_not_found" };
  }
  const row = db.get<{ status: string; slug: string; version: string }>(
    `SELECT status, slug, version FROM skillhub_skills WHERE skill_id = ?1 AND network_id = ?2`,
    opts.skillId,
    opts.networkId,
  );
  if (!row) return { ok: false, httpStatus: 404, error: "skill_not_found" };
  if (row.status !== "pending") {
    return { ok: false, httpStatus: 409, error: "skill_not_pending", status: row.status };
  }
  const updated = db.run(
    `UPDATE skillhub_skills SET status = ?1, review_note = ?2, reviewed_by_user = ?3,
     reviewed_at = datetime('now'), updated_at = datetime('now')
     WHERE skill_id = ?4 AND network_id = ?5 AND status = 'pending'`,
    [opts.decision, cleanNote || null, opts.userId || null, opts.skillId, opts.networkId],
  );
  if (updated.changes !== 1) {
    return { ok: false, httpStatus: 409, error: "skill_not_pending" };
  }
  db.run(
    `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, network_id)
     VALUES (?1, ?2, 'skill_review', 'skill', ?3, ?4, ?5)`,
    [
      opts.userId || null,
      opts.username || null,
      opts.skillId,
      JSON.stringify({
        skill_id: opts.skillId,
        slug: row.slug,
        version: row.version,
        decision: opts.decision,
        ...(cleanNote ? { review_note: cleanNote } : {}),
      }),
      opts.networkId,
    ],
  );
  const full = db.get<any>(
    `SELECT skill_id, slug, name, description, version, content, content_hash, status, auto_sync_network,
            source_type, source_alias, created_at, updated_at, reviewed_at, review_note
       FROM skillhub_skills WHERE skill_id = ?1 AND network_id = ?2`,
    opts.skillId,
    opts.networkId,
  );
  return {
    ok: true,
    skill_id: opts.skillId,
    status: opts.decision,
    skill: toSkillDetailItem(full),
  };
}

export type PatchSkillHttpResult =
  | {
      ok: true;
      network_id: string;
      skill: SkillDetailItem;
      team_skills_revision: string;
      notified_nodes: number;
      target_node_count: number;
      online_node_count: number;
    }
  | {
      ok: false;
      httpStatus: number;
      error: string;
      status?: string;
      message?: string;
    };

export function patchSkillHttp(opts: {
  networkId: string;
  skillId: string;
  userId: string;
  username: string | null;
  reviewer: boolean;
  body: Record<string, unknown>;
}): PatchSkillHttpResult {
  const { networkId, skillId, userId, username, reviewer, body } = opts;
  if (!reviewer) {
    return { ok: false, httpStatus: 403, error: "skill_admin_required", message: "network owner/admin required" };
  }
  if (!isValidSkillId(skillId)) {
    return { ok: false, httpStatus: 404, error: "skill_not_found" };
  }

  const hasAutoSync = Object.prototype.hasOwnProperty.call(body, "auto_sync_network") && body.auto_sync_network !== undefined;
  const hasStatus = Object.prototype.hasOwnProperty.call(body, "status") && body.status !== undefined;
  if (!hasAutoSync && !hasStatus) {
    return { ok: false, httpStatus: 400, error: "invalid_patch", message: "provide auto_sync_network and/or status" };
  }
  if (hasAutoSync && typeof body.auto_sync_network !== "boolean") {
    return { ok: false, httpStatus: 400, error: "invalid_auto_sync_network", message: "auto_sync_network must be a boolean" };
  }
  if (hasStatus && body.status !== "archived") {
    return { ok: false, httpStatus: 400, error: "invalid_status", message: "only status='archived' is supported" };
  }
  if (hasStatus && body.status === "archived" && body.auto_sync_network === true) {
    return { ok: false, httpStatus: 409, error: "skill_not_published", message: "cannot enable auto_sync_network while archiving" };
  }

  const existing = db.get<any>(
    `SELECT skill_id, slug, version, status, auto_sync_network FROM skillhub_skills WHERE skill_id = ?1 AND network_id = ?2`,
    skillId,
    networkId,
  );
  if (!existing) {
    return { ok: false, httpStatus: 404, error: "skill_not_found" };
  }

  const nextStatus: SkillStatus = hasStatus ? "archived" : (existing.status as SkillStatus);
  const wasAutoSync = Boolean(Number(existing.auto_sync_network ?? 0));
  const nextAutoSync = nextStatus === "archived"
    ? false
    : hasAutoSync
      ? (body.auto_sync_network as boolean)
      : wasAutoSync;

  if (nextAutoSync && nextStatus !== "published") {
    return {
      ok: false,
      httpStatus: 409,
      error: "skill_not_published",
      status: existing.status,
      message: "auto_sync_network can only be enabled on published skills",
    };
  }

  let clearedSiblings = 0;
  db.transaction(() => {
    if (nextAutoSync) {
      clearedSiblings = db.run(
        `UPDATE skillhub_skills SET auto_sync_network = 0, updated_at = datetime('now')
          WHERE network_id = ?1 AND slug = ?2 AND skill_id != ?3 AND auto_sync_network = 1`,
        [networkId, existing.slug, skillId],
      ).changes ?? 0;
    }
    db.run(
      `UPDATE skillhub_skills SET status = ?1, auto_sync_network = ?2, updated_at = datetime('now')
        WHERE skill_id = ?3 AND network_id = ?4`,
      [nextStatus, nextAutoSync ? 1 : 0, skillId, networkId],
    );
    const auditAction = nextStatus === "archived" && existing.status !== "archived" ? "skill_archive" : "skill_update";
    db.run(
      `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, network_id)
       VALUES (?1, ?2, ?3, 'skill', ?4, ?5, ?6)`,
      [
        userId,
        username,
        auditAction,
        skillId,
        JSON.stringify({
          skill_id: skillId,
          slug: existing.slug,
          version: existing.version,
          status: nextStatus,
          auto_sync_network: nextAutoSync,
          prev_status: existing.status,
          prev_auto_sync_network: wasAutoSync,
        }),
        networkId,
      ],
    );
  });

  const updatedRow = db.get<any>(
    `SELECT skill_id, slug, name, description, version, content, content_hash, status, auto_sync_network,
            source_type, source_alias, created_at, updated_at, reviewed_at, review_note
       FROM skillhub_skills WHERE skill_id = ?1 AND network_id = ?2`,
    skillId,
    networkId,
  );

  const wasActive = existing.status === "published" && wasAutoSync;
  const nowActive = nextStatus === "published" && nextAutoSync;
  const teamSkillsChanged = wasActive !== nowActive || clearedSiblings > 0;

  let revision: string;
  let notifiedNodes = 0;
  if (teamSkillsChanged) {
    const pushed = notifyNetworkTeamSkillsUpdated(networkId, {
      skill_id: skillId,
      slug: String(existing.slug),
      reason: nextStatus === "archived" ? "skill_archived" : nextAutoSync ? "auto_sync_enabled" : "auto_sync_disabled",
    });
    revision = pushed.revision;
    notifiedNodes = pushed.notified_nodes;
  } else {
    revision = listTeamSkillsForNetwork(networkId).revision;
  }
  const counts = getNetworkSyncNodeCounts(networkId);

  return {
    ok: true,
    network_id: networkId,
    skill: toSkillDetailItem(updatedRow),
    team_skills_revision: revision,
    notified_nodes: notifiedNodes,
    target_node_count: counts.target_node_count,
    online_node_count: counts.online_node_count,
  };
}

export function listTeamSkillsForNetwork(networkId: string): {
  ok: true;
  network_id: string;
  revision: string;
  skills: TeamSkillEntry[];
} {
  const rows = db.all<any>(
    `SELECT skill_id, slug, name, description, version, content_hash, content, updated_at
       FROM skillhub_skills
      WHERE network_id = ?1 AND status = 'published' AND auto_sync_network = 1
      ORDER BY slug ASC, updated_at DESC, skill_id ASC`,
    networkId,
  );
  // Deduplicate by slug (newest updated_at wins) so nodes never race two versions of the same slug.
  const seen = new Set<string>();
  const skills: TeamSkillEntry[] = [];
  for (const r of rows) {
    const slug = String(r.slug);
    if (seen.has(slug)) continue;
    seen.add(slug);
    skills.push({
      skill_id: String(r.skill_id),
      slug,
      name: String(r.name),
      description: String(r.description ?? ""),
      version: String(r.version),
      content_hash: String(r.content_hash),
      content: String(r.content),
      updated_at: String(r.updated_at),
    });
  }
  const canonical = skills.map((s) => [s.skill_id, s.slug, s.version, s.content_hash]);
  const revision = sha256Hex(JSON.stringify(canonical));
  return { ok: true, network_id: networkId, revision, skills };
}

export function notifyNetworkTeamSkillsUpdated(
  networkId: string,
  meta?: { skill_id?: string; slug?: string; reason?: string },
): { revision: string; notified_nodes: number } {
  const { revision } = listTeamSkillsForNetwork(networkId);
  const notified = pushEventToNetworkSessions(networkId, {
    type: "team_skills_updated",
    revision,
    ...(meta?.skill_id ? { skill_id: meta.skill_id } : {}),
    ...(meta?.slug ? { slug: meta.slug } : {}),
    ...(meta?.reason ? { reason: meta.reason } : {}),
  });
  return { revision, notified_nodes: notified };
}

// ── Per-node skill install / uninstall control plane (doorbell over node_rules_requests) ──

export function resolveNodeSkillTarget(nodeRef: string, networkId?: string | null): NodeSkillTarget | null {
  const ref = nodeRef.trim();
  if (!ref) return null;
  if (ref.startsWith("session:")) {
    if (!networkId) return null;
    const alias = ref.slice("session:".length);
    if (!alias) return null;
    const sess = db.get<{ alias: string; network_id: string | null }>(
      "SELECT alias, network_id FROM sessions WHERE alias = ?1 AND network_id = ?2 ORDER BY updated_at DESC LIMIT 1",
      alias,
      networkId,
    );
    if (!sess || !sess.network_id) return null;
    return { node_id: `session:${sess.alias}`, alias: sess.alias, network_id: sess.network_id, owner_user_id: null, created_by_grant_by: null };
  }
  const row = networkId
    ? db.get<NodeSkillTarget>(
        "SELECT node_id, alias, network_id, owner_user_id, created_by_grant_by FROM nodes WHERE node_id = ?1 AND network_id = ?2",
        ref,
        networkId,
      )
    : db.get<NodeSkillTarget>(
        "SELECT node_id, alias, network_id, owner_user_id, created_by_grant_by FROM nodes WHERE node_id = ?1",
        ref,
      );
  if (!row || !row.network_id) return null;
  return row;
}

/**
 * Supply-chain red line (#5990): installing/uninstalling skills on any node via
 * human login requires network owner/admin (or Hub admin). Plain members cannot
 * install or uninstall skills even on nodes they own.
 */
export function canManageNodeSkills(opts: {
  isAdmin: boolean;
  networkRole: string | null;
}): boolean {
  return opts.isAdmin || opts.networkRole === "owner" || opts.networkRole === "admin";
}

function expireStaleAndCheckQueue(nodeId: string, now: number): { ok: true } | { ok: false; existing_request_id: string; queue_depth: number } {
  const active = db.all<{ request_id: string; created_at: number; pulled_at: number | null }>(
    `SELECT request_id, created_at, pulled_at
       FROM node_rules_requests
      WHERE node_id = ?1 AND status IN ('pending', 'in_progress') AND op IN ('skill_install', 'skill_uninstall')
      ORDER BY created_at ASC`,
    nodeId,
  );
  const live: typeof active = [];
  for (const row of active) {
    const age = now - (row.pulled_at ?? row.created_at);
    if (age > SKILL_INSTALL_STALE_MS) {
      expireRulesFileRequest(row.request_id, now, `superseded after ${age}ms (> ${SKILL_INSTALL_STALE_MS}ms) — node did not answer`);
    } else {
      live.push(row);
    }
  }
  if (live.length >= SKILL_INSTALL_MAX_IN_FLIGHT) {
    return { ok: false, existing_request_id: live[0].request_id, queue_depth: live.length };
  }
  return { ok: true };
}

export type EnqueueNodeSkillResult =
  | {
      ok: true;
      request_id: string;
      node_id: string;
      op: SkillManageOp;
      skill_id?: string;
      slug: string;
      status: "pending";
      self_install?: boolean;
    }
  | {
      ok: false;
      httpStatus: number;
      error: string;
      message?: string;
      status?: string;
      existing_request_id?: string;
      queue_depth?: number;
    };

export function enqueueNodeSkillInstall(opts: {
  target: NodeSkillTarget;
  userId: string | null;
  username: string | null;
  tokenId: string | null;
  actorType?: "user" | "node";
  body: Record<string, unknown>;
}): EnqueueNodeSkillResult {
  const { target, userId, username, tokenId, body } = opts;
  const actorType = opts.actorType ?? "user";
  // Security red line: never accept arbitrary paths or client-supplied SKILL.md bodies.
  if (body.path !== undefined || body.content !== undefined) {
    return {
      ok: false,
      httpStatus: 400,
      error: "unexpected_payload_fields",
      message: "install accepts only skill_id; client-supplied path or content is forbidden",
    };
  }
  const skillId = body.skill_id;
  if (!isValidSkillId(skillId)) {
    return { ok: false, httpStatus: 400, error: "invalid_skill_id", message: "valid skill_id is required" };
  }
  const skill = db.get<any>(
    `SELECT skill_id, slug, name, description, version, content, content_hash, status, updated_at
       FROM skillhub_skills WHERE skill_id = ?1 AND network_id = ?2`,
    skillId,
    target.network_id,
  );
  if (!skill) {
    return { ok: false, httpStatus: 404, error: "skill_not_found" };
  }
  if (skill.status !== "published") {
    return {
      ok: false,
      httpStatus: 409,
      error: "skill_not_published",
      status: String(skill.status),
      message: "only published skills can be installed onto nodes",
    };
  }
  if (!isValidSkillSlug(skill.slug)) {
    return { ok: false, httpStatus: 400, error: "invalid_slug", message: "stored skill slug fails safety validation" };
  }
  const contentStr = String(skill.content ?? "");
  if (!contentStr || contentStr.includes("\0") || Buffer.byteLength(contentStr, "utf8") > SKILL_CONTENT_MAX_BYTES) {
    return { ok: false, httpStatus: 400, error: "invalid_skill_content" };
  }

  const now = Date.now();
  const queueCheck = expireStaleAndCheckQueue(target.node_id, now);
  if (!queueCheck.ok) {
    return {
      ok: false,
      httpStatus: 409,
      error: "request_in_flight",
      existing_request_id: queueCheck.existing_request_id,
      queue_depth: queueCheck.queue_depth,
    };
  }

  sweepNodeRequestContent(now);
  const requestId = `rf_${uuidv4()}`;
  const payload = JSON.stringify({
    skill_id: String(skill.skill_id),
    slug: String(skill.slug),
    name: String(skill.name),
    version: String(skill.version),
    description: String(skill.description ?? ""),
    content: contentStr,
    content_hash: String(skill.content_hash || sha256Hex(contentStr)),
    updated_at: String(skill.updated_at),
  });

  db.run(
    `INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, status, created_at, created_by_token)
     VALUES (?1, ?2, ?3, 'skill_install', ?4, 'pending', ?5, ?6)`,
    [requestId, target.node_id, target.network_id, payload, now, tokenId || userId || "unknown"],
  );
  db.run(
    `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, network_id)
     VALUES (?1, ?2, 'node_skill_install', 'node', ?3, ?4, ?5)`,
    [
      userId,
      username,
      target.node_id,
      JSON.stringify({
        request_id: requestId,
        skill_id: skill.skill_id,
        slug: skill.slug,
        version: skill.version,
        node_id: target.node_id,
        node_alias: target.alias,
        actor_type: actorType,
        self_install: actorType === "node",
      }),
      target.network_id,
    ],
  );
  pushEvent(target.alias, { type: "rules_file", request_id: requestId, op: "skill_install" }, target.network_id);

  return {
    ok: true,
    request_id: requestId,
    node_id: target.node_id,
    op: "skill_install",
    skill_id: String(skill.skill_id),
    slug: String(skill.slug),
    status: "pending",
    ...(actorType === "node" ? { self_install: true } : {}),
  };
}

export function enqueueNodeSkillUninstall(opts: {
  target: NodeSkillTarget;
  userId: string;
  username: string | null;
  tokenId: string | null;
  body: Record<string, unknown>;
}): EnqueueNodeSkillResult {
  const { target, userId, username, tokenId, body } = opts;
  if (body.path !== undefined || body.content !== undefined) {
    return {
      ok: false,
      httpStatus: 400,
      error: "unexpected_payload_fields",
      message: "uninstall accepts only slug; client-supplied path or content is forbidden",
    };
  }
  const slug = typeof body.slug === "string" ? body.slug.trim() : "";
  if (!isValidSkillSlug(slug)) {
    return {
      ok: false,
      httpStatus: 400,
      error: "invalid_slug",
      message: "slug must match ^[a-z0-9][a-z0-9-]{0,63}$ (lowercase letters, digits, hyphens only)",
    };
  }

  const now = Date.now();
  const queueCheck = expireStaleAndCheckQueue(target.node_id, now);
  if (!queueCheck.ok) {
    return {
      ok: false,
      httpStatus: 409,
      error: "request_in_flight",
      existing_request_id: queueCheck.existing_request_id,
      queue_depth: queueCheck.queue_depth,
    };
  }

  sweepNodeRequestContent(now);
  const requestId = `rf_${uuidv4()}`;
  const payload = JSON.stringify({ slug });

  db.run(
    `INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, status, created_at, created_by_token)
     VALUES (?1, ?2, ?3, 'skill_uninstall', ?4, 'pending', ?5, ?6)`,
    [requestId, target.node_id, target.network_id, payload, now, tokenId || userId || "unknown"],
  );
  db.run(
    `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, network_id)
     VALUES (?1, ?2, 'node_skill_uninstall', 'node', ?3, ?4, ?5)`,
    [
      userId,
      username,
      target.node_id,
      JSON.stringify({
        request_id: requestId,
        slug,
        node_id: target.node_id,
        node_alias: target.alias,
        actor_type: "user",
      }),
      target.network_id,
    ],
  );
  pushEvent(target.alias, { type: "rules_file", request_id: requestId, op: "skill_uninstall" }, target.network_id);

  return {
    ok: true,
    request_id: requestId,
    node_id: target.node_id,
    op: "skill_uninstall",
    slug,
    status: "pending",
  };
}

/** Record node execution result for skill_install / skill_uninstall acks into audit_log. */
export function recordNodeSkillAckAudit(opts: {
  networkId: string;
  nodeId: string;
  nodeAlias: string;
  op: SkillManageOp;
  requestId: string;
  status: "done" | "failed";
  slug?: string | null;
  error?: string | null;
}): void {
  try {
    const action: SkillHubAuditAction = opts.op === "skill_install" ? "node_skill_install_result" : "node_skill_uninstall_result";
    db.run(
      `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, network_id)
       VALUES (NULL, ?1, ?2, 'node', ?3, ?4, ?5)`,
      [
        opts.nodeAlias,
        action,
        opts.nodeId,
        JSON.stringify({
          request_id: opts.requestId,
          node_id: opts.nodeId,
          node_alias: opts.nodeAlias,
          slug: opts.slug ?? null,
          status: opts.status,
          ...(opts.error ? { error: opts.error.slice(0, 500) } : {}),
        }),
        opts.networkId,
      ],
    );
  } catch {
    // Non-fatal: ack persistence already succeeded.
  }
}

export function getNodeSkillRequestStatus(opts: {
  target: NodeSkillTarget;
  requestId: string;
  requireCreatedByToken?: string | null;
  requireOp?: SkillManageOp | null;
}):
  | {
      ok: true;
      request_id: string;
      node_id: string;
      op: SkillManageOp;
      status: "pending" | "in_progress" | "done" | "failed" | "timeout";
      file_name: string | null;
      exists: boolean | null;
      result: unknown;
      error: string | null;
      timeout_reason: string | null;
      created_at: number;
      pulled_at: number | null;
      acked_at: number | null;
    }
  | { ok: false; httpStatus: number; error: "request_not_found" } {
  const row = db.get<any>(
    `SELECT request_id, node_id, network_id, op, status, file_name, file_exists, result_content, error,
            created_at, pulled_at, acked_at, created_by_token, timeout_reason
       FROM node_rules_requests WHERE request_id = ?1`,
    opts.requestId,
  );
  if (
    !row
    || row.network_id !== opts.target.network_id
    || row.node_id !== opts.target.node_id
    || (row.op !== "skill_install" && row.op !== "skill_uninstall")
    || (opts.requireOp && row.op !== opts.requireOp)
    || (opts.requireCreatedByToken && row.created_by_token !== opts.requireCreatedByToken)
  ) {
    return { ok: false, httpStatus: 404, error: "request_not_found" };
  }

  let status = String(row.status) as "pending" | "in_progress" | "done" | "failed" | "timeout";
  let error: string | null = row.error ?? null;
  let timeoutReason: string | null = row.timeout_reason ?? null;
  const now = Date.now();
  const ageMs = now - Number(row.pulled_at ?? row.created_at);
  if ((status === "pending" || status === "in_progress") && ageMs > SKILL_INSTALL_STALE_MS) {
    status = "timeout";
    const timeoutErr = `node did not answer within ${SKILL_INSTALL_STALE_MS}ms (offline, or running an older agent-node without skill_install support)`;
    expireRulesFileRequest(opts.requestId, now, timeoutErr);
    const refreshed = db.get<{ timeout_reason: string | null; error: string | null }>(
      "SELECT timeout_reason, error FROM node_rules_requests WHERE request_id = ?1",
      opts.requestId,
    );
    timeoutReason = refreshed?.timeout_reason ?? null;
    error = refreshed?.error ?? timeoutErr;
  }

  const terminal = status === "done" || status === "failed" || status === "timeout";
  if (terminal) {
    noteTerminalResultRead(opts.requestId, now);
  }

  let parsedResult: unknown = null;
  if (typeof row.result_content === "string" && row.result_content.length > 0) {
    try {
      parsedResult = JSON.parse(row.result_content);
    } catch {
      parsedResult = { raw: row.result_content };
    }
  }

  return {
    ok: true,
    request_id: String(row.request_id),
    node_id: String(row.node_id),
    op: row.op as SkillManageOp,
    status,
    file_name: row.file_name ?? null,
    exists: row.file_exists === null || row.file_exists === undefined ? null : Number(row.file_exists) === 1,
    result: parsedResult,
    error,
    timeout_reason: timeoutReason,
    created_at: Number(row.created_at),
    pulled_at: row.pulled_at == null ? null : Number(row.pulled_at),
    acked_at: row.acked_at == null ? null : Number(row.acked_at),
  };
}

// ── Full-lifecycle SkillHub audit query (owner/admin read-only, indexed via idx_audit_net_action_created) ──

const VALID_AUDIT_ACTIONS = new Set<string>(SKILLHUB_AUDIT_ACTIONS);

export function listSkillHubAudit(opts: {
  networkId: string;
  skillId?: string | null;
  nodeId?: string | null;
  action?: string | null;
  limit?: number;
}): { ok: true; network_id: string; count: number; audits: SkillHubAuditRecord[] } {
  const rawLimit = Number(opts.limit ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;
  const actions: readonly string[] = opts.action && VALID_AUDIT_ACTIONS.has(opts.action)
    ? [opts.action]
    : SKILLHUB_AUDIT_ACTIONS;

  const actionsPh = actions.map((_, i) => `?${i + 2}`).join(", ");
  const hasPostFilter = !!(opts.skillId?.trim() || opts.nodeId?.trim());
  const fetchLimit = hasPostFilter ? Math.min(500, limit * 5) : limit;
  const rows = db.all<{
    id: number | string;
    action: string;
    target_type: string | null;
    target_id: string | null;
    user_id: string | null;
    username: string | null;
    detail: string | null;
    created_at: string;
  }>(
    `SELECT id, action, target_type, target_id, user_id, username, detail, created_at
       FROM audit_log
      WHERE network_id = ?1
        AND action IN (${actionsPh})
      ORDER BY created_at DESC, id DESC
      LIMIT ?${actions.length + 2}`,
    opts.networkId,
    ...actions,
    fetchLimit,
  );

  const filterSkillId = opts.skillId?.trim() || null;
  const filterNodeId = opts.nodeId?.trim() || null;
  const out: SkillHubAuditRecord[] = [];
  for (const r of rows) {
    let d: Record<string, unknown> = {};
    if (r.detail) {
      try {
        const parsed = JSON.parse(r.detail);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) d = parsed as Record<string, unknown>;
      } catch {}
    }
    const skillId = typeof d.skill_id === "string"
      ? d.skill_id
      : r.target_type === "skill" ? (r.target_id ?? null) : null;
    const nodeId = typeof d.node_id === "string"
      ? d.node_id
      : r.target_type === "node" ? (r.target_id ?? null) : null;

    if (filterSkillId && skillId !== filterSkillId) continue;
    if (filterNodeId && nodeId !== filterNodeId) continue;

    out.push({
      id: Number(r.id),
      action: r.action,
      target_type: r.target_type ?? null,
      target_id: r.target_id ?? null,
      actor_user_id: r.user_id ?? null,
      actor_username: r.username ?? null,
      skill_id: skillId,
      slug: typeof d.slug === "string" ? d.slug : null,
      version: typeof d.version === "string" ? d.version : null,
      node_id: nodeId,
      node_alias: typeof d.node_alias === "string" ? d.node_alias : null,
      decision: typeof d.decision === "string" ? d.decision : null,
      status: typeof d.status === "string" ? d.status : null,
      request_id: typeof d.request_id === "string" ? d.request_id : null,
      detail: d,
      created_at: String(r.created_at),
    });
    if (out.length >= limit) break;
  }

  return { ok: true, network_id: opts.networkId, count: out.length, audits: out };
}
