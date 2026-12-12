// #6140 — Local `AGENTS.md` / `CLAUDE.md` managed profile parser & mtime+size cache.
//
// Security & performance invariants:
//   1. Read-only, fail-silent: missing file, unreadable file, oversized file, or
//      absent/malformed managed block ALWAYS resolves to `null` — never throws and
//      never blocks node startup or heartbeat.
//   2. Zero-polling IO: cached strictly by `(mtimeMs, size)` from a single `statSync`.
//      No `readFileSync` or re-parse occurs unless the file's stat metadata changes.
//   3. Strict bounds: refuses files > 256 KiB, caps parsed block at 32 KiB, and
//      truncates every emitted string/array field so heartbeats stay tiny.
//   4. Zero host/secret leakage: from the `运行承载` line we ONLY extract an explicit
//      `逻辑绑定资产 ASSET-...` identifier (`asset_id`); hostnames, models, runtimes,
//      and secrets are never extracted or emitted.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";

export const MANAGED_PROFILE_MAX_FILE_BYTES = 256 * 1024;
export const MANAGED_PROFILE_MAX_BLOCK_CHARS = 32 * 1024;

const MAX_SHORT_LEN = 120;
const MAX_LONG_LEN = 600;
const MAX_LIST_ITEMS = 12;
const MAX_LIST_ITEM_LEN = 240;
const MAX_OKR_ITEMS = 10;
const MAX_OKR_ID_LEN = 32;
const MAX_OKR_TEXT_LEN = 240;

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const BEGIN_MARKER_RE = /<!--\s*ANET_MANAGED_PROFILE_BEGIN\b([^>]*?)-->/i;
const END_MARKER_RE = /<!--\s*ANET_MANAGED_PROFILE_END\s*-->/i;
const HEADING_RE = /^#{2,3}\s*(\d+)\.\s*(.*)$/;
const ASSET_ID_RE = /逻辑绑定资产\s*[:：]?\s*`?(ASSET-[A-Za-z0-9_-]{1,100})`?/;

export type ManagedProfileCategory = "DE" | "ME" | "TR" | "SYS";

export interface ManagedProfileOkr {
  id: string;
  text: string;
}

export interface ManagedProfileSnapshot {
  rev: number | null;
  employee_id: string | null;
  standard_name: string | null;
  category: ManagedProfileCategory | null;
  category_label: string | null;
  grade: string | null;
  grade_line: string | null;
  asset_id: string | null;
  human_sponsor: string | null;
  supervisor_emp_id: string | null;
  supervisor_alias: string | null;
  mission: string | null;
  dos: string[];
  donts: string[];
  contract: string | null;
  redline: string | null;
  okrs: ManagedProfileOkr[];
}

export type ManagedProfileRulesFileName = "CLAUDE.md" | "AGENTS.md";

/** Match `rules-file.ts`: Claude runtimes use `CLAUDE.md`, all other runtimes use `AGENTS.md`. */
export function managedProfileFileNameForRuntime(runtime: string | null | undefined): ManagedProfileRulesFileName {
  if (runtime === "claude" || runtime === "claude-agent-sdk" || runtime === "claude-code-cli") {
    return "CLAUDE.md";
  }
  return "AGENTS.md";
}

/** Resolve `<workDir>/<CLAUDE.md|AGENTS.md>` safely without caller-controlled path traversal. */
export function resolveManagedProfilePath(workDir: string, runtime: string | null | undefined): string {
  const base = path.resolve(workDir);
  const name = managedProfileFileNameForRuntime(runtime);
  const full = path.join(base, name);
  if (path.dirname(full) !== base || path.basename(full) !== name) {
    throw new Error(`managed profile path escaped workDir: ${full}`);
  }
  return full;
}

function sanitizeText(raw: string, maxLen: number): string {
  const cleaned = raw.replace(CONTROL_CHAR_RE, "").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trimEnd();
}

function sanitizeNullable(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const s = sanitizeText(raw, maxLen);
  return s.length > 0 ? s : null;
}

