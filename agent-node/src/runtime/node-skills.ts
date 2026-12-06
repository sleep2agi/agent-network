// 节点技能(skills)只读查看 —— 桌面端「节点信息 → 技能」。
//
// 与 rules-file.ts 同一条门铃链路(op = skills_list | skill_read),同样**没有路径参数**:
// hub 只能传一个技能名;根目录由节点按自己的 RUNTIME 决定,且只能读根目录下
// `<name>/SKILL.md` 这一种文件。
//
// 各运行时实际加载技能的位置(以各自二进制内置的文档为准,2026-09-24 核对):
//   claude   —— 「Create skills by adding .md files to .claude/skills/ in your project or
//               ~/.claude/skills/ for skills that work in any project」(Claude Code 2.1.281)
//   codex    —— 用户级 $CODEX_HOME/skills(含 .system/ 内置技能),仓库级 .agents/skills
//               (codex 0.155.1:「Install Codex skills into $CODEX_HOME/skills」、repo skills root)
//   grok     —— ./.grok/skills、<repo>/.grok/skills、~/.grok/skills,另在每一层扫 .agents/skills,
//               并兼容 ./.claude/skills、~/.claude/skills(grok 1.0.5 内置文档表)
//   opencode —— .opencode/skill(s)/<name>/SKILL.md(项目)、~/.config/opencode/skill(s)(全局)、
//               外部自动加载 ~/.claude/skills、~/.agents/skills(opencode 内置文档表)
//
// 🔴 路径安全:技能名只允许 [A-Za-z0-9._-],不能是 . / ..;读取前对 SKILL.md 取 realpath,
//    必须仍在该根目录的 realpath 之内(挡住软链接逃逸)。唯一例外是真实路径落在
//    ~/.anet/skills 里的团队技能。必须是普通文件、不超过上限。
//    返回给 hub 的路径一律是相对显示形式(`.claude/skills/x/SKILL.md`、`~/.claude/skills/...`),
//    不含本机绝对路径。

