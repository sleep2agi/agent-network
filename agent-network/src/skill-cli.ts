// #5991 — `anet skill` CLI 子命令纯逻辑模块（list / install / uninstall / submit）。
//
// 安全边界：
//   - 复用 node-skills.ts 的严格 slug 校验（^[a-z0-9][a-z0-9-]{0,63}$）、sha256 落盘复检、
//     原子 rename、不跟随软链与「已有同名技能」保护；
//   - submit 仅接受普通文件且 <= 256 KiB（拒绝软链/设备文件），绝不打印任何凭据/Token。

import { promises as fs, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SKILL_DESCRIPTION_MAX,
  SKILL_FILE_MAX_BYTES,
  allKnownTeamSkillDests,
  installManagedSkill,
  isValidManagedSkillSlug,
  sha256Hex,
  teamSkillDests,
  uninstallManagedSkill,
  type ManagedSkillInstallResult,
  type ManagedSkillUninstallResult,
  type SkillContext,
  type TeamSkillDest,
} from "./node-skills";

export interface SkillFrontmatter {
  slug?: string;
  name?: string;
  description?: string;
  version?: string;
}

function unquoteYamlScalar(raw: string): string {
  const v = raw.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1).trim();
  }
  return v;
}

/** 解析 SKILL.md 顶部的 YAML frontmatter（支持 slug / name / version / description 含多行块）。 */
export function parseSkillFrontmatter(text: string): SkillFrontmatter {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return {};
  const fm = lines.slice(1, end);
  const out: SkillFrontmatter = {};
  for (let i = 0; i < fm.length; i++) {
    const m = /^(slug|name|version|description)\s*:\s*(.*)$/.exec(fm[i]!);
    if (!m) continue;
    const key = m[1] as keyof SkillFrontmatter;
    let v = m[2]!.trim();
    if (v === "|" || v === ">" || v === "|-" || v === ">-" || v === "") {
      const block: string[] = [];
      for (let j = i + 1; j < fm.length; j++) {
        const line = fm[j]!;
        if (/^\s+\S/.test(line)) block.push(line.trim());
        else if (line.trim() === "") block.push("");
        else break;
      }
      v = block.join(v.startsWith("|") ? "\n" : " ").trim();
    } else {
      v = unquoteYamlScalar(v);
    }
    if (!v) continue;
    if (key === "description" && v.length > SKILL_DESCRIPTION_MAX) {
      out.description = `${v.slice(0, SKILL_DESCRIPTION_MAX - 1)}…`;
    } else {
      out[key] = v;
    }
  }
  return out;
}

export interface SkillListFlags {
  json: boolean;
  publicOnly: boolean;
  verbose: boolean;
  network?: string;
  query?: string;
  error?: string;
}

export function parseSkillListArgs(rest: string[]): SkillListFlags {
  const out: SkillListFlags = { json: false, publicOnly: false, verbose: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--json") {
      out.json = true;
    } else if (a === "--public") {
      out.publicOnly = true;
    } else if (a === "--verbose" || a === "-v") {
      out.verbose = true;
    } else if (a === "--network" || a === "-n") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --network" };
      out.network = val;
    } else if (a === "--query" || a === "-q") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --query" };
      out.query = val;
    } else if (a.startsWith("-")) {
      return { ...out, error: `Unknown option: ${a}` };
    } else {
      return { ...out, error: `Unexpected argument: ${a}` };
    }
  }
  return out;
}

export interface SkillInstallFlags {
  slug?: string;
  version?: string;
  runtime?: string;
  network?: string;
  json: boolean;
  error?: string;
}

export function parseSkillInstallArgs(rest: string[]): SkillInstallFlags {
  const out: SkillInstallFlags = { json: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--json") {
      out.json = true;
    } else if (a === "--version" || a === "-V") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --version" };
      out.version = val;
    } else if (a === "--runtime" || a === "-r") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --runtime" };
      out.runtime = val;
    } else if (a === "--network" || a === "-n") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --network" };
      out.network = val;
    } else if (a.startsWith("-")) {
      return { ...out, error: `Unknown option: ${a}` };
    } else if (!out.slug) {
      out.slug = a;
    } else {
      return { ...out, error: `Unexpected argument: ${a}` };
    }
  }
  if (!out.slug) return { ...out, error: "Usage: anet skill install <slug> [--version <v>] [--runtime <rt>] [--json]" };
  if (!isValidManagedSkillSlug(out.slug)) {
    return { ...out, error: `Invalid skill slug "${out.slug}": must match ^[a-z0-9][a-z0-9-]{0,63}$` };
  }
  return out;
}

export interface SkillUninstallFlags {
  slug?: string;
  runtime?: string;
  json: boolean;
  error?: string;
}

