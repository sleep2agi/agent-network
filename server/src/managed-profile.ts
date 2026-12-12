// #6140 — Pure parser & sanitizer for `AGENTS.md` ANET_MANAGED_PROFILE blocks,
// `report_status.config_snapshot.managed_profile` snapshots, and node
// performance payloads.
//
// Invariants:
//   - Zero DB / I/O access; deterministic and strictly linear-time (no ReDoS).
//   - Bounded input size (32 KiB max) and bounded per-field output lengths.
//   - Pure-text sanitization: removes HTML tags/comments and control chars while
//     preserving math comparisons such as `P99 < 120ms` and `幻觉率 < 1%`.
//   - Phase-1 boundary: NEVER exposes host/model/runtime execution-layer fields
//     (only extracts `asset_id` when `ASSET-...` is present).

import { parseHubTimestamp } from "./hub-timestamp.js";

export const MANAGED_PROFILE_MAX_BYTES = 32 * 1024;
export const PERFORMANCE_MAX_BYTES = 32 * 1024;
export const PERFORMANCE_MAX_DIMENSIONS = 10;

export type ManagedProfileCategory = "DE" | "ME" | "TR" | "SYS";
export type PerformanceTier = "S" | "A" | "B" | "C" | "D";

export interface ManagedProfileOkr {
  id: string;
  text: string;
}

export interface ManagedProfileGovernance {
  rev: number;
  employee_id: string;
  standard_name: string | null;
  category: ManagedProfileCategory | null;
  category_label: string | null;
  grade: string | null;
  grade_line: string | null;
  asset_id: string | null;
  human_sponsor: string | null;
  supervisor_emp_id: string | null;
  supervisor_alias: string | null;
  supervisor_node_id?: string | null;
  mission: string | null;
  dos: string[];
  donts: string[];
  contract: string | null;
  redline: string | null;
  okrs: ManagedProfileOkr[];
}

export interface PerformanceDimension {
  name: string;
  weight: number;
  score: number;
}

export interface NodePerformance {
  period: string;
  score: number;
  tier: PerformanceTier;
  fpy: number | null;
  dimensions: PerformanceDimension[];
  audit_summary: string | null;
  weekly_review_patch: string | null;
  updated_at: string;
}

const VALID_CATEGORIES = new Set<ManagedProfileCategory>(["DE", "ME", "TR", "SYS"]);
const DEFAULT_CATEGORY_LABELS: Record<ManagedProfileCategory, string> = {
  DE: "业务/职能正式编",
  ME: "算力/机房资产编",
  TR: "临时/试用编",
  SYS: "系统/运维编",
};
const VALID_TIERS = new Set<PerformanceTier>(["S", "A", "B", "C", "D"]);

const EMPLOYEE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;
const ASSET_ID_RE = /^ASSET-[A-Za-z0-9._-]{1,64}$/;
const ASSET_ID_IN_TEXT_RE = /(?:逻辑绑定资产\s*[:：]?\s*)?(ASSET-[A-Za-z0-9._-]{1,64})/;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// Match HTML comments or actual HTML tags (`<tag...>` / `</tag>`), leaving math
// inequalities like `P99 < 120ms` or `幻觉率 < 1%` untouched.
const HTML_COMMENT_RE = /<!--[^-]{0,512}-->/g;
const HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9:-]{0,32}(?:\s[^>\n]{0,200})?\/?>/g;
const SCRIPT_STYLE_OPEN_RE = /<(script|style)(?:\s[^>\n]{0,200})?>/i;
const DIRECT_HUMAN_SUPERVISOR_RE = /^(?:人类直属管理|人类直接汇报|人类主管|人类直属|无|无上级|none|n\/a|-|—)$/i;