import { createHash, randomBytes } from "node:crypto";
import { promises as fs, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";

export const SKILL_FILE_MAX_BYTES = 256 * 1024;
export const SKILLS_LIST_MAX = 300;
export const SKILL_DESCRIPTION_MAX = 300;
const SKILL_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** Hub 托管技能的严格 slug 规则（#5989/#5991 红线：只允许小写字母、数字、连字符，拒绝 . / _ / .. / 路径分隔符）。 */
export const MANAGED_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
export const HUB_MANAGED_MARKER = ".anet-hub-managed.json";
const MARKER_FILE_MAX_BYTES = 16 * 1024;

export type SkillScope = "project" | "user" | "system";

export interface SkillRoot {
  /** 绝对目录(只在节点本机使用,不外传)。 */
  dir: string;
  /** 外传的显示前缀,例如 `.claude/skills`、`~/.claude/skills`、`$CODEX_HOME/skills`。 */
  label: string;
  scope: SkillScope;
}

export interface SkillContext {
  workDir: string;
  home?: string;
  codexHome?: string;
}

export interface SkillSummary {
  name: string;
  scope: SkillScope;
  path_rel: string;
  description: string;
  /** 团队同步技能带 "team"，Hub 单节点托管安装技能带 "hub"。不写进 scope：旧客户端会把不认识的 scope 当成「项目」。 */
  origin?: "team" | "hub";
}

export type ManagedSkillOrigin = "install" | "team_sync";

export interface ManagedSkillMarker {
  skill_id: string;
  slug: string;
  version: string;
  content_hash: string;
  origin: ManagedSkillOrigin;
  updated_at: string;
}

export function isValidSkillName(name: unknown): name is string {
  return typeof name === "string" && SKILL_NAME_RE.test(name) && name !== "." && name !== "..";
}

export function isValidManagedSkillSlug(slug: unknown): slug is string {
  return typeof slug === "string" && MANAGED_SKILL_SLUG_RE.test(slug);
}

export function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** 按优先级(高 → 低)列出某运行时会加载技能的根目录。同名技能以先出现的为准。 */
export function skillRootsForRuntime(runtime: string | null | undefined, ctx: SkillContext): SkillRoot[] {
  const work = path.resolve(ctx.workDir);
  const home = ctx.home || os.homedir();
  const p = (rel: string, scope: SkillScope): SkillRoot => ({ dir: path.join(work, rel), label: rel, scope });
  const u = (rel: string, scope: SkillScope = "user"): SkillRoot => ({ dir: path.join(home, rel), label: `~/${rel}`, scope });
  switch (runtime) {
    case "claude":
      return [p(".claude/skills", "project"), u(".claude/skills")];
    case "codex":
    case "codex-app-server": {
      const codexHome = ctx.codexHome && ctx.codexHome.trim() ? ctx.codexHome.trim() : path.join(home, ".codex");
      return [
        p(".agents/skills", "project"),
        { dir: path.join(codexHome, "skills"), label: "$CODEX_HOME/skills", scope: "user" },
        { dir: path.join(codexHome, "skills", ".system"), label: "$CODEX_HOME/skills/.system", scope: "system" },
      ];
    }
    case "grok":
      return [
        p(".grok/skills", "project"),
        p(".agents/skills", "project"),
        p(".claude/skills", "project"),
        u(".grok/skills"),
        u(".agents/skills"),
        u(".claude/skills"),
      ];
    case "opencode":
      return [
        p(".opencode/skill", "project"),
        p(".opencode/skills", "project"),
        u(".config/opencode/skill"),
        u(".config/opencode/skills"),
        u(".claude/skills"),
        u(".agents/skills"),
      ];
    case "antigravity":
    case "antigravity-acp":
    case "antigravity-sdk":
    case "antigravity-cli":
    case "agy":
      return [
        p(".agents/skills", "project"),
        p(".gemini/skills", "project"),
        p(".claude/skills", "project"),
        u(".gemini/skills"),
        u(".agents/skills"),
        u(".claude/skills"),
        u(".anet/skills"),
      ];
    default:
      return [];
  }
}

/** 从 SKILL.md 开头的 YAML frontmatter 取 description(单行 / 引号 / `|` `>` 块)。 */
export function parseSkillDescription(text: string): string {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return "";
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return "";
  const fm = lines.slice(1, end);
  for (let i = 0; i < fm.length; i++) {
    const m = /^description\s*:\s*(.*)$/.exec(fm[i]!);
    if (!m) continue;
    let v = m[1]!.trim();
    if (v === "|" || v === ">" || v === "|-" || v === ">-" || v === "") {
      const block: string[] = [];
      for (let j = i + 1; j < fm.length; j++) {
        const line = fm[j]!;
        if (/^\s+\S/.test(line)) block.push(line.trim());
        else if (line.trim() === "") block.push("");
        else break;
      }
      v = block.join(v.startsWith("|") ? "\n" : " ").trim();
    } else if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    return v.length > SKILL_DESCRIPTION_MAX ? `${v.slice(0, SKILL_DESCRIPTION_MAX - 1)}…` : v;
  }
  return "";
}

async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export const TEAM_COPY_MARKER = ".anet-team-copy";
const TEAM_MARKER_TOKEN = "anet-team-skill";

export function teamSkillsDir(ctx: SkillContext): string {
  return path.resolve(ctx.home || os.homedir(), ".anet", "skills");
}

function pathIsUnder(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export type RuntimeSkillScope = "host_shared" | "node_isolated";
export type SharedRuntimeId = "claude" | "grok" | "opencode" | "agy" | "codex";

export interface TeamSkillDest {
  dir: string;
  label: string;
  machineWide: boolean;
  runtimeId?: SharedRuntimeId;
}

export function sharedRuntimeId(runtime: string | null | undefined): SharedRuntimeId | null {
  switch (runtime) {
    case "claude":
      return "claude";
    case "grok":
      return "grok";
    case "opencode":
      return "opencode";
    case "codex":
    case "codex-app-server":
      return "codex";
    case "antigravity":
    case "antigravity-acp":
    case "antigravity-sdk":
    case "antigravity-cli":
    case "agy":
      return "agy";
    default:
      return null;
  }
}

export function classifyRuntimeSkillScope(
  runtime: string | null | undefined,
  dests: readonly TeamSkillDest[],
): { runtime_skill_scope: RuntimeSkillScope; shared_runtime: string | null } {
  const sharedDests = dests.filter((d) => d.machineWide);
  if (sharedDests.length === 0) {
    return { runtime_skill_scope: "node_isolated", shared_runtime: null };
  }
  const seen = new Set<string>();
  const runtimes: string[] = [];
  for (const d of sharedDests) {
    const id = d.runtimeId ?? sharedRuntimeId(runtime);
    if (id && !seen.has(id)) {
      seen.add(id);
      runtimes.push(id);
    }
  }
  const fallback = sharedRuntimeId(runtime);
  return {
    runtime_skill_scope: "host_shared",
    shared_runtime: runtimes.length > 0 ? runtimes.join(",") : fallback,
  };
}

/** 每个运行时要链入的用户级目录列表。antigravity/agy 同时链入 ~/.agents/skills 与 ~/.gemini/skills；
 *  codex 用本节点的 CODEX_HOME，没有专属目录才用 ~/.codex。 */
export function teamSkillDests(runtime: string | null | undefined, ctx: SkillContext): TeamSkillDest[] {
  const home = ctx.home || os.homedir();
  switch (runtime) {
    case "claude":
      return [{ dir: path.join(home, ".claude", "skills"), label: "~/.claude/skills", machineWide: true, runtimeId: "claude" }];
    case "grok":
      return [{ dir: path.join(home, ".grok", "skills"), label: "~/.grok/skills", machineWide: true, runtimeId: "grok" }];
    case "opencode":
      return [{ dir: path.join(home, ".config", "opencode", "skills"), label: "~/.config/opencode/skills", machineWide: true, runtimeId: "opencode" }];
    case "codex":
    case "codex-app-server": {
      const dedicated = ctx.codexHome?.trim();
      const shared = path.join(home, ".codex", "skills");
      if (!dedicated) return [{ dir: shared, label: "~/.codex/skills", machineWide: true, runtimeId: "codex" }];
      const dir = path.join(dedicated, "skills");
      const machineWide = path.resolve(dir) === path.resolve(shared);
      return [{ dir, label: machineWide ? "~/.codex/skills" : "$CODEX_HOME/skills", machineWide, runtimeId: "codex" }];
    }
    case "antigravity":
    case "antigravity-acp":
    case "antigravity-sdk":
    case "antigravity-cli":
    case "agy":
      return [
        { dir: path.join(home, ".agents", "skills"), label: "~/.agents/skills", machineWide: true, runtimeId: "agy" },
        { dir: path.join(home, ".gemini", "skills"), label: "~/.gemini/skills", machineWide: true, runtimeId: "agy" },
      ];
    default:
      return [];
  }
}

/** 每个运行时的主用户级目录（兼容旧调用方）。多目录运行时（如 antigravity）请使用 teamSkillDests。 */
export function teamSkillDest(runtime: string | null | undefined, ctx: SkillContext): TeamSkillDest | null {
  return teamSkillDests(runtime, ctx)[0] ?? null;
}

/** 本机所有已知运行时的用户级技能目录（去重），供 CLI 安装/卸载时热链与清理使用。 */
export function allKnownTeamSkillDests(ctx: SkillContext): TeamSkillDest[] {
  const seen = new Set<string>();
  const out: TeamSkillDest[] = [];
  for (const rt of ["antigravity-acp", "claude", "codex", "grok", "opencode"]) {
    for (const d of teamSkillDests(rt, ctx)) {
      const key = path.resolve(d.dir);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(d);
    }
  }
  return out;
}

function runtimeFamily(runtime: string | null | undefined): string {
  if (runtime === "codex" || runtime === "codex-app-server") return "codex";
  if (runtime === "claude" || runtime === "grok" || runtime === "opencode") return runtime;
  if (
    runtime === "antigravity" ||
    runtime === "antigravity-acp" ||
    runtime === "antigravity-sdk" ||
    runtime === "antigravity-cli" ||
    runtime === "agy"
  ) {
    return "antigravity";
  }
  return "该运行时";
}

async function hasTeamCopyMarker(dir: string): Promise<boolean> {
  try {
    const text = await fs.readFile(path.join(dir, TEAM_COPY_MARKER), "utf8");
    return text.startsWith(`${TEAM_MARKER_TOKEN}\n`);
  } catch {
    return false;
  }
}

/** 团队目录的两种写法：字面路径和真实路径。~/.anet 本身可能是指向数据盘的软链接，
 *  而我们建的链接指向的是真实路径，所以两种都要认。 */
async function teamDirForms(teamDir: string): Promise<string[]> {
  const forms = [path.resolve(teamDir)];
  const real = await realpathOrNull(teamDir);
  if (real && real !== forms[0]) forms.push(real);
  return forms;
}

/** p 是否落在团队目录下。存在就按 realpath 判（必须在团队目录的真实路径里）；
 *  不存在（源已被删的悬空链接）才按字面路径对两种写法判。 */
async function resolvesUnderTeam(p: string, teamDir: string): Promise<string | null> {
  const resolved = path.resolve(p);
  const real = await realpathOrNull(resolved);
  if (real) {
    const teamReal = await realpathOrNull(teamDir);
    return teamReal && pathIsUnder(real, teamReal) ? real : null;
  }
  for (const form of await teamDirForms(teamDir)) if (pathIsUnder(resolved, form)) return resolved;
  return null;
}

async function markerSource(dir: string): Promise<string | null> {
  try {
    const text = await fs.readFile(path.join(dir, TEAM_COPY_MARKER), "utf8");
    if (!text.startsWith(`${TEAM_MARKER_TOKEN}\n`)) return null;
    const line = text.split(/\r?\n/).find((l) => l.startsWith("source="));
    const src = line?.slice("source=".length).trim();
    return src ? src : null;
  } catch {
    return null;
  }
}

/** 我们建的项指向的团队源（链接目标或复制标记里的 source），必须落在团队目录里；不是我们的返回 null。 */
async function ourEntrySource(dest: string, teamDir: string): Promise<string | null> {
  if (await hasTeamCopyMarker(dest)) {
    const src = await markerSource(dest);
    return src ? resolvesUnderTeam(src, teamDir) : null;
  }
  let link: string;
  try {
    link = await fs.readlink(dest);
  } catch {
    return null;
  }
  return resolvesUnderTeam(path.resolve(path.dirname(dest), link), teamDir);
}

/** 是不是我们建的：链接目标在团队目录下，或者复制标记里记的 source 解析后在团队目录下。不看名字。
 *  只有标记、source 却指向别处的（比如用户把复制件拷出去自己改了），不算我们的，不删。 */
export async function isOurTeamEntry(dest: string, teamDir: string): Promise<boolean> {
  return (await ourEntrySource(dest, teamDir)) !== null;
}

function isDeviceOrSpecial(st: Stats): boolean {
  return st.isCharacterDevice() || st.isBlockDevice() || st.isFIFO() || st.isSocket();
}

async function assertNoSymlinkOrSpecial(p: string, expectedKind: "dir" | "file", label: string): Promise<Stats> {
  const st = await fs.lstat(p);
  if (st.isSymbolicLink()) throw new Error(`${label}: symlink is not allowed`);
  if (isDeviceOrSpecial(st)) throw new Error(`${label}: device or special file is not allowed`);
  if (expectedKind === "dir" && !st.isDirectory()) throw new Error(`${label}: expected a directory`);
  if (expectedKind === "file" && !st.isFile()) throw new Error(`${label}: expected a regular file`);
  return st;
}

async function assertTreeSafeNoSymlinkOrSpecial(dir: string, label: string, maxDepth = 8): Promise<void> {
  if (maxDepth < 0) throw new Error(`${label}: directory nesting too deep`);
  await assertNoSymlinkOrSpecial(dir, "dir", label);
  const entries = await fs.readdir(dir);
  for (const name of entries) {
    const child = path.join(dir, name);
    const st = await fs.lstat(child);
    if (st.isSymbolicLink()) throw new Error(`${label}/${name}: symlink is not allowed`);
    if (isDeviceOrSpecial(st)) throw new Error(`${label}/${name}: device or special file is not allowed`);
    if (st.isDirectory()) {
      await assertTreeSafeNoSymlinkOrSpecial(child, `${label}/${name}`, maxDepth - 1);
    } else if (!st.isFile()) {
      throw new Error(`${label}/${name}: unsupported file type`);
    }
  }
}

/** 严格不跟随软链接的递归删除：遇到软链接仅 unlink 链接本身，绝不删目标；遇到设备文件直接拒删。 */
async function safeRemoveDirNoFollow(target: string, maxDepth = 16): Promise<void> {
  if (maxDepth < 0) throw new Error("refusing to remove overly deep directory");
  let st: Stats;
  try {
    st = await fs.lstat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink() || st.isFile()) {
    await fs.unlink(target);
    return;
  }
  if (isDeviceOrSpecial(st) || !st.isDirectory()) {
    throw new Error("refusing to remove device or special file");
  }
  const entries = await fs.readdir(target);
  for (const name of entries) {
    const child = path.join(target, name);
    const cst = await fs.lstat(child);
    if (cst.isSymbolicLink() || cst.isFile()) {
      await fs.unlink(child);
    } else if (cst.isDirectory()) {
      await safeRemoveDirNoFollow(child, maxDepth - 1);
    } else {
      throw new Error("refusing to remove device or special file inside skill directory");
    }
  }
  await fs.rmdir(target);
}

/** 读取并校验托管目录的 `.anet-hub-managed.json` 标记；目录或标记为软链/非普通文件/格式非法均返回 null。 */
export async function readManagedSkillMarker(skillDir: string): Promise<ManagedSkillMarker | null> {
  try {
    const dirSt = await fs.lstat(skillDir);
    if (dirSt.isSymbolicLink() || isDeviceOrSpecial(dirSt) || !dirSt.isDirectory()) return null;
    const markerPath = path.join(skillDir, HUB_MANAGED_MARKER);
    const markerSt = await fs.lstat(markerPath);
    if (markerSt.isSymbolicLink() || isDeviceOrSpecial(markerSt) || !markerSt.isFile()) return null;
    if (markerSt.size > MARKER_FILE_MAX_BYTES) return null;
    const raw = await fs.readFile(markerPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (!isValidManagedSkillSlug(parsed.slug)) return null;
    if (typeof parsed.content_hash !== "string" || !SHA256_HEX_RE.test(parsed.content_hash)) return null;
    if (parsed.origin !== "install" && parsed.origin !== "team_sync") return null;
    if (typeof parsed.version !== "string" || !parsed.version.trim()) return null;
    if (typeof parsed.skill_id !== "string") return null;
    if (typeof parsed.updated_at !== "string") return null;
    return {
      skill_id: parsed.skill_id,
      slug: parsed.slug,
      version: parsed.version,
      content_hash: parsed.content_hash,
      origin: parsed.origin,
      updated_at: parsed.updated_at,
    };
  } catch {
    return null;
  }
}

export async function listManagedSkills(ctx: SkillContext): Promise<ManagedSkillMarker[]> {
  const teamDir = teamSkillsDir(ctx);
  let entries: string[];
  try {
    entries = (await fs.readdir(teamDir)).sort();
  } catch {
    return [];
  }
  const out: ManagedSkillMarker[] = [];
  for (const name of entries) {
    if (!isValidManagedSkillSlug(name)) continue;
    const marker = await readManagedSkillMarker(path.join(teamDir, name));
    if (marker && marker.slug === name) out.push(marker);
  }
  return out;
}

async function skillOrigin(skillDir: string, fileReal: string, teamDir: string): Promise<"team" | "hub" | undefined> {
  const marker = await readManagedSkillMarker(path.dirname(fileReal));
  if (await hasTeamCopyMarker(skillDir)) return marker?.origin === "install" ? "hub" : "team";
  const teamReal = await realpathOrNull(teamDir);
  if (teamReal && isInside(fileReal, teamReal)) {
    return marker?.origin === "install" ? "hub" : "team";
  }
  return undefined;
}

/** 解析某根目录下某技能的 SKILL.md;不存在返回 null;越界 / 非普通文件抛错。
 *  唯一允许落在根目录外面的，是真实路径仍在 ~/.anet/skills 里的团队技能。 */
async function resolveSkillFile(root: SkillRoot, name: string, teamDir: string): Promise<{ file: string; size: number } | null> {
  const rootReal = await realpathOrNull(root.dir);
  if (!rootReal) return null;
  const candidate = path.join(root.dir, name, "SKILL.md");
  const real = await realpathOrNull(candidate);
  if (!real) return null;
  if (!isInside(real, rootReal)) {
    const teamReal = await realpathOrNull(teamDir);
    if (!teamReal || !isInside(real, teamReal)) throw new Error(`skill ${name} resolves outside its skills directory`);
  }
  const st = await fs.stat(real);
  if (!st.isFile()) throw new Error(`skill ${name}: SKILL.md is not a regular file`);
  return { file: real, size: st.size };
}

async function readHead(file: string, bytes: number): Promise<string> {
  const fh = await fs.open(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

export async function listSkills(runtime: string | null | undefined, ctx: SkillContext): Promise<SkillSummary[]> {
  const seen = new Set<string>();
  const out: SkillSummary[] = [];
  const teamDir = teamSkillsDir(ctx);
  for (const root of skillRootsForRuntime(runtime, ctx)) {
    let entries: string[];
    try {
      entries = (await fs.readdir(root.dir)).sort();
    } catch {
      continue;
    }
    for (const name of entries) {
      if (out.length >= SKILLS_LIST_MAX) return out;
      if (!isValidSkillName(name) || name.startsWith(".") || seen.has(name)) continue;
      let resolved: { file: string; size: number } | null = null;
      try {
        resolved = await resolveSkillFile(root, name, teamDir);
      } catch {
        continue;
      }
      if (!resolved) continue;
      seen.add(name);
      let description = "";
      try {
        description = parseSkillDescription(await readHead(resolved.file, 64 * 1024));
      } catch {
        description = "";
      }
      const origin = await skillOrigin(path.join(root.dir, name), resolved.file, teamDir);
      out.push({ name, scope: root.scope, path_rel: `${root.label}/${name}/SKILL.md`, description, ...(origin ? { origin } : {}) });
    }
  }
  return out;
}

export interface SkillReadResult extends SkillSummary {
  content: string;
}

export async function readSkill(runtime: string | null | undefined, ctx: SkillContext, name: unknown): Promise<SkillReadResult> {
  if (!isValidSkillName(name)) throw new Error("invalid skill name");
  const teamDir = teamSkillsDir(ctx);
  for (const root of skillRootsForRuntime(runtime, ctx)) {
    const resolved = await resolveSkillFile(root, name, teamDir);
    if (!resolved) continue;
    if (resolved.size > SKILL_FILE_MAX_BYTES) {
      throw new Error(`skill ${name}: SKILL.md is ${resolved.size} bytes, over the ${SKILL_FILE_MAX_BYTES} byte limit`);
    }
    const content = await fs.readFile(resolved.file, "utf8");
    const origin = await skillOrigin(path.join(root.dir, name), resolved.file, teamDir);
    return { name, scope: root.scope, path_rel: `${root.label}/${name}/SKILL.md`, description: parseSkillDescription(content), content, ...(origin ? { origin } : {}) };
  }
  throw new Error(`skill not found: ${name}`);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function projectHasSkill(runtime: string | null | undefined, ctx: SkillContext, name: string): Promise<string | null> {
  for (const root of skillRootsForRuntime(runtime, ctx)) {
    if (root.scope !== "project") continue;
    const file = path.join(root.dir, name, "SKILL.md");
    if (await pathExists(file)) return root.label;
  }
  return null;
}

async function teamSkillSources(teamDir: string): Promise<{ name: string; src: string }[]> {
  let entries: string[];
  try {
    entries = (await fs.readdir(teamDir)).sort();
  } catch {
    return [];
  }
  const teamReal = await realpathOrNull(teamDir);
  if (!teamReal) return [];
  const out: { name: string; src: string }[] = [];
  for (const name of entries) {
    if (!isValidSkillName(name) || name.startsWith(".")) continue;
    const srcReal = await realpathOrNull(path.join(teamDir, name));
    if (!srcReal || !pathIsUnder(srcReal, teamReal)) continue;
    const fileReal = await realpathOrNull(path.join(srcReal, "SKILL.md"));
    if (!fileReal || !isInside(fileReal, teamReal)) continue;
    const st = await fs.stat(fileReal).catch(() => null);
    if (!st?.isFile()) continue;
    out.push({ name, src: srcReal });
  }
  return out;
}

async function placeTeamLink(src: string, dest: string): Promise<"linked" | "copied"> {
  try {
    await fs.symlink(src, dest);
    return "linked";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "ENOTSUP" && code !== "EACCES")) throw err;
    try {
      await fs.symlink(src, dest, "junction");
      return "linked";
    } catch {
      await fs.cp(src, dest, { recursive: true });
      await fs.writeFile(path.join(dest, TEAM_COPY_MARKER), `${TEAM_MARKER_TOKEN}\nsource=${src}\n`, "utf8");
      return "copied";
    }
  }
}

async function removeOurEntry(dest: string): Promise<void> {
  const st = await fs.lstat(dest);
  if (st.isSymbolicLink()) {
    await fs.unlink(dest);
    return;
  }
  await safeRemoveDirNoFollow(dest);
}

export interface TeamSkillSay {
  log: (message: string) => void;
  warn: (message: string) => void;
}

function destNote(runtime: string | null | undefined, dest: { label: string; machineWide: boolean }): string {
  return dest.machineWide
    ? `${dest.label}（全机生效，本机所有 ${runtimeFamily(runtime)} 节点）`
    : `${dest.label}（仅本节点）`;
}

/** 启动时把 ~/.anet/skills/<name> 链进该运行时的用户级目录。同名且不是我们建的，不覆盖。 */
export async function installTeamSkills(runtime: string | null | undefined, ctx: SkillContext, say: TeamSkillSay = { log() {}, warn() {} }): Promise<void> {
  const dests = teamSkillDests(runtime, ctx);
  if (dests.length === 0) return;
  const teamDir = teamSkillsDir(ctx);
  const sources = await teamSkillSources(teamDir);
  const live = new Set(sources.map((s) => s.src));
  const shadowedWarned = new Set<string>();
  for (const dest of dests) {
    if (sources.length === 0 && !(await pathExists(dest.dir))) continue;
    if (sources.length > 0) await fs.mkdir(dest.dir, { recursive: true });
    const note = destNote(runtime, dest);
    for (const { name, src } of sources) {
      if (!shadowedWarned.has(name)) {
        const hiddenBy = await projectHasSkill(runtime, ctx, name);
        if (hiddenBy) {
          shadowedWarned.add(name);
          say.warn(`[skills] 团队技能 ${name} 被 ${hiddenBy}/${name} 挡住`);
        }
      }
      const target = path.join(dest.dir, name);
      try {
        if (!(await pathExists(target))) {
          const kind = await placeTeamLink(src, target);
          say.log(`[skills] 团队技能 ${name} 已${kind === "copied" ? "复制" : "链"}到 ${note}`);
          continue;
        }
        if (!(await isOurTeamEntry(target, teamDir))) {
          say.warn(`[skills] 团队技能 ${name} 未覆盖 ${dest.label}/${name}：目标已存在，且不是指向团队目录的链接`);
          continue;
        }
        const pointed = await ourEntrySource(target, teamDir);
        // 链接已经指向这份源:不用动。复制件(Windows 无权限建链接时的退路)每次启动按源刷新。
        if (pointed === src && !(await hasTeamCopyMarker(target))) continue;
        await removeOurEntry(target);
        const kind = await placeTeamLink(src, target);
        say.log(`[skills] 团队技能 ${name} 已${kind === "copied" ? "复制" : "链"}到 ${note}`);
      } catch (err) {
        // 同机多个节点同时启动：别人抢先建好 / 删掉了这一项。抢先建的就是同一个源，算成功；
        // 其余这两种情况只跳过这一项，接着装下一项，不让整次安装中断。
        if (!isRaceCode(err)) throw err;
        if (await ourEntrySource(target, teamDir) === src) continue;
        say.log(`[skills] 团队技能 ${name} 本次跳过：${(err as NodeJS.ErrnoException).code}（多个节点同时安装）`);
      }
    }
    if (!(await pathExists(dest.dir))) continue;
    for (const name of await fs.readdir(dest.dir).catch(() => [] as string[])) {
      if (!isValidSkillName(name) || name.startsWith(".")) continue;
      const target = path.join(dest.dir, name);
      const pointed = await ourEntrySource(target, teamDir);
      if (!pointed) continue;
      if (live.has(pointed) && await pathExists(pointed)) continue;
      try {
        await removeOurEntry(target);
      } catch (err) {
        if (isRaceCode(err)) continue; // 别的节点已经清掉了
        throw err;
      }
      say.log(`[skills] 已移除失效的团队链接 ${dest.label}/${name}`);
    }
  }
}

function isRaceCode(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EEXIST" || code === "ENOENT";
}

export interface ManagedSkillInstallInput {
  skill_id?: string;
  slug: string;
  version?: string;
  content: string;
  content_hash?: string;
  origin?: ManagedSkillOrigin;
}

export interface ManagedSkillInstallOptions {
  runtime?: string | null;
  linkDests?: TeamSkillDest[];
  /** 默认 true：要求提供 64 位小写 hex sha256 并与落盘内容完全一致。 */
  requireContentHash?: boolean;
  /** 默认 true：目标 runtime 用户技能目录存在同名非托管技能时直接报错「已有同名技能」且不动磁盘。 */
  failOnRuntimeConflict?: boolean;
  say?: TeamSkillSay;
}

export interface ManagedSkillInstallResult {
  ok: true;
  slug: string;
  skill_id: string;
  version: string;
  content_hash: string;
  origin: ManagedSkillOrigin;
  action: "installed" | "updated" | "unchanged";
  linked_dirs: string[];
  /** 运行时技能目录是否同机共享："host_shared" 表示本机同运行时所有节点与本地 CLI 共用；"node_isolated" 表示仅节点隔离目录。 */
  runtime_skill_scope: RuntimeSkillScope;
  /** 仅当 runtime_skill_scope === "host_shared" 时非空，标识对应运行时（如 "claude" / "grok" / "opencode" / "agy" / "codex"）。 */
  shared_runtime: string | null;
  warnings: string[];
}

async function ensureSafeTeamDir(teamDir: string): Promise<string> {
  try {
    await assertNoSymlinkOrSpecial(teamDir, "dir", "~/.anet/skills");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    const parent = path.dirname(teamDir);
    try {
      const pst = await fs.lstat(parent);
      if (isDeviceOrSpecial(pst) || (!pst.isDirectory() && !pst.isSymbolicLink())) {
        throw new Error("~/.anet: expected a directory");
      }
    } catch (perr) {
      if ((perr as NodeJS.ErrnoException)?.code !== "ENOENT") throw perr;
    }
    await fs.mkdir(teamDir, { recursive: true, mode: 0o755 });
    await assertNoSymlinkOrSpecial(teamDir, "dir", "~/.anet/skills");
  }
  return fs.realpath(teamDir);
}

/**
 * 安全托管安装技能到 ~/.anet/skills/<slug>/ 并热链入运行时用户技能目录。
 *
 * 硬红线（#5989/#5991）：
 *   1. 严格校验 slug 为 ^[a-z0-9][a-z0-9-]{0,63}$，拒绝 .. / 路径分隔符 / . / _ / 符号链接 / 设备文件；
 *   2. 限制 SKILL.md <= 256 KiB；先写入临时目录，复读校验 sha256(content_hash) 完全一致后再原子 rename；
 *   3. 绝不覆盖用户手写技能：~/.anet/skills/<slug> 无托管标记或 runtime 目录已有同名非托管技能时一律不动并报「已有同名技能」；
 *   4. 安装过程零脚本执行、不支持任何 install hook。
 */
export async function installManagedSkill(
  input: ManagedSkillInstallInput,
  ctx: SkillContext,
  opts: ManagedSkillInstallOptions = {},
): Promise<ManagedSkillInstallResult> {
  if (!input || typeof input !== "object") throw new Error("invalid skill install payload");
  const slug = input.slug;
  if (!isValidManagedSkillSlug(slug)) {
    throw new Error(`invalid skill slug: must match ${MANAGED_SKILL_SLUG_RE.source}`);
  }
  if (typeof input.content !== "string") {
    throw new Error("skill content must be a string");
  }
  const bytes = Buffer.byteLength(input.content, "utf8");
  if (bytes > SKILL_FILE_MAX_BYTES) {
    throw new Error(`skill ${slug}: SKILL.md is ${bytes} bytes, over the ${SKILL_FILE_MAX_BYTES} byte limit`);
  }
  const computedHash = sha256Hex(input.content);
  const providedHash = typeof input.content_hash === "string" ? input.content_hash.trim().toLowerCase() : "";
  if (opts.requireContentHash !== false) {
    if (!providedHash || !SHA256_HEX_RE.test(providedHash)) {
      throw new Error("missing or invalid content_hash (expected 64-char sha256 hex)");
    }
  } else if (providedHash && !SHA256_HEX_RE.test(providedHash)) {
    throw new Error("invalid content_hash (expected 64-char sha256 hex)");
  }
  if (providedHash && providedHash !== computedHash) {
    throw new Error(`content_hash mismatch for ${slug}: expected ${providedHash}, got ${computedHash}`);
  }
  const verifiedHash = providedHash || computedHash;
  const requestedOrigin: ManagedSkillOrigin = input.origin ?? "install";
  if (requestedOrigin !== "install" && requestedOrigin !== "team_sync") {
    throw new Error(`invalid managed skill origin: ${String(requestedOrigin)}`);
  }
  const version = typeof input.version === "string" && input.version.trim() ? input.version.trim() : "0.0.0";
  const skillId = typeof input.skill_id === "string" ? input.skill_id.trim() : "";

  const teamDir = teamSkillsDir(ctx);
  const teamReal = await ensureSafeTeamDir(teamDir);
  const targetDir = path.join(teamDir, slug);
  if (path.dirname(targetDir) !== path.resolve(teamDir) || path.basename(targetDir) !== slug) {
    throw new Error(`skill path escaped team skills directory: ${slug}`);
  }

  let existingMarker: ManagedSkillMarker | null = null;
  let targetExists = false;
  try {
    await fs.lstat(targetDir);
    targetExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  if (targetExists) {
    await assertTreeSafeNoSymlinkOrSpecial(targetDir, `~/.anet/skills/${slug}`);
    existingMarker = await readManagedSkillMarker(targetDir);
    if (!existingMarker || existingMarker.slug !== slug) {
      throw new Error(`已有同名技能：~/.anet/skills/${slug} 已存在且非 Hub 托管目录，拒绝覆盖`);
    }
    const existingReal = await fs.realpath(targetDir);
    if (!pathIsUnder(existingReal, teamReal)) {
      throw new Error(`skill ${slug} resolves outside ~/.anet/skills`);
    }
  }

  const dests = opts.linkDests ?? teamSkillDests(opts.runtime, ctx);
  const conflicts: string[] = [];
  for (const dest of dests) {
    const destTarget = path.join(dest.dir, slug);
    let dst: Stats | null = null;
    try {
      dst = await fs.lstat(destTarget);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    if (!dst) continue;
    if (isDeviceOrSpecial(dst)) {
      throw new Error(`${dest.label}/${slug}: device or special file is not allowed`);
    }
    if (!(await isOurTeamEntry(destTarget, teamDir))) {
      conflicts.push(`已有同名技能：${dest.label}/${slug} 已存在用户技能，未覆盖`);
    }
  }
  if (conflicts.length > 0 && opts.failOnRuntimeConflict !== false) {
    throw new Error(conflicts.join("；"));
  }

  // 若本节点之前已显式单节点安装（origin === "install"），全网同步更新内容时保留 "install"，
  // 避免关闭全网同步时误删管理员手动指定安装到本节点的技能。
  const finalOrigin: ManagedSkillOrigin = existingMarker?.origin === "install" ? "install" : requestedOrigin;
  let action: "installed" | "updated" | "unchanged" = existingMarker ? "updated" : "installed";

  let unchanged = false;
  if (
    existingMarker &&
    existingMarker.content_hash === verifiedHash &&
    existingMarker.version === version &&
    existingMarker.origin === finalOrigin &&
    existingMarker.skill_id === skillId
  ) {
    try {
      const skillFile = path.join(targetDir, "SKILL.md");
      await assertNoSymlinkOrSpecial(skillFile, "file", `~/.anet/skills/${slug}/SKILL.md`);
      const existingBytes = await fs.readFile(skillFile);
      if (sha256Hex(existingBytes) === verifiedHash) {
        unchanged = true;
        action = "unchanged";
      }
    } catch {
      unchanged = false;
    }
  }

  if (!unchanged) {
    const nonce = `${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
    const stageDir = path.join(teamDir, `.tmp-${slug}-${nonce}`);
    await fs.mkdir(stageDir, { mode: 0o755 });
    let promoted = false;
    try {
      const stagedSkillFile = path.join(stageDir, "SKILL.md");
      const stagedMarkerFile = path.join(stageDir, HUB_MANAGED_MARKER);
      const marker: ManagedSkillMarker = {
        skill_id: skillId,
        slug,
        version,
        content_hash: verifiedHash,
        origin: finalOrigin,
        updated_at: new Date().toISOString(),
      };
      await fs.writeFile(stagedSkillFile, input.content, { encoding: "utf8", mode: 0o644 });
      await fs.writeFile(stagedMarkerFile, `${JSON.stringify(marker, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });

      // 落盘后二次复读校验 sha256 与文件类型，确认完全一致后再原子 rename。
      await assertNoSymlinkOrSpecial(stagedSkillFile, "file", `${slug}/SKILL.md`);
      await assertNoSymlinkOrSpecial(stagedMarkerFile, "file", `${slug}/${HUB_MANAGED_MARKER}`);
      const diskBytes = await fs.readFile(stagedSkillFile);
      const diskHash = sha256Hex(diskBytes);
      if (diskHash !== verifiedHash) {
        throw new Error(`staged content_hash verification failed for ${slug}`);
      }
      const stageReal = await fs.realpath(stageDir);
      if (!pathIsUnder(stageReal, teamReal)) {
        throw new Error(`staged directory escaped ~/.anet/skills: ${slug}`);
      }

      if (!targetExists) {
        await fs.rename(stageDir, targetDir);
        promoted = true;
      } else {
        await assertNoSymlinkOrSpecial(targetDir, "dir", `~/.anet/skills/${slug}`);
        const backupDir = path.join(teamDir, `.old-${slug}-${nonce}`);
        await fs.rename(targetDir, backupDir);
        try {
          await fs.rename(stageDir, targetDir);
          promoted = true;
        } catch (renameErr) {
          await fs.rename(backupDir, targetDir).catch(() => {});
          throw renameErr;
        }
        await safeRemoveDirNoFollow(backupDir).catch(() => {});
      }
    } finally {
      if (!promoted) {
        await safeRemoveDirNoFollow(stageDir).catch(() => {});
      }
    }
  }

  const srcReal = await fs.realpath(targetDir);
  if (!pathIsUnder(srcReal, teamReal)) {
    throw new Error(`installed skill ${slug} escaped ~/.anet/skills`);
  }

  const say = opts.say ?? { log() {}, warn() {} };
  const linked_dirs: string[] = [];
  const warnings: string[] = [...conflicts];
  const hiddenBy = opts.runtime ? await projectHasSkill(opts.runtime, ctx, slug) : null;
  if (hiddenBy) {
    const w = `团队技能 ${slug} 被 ${hiddenBy}/${slug} 挡住`;
    warnings.push(w);
    say.warn(`[skills] ${w}`);
  }
  for (const dest of dests) {
    await fs.mkdir(dest.dir, { recursive: true });
    const destTarget = path.join(dest.dir, slug);
    try {
      if (!(await pathExists(destTarget))) {
        await placeTeamLink(srcReal, destTarget);
        linked_dirs.push(dest.label);
        continue;
      }
      if (!(await isOurTeamEntry(destTarget, teamDir))) {
        const w = `已有同名技能：${dest.label}/${slug} 已存在用户技能，未覆盖`;
        if (!warnings.includes(w)) warnings.push(w);
        say.warn(`[skills] ${w}`);
        continue;
      }
      const pointed = await ourEntrySource(destTarget, teamDir);
      if (pointed === srcReal && !(await hasTeamCopyMarker(destTarget))) {
        linked_dirs.push(dest.label);
        continue;
      }
      await removeOurEntry(destTarget);
      await placeTeamLink(srcReal, destTarget);
      linked_dirs.push(dest.label);
    } catch (err) {
      if (isRaceCode(err) && (await ourEntrySource(destTarget, teamDir)) === srcReal) {
        linked_dirs.push(dest.label);
        continue;
      }
      throw err;
    }
  }

  const { runtime_skill_scope, shared_runtime } = classifyRuntimeSkillScope(opts.runtime, dests);

  return {
    ok: true,
    slug,
    skill_id: skillId,
    version,
    content_hash: verifiedHash,
    origin: finalOrigin,
    action,
    linked_dirs,
    runtime_skill_scope,
    shared_runtime,
    warnings,
  };
}

export interface ManagedSkillUninstallOptions {
  runtime?: string | null;
  /** 为 true 时同时清理本机所有已知运行时目录下的对应托管链接（CLI 用）。 */
  allRuntimes?: boolean;
  linkDests?: TeamSkillDest[];
  /** 若指定，仅当托管标记的 origin 一致时才卸载（例如 team_sync 清理时不误删 install）。 */
  expectedOrigin?: ManagedSkillOrigin;
}

export interface ManagedSkillUninstallResult {
  ok: true;
  slug: string;
  removed: boolean;
  unlinked_dirs: string[];
  warnings: string[];
  skipped_reason?: string;
}

/**
 * 安全卸载 ~/.anet/skills/<slug> 及对应运行时托管链接。
 *
 * 硬红线（#5989/#5991）：
 *   1. 只卸载带合法 `.anet-hub-managed.json` 标记的目录，绝不删用户手写技能；
 *   2. 删除前用 lstat 校验，绝不跟随软链接（不删软链指向的目标）；
 *   3. 运行时目录下仅移除指向 ~/.anet/skills 的托管链接/标记副本，绝不动用户手写技能。
 */
export async function uninstallManagedSkill(
  slug: unknown,
  ctx: SkillContext,
  opts: ManagedSkillUninstallOptions = {},
): Promise<ManagedSkillUninstallResult> {
  if (!isValidManagedSkillSlug(slug)) {
    throw new Error(`invalid skill slug: must match ${MANAGED_SKILL_SLUG_RE.source}`);
  }
  const teamDir = teamSkillsDir(ctx);
  const targetDir = path.join(teamDir, slug);
  if (path.dirname(targetDir) !== path.resolve(teamDir) || path.basename(targetDir) !== slug) {
    throw new Error(`skill path escaped team skills directory: ${slug}`);
  }

  const dests = opts.linkDests ?? (opts.allRuntimes ? allKnownTeamSkillDests(ctx) : teamSkillDests(opts.runtime, ctx));
  const sweepLinks = async (): Promise<string[]> => {
    const unlinked: string[] = [];
    for (const dest of dests) {
      const destTarget = path.join(dest.dir, slug);
      if (!(await pathExists(destTarget))) continue;
      if (!(await isOurTeamEntry(destTarget, teamDir))) continue;
      await removeOurEntry(destTarget);
      unlinked.push(dest.label);
    }
    return unlinked;
  };

  let st: Stats | null = null;
  try {
    st = await fs.lstat(targetDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  if (!st) {
    const unlinked_dirs = await sweepLinks();
    return { ok: true, slug, removed: false, unlinked_dirs, warnings: [] };
  }
  if (st.isSymbolicLink()) {
    throw new Error(`拒绝卸载符号链接：~/.anet/skills/${slug}`);
  }
  if (isDeviceOrSpecial(st) || !st.isDirectory()) {
    throw new Error(`拒绝卸载非目录项：~/.anet/skills/${slug}`);
  }

  const marker = await readManagedSkillMarker(targetDir);
  if (!marker || marker.slug !== slug) {
    throw new Error(`~/.anet/skills/${slug} 不是 Hub 托管目录，拒绝删除用户手写技能`);
  }
  if (opts.expectedOrigin && marker.origin !== opts.expectedOrigin) {
    return {
      ok: true,
      slug,
      removed: false,
      unlinked_dirs: [],
      warnings: [],
      skipped_reason: `origin_mismatch:${marker.origin}`,
    };
  }

  const teamReal = await realpathOrNull(teamDir);
  const targetReal = await realpathOrNull(targetDir);
  if (!teamReal || !targetReal || !pathIsUnder(targetReal, teamReal)) {
    throw new Error(`skill ${slug} resolves outside ~/.anet/skills`);
  }

  await safeRemoveDirNoFollow(targetDir);
  const unlinked_dirs = await sweepLinks();
  return { ok: true, slug, removed: true, unlinked_dirs, warnings: [] };
}

export async function teamSkillWarnings(runtime: string | null | undefined, ctx: SkillContext): Promise<string[]> {
  const dests = teamSkillDests(runtime, ctx);
  if (dests.length === 0) return [];
  const teamDir = teamSkillsDir(ctx);
  const warnings: string[] = [];
  const shadowedWarned = new Set<string>();
  const sources = await teamSkillSources(teamDir);
  for (const dest of dests) {
    for (const { name } of sources) {
      if (!shadowedWarned.has(name)) {
        const hiddenBy = await projectHasSkill(runtime, ctx, name);
        if (hiddenBy) {
          shadowedWarned.add(name);
          warnings.push(`团队技能 ${name} 被 ${hiddenBy}/${name} 挡住`);
        }
      }
      const target = path.join(dest.dir, name);
      if (await pathExists(target) && !(await isOurTeamEntry(target, teamDir))) {
        warnings.push(`团队技能 ${name} 未覆盖 ${dest.label}/${name}：目标已存在，且不是指向团队目录的链接`);
      }
    }
  }
  return warnings;
}

export async function skillView(runtime: string | null | undefined, ctx: SkillContext): Promise<{ skills: SkillSummary[]; roots: string[]; warnings: string[] }> {
  return {
    skills: await listSkills(runtime, ctx),
    roots: skillRootsForRuntime(runtime, ctx).map((root) => root.label),
    warnings: await teamSkillWarnings(runtime, ctx),
  };
}