export function parseSkillUninstallArgs(rest: string[]): SkillUninstallFlags {
  const out: SkillUninstallFlags = { json: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--json") {
      out.json = true;
    } else if (a === "--runtime" || a === "-r") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --runtime" };
      out.runtime = val;
    } else if (a.startsWith("-")) {
      return { ...out, error: `Unknown option: ${a}` };
    } else if (!out.slug) {
      out.slug = a;
    } else {
      return { ...out, error: `Unexpected argument: ${a}` };
    }
  }
  if (!out.slug) return { ...out, error: "Usage: anet skill uninstall <slug> [--runtime <rt>] [--json]" };
  if (!isValidManagedSkillSlug(out.slug)) {
    return { ...out, error: `Invalid skill slug "${out.slug}": must match ^[a-z0-9][a-z0-9-]{0,63}$` };
  }
  return out;
}

export interface SkillSubmitFlags {
  filePath?: string;
  slug?: string;
  name?: string;
  description?: string;
  version?: string;
  network?: string;
  json: boolean;
  error?: string;
}

export function parseSkillSubmitArgs(rest: string[]): SkillSubmitFlags {
  const out: SkillSubmitFlags = { json: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--json") {
      out.json = true;
    } else if (a === "--slug") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --slug" };
      out.slug = val;
    } else if (a === "--name") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --name" };
      out.name = val;
    } else if (a === "--version" || a === "-V") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --version" };
      out.version = val;
    } else if (a === "--description" || a === "-d") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --description" };
      out.description = val;
    } else if (a === "--network" || a === "-n") {
      const val = rest[++i];
      if (!val || val.startsWith("-")) return { ...out, error: "Missing value for --network" };
      out.network = val;
    } else if (a.startsWith("-")) {
      return { ...out, error: `Unknown option: ${a}` };
    } else if (!out.filePath) {
      out.filePath = a;
    } else {
      return { ...out, error: `Unexpected argument: ${a}` };
    }
  }
  if (!out.filePath) {
    return { ...out, error: "Usage: anet skill submit <path/to/SKILL.md> [--slug <slug>] [--name <name>] [--version <v>] [--json]" };
  }
  return out;
}

export interface HubSkillRecord {
  skill_id: string;
  slug: string;
  name?: string;
  description?: string;
  version: string;
  status?: string;
  auto_sync_network?: boolean | number;
  content?: string;
  content_hash?: string;
  updated_at?: string;
  created_at?: string;
}