/** Strip script/style blocks linearly (no backtracking regex), HTML tags, and control chars. */
function stripHtmlLinear(input: string): string {
  let s = input;
  // Remove <script>...</script> and <style>...</style> contents via indexOf loop.
  for (const tag of ["script", "style"] as const) {
    let safety = 0;
    while (safety++ < 32) {
      const m = SCRIPT_STYLE_OPEN_RE.exec(s);
      if (!m) break;
      const openIdx = m.index;
      const openTag = m[1].toLowerCase();
      if (openTag !== tag) {
        // Handle whichever tag matched first.
        const closeToken = `</${openTag}>`;
        const closeIdx = s.toLowerCase().indexOf(closeToken, openIdx + m[0].length);
        s = closeIdx >= 0
          ? s.slice(0, openIdx) + s.slice(closeIdx + closeToken.length)
          : s.slice(0, openIdx) + s.slice(openIdx + m[0].length);
        continue;
      }
      const closeToken = `</${tag}>`;
      const closeIdx = s.toLowerCase().indexOf(closeToken, openIdx + m[0].length);
      s = closeIdx >= 0
        ? s.slice(0, openIdx) + s.slice(closeIdx + closeToken.length)
        : s.slice(0, openIdx) + s.slice(openIdx + m[0].length);
    }
  }
  return s
    .replace(CONTROL_CHARS_RE, "")
    .replace(HTML_COMMENT_RE, "")
    .replace(HTML_TAG_RE, "");
}

function cleanInlineText(raw: string, maxLen: number): string {
  const stripped = stripHtmlLinear(raw)
    .replace(/\*\*([^*]{1,200})\*\*/g, "$1")
    .replace(/`([^`\n]{1,200})`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length > maxLen ? stripped.slice(0, maxLen).trimEnd() : stripped;
}

function cleanScalarField(raw: string, maxLen: number): string | null {
  const v = cleanInlineText(raw, maxLen);
  return v.length > 0 ? v : null;
}

function extractFirstBacktick(raw: string): string | null {
  const start = raw.indexOf("`");
  if (start < 0) return null;
  const end = raw.indexOf("`", start + 1);
  if (end <= start + 1) return null;
  return raw.slice(start + 1, end).trim() || null;
}

/**
 * Extract the substring between `ANET_MANAGED_PROFILE_BEGIN` and
 * `ANET_MANAGED_PROFILE_END` in strictly linear time, enforcing a 32 KiB cap.
 */
function extractManagedBlock(markdown: string): { headerAttrs: string; body: string } | null {
  if (typeof markdown !== "string" || markdown.length === 0) return null;
  // Cap total scan window safely so pathological multi-MB inputs never stall CPU.
  const scan = markdown.length > 256 * 1024 ? markdown.slice(0, 256 * 1024) : markdown;
  const beginPrefixIdx = scan.indexOf("ANET_MANAGED_PROFILE_BEGIN");
  if (beginPrefixIdx < 0) return null;
  const openCommentIdx = scan.lastIndexOf("<!--", beginPrefixIdx);
  if (openCommentIdx < 0 || beginPrefixIdx - openCommentIdx > 32) return null;
  const closeBeginIdx = scan.indexOf("-->", beginPrefixIdx);
  if (closeBeginIdx < 0 || closeBeginIdx - openCommentIdx > 512) return null;

  const headerAttrs = scan.slice(beginPrefixIdx + "ANET_MANAGED_PROFILE_BEGIN".length, closeBeginIdx).trim();
  const bodyStart = closeBeginIdx + 3;

  const endPrefixIdx = scan.indexOf("ANET_MANAGED_PROFILE_END", bodyStart);
  if (endPrefixIdx < 0) return null;
  const endCommentOpen = scan.lastIndexOf("<!--", endPrefixIdx);
  if (endCommentOpen < bodyStart || endPrefixIdx - endCommentOpen > 32) return null;
  const endCommentClose = scan.indexOf("-->", endPrefixIdx);
  if (endCommentClose < 0 || endCommentClose - endCommentOpen > 64) return null;

  const body = scan.slice(bodyStart, endCommentOpen);
  if (Buffer.byteLength(body, "utf8") > MANAGED_PROFILE_MAX_BYTES) {
    return null;
  }
  return { headerAttrs, body };
}