function stripOuterBackticks(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("`") && s.endsWith("`")) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function extractBacktickOrRaw(raw: string): string {
  const m = raw.match(/`([^`]+)`/);
  if (m && m[1] !== undefined) return m[1].trim();
  return stripOuterBackticks(raw);
}

const DIRECT_HUMAN_SUPERVISOR_RE = /^(?:人类直属管理|人类直接汇报|人类主管|人类直属|无|无上级|暂无|none|n\/a|-|—|null)$/i;

function isEmptyPlaceholder(value: string): boolean {
  return DIRECT_HUMAN_SUPERVISOR_RE.test(value.trim()) || value.trim() === "";
}

/**
 * Classify a Section 2 sub-heading or bullet label into `mission` / `dos` / `donts`.
 * IMPORTANT: `donts` MUST be checked before `dos` so labels like
 * `显式边界（明确不做什么）` / `明确不做什么` / `不做什么` never match `做什么`.
 */
function classifySection2Label(label: string): "mission" | "dos" | "donts" | null {
  const normalized = label.trim();
  if (!normalized) return null;
  if (normalized.includes("核心使命") || normalized.includes("使命")) return "mission";
  if (
    normalized.includes("显式边界") ||
    normalized.includes("明确不做什么") ||
    normalized.includes("不做什么") ||
    normalized.includes("明确不做") ||
    normalized.includes("不负责") ||
    normalized.includes("边界")
  ) {
    return "donts";
  }
  if (
    normalized.includes("你负责") ||
    normalized.includes("主要职责") ||
    normalized.includes("职责") ||
    normalized.includes("做什么")
  ) {
    return "dos";
  }
  return null;
}

function parseSection2SubHeading(trimmedLine: string): { kind: "mission" | "dos" | "donts"; value: string } | null {
  const hMatch = /^#{3,6}\s+(.+)$/.exec(trimmedLine);
  if (hMatch) {
    const heading = hMatch[1].replace(/[：:]\s*$/, "").replace(/\*\*/g, "").trim();
    const kind = classifySection2Label(heading);
    return kind ? { kind, value: "" } : null;
  }
  const boldMatch = /^\*\*([^*]{1,80})\*\*\s*[：:]?\s*(.*)$/.exec(trimmedLine);
  if (boldMatch) {
    const kind = classifySection2Label(boldMatch[1]);
    return kind ? { kind, value: boldMatch[2].trim() } : null;
  }
  return null;
}

function stripBulletPrefix(line: string): string {
  return line.replace(/^\s*(?:[-*•]|\d+[.)、])\s+/, "").trim();
}

function parseLabeledBullet(line: string): { label: string; value: string } | null {
  const m = line.match(/^\s*[-*•]\s*(?:\*\*)?([^：:*\n]+?)(?:\*\*)?\s*[：:]\s*(.*)$/);
  if (!m) return null;
  return {
    label: m[1].trim(),
    value: m[2].trim(),
  };
}

function parseSupervisorField(raw: string): { empId: string | null; alias: string | null } {
  const token = extractBacktickOrRaw(raw);
  if (isEmptyPlaceholder(token)) {
    return { empId: null, alias: null };
  }
  const withParen = token.match(/^([A-Za-z0-9._-]+)\s*[（(]([^）)]+)[）)]$/);
  if (withParen) {
    return {
      empId: sanitizeNullable(withParen[1], MAX_SHORT_LEN),
      alias: sanitizeNullable(withParen[2], MAX_SHORT_LEN),
    };
  }
  if (/^(?:DE|ME|TR|SYS)-[A-Za-z0-9._-]+$/i.test(token)) {
    return {
      empId: sanitizeNullable(token, MAX_SHORT_LEN),
      alias: null,
    };
  }
  return {
    empId: null,
    alias: sanitizeNullable(token, MAX_SHORT_LEN),
  };
}

/**
 * Pure parser for an `ANET_MANAGED_PROFILE_BEGIN ... END` block in `AGENTS.md` / `CLAUDE.md`.
 * Returns `null` when no valid managed profile block is present. Never throws.
 */
export function parseManagedProfile(content: string): ManagedProfileSnapshot | null {
  if (typeof content !== "string" || content.length === 0) return null;

  const beginMatch = BEGIN_MARKER_RE.exec(content);
  if (!beginMatch) return null;
  const bodyStart = beginMatch.index + beginMatch[0].length;
  const tail = content.slice(bodyStart);
  const endMatch = END_MARKER_RE.exec(tail);
  if (!endMatch) return null;

  const beginAttrs = beginMatch[1] ?? "";
  const revMatch = beginAttrs.match(/\brev\s*=\s*(\d{1,6})\b/i);
  const rev = revMatch ? Number.parseInt(revMatch[1], 10) : null;
  const attrEmpMatch = beginAttrs.match(/\bemployee_id\s*=\s*([A-Za-z0-9._-]{1,120})\b/i);
  const attrEmployeeId = attrEmpMatch ? sanitizeNullable(attrEmpMatch[1], MAX_SHORT_LEN) : null;

  const rawBlock = tail.slice(0, Math.min(endMatch.index, MANAGED_PROFILE_MAX_BLOCK_CHARS));
  const lines = rawBlock.split(/\r?\n/);

  // Partition block into numbered sections (e.g. `## 1.`, `## 2.`, ..., `## 5.`, `## 6.`).
  // Line-by-line scanning naturally supports zero blank lines between adjacent sections.
  const sections = new Map<number, string[]>();
  let currentSection: number | null = null;
  for (const line of lines) {
    const hm = HEADING_RE.exec(line.trim());
    if (hm) {
      currentSection = Number.parseInt(hm[1], 10);
      if (!sections.has(currentSection)) sections.set(currentSection, []);
      continue;
    }
    if (currentSection !== null) {
      sections.get(currentSection)!.push(line);
    }
  }

  let employee_id: string | null = attrEmployeeId;
  let standard_name: string | null = null;
  let category: ManagedProfileCategory | null = null;
  let category_label: string | null = null;
  let grade: string | null = null;
  let grade_line: string | null = null;
  let asset_id: string | null = null;
  let human_sponsor: string | null = null;
  let supervisor_emp_id: string | null = null;
  let supervisor_alias: string | null = null;

  // Section 1: 身份与编制
  for (const line of sections.get(1) ?? []) {
    const kv = parseLabeledBullet(line);
    if (!kv) continue;
    const { label, value } = kv;

    if (label.includes("数字工号")) {
      const id = extractBacktickOrRaw(value).split(/[\s（(]/)[0] ?? "";
      const cleanId = sanitizeNullable(id, MAX_SHORT_LEN);
      if (cleanId) employee_id = cleanId;
    } else if (label.includes("标准岗位名") || label === "岗位名") {
      standard_name = sanitizeNullable(extractBacktickOrRaw(value), MAX_SHORT_LEN);
    } else if (label.includes("编制类别")) {
      const catMatch = value.match(/^\s*`?(DE|ME|TR|SYS)`?\s*(?:[（(]([^）)]+)[）)])?/i);
      if (catMatch) {
        category = catMatch[1].toUpperCase() as ManagedProfileCategory;
        category_label = sanitizeNullable(catMatch[2], MAX_SHORT_LEN);
      }
    } else if (label.includes("职级")) {
      const parts = value.split(/[｜|]/).map((p) => stripOuterBackticks(p)).filter(Boolean);
      if (parts[0]) grade = sanitizeNullable(parts[0], MAX_SHORT_LEN);
      if (parts[1]) grade_line = sanitizeNullable(parts[1], MAX_SHORT_LEN);
    } else if (label.includes("双责任人") || label.includes("责任人")) {
      const parts = value.split(/[｜|]/);
      for (const part of parts) {
        const trimmed = part.trim();
        const sponsorMatch = trimmed.match(/人类主管\s*[:：]?\s*(.+)$/);
        if (sponsorMatch) {
          const sp = extractBacktickOrRaw(sponsorMatch[1]);
          human_sponsor = isEmptyPlaceholder(sp) ? null : sanitizeNullable(sp, MAX_SHORT_LEN);
          continue;
        }
        const supMatch = trimmed.match(/(?:直属)?上级\s*[:：]?\s*(.+)$/);
        if (supMatch) {
          const parsed = parseSupervisorField(supMatch[1]);
          supervisor_emp_id = parsed.empId;
          supervisor_alias = parsed.alias;
        }
      }
    } else if (label.includes("运行承载") || label.includes("绑定资产")) {
      // Strictly extract ONLY `逻辑绑定资产 ASSET-...`; never extract host/model/runtime metadata.
      const am = value.match(ASSET_ID_RE);
      if (am && am[1]) {
        asset_id = sanitizeNullable(am[1], MAX_SHORT_LEN);
      }
    }
  }

  // Section 2: 岗位使命与职责边界
  let mission: string | null = null;
  const dos: string[] = [];
  const donts: string[] = [];
  let activeList: "mission" | "dos" | "donts" | null = null;
  const applySection2Inline = (kind: "mission" | "dos" | "donts", value: string): void => {
    if (!value) return;
    if (kind === "mission") {
      mission = sanitizeNullable(value, MAX_LONG_LEN);
    } else if (kind === "dos" && dos.length < MAX_LIST_ITEMS) {
      const inlineItem = sanitizeNullable(value, MAX_LIST_ITEM_LEN);
      if (inlineItem) dos.push(inlineItem);
    } else if (kind === "donts" && donts.length < MAX_LIST_ITEMS) {
      const inlineItem = sanitizeNullable(value, MAX_LIST_ITEM_LEN);
      if (inlineItem) donts.push(inlineItem);
    }
  };

  for (const line of sections.get(2) ?? []) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const subHeading = parseSection2SubHeading(trimmed);
    if (subHeading) {
      activeList = subHeading.kind;
      applySection2Inline(subHeading.kind, subHeading.value);
      continue;
    }

    // Top-level bullet (0 or 1 leading spaces) switches sub-section.
    const isTopLevelBullet = /^\s{0,1}[-*•]\s*(?:\*\*)?/.test(line);
    const kv = isTopLevelBullet ? parseLabeledBullet(line) : null;
    if (kv) {
      const kind = classifySection2Label(kv.label);
      if (kind) {
        activeList = kind;
        applySection2Inline(kind, kv.value);
        continue;
      }
      activeList = null;
      continue;
    }

    if (activeList === "dos" && dos.length < MAX_LIST_ITEMS) {
      const item = sanitizeNullable(stripBulletPrefix(trimmed), MAX_LIST_ITEM_LEN);
      if (item) dos.push(item);
    } else if (activeList === "donts" && donts.length < MAX_LIST_ITEMS) {
      const item = sanitizeNullable(stripBulletPrefix(trimmed), MAX_LIST_ITEM_LEN);
      if (item) donts.push(item);
    } else if (activeList === "mission") {
      const extra = sanitizeNullable(stripBulletPrefix(trimmed), MAX_LONG_LEN);
      if (extra) mission = sanitizeNullable(mission ? `${mission} ${extra}` : extra, MAX_LONG_LEN);
    }
  }

  // Section 3: 上下游协作契约
  const contractLines = (sections.get(3) ?? [])
    .map((l) => stripBulletPrefix(l.trim()))
    .filter(Boolean);
  const contract = contractLines.length > 0 ? sanitizeNullable(contractLines.join("\n"), MAX_LONG_LEN) : null;

  // Section 4: 安全与诚信红线
  const redlineLines = (sections.get(4) ?? [])
    .map((l) => stripBulletPrefix(l.trim()))
    .filter(Boolean);
  const redline = redlineLines.length > 0 ? sanitizeNullable(redlineLines.join("\n"), MAX_LONG_LEN) : null;

  // Section 5: 当期 OKR
  const okrs: ManagedProfileOkr[] = [];
  for (const line of sections.get(5) ?? []) {
    if (okrs.length >= MAX_OKR_ITEMS) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    const krMatch = trimmed.match(/^(?:[-*•]|\d+[.)、])\s*(?:\*\*|`)?([A-Za-z][A-Za-z0-9_-]{0,31})(?:\*\*|`)?\s*[：:]\s*(.+)$/);
    if (krMatch) {
      const id = sanitizeNullable(krMatch[1], MAX_OKR_ID_LEN);
      const text = sanitizeNullable(krMatch[2], MAX_OKR_TEXT_LEN);
      if (id && text) {
        okrs.push({ id, text });
      }
      continue;
    }
    const bare = sanitizeNullable(stripBulletPrefix(trimmed), MAX_OKR_TEXT_LEN);
    if (bare) {
      okrs.push({ id: `KR${okrs.length + 1}`, text: bare });
    }
  }

  // Require at least one identity anchor so an empty/garbage block returns `null`.
  if (!employee_id && !standard_name) return null;

  return {
    rev: rev !== null && Number.isFinite(rev) ? rev : null,
    employee_id,
    standard_name,
    category,
    category_label,
    grade,
    grade_line,
    asset_id,
    human_sponsor,
    supervisor_emp_id,
    supervisor_alias,
    mission,
    dos,
    donts,
    contract,
    redline,
    okrs,
  };
}