export interface HubHttpClient {
  hubUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface HubResponse<T = any> {
  ok: boolean;
  status: number;
  body: T | null;
  error?: string;
}

async function hubRequest<T = any>(
  client: HubHttpClient,
  method: "GET" | "POST",
  urlPath: string,
  payload?: Record<string, unknown>,
): Promise<HubResponse<T>> {
  const doFetch = client.fetchImpl ?? fetch;
  const timeoutMs = client.timeoutMs ?? 20_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as any).unref?.();
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${client.token}`,
    };
    let bodyStr: string | undefined;
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyStr = JSON.stringify(payload);
    }
    const res = await doFetch(`${client.hubUrl.replace(/\/+$/, "")}${urlPath}`, {
      method,
      headers,
      body: bodyStr,
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as T | null;
    if (!res.ok) {
      const errCode = typeof (body as any)?.error === "string" ? (body as any).error.trim() : "";
      const errMsg = typeof (body as any)?.message === "string" ? (body as any).message.trim() : "";
      const combined = errCode && errMsg && errMsg !== errCode
        ? `${errCode}: ${errMsg}`
        : errCode || errMsg || `HTTP ${res.status}`;
      return { ok: false, status: res.status, body, error: combined };
    }
    return { ok: true, status: res.status, body };
  } catch (err: any) {
    const aborted = controller.signal.aborted;
    return {
      ok: false,
      status: 0,
      body: null,
      error: aborted ? `request timed out after ${timeoutMs}ms` : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function listHubSkills(
  client: HubHttpClient,
  opts: { networkId: string; query?: string },
): Promise<HubResponse<{ skills: HubSkillRecord[]; pending_count?: number }>> {
  const qs = new URLSearchParams();
  if (opts.networkId) qs.set("network_id", opts.networkId);
  if (opts.query) qs.set("query", opts.query);
  const res = await hubRequest<any>(client, "GET", `/api/skills?${qs.toString()}`);
  if (!res.ok) return res;
  const rawSkills = Array.isArray(res.body?.skills) ? (res.body.skills as HubSkillRecord[]) : [];
  return {
    ok: true,
    status: res.status,
    body: {
      skills: rawSkills,
      ...(typeof res.body?.pending_count === "number" ? { pending_count: res.body.pending_count } : {}),
    },
  };
}

export async function getHubSkillDetail(
  client: HubHttpClient,
  opts: { skillId: string; networkId: string },
): Promise<HubResponse<HubSkillRecord>> {
  const qs = new URLSearchParams();
  if (opts.networkId) qs.set("network_id", opts.networkId);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const res = await hubRequest<any>(client, "GET", `/api/skills/${encodeURIComponent(opts.skillId)}${suffix}`);
  if (!res.ok) return res;
  const skill = (res.body?.skill && typeof res.body.skill === "object" ? res.body.skill : res.body) as HubSkillRecord;
  return { ok: true, status: res.status, body: skill };
}

/** 检测本机已安装运行时的用户技能目录（仅返回父目录已存在的运行时，避免无故创建未安装运行时目录）。 */
export async function detectLocalRuntimeSkillDests(ctx: SkillContext): Promise<TeamSkillDest[]> {
  const all = allKnownTeamSkillDests(ctx);
  const detected: TeamSkillDest[] = [];
  for (const dest of all) {
    const parent = path.dirname(dest.dir);
    try {
      const st = await fs.stat(parent);
      if (st.isDirectory()) detected.push(dest);
    } catch {
      // 该运行时未在本机初始化，跳过
    }
  }
  return detected;
}

function pickSkillVersion(skills: HubSkillRecord[], slug: string, requestedVersion?: string): HubSkillRecord | null {
  const matches = skills.filter((s) => s && s.slug === slug && (!s.status || s.status === "published"));
  if (matches.length === 0) return null;
  if (requestedVersion) {
    return matches.find((s) => s.version === requestedVersion) ?? null;
  }
  return [...matches].sort((a, b) => {
    const ta = String(a.updated_at || a.created_at || "");
    const tb = String(b.updated_at || b.created_at || "");
    return tb.localeCompare(ta) || String(b.version || "").localeCompare(String(a.version || ""));
  })[0]!;
}

export async function installHubSkillFromCli(
  client: HubHttpClient,
  opts: {
    networkId: string;
    slug: string;
    version?: string;
    runtime?: string;
    ctx?: SkillContext;
  },
): Promise<ManagedSkillInstallResult> {
  if (!isValidManagedSkillSlug(opts.slug)) {
    throw new Error(`Invalid skill slug "${opts.slug}": must match ^[a-z0-9][a-z0-9-]{0,63}$`);
  }
  const listed = await listHubSkills(client, { networkId: opts.networkId, query: opts.slug });
  if (!listed.ok || !listed.body) {
    throw new Error(`Failed to list Hub skills: ${listed.error || `HTTP ${listed.status}`}`);
  }
  const picked = pickSkillVersion(listed.body.skills, opts.slug, opts.version);
  if (!picked) {
    throw new Error(
      opts.version
        ? `Published skill not found on Hub: ${opts.slug}@${opts.version}`
        : `Published skill not found on Hub: ${opts.slug}`,
    );
  }

  let content = typeof picked.content === "string" ? picked.content : undefined;
  let contentHash = typeof picked.content_hash === "string" ? picked.content_hash : undefined;
  if (content === undefined || !contentHash) {
    const detail = await getHubSkillDetail(client, { skillId: picked.skill_id, networkId: opts.networkId });
    if (!detail.ok || !detail.body) {
      throw new Error(`Failed to fetch skill ${opts.slug} (${picked.skill_id}): ${detail.error || `HTTP ${detail.status}`}`);
    }
    if (typeof detail.body.content === "string") content = detail.body.content;
    if (typeof detail.body.content_hash === "string") contentHash = detail.body.content_hash;
  }
  if (typeof content !== "string") {
    throw new Error(`Hub did not return SKILL.md content for ${opts.slug}`);
  }
  const expectedHash = contentHash || sha256Hex(content);
  const ctx: SkillContext = opts.ctx ?? { workDir: process.cwd(), home: os.homedir(), codexHome: process.env.CODEX_HOME };
  const linkDests = opts.runtime ? teamSkillDests(opts.runtime, ctx) : await detectLocalRuntimeSkillDests(ctx);
  if (opts.runtime && linkDests.length === 0) {
    throw new Error(`Unsupported runtime "${opts.runtime}". Supported: antigravity-acp, claude, codex, grok, opencode`);
  }
  return installManagedSkill(
    {
      skill_id: picked.skill_id,
      slug: opts.slug,
      version: picked.version,
      content,
      content_hash: expectedHash,
      origin: "install",
    },
    ctx,
    {
      runtime: opts.runtime,
      linkDests,
      requireContentHash: true,
      failOnRuntimeConflict: true,
    },
  );
}

export async function uninstallHubSkillFromCli(opts: {
  slug: string;
  runtime?: string;
  ctx?: SkillContext;
}): Promise<ManagedSkillUninstallResult> {
  const ctx: SkillContext = opts.ctx ?? { workDir: process.cwd(), home: os.homedir(), codexHome: process.env.CODEX_HOME };
  if (opts.runtime && teamSkillDests(opts.runtime, ctx).length === 0) {
    throw new Error(`Unsupported runtime "${opts.runtime}". Supported: antigravity-acp, claude, codex, grok, opencode`);
  }
  return uninstallManagedSkill(opts.slug, ctx, {
    runtime: opts.runtime,
    allRuntimes: !opts.runtime,
  });
}

export interface PreparedSkillSubmission {
  slug: string;
  name: string;
  description: string;
  version: string;
  content: string;
  content_hash: string;
}

/** 读取并校验本地 SKILL.md，自动提取 frontmatter 并与 CLI 参数合并。 */
export async function prepareSkillSubmission(opts: {
  filePath: string;
  slug?: string;
  name?: string;
  description?: string;
  version?: string;
}): Promise<PreparedSkillSubmission> {
  const resolvedPath = path.resolve(opts.filePath);
  let st: Stats;
  try {
    st = await fs.lstat(resolvedPath);
  } catch (err: any) {
    if (err?.code === "ENOENT") throw new Error(`File not found: ${opts.filePath}`);
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to submit symlink: ${opts.filePath}`);
  }
  if (st.isCharacterDevice() || st.isBlockDevice() || st.isFIFO() || st.isSocket() || !st.isFile()) {
    throw new Error(`Not a regular file: ${opts.filePath}`);
  }
  if (st.size > SKILL_FILE_MAX_BYTES) {
    throw new Error(`SKILL.md is ${st.size} bytes, over the ${SKILL_FILE_MAX_BYTES} byte limit`);
  }
  const content = await fs.readFile(resolvedPath, "utf8");
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes === 0) throw new Error("SKILL.md is empty");
  if (bytes > SKILL_FILE_MAX_BYTES) {
    throw new Error(`SKILL.md is ${bytes} bytes, over the ${SKILL_FILE_MAX_BYTES} byte limit`);
  }

  const fm = parseSkillFrontmatter(content);
  const parentDirName = path.basename(path.dirname(resolvedPath));
  const inferredSlug = path.basename(resolvedPath).toLowerCase() === "skill.md" && isValidManagedSkillSlug(parentDirName)
    ? parentDirName
    : undefined;
  const slug = (opts.slug || fm.slug || inferredSlug || "").trim();
  if (!slug) {
    throw new Error("Missing skill slug: pass --slug <slug> or set `slug:` in YAML frontmatter");
  }
  if (!isValidManagedSkillSlug(slug)) {
    throw new Error(`Invalid skill slug "${slug}": must match ^[a-z0-9][a-z0-9-]{0,63}$`);
  }
  const name = (opts.name || fm.name || slug).trim();
  const description = (opts.description ?? fm.description ?? "").trim();
  const version = (opts.version || fm.version || "1.0.0").trim();
  return {
    slug,
    name,
    description,
    version,
    content,
    content_hash: sha256Hex(content),
  };
}