function parseHeaderAttrs(attrs: string): { rev: number; employeeId: string | null } {
  let rev = 1;
  let employeeId: string | null = null;
  const revMatch = /(?:^|\s)rev=(\d{1,6})(?:\s|$)/.exec(attrs);
  if (revMatch) {
    const parsed = Number.parseInt(revMatch[1], 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 100_000) rev = parsed;
  }
  const empMatch = /(?:^|\s)employee_id=([A-Za-z0-9][A-Za-z0-9._-]{1,63})(?:\s|$)/.exec(attrs);
  if (empMatch && EMPLOYEE_ID_RE.test(empMatch[1])) {
    employeeId = empMatch[1];
  }
  return { rev, employeeId };
}

/** Split block body into numbered `## N.` sections strictly at line-start `^##\s+`. */
function splitSections(body: string): Map<number, string[]> {
  const sections = new Map<number, string[]>();
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let currentNum: number | null = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("## ")) {
      const m = /^##\s+(\d+)\b/.exec(trimmed);
      currentNum = m ? Number.parseInt(m[1], 10) : null;
      if (currentNum !== null && !sections.has(currentNum)) {
        sections.set(currentNum, []);
      }
      continue;
    }
    if (currentNum !== null) {
      sections.get(currentNum)!.push(rawLine);
    }
  }
  return sections;
}

/** Extract `key` and `value` from `- **Key**：Value` style lines in section 1/2. */
function parseLabeledBullet(line: string): { label: string; value: string } | null {
  const t = line.trim();
  if (!t.startsWith("-") && !t.startsWith("*")) return null;
  const rest = t.slice(1).trim();
  const colonIdx = (() => {
    const full = rest.indexOf("：");
    const ascii = rest.indexOf(":");
    if (full < 0) return ascii;
    if (ascii < 0) return full;
    return Math.min(full, ascii);
  })();
  if (colonIdx <= 0 || colonIdx > 80) return null;
  const label = cleanInlineText(rest.slice(0, colonIdx), 64);
  const value = rest.slice(colonIdx + 1).trim();
  return label ? { label, value } : null;
}

function parseSupervisorToken(raw: string): { empId: string | null; alias: string | null } {
  const inner = cleanInlineText(extractFirstBacktick(raw) ?? raw, 160);
  if (!inner || DIRECT_HUMAN_SUPERVISOR_RE.test(inner)) {
    return { empId: null, alias: null };
  }
  // Pattern: `DE-KB-CMD-0001（知识库-团队负责人）` or `DE-KB-CMD-0001 (知识库-团队负责人)`
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]{1,63})\s*[（(]([^）)]{1,120})[）)]/.exec(inner);
  if (m && EMPLOYEE_ID_RE.test(m[1])) {
    const alias = cleanScalarField(m[2], 120);
    return { empId: m[1], alias };
  }
  if (EMPLOYEE_ID_RE.test(inner) && /^[A-Z]{2,4}-/.test(inner)) {
    return { empId: inner, alias: null };
  }
  return { empId: null, alias: cleanScalarField(inner, 120) };
}

function parseDualSponsors(rawValue: string): {
  human_sponsor: string | null;
  supervisor_emp_id: string | null;
  supervisor_alias: string | null;
} {
  let humanSponsor: string | null = null;
  let supervisorEmpId: string | null = null;
  let supervisorAlias: string | null = null;
  const parts = rawValue.split(/[｜|]/).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    if (part.includes("人类主管") || part.includes("人类责任") || /^human/i.test(part)) {
      const bt = extractFirstBacktick(part);
      const afterLabel = part.replace(/^.*?人类(?:主管|责任人?)\s*[:：]?\s*/, "").trim();
      humanSponsor = cleanScalarField(bt ?? afterLabel, 120);
    } else if (part.includes("上级") || part.includes("汇报")) {
      const bt = extractFirstBacktick(part);
      const afterLabel = part.replace(/^.*?(?:直属)?(?:上级|汇报对象?)\s*[:：]?\s*/, "").trim();
      const parsed = parseSupervisorToken(bt ?? afterLabel);
      supervisorEmpId = parsed.empId;
      supervisorAlias = parsed.alias;
    }
  }
  return {
    human_sponsor: humanSponsor,
    supervisor_emp_id: supervisorEmpId,
    supervisor_alias: supervisorAlias,
  };
}