export interface ManagedProfileReader {
  /** Read cached managed profile, re-reading disk ONLY when `(mtimeMs, size)` changed. Never throws. */
  read(): ManagedProfileSnapshot | null;
  /** Number of actual `readFileSync` calls performed (diagnostic / test hook). */
  getReadCount(): number;
}

/**
 * Create a lightweight `(mtimeMs + size)` cached reader for `<workDir>/<AGENTS.md|CLAUDE.md>`.
 * Zero background polling; performs a single `statSync` per heartbeat and reads disk only on change.
 */
export function createManagedProfileReader(opts: {
  workDir: string;
  runtime?: string | null;
  maxFileBytes?: number;
}): ManagedProfileReader {
  const maxBytes = opts.maxFileBytes ?? MANAGED_PROFILE_MAX_FILE_BYTES;
  let filePath: string | null = null;
  try {
    filePath = resolveManagedProfilePath(opts.workDir, opts.runtime);
  } catch {
    filePath = null;
  }

  let cache: { exists: boolean; mtimeMs: number; size: number; value: ManagedProfileSnapshot | null } | null = null;
  let readCount = 0;

  return {
    read(): ManagedProfileSnapshot | null {
      if (!filePath) return null;
      try {
        const st = statSync(filePath);
        if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
          cache = { exists: false, mtimeMs: -1, size: -1, value: null };
          return null;
        }
        if (cache && cache.exists && cache.mtimeMs === st.mtimeMs && cache.size === st.size) {
          return cache.value;
        }
        readCount += 1;
        const content = readFileSync(filePath, "utf8");
        const parsed = parseManagedProfile(content);
        cache = { exists: true, mtimeMs: st.mtimeMs, size: st.size, value: parsed };
        return parsed;
      } catch {
        cache = { exists: false, mtimeMs: -1, size: -1, value: null };
        return null;
      }
    },
    getReadCount(): number {
      return readCount;
    },
  };
}

/**
 * Spread helper for `report_status.config_snapshot`.
 * Completely omits `managed_profile` when `profile` is `null` so legacy nodes
 * incur zero heartbeat payload growth.
 */
export function managedProfileSnapshotField(
  profile: ManagedProfileSnapshot | null | undefined,
): { managed_profile: ManagedProfileSnapshot } | Record<string, never> {
  return profile ? { managed_profile: profile } : {};
}