export interface SubmitSkillResult {
  ok: true;
  skill_id: string;
  slug: string;
  name: string;
  version: string;
  status: string;
  content_hash: string;
}

export async function submitSkillToHub(
  client: HubHttpClient,
  opts: {
    networkId: string;
    filePath: string;
    slug?: string;
    name?: string;
    description?: string;
    version?: string;
  },
): Promise<SubmitSkillResult> {
  const prepared = await prepareSkillSubmission(opts);
  const res = await hubRequest<any>(client, "POST", "/api/skills", {
    network_id: opts.networkId,
    slug: prepared.slug,
    name: prepared.name,
    description: prepared.description,
    version: prepared.version,
    content: prepared.content,
  });
  if (!res.ok) {
    throw new Error(`Failed to submit skill to Hub: ${res.error || `HTTP ${res.status}`}`);
  }
  const skill = (res.body?.skill && typeof res.body.skill === "object" ? res.body.skill : res.body) as Record<string, unknown>;
  return {
    ok: true,
    skill_id: String(skill?.skill_id || ""),
    slug: String(skill?.slug || prepared.slug),
    name: String(skill?.name || prepared.name),
    version: String(skill?.version || prepared.version),
    status: String(skill?.status || "pending"),
    content_hash: String(skill?.content_hash || prepared.content_hash),
  };
}