function stripListPrefix(line: string): string {
  const t = line.trim();
  const num = /^\d+[.)、]\s+/.exec(t);
  if (num) return t.slice(num[0].length);
  const bul = /^[-*•]\s+/.exec(t);
  if (bul) return t.slice(bul[0].length);
  return t;
}

/**
 * Classify a Section 2 sub-heading or bullet label into `mission` / `dos` / `donts`.
 * IMPORTANT: `donts` MUST be checked before `dos`, because labels like
 * `显式边界（明确不做什么）` / `明确不做什么` / `不做什么` contain the substring `做什么`.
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

/** Parse a `### Subheading` or standalone `**Label**：value` line inside Section 2. */
function parseSection2SubHeading(trimmedLine: string): { kind: "mission" | "dos" | "donts"; value: string } | null {
  const hMatch = /^#{3,6}\s+(.+)$/.exec(trimmedLine);
  if (hMatch) {
    const heading = cleanInlineText(hMatch[1].replace(/[：:]\s*$/, ""), 80);
    const kind = classifySection2Label(heading);
    return kind ? { kind, value: "" } : null;
  }
  const boldMatch = /^\*\*([^*]{1,80})\*\*\s*[：:]?\s*(.*)$/.exec(trimmedLine);
  if (boldMatch) {
    const label = cleanInlineText(boldMatch[1], 80);
    const kind = classifySection2Label(label);
    return kind ? { kind, value: boldMatch[2].trim() } : null;
  }
  return null;
}

/**
 * Parse an `AGENTS.md` / `CLAUDE.md` file containing an
 * `<!-- ANET_MANAGED_PROFILE_BEGIN ... --> ... <!-- ANET_MANAGED_PROFILE_END -->`
 * block into a sanitized `ManagedProfileGovernance` object.
 * Returns `null` when absent, oversized (>32 KiB), or missing a valid `employee_id`.
 */
export function parseManagedProfile(markdown: string): ManagedProfileGovernance | null {
  const block = extractManagedBlock(markdown);
  if (!block) return null;

  const header = parseHeaderAttrs(block.headerAttrs);
  const sections = splitSections(block.body);

  let employeeId: string | null = header.employeeId;
  let standardName: string | null = null;
  let category: ManagedProfileCategory | null = null;
  let categoryLabel: string | null = null;
  let grade: string | null = null;
  let gradeLine: string | null = null;
  let assetId: string | null = null;
  let humanSponsor: string | null = null;
  let supervisorEmpId: string | null = null;
  let supervisorAlias: string | null = null;

  // Section 1: 身份与编制
  for (const line of sections.get(1) ?? []) {
    const kv = parseLabeledBullet(line);
    if (!kv) continue;
    const { label, value } = kv;
    if (label.includes("数字工号") || label.includes("工号")) {
      const candidate = cleanInlineText(extractFirstBacktick(value) ?? value.split(/[（(\s]/)[0] ?? "", 64);
      if (EMPLOYEE_ID_RE.test(candidate)) employeeId = candidate;
    } else if (label.includes("标准岗位名") || label.includes("岗位名")) {
      standardName = cleanScalarField(extractFirstBacktick(value) ?? value, 120);
    } else if (label.includes("编制类别") || label === "编制") {
      const cleaned = cleanInlineText(value, 120);
      const m = /^(DE|ME|TR|SYS)(?:\s*[（(]([^）)]{1,64})[）)])?/i.exec(cleaned);
      if (m) {
        const cat = m[1].toUpperCase() as ManagedProfileCategory;
        if (VALID_CATEGORIES.has(cat)) {
          category = cat;
          categoryLabel = cleanScalarField(m[2] ?? DEFAULT_CATEGORY_LABELS[cat], 64);
        }
      }
    } else if (label.includes("职级")) {
      const parts = value.split(/[｜|]/).map((p) => p.trim()).filter(Boolean);
      if (parts[0]) grade = cleanScalarField(extractFirstBacktick(parts[0]) ?? parts[0], 100);
      if (parts[1]) gradeLine = cleanScalarField(extractFirstBacktick(parts[1]) ?? parts[1], 100);
    } else if (label.includes("双责任人") || label.includes("责任人") || label.includes("汇报")) {
      const sponsors = parseDualSponsors(value);
      if (sponsors.human_sponsor) humanSponsor = sponsors.human_sponsor;
      if (sponsors.supervisor_emp_id !== null || sponsors.supervisor_alias !== null) {
        supervisorEmpId = sponsors.supervisor_emp_id;
        supervisorAlias = sponsors.supervisor_alias;
      }
    } else if (label.includes("运行承载") || label.includes("绑定资产") || label.includes("资产")) {
      // Phase-1 rule: extract ONLY logical `ASSET-...` identifier; never host/model/runtime.
      const m = ASSET_ID_IN_TEXT_RE.exec(value);
      if (m && ASSET_ID_RE.test(m[1])) {
        assetId = m[1];
      }
    }
  }

  if (!employeeId || !EMPLOYEE_ID_RE.test(employeeId)) {
    return null;
  }

  // Section 2: 岗位使命与职责边界
  let mission: string | null = null;
  const dos: string[] = [];
  const donts: string[] = [];
  let sec2Mode: "none" | "mission" | "dos" | "donts" = "none";
  const applySection2Inline = (kind: "mission" | "dos" | "donts", value: string): void => {
    if (!value) return;
    if (kind === "mission") {
      mission = cleanScalarField(value, 600);
    } else if (kind === "dos" && dos.length < 20) {
      const inline = cleanScalarField(value, 300);
      if (inline) dos.push(inline);
    } else if (kind === "donts" && donts.length < 20) {
      const inline = cleanScalarField(value, 300);
      if (inline) donts.push(inline);
    }
  };
  for (const line of sections.get(2) ?? []) {
    const t = line.trim();
    if (!t) continue;
    const subHeading = parseSection2SubHeading(t);
    if (subHeading) {
      sec2Mode = subHeading.kind;
      applySection2Inline(subHeading.kind, subHeading.value);
      continue;
    }
    const isTopLevelBullet = !line.startsWith("  ") && !line.startsWith("\t") && (t.startsWith("-") || t.startsWith("*") || t.startsWith("•"));
    if (isTopLevelBullet) {
      const kv = parseLabeledBullet(t);
      if (kv) {
        const kind = classifySection2Label(kv.label);
        if (kind) {
          sec2Mode = kind;
          applySection2Inline(kind, kv.value);
          continue;
        }
      }
    }
    const item = cleanScalarField(stripListPrefix(t), 300);
    if (!item) continue;
    if (sec2Mode === "dos" && dos.length < 20) {
      dos.push(item);
    } else if (sec2Mode === "donts" && donts.length < 20) {
      donts.push(item);
    } else if (sec2Mode === "mission") {
      mission = cleanScalarField(mission ? `${mission} ${item}` : item, 600);
    }
  }

  // Section 3: 上下游协作契约
  const sec3Parts: string[] = [];
  for (const line of sections.get(3) ?? []) {
    const item = cleanScalarField(stripListPrefix(line), 800);
    if (item) sec3Parts.push(item);
  }
  const contract = sec3Parts.length > 0 ? cleanScalarField(sec3Parts.join(" "), 800) : null;

  // Section 4: 安全与诚信红线
  const sec4Parts: string[] = [];
  for (const line of sections.get(4) ?? []) {
    const item = cleanScalarField(stripListPrefix(line), 800);
    if (item) sec4Parts.push(item);
  }
  const redline = sec4Parts.length > 0 ? cleanScalarField(sec4Parts.join(" "), 800) : null;

  // Section 5: 当期 OKR
  const okrs: ManagedProfileOkr[] = [];
  for (const line of sections.get(5) ?? []) {
    if (okrs.length >= 12) break;
    const t = line.trim();
    if (!t) continue;
    const stripped = stripListPrefix(t);
    const krMatch = /^(?:\*\*)?(KR\d{1,2}|O\d{1,2}|OKR\d{1,2})(?:\*\*)?\s*[:：]\s*(.+)$/i.exec(stripped);
    if (krMatch) {
      const text = cleanScalarField(krMatch[2], 300);
      if (text) okrs.push({ id: krMatch[1].toUpperCase(), text });
    } else {
      const text = cleanScalarField(stripped, 300);
      if (text) okrs.push({ id: `KR${okrs.length + 1}`, text });
    }
  }

  return {
    rev: header.rev,
    employee_id: employeeId,
    standard_name: standardName,
    category,
    category_label: categoryLabel,
    grade,
    grade_line: gradeLine,
    asset_id: assetId,
    human_sponsor: humanSponsor,
    supervisor_emp_id: supervisorEmpId,
    supervisor_alias: supervisorAlias,
    mission,
    dos,
    donts,
    contract,
    redline,
    okrs,
  };
}

function sanitizeStringList(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= maxItems) break;
    if (typeof item !== "string") continue;
    const clean = cleanScalarField(item, maxLen);
    if (clean) out.push(clean);
  }
  return out;
}

/**
 * Strictly sanitize a structured `config_snapshot.managed_profile` object
 * reported by `agent-node`. Never throws; returns `null` if invalid or missing
 * `employee_id`. Strips any unexpected/runtime-layer fields (host/model/etc.)
 * and never trusts `supervisor_node_id` from the node itself.
 */
export function sanitizeManagedProfileSnapshot(raw: unknown): ManagedProfileGovernance | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const empRaw = typeof obj.employee_id === "string" ? cleanInlineText(obj.employee_id, 64) : "";
  if (!empRaw || !EMPLOYEE_ID_RE.test(empRaw)) return null;

  const revRaw = obj.rev;
  const rev = typeof revRaw === "number" && Number.isInteger(revRaw) && revRaw >= 1 && revRaw <= 100_000
    ? revRaw
    : 1;

  let category: ManagedProfileCategory | null = null;
  if (typeof obj.category === "string") {
    const up = obj.category.trim().toUpperCase() as ManagedProfileCategory;
    if (VALID_CATEGORIES.has(up)) category = up;
  }

  const categoryLabel = typeof obj.category_label === "string"
    ? cleanScalarField(obj.category_label, 64)
    : (category ? DEFAULT_CATEGORY_LABELS[category] : null);

  let assetId: string | null = null;
  if (typeof obj.asset_id === "string") {
    const candidate = cleanInlineText(obj.asset_id, 80);
    if (ASSET_ID_RE.test(candidate)) assetId = candidate;
  }

  let supervisorEmpId: string | null = null;
  if (typeof obj.supervisor_emp_id === "string") {
    const candidate = cleanInlineText(obj.supervisor_emp_id, 64);
    if (EMPLOYEE_ID_RE.test(candidate)) supervisorEmpId = candidate;
  }

  let supervisorAlias: string | null = null;
  if (typeof obj.supervisor_alias === "string") {
    const candidate = cleanScalarField(obj.supervisor_alias, 120);
    if (candidate && !DIRECT_HUMAN_SUPERVISOR_RE.test(candidate)) {
      supervisorAlias = candidate;
    }
  }

  const okrs: ManagedProfileOkr[] = [];
  if (Array.isArray(obj.okrs)) {
    for (const item of obj.okrs) {
      if (okrs.length >= 12) break;
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const o = item as Record<string, unknown>;
      const id = typeof o.id === "string" ? cleanInlineText(o.id, 24) : "";
      const text = typeof o.text === "string" ? cleanScalarField(o.text, 300) : null;
      if (id && text) okrs.push({ id, text });
    }
  }

  return {
    rev,
    employee_id: empRaw,
    standard_name: typeof obj.standard_name === "string" ? cleanScalarField(obj.standard_name, 120) : null,
    category,
    category_label: categoryLabel,
    grade: typeof obj.grade === "string" ? cleanScalarField(obj.grade, 100) : null,
    grade_line: typeof obj.grade_line === "string" ? cleanScalarField(obj.grade_line, 100) : null,
    asset_id: assetId,
    human_sponsor: typeof obj.human_sponsor === "string" ? cleanScalarField(obj.human_sponsor, 120) : null,
    supervisor_emp_id: supervisorEmpId,
    supervisor_alias: supervisorAlias,
    mission: typeof obj.mission === "string" ? cleanScalarField(obj.mission, 600) : null,
    dos: sanitizeStringList(obj.dos, 20, 300),
    donts: sanitizeStringList(obj.donts, 20, 300),
    contract: typeof obj.contract === "string" ? cleanScalarField(obj.contract, 800) : null,
    redline: typeof obj.redline === "string" ? cleanScalarField(obj.redline, 800) : null,
    okrs,
  };
}

export type ValidatePerformanceResult =
  | { ok: true; performance: NodePerformance }
  | { ok: false; error: string; field?: string; message: string };

const ALLOWED_PERFORMANCE_KEYS = new Set([
  "period",
  "score",
  "tier",
  "fpy",
  "dimensions",
  "audit_summary",
  "weekly_review_patch",
  "updated_at",
  "network_id",
]);

/** Strictly validate and sanitize a `PUT /api/nodes/:node_id/performance` body. */
export function validateNodePerformance(
  raw: unknown,
  nowIso: string = new Date().toISOString(),
): ValidatePerformanceResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_performance", message: "request body must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_PERFORMANCE_KEYS.has(key)) {
      return { ok: false, error: "invalid_performance", field: key, message: `unknown field '${key}'` };
    }
  }

  const period = typeof obj.period === "string" ? cleanScalarField(obj.period, 64) : null;
  if (!period) {
    return { ok: false, error: "invalid_performance", field: "period", message: "period must be a non-empty string (1..64 chars)" };
  }

  if (typeof obj.score !== "number" || !Number.isFinite(obj.score) || obj.score < 0 || obj.score > 100) {
    return { ok: false, error: "invalid_performance", field: "score", message: "score must be a finite number between 0 and 100" };
  }

  if (typeof obj.tier !== "string" || !VALID_TIERS.has(obj.tier as PerformanceTier)) {
    return { ok: false, error: "invalid_performance", field: "tier", message: "tier must be one of S, A, B, C, D" };
  }

  let fpy: number | null = null;
  if (obj.fpy !== undefined && obj.fpy !== null) {
    if (typeof obj.fpy !== "number" || !Number.isFinite(obj.fpy) || obj.fpy < 0 || obj.fpy > 100) {
      return { ok: false, error: "invalid_performance", field: "fpy", message: "fpy must be a finite number between 0 and 100, or null" };
    }
    fpy = Math.round(obj.fpy * 10000) / 10000;
  }

  const dimensions: PerformanceDimension[] = [];
  if (obj.dimensions !== undefined && obj.dimensions !== null) {
    if (!Array.isArray(obj.dimensions)) {
      return { ok: false, error: "invalid_performance", field: "dimensions", message: "dimensions must be an array" };
    }
    if (obj.dimensions.length > PERFORMANCE_MAX_DIMENSIONS) {
      return {
        ok: false,
        error: "invalid_performance",
        field: "dimensions",
        message: `dimensions may contain at most ${PERFORMANCE_MAX_DIMENSIONS} items`,
      };
    }
    for (let i = 0; i < obj.dimensions.length; i++) {
      const d = obj.dimensions[i] as Record<string, unknown> | null;
      if (!d || typeof d !== "object" || Array.isArray(d)) {
        return { ok: false, error: "invalid_performance", field: `dimensions[${i}]`, message: "each dimension must be an object" };
      }
      const name = typeof d.name === "string" ? cleanScalarField(d.name, 64) : null;
      if (!name) {
        return { ok: false, error: "invalid_performance", field: `dimensions[${i}].name`, message: "dimension name must be a non-empty string (1..64 chars)" };
      }
      if (typeof d.weight !== "number" || !Number.isFinite(d.weight) || d.weight < 0 || d.weight > 100) {
        return { ok: false, error: "invalid_performance", field: `dimensions[${i}].weight`, message: "dimension weight must be a finite number between 0 and 100" };
      }
      if (typeof d.score !== "number" || !Number.isFinite(d.score) || d.score < 0 || d.score > 100) {
        return { ok: false, error: "invalid_performance", field: `dimensions[${i}].score`, message: "dimension score must be a finite number between 0 and 100" };
      }
      dimensions.push({
        name,
        weight: Math.round(d.weight * 10000) / 10000,
        score: Math.round(d.score * 100) / 100,
      });
    }
  }

  let auditSummary: string | null = null;
  if (obj.audit_summary !== undefined && obj.audit_summary !== null) {
    if (typeof obj.audit_summary !== "string" || obj.audit_summary.length > 2000) {
      return { ok: false, error: "invalid_performance", field: "audit_summary", message: "audit_summary must be a string up to 2000 chars" };
    }
    auditSummary = cleanScalarField(obj.audit_summary, 2000);
  }

  let weeklyReviewPatch: string | null = null;
  if (obj.weekly_review_patch !== undefined && obj.weekly_review_patch !== null) {
    if (typeof obj.weekly_review_patch !== "string" || obj.weekly_review_patch.length > 2000) {
      return { ok: false, error: "invalid_performance", field: "weekly_review_patch", message: "weekly_review_patch must be a string up to 2000 chars" };
    }
    weeklyReviewPatch = cleanScalarField(obj.weekly_review_patch, 2000);
  }

  let updatedAt = nowIso;
  if (obj.updated_at !== undefined && obj.updated_at !== null) {
    if (typeof obj.updated_at !== "string" || obj.updated_at.length === 0 || obj.updated_at.length > 40) {
      return { ok: false, error: "invalid_performance", field: "updated_at", message: "updated_at must be an ISO timestamp string (1..40 chars)" };
    }
    const trimmed = obj.updated_at.trim();
    const parsedMs = parseHubTimestamp(trimmed);
    if (parsedMs === null) {
      return { ok: false, error: "invalid_performance", field: "updated_at", message: "updated_at must be a valid ISO-8601 timestamp" };
    }
    updatedAt = trimmed;
  }

  return {
    ok: true,
    performance: {
      period,
      score: Math.round(obj.score * 100) / 100,
      tier: obj.tier as PerformanceTier,
      fpy,
      dimensions,
      audit_summary: auditSummary,
      weekly_review_patch: weeklyReviewPatch,
      updated_at: updatedAt,
    },
  };
}

/** Re-sanitize persisted performance JSON on read (defense in depth). */
export function parseStoredPerformance(rawJson: string | null | undefined): NodePerformance | null {
  if (typeof rawJson !== "string" || rawJson.length === 0) return null;
  try {
    const parsed = JSON.parse(rawJson);
    const res = validateNodePerformance(parsed);
    return res.ok ? res.performance : null;
  } catch {
    return null;
  }
}
