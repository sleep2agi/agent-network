// Hub #938 — daemon side of clone_node. Sibling of handleCreateNodeDoorbell:
// the hub mints a new ntok_ and doorbells `clone_node`; this process reads
// the source child's config on disk, writes a new node, and starts it.
//
// Workdir (see server/src/clone-node.ts for the same contract):
//   new_empty (default) — empty directory beside the source, same parent.
//     Source that still lives in the daemon cwd (no project workdir) is
//     placed at `<daemon cwd>/clone-work/<folder>` instead. That is the
//     only case that is not a sibling of the source.
//   share_source — explicit. Clone cwd is the source workdir.
//
// Session copy is per runtime and honest. A session id is written only
// when resume/continue can see the copied state:
//   Claude / Codex / Grok — id + the vendor file(s), or neither.
//   OpenCode — id only, labeled id_aliased (server-side session, not a fork).
// auth.json, secrets.env, and the source ntok_ are never copied.

import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { adoptedChild } from "./adopt-registry.js";
import { verifyRegistrationIdentity } from "./adopt-local-identity.js";
import { childDirNameForCreate, resolveChildDirName } from "./child-dir-name.js";
import { childWorkDirFor, prepareChildWorkdir, recordChildWorkdir, WorkdirError } from "./child-workdir.js";
import { atomicWriteJson } from "./config-apply.js";
import { findCodexRolloutFile } from "./codex-thread-size-check.js";
import { writeCopresenceYoloToCodexHome } from "./codex-copresence-yolo.js";
import {
  daemonChildCliEnv,
  getAnetBinAbs,
  minimalEnv,
  resolveChildHome,
  writeChildSecretsEnv,
  type CreateNodeDeps,
} from "./create-node-daemon.js";
import { writeCreatedOpencodeProfile } from "./opencode-create-profile.js";
import { readIndependentNodeEnv, scopedSecretJson } from "../shared/scoped-secret-env.js";
import { validScopedSecretKey } from "../shared/scoped-secret-contract.js";

/** Same rule as agent-network/src/project-key.ts encodeCwd (claude-code's project dir). */
export function encodeCwd(cwd: string): string {
  const t = cwd.replace(/[^a-zA-Z0-9\-_]/g, "-");
  return t === "" ? "unknown" : t;
}

const SECRET_KEY_RX = /(_TOKEN|_KEY|_SECRET|AUTH|PASSWORD)$/i;
const SECRET_VALUE_RX = /^(sk-|utok_|ntok_|atok_|ak-|gsk_|key-|Bearer\s)/i;
const COPY_FIELDS = [
  "anet_version", "runtime", "model", "tools", "hub", "systemPrompt", "team",
  "codexBin", "codexCopresence", "codexCopresenceFullAccess",
  "opencodeGeneration", "opencodeMode", "grokCopresence",
  // OpenCode V2 共存节点挂在机器上的共享 serve（provider 密钥只在那个进程里）。不带过去，
  // 克隆会自己起一个私有 serve，没有密钥，第一轮就 outcome=failed（vdev 2026-11-11 实测）。
  // 这两格是地址和**文件路径**，不是秘密本身。
  "opencodeSharedServerUrl", "opencodeSharedServerPasswordFile",
  "network_id",
] as const;

export type SessionCapability = "files_copied" | "id_aliased" | "unsupported" | "skipped";

export interface SessionCopyOutcome {
  capability: SessionCapability;
  field?: string;
  sessionId?: string;
  reason: string;
}

export interface CloneDiskPlan {
  workdir: string;
  /** Why this path, including the daemon-cwd fallback. */
  workdirReason: string;
}

export function cloneNodeIdFromRequest(requestId: string): string {
  return `node_${requestId.replace(/^cr_/, "")}`;
}

export function planCloneWorkdir(input: {
  policy: "new_empty" | "share_source";
  sourceWorkdir: string;
  daemonWorkdir: string;
  newName: string;
  /** Present = take `<source folder>-N` (first free N >= 2). Absent = folder named after the new node. */
  taken?: (path: string) => boolean;
}): CloneDiskPlan {
  const source = resolve(input.sourceWorkdir);
  const daemon = resolve(input.daemonWorkdir);
  if (input.policy === "share_source") {
    return { workdir: source, workdirReason: "share_source: clone cwd is the source workdir" };
  }
  const folder = childDirNameForCreate(input.newName);
  if (source === daemon) {
    return {
      workdir: join(daemon, "clone-work", folder),
      workdirReason: "new_empty: source has no project workdir (it lives in the daemon cwd), so the clone is a new empty directory under <daemon cwd>/clone-work",
    };
  }
  if (input.taken) {
    // admin 2026-11-10: fork 到新目录 = 源目录旁边的 `<源目录名>-N`（与 vdev 上
    // agent-network-client-oe / -2 / -3 的手工习惯一致）。源目录名本身已带 `-N`
    // 时从它的主干往后数，不叠成 `-2-2`。
    const base = basename(source).replace(/-\d+$/, "") || basename(source);
    for (let n = 2; n < 1000; n++) {
      const candidate = join(dirname(source), `${base}-${n}`);
      if (!input.taken(candidate)) {
        return { workdir: candidate, workdirReason: `new_empty: next free sibling folder ${base}-${n}; only AGENTS.md / CLAUDE.md are seeded from the source` };
      }
    }
  }
  return {
    workdir: join(dirname(source), folder),
    workdirReason: "new_empty: empty sibling under the source workdir's parent (same root); source contents are not copied",
  };
}

/** Which Hub URL the clone writes: always the daemon's own.
 *
 * .201 kept the source's URL for shared-serve OpenCode sources, on the theory that the shared
 * serve dials the Hub. It does not: it dials the node's 127.0.0.1 MCP proxy, and the **node
 * process** (spawned by the daemon, with the daemon's env) forwards to the Hub. On vdev that env
 * carries NODE_USE_ENV_PROXY=1, through which the source's `http://…:9300` gets 407 and the
 * daemon's https URL works (verified 2026-11-11: TMA客户端欧8号 daemon-started on https ⇒ ready
 * and answering; on :9300 ⇒ MCP readiness timeout). The daemon's URL is reachable by
 * construction: the daemon itself is connected through it. */
export function cloneHubUrl(_source: Record<string, unknown>, daemonHub: string): string {
  return daemonHub;
}

/** Human-written instruction files a fork carries into its new folder. Never the
 * per-node generated ones (opencode.json / ANET-COMMHUB.md hold the source's
 * MCP Authorization header), never `.anet`, never symlinks. */
export const CLONE_SEED_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
const SEED_MAX_BYTES = 256 * 1024;

/** Project-level skills directories carried when fork/clone creates a new folder (copy_skills !== false). */
export const CLONE_SKILL_DIRS = [
  ".claude/skills",
  ".agents/skills",
  ".grok/skills",
  ".opencode/skill",
  ".opencode/skills",
  ".gemini/skills",
] as const;
const SKILL_FILE_MAX_BYTES = 1024 * 1024;
const SKILL_TOTAL_MAX_BYTES = 10 * 1024 * 1024;
const SKILL_TOTAL_MAX_FILES = 500;

function copySkillTreeBounded(
  from: string,
  to: string,
  budget: { files: number; bytes: number },
): number {
  let st;
  try { st = lstatSync(from); } catch { return 0; }
  if (!st.isDirectory() || st.isSymbolicLink()) return 0;
  mkdirSync(to, { recursive: true, mode: 0o700 });
  let copied = 0;
  for (const name of readdirSync(from)) {
    if (name === ".git" || name === "node_modules" || name === "auth.json") continue;
    if (budget.files <= 0 || budget.bytes <= 0) break;
    const a = join(from, name);
    const b = join(to, name);
    let child;
    try { child = lstatSync(a); } catch { continue; }
    if (child.isSymbolicLink()) continue;
    if (child.isDirectory()) {
      copied += copySkillTreeBounded(a, b, budget);
    } else if (child.isFile()) {
      if (child.size > SKILL_FILE_MAX_BYTES || child.size > budget.bytes) continue;
      if (existsSync(b)) continue;
      try {
        copyFileSync(a, b, fsConstants.COPYFILE_EXCL);
        chmodSync(b, 0o600);
        budget.files -= 1;
        budget.bytes -= child.size;
        copied += 1;
      } catch { /* skip unreadable or racing files */ }
    }
  }
  return copied;
}

/** Copy project-level skills directories from sourceWorkdir to targetWorkdir (no symlinks, bounded size). */
export function copyCloneSkills(sourceWorkdir: string, targetWorkdir: string): string[] {
  if (resolve(sourceWorkdir) === resolve(targetWorkdir)) return [];
  const budget = { files: SKILL_TOTAL_MAX_FILES, bytes: SKILL_TOTAL_MAX_BYTES };
  const copiedDirs: string[] = [];
  for (const rel of CLONE_SKILL_DIRS) {
    const from = join(sourceWorkdir, rel);
    let st;
    try { st = lstatSync(from); } catch { continue; }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    const to = join(targetWorkdir, rel);
    const count = copySkillTreeBounded(from, to, budget);
    if (count > 0) copiedDirs.push(rel);
  }
  return copiedDirs;
}

export function seedCloneInstructions(sourceWorkdir: string, targetWorkdir: string,
  rename?: { from: string; to: string }): string[] {
  if (resolve(sourceWorkdir) === resolve(targetWorkdir)) return [];
  const copied: string[] = [];
  for (const name of CLONE_SEED_FILES) {
    const from = join(sourceWorkdir, name);
    const to = join(targetWorkdir, name);
    let st;
    try { st = lstatSync(from); } catch { continue; }
    if (!st.isFile() || st.isSymbolicLink() || st.size > SEED_MAX_BYTES) continue;
    if (existsSync(to)) continue;
    try { copyFileSync(from, to, fsConstants.COPYFILE_EXCL); chmodSync(to, 0o600); copied.push(name); } catch { continue; }
    // vdev 2026-11-11：fork 出来的 8号 读 AGENTS.md 第一行仍是「# TMA客户端欧6号」。只改**恰好是**
    // 源节点名的那一行标题，其余逐字节不动。
    if (rename && rename.from && rename.to && rename.from !== rename.to) {
      try {
        const text = readFileSync(to, "utf8");
        const lines = text.split("\n");
        const i = lines.findIndex((l) => l.trim().length > 0);
        if (i >= 0 && lines[i].replace(/\r$/, "").trim() === `# ${rename.from}`) {
          lines[i] = lines[i].replace(`# ${rename.from}`, `# ${rename.to}`);
          writeFileSync(to, lines.join("\n"), { mode: 0o600 });
        }
      } catch { /* keep the verbatim copy */ }
    }
  }
  return copied;
}

/** Workdir of a source child: daemon-created entries are plain strings in the
 * registry; adopted ones are objects (`adopted: true`, `workdir`). */
export function sourceWorkdirFor(daemonWorkDir: string, alias: string): string {
  try {
    const entry = adoptedChild(daemonWorkDir, alias);
    if (entry?.workdir) return entry.workdir;
  } catch { /* malformed adopted entry: fall back to the plain registry */ }
  return childWorkDirFor(daemonWorkDir, alias);
}

function sessionField(runtime: string, source: Record<string, unknown>): { field: string; id: string } | null {
  const pick = (field: string): { field: string; id: string } | null => {
    const v = source[field];
    if (typeof v !== "string" || !v.trim() || /[\\/\0]/.test(v)) return null;
    return { field, id: v };
  };
  if (runtime === "grok-build-cli") return pick("grokCliSession") ?? pick("session");
  if (runtime === "grok-build-acp") return pick("grokSession") ?? pick("session") ?? pick("sessionId");
  if (runtime === "codex-sdk" || runtime === "codex-app-server") return pick("codexThreadId") ?? pick("session");
  if (runtime === "claude-agent-sdk" || runtime === "claude-code-cli" || runtime === "opencode-cli") {
    return pick("session") ?? pick("resume") ?? pick("sessionId");
  }
  return pick("session");
}

/** Pure. `transcriptFound` is false for OpenCode on purpose: there is nothing local to fork. */
export function planSessionCopy(input: {
  runtime: string;
  copySession: boolean;
  sessionId: string | null;
  transcriptFound: boolean;
  field: string | null;
  /** new_empty for OpenCode = fresh session (an aliased id would make two nodes in two folders write one transcript). */
  policy?: "new_empty" | "share_source";
}): SessionCopyOutcome {
  if (!input.copySession) {
    return { capability: "skipped", reason: "copy_session is false; the clone starts with no session id" };
  }
  const runtime = input.runtime;
  if (runtime === "opencode-cli") {
    if (!input.sessionId) {
      return { capability: "unsupported", reason: "OpenCode source has no session id to alias" };
    }
    if (input.policy === "new_empty") {
      return { capability: "unsupported", reason: "OpenCode clone in a new folder starts a fresh session; the source transcript is not shared across folders (hand context over by message)" };
    }
    return {
      capability: "id_aliased",
      field: input.field || "session",
      sessionId: input.sessionId,
      reason: "OpenCode cannot deep-copy a session. The id is copied so session/load continues the same server-side transcript. Both nodes share that transcript; it is not a private fork.",
    };
  }
  const fileRuntime = runtime === "claude-agent-sdk" || runtime === "claude-code-cli"
    || runtime === "codex-sdk" || runtime === "codex-app-server"
    || runtime === "grok-build-acp" || runtime === "grok-build-cli";
  if (!fileRuntime) {
    return { capability: "unsupported", reason: `no session copy for runtime ${runtime}` };
  }
  if (!input.sessionId) {
    return { capability: "unsupported", reason: "source config has no session id" };
  }
  if (!input.transcriptFound) {
    const why = runtime.startsWith("codex")
      ? "no Codex rollout file to copy into the new CODEX_HOME. The thread id is not written (resume would fail). This is not `anet node codex fork`."
      : runtime.startsWith("grok")
        ? "no Grok session directory to copy. The id is not written; grok refuses to resume a missing directory."
        : "no Claude transcript (~/.claude/projects/<cwd>/<id>.jsonl) to copy. The id is not written; a bare id would bind an empty session, not continue.";
    return { capability: "unsupported", reason: why };
  }
  return {
    capability: "files_copied",
    field: input.field || "session",
    sessionId: input.sessionId,
    reason: "session id copied together with the vendor transcript into the clone's cwd/CODEX_HOME",
  };
}

function safeEnv(src: Record<string, unknown>, skipped: string[]): Record<string, unknown> | undefined {
  if (!src.env || typeof src.env !== "object" || Array.isArray(src.env)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src.env as Record<string, unknown>)) {
    if (v && typeof v === "object" && typeof (v as { _envRef?: unknown })._envRef === "string") {
      out[k] = { _envRef: (v as { _envRef: string })._envRef };
      continue;
    }
    if (typeof v === "string" && (SECRET_KEY_RX.test(k) || SECRET_VALUE_RX.test(v))) {
      skipped.push(k);
      out[k] = { _envRef: k };
      continue;
    }
    if (typeof v === "string") out[k] = v;
    else skipped.push(k);
  }
  return out;
}

function safeChannels(raw: unknown, skipped: string[]): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const kept: string[] = [];
  for (const ch of raw) {
    if (typeof ch === "string" && (ch.includes("commhub") || ch.startsWith("server:"))) kept.push(ch);
    else skipped.push(typeof ch === "string" ? `channel:${ch.slice(0, 40)}` : "channel");
  }
  return kept.length ? kept : undefined;
}

function safeFlags(raw: unknown, skipped: string[]): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && SECRET_VALUE_RX.test(v)) { skipped.push(`flags.${k}`); continue; }
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** New config. `token` is the hub-minted ntok_; the source token is never read into the result. */
export function buildClonedConfig(input: {
  source: Record<string, unknown>;
  name: string;
  nodeId: string;
  token: string;
  hubUrl: string;
  session: SessionCopyOutcome;
  targetWorkdir: string;
}): { config: Record<string, unknown>; skipped: string[] } {
  const src = input.source;
  const skipped: string[] = [];
  const config: Record<string, unknown> = {
    node_id: input.nodeId,
    node_name: input.name,
    alias: input.name,
    token: input.token,
    hub: input.hubUrl,
  };
  for (const f of COPY_FIELDS) {
    if (f === "hub") continue;
    const v = src[f];
    if (v === undefined || v === null || v === "") continue;
    config[f] = v;
  }
  if (typeof src.runtime === "string") config.runtime = src.runtime;
  const flags = safeFlags(src.flags, skipped);
  if (flags) config.flags = flags;
  const channels = safeChannels(src.channels, skipped);
  if (channels) config.channels = channels;
  const env = safeEnv(src, skipped);
  if (env && Object.keys(env).length) config.env = env;
  if (typeof src.codexProjectDir === "string" && src.codexProjectDir) {
    config.codexProjectDir = input.targetWorkdir;
  }
  if ((input.session.capability === "files_copied" || input.session.capability === "id_aliased") && input.session.sessionId && input.session.field) {
    config[input.session.field] = input.session.sessionId;
    if (input.session.field !== "session" && (input.session.capability === "files_copied")) {
      // Claude resume also reads config.session. Codex/grok use their own field.
    }
    if (src.runtime === "claude-agent-sdk" || src.runtime === "claude-code-cli" || src.runtime === "opencode-cli") {
      config.session = input.session.sessionId;
    }
  }
  return { config, skipped };
}

function copyFilePrivate(from: string, to: string): boolean {
  let st;
  try { st = lstatSync(from); } catch { return false; }
  if (!st.isFile() || st.isSymbolicLink()) return false;
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  copyFileSync(from, to);
  return true;
}

function copyDirNoSymlink(from: string, to: string): number {
  let n = 0;
  let st;
  try { st = lstatSync(from); } catch { return 0; }
  if (!st.isDirectory() || st.isSymbolicLink()) return 0;
  mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(from)) {
    if (name === "auth.json" || name === ".anet-copresence.env") continue;
    const a = join(from, name);
    const b = join(to, name);
    let child;
    try { child = lstatSync(a); } catch { continue; }
    if (child.isSymbolicLink()) continue;
    if (child.isDirectory()) n += copyDirNoSymlink(a, b);
    else if (child.isFile()) {
      copyFileSync(a, b);
      n += 1;
    }
  }
  return n;
}

export function claudeTranscriptPath(home: string, cwd: string, sessionId: string): string {
  return join(home, ".claude", "projects", encodeCwd(cwd), `${sessionId}.jsonl`);
}

/** Copy vendor session state. Returns whether a transcript was actually copied. */
export function copySessionTranscript(input: {
  runtime: string;
  sessionId: string;
  sourceWorkdir: string;
  targetWorkdir: string;
  sourceNodeDir: string;
  targetNodeDir: string;
  home: string;
}): boolean {
  const same = resolve(input.sourceWorkdir) === resolve(input.targetWorkdir);
  if (input.runtime === "claude-agent-sdk" || input.runtime === "claude-code-cli") {
    const from = claudeTranscriptPath(input.home, input.sourceWorkdir, input.sessionId);
    const to = claudeTranscriptPath(input.home, input.targetWorkdir, input.sessionId);
    if (same) return existsSync(from) && lstatSync(from).isFile();
    return copyFilePrivate(from, to);
  }
  if (input.runtime === "codex-sdk" || input.runtime === "codex-app-server") {
    const homes = [join(input.sourceNodeDir, "codex-home"), join(input.home, ".codex")];
    for (const home of homes) {
      const sessionsRoot = join(home, "sessions");
      const file = findCodexRolloutFile(sessionsRoot, input.sessionId);
      if (!file) continue;
      const rel = file.slice(sessionsRoot.length).replace(/^[/\\]+/, "");
      const destHome = join(input.targetNodeDir, "codex-home");
      return copyFilePrivate(file, join(destHome, "sessions", rel));
    }
    return false;
  }
  if (input.runtime === "grok-build-acp" || input.runtime === "grok-build-cli") {
    const from = join(input.home, ".grok", "sessions", encodeURIComponent(resolve(input.sourceWorkdir)), input.sessionId);
    const to = join(input.home, ".grok", "sessions", encodeURIComponent(resolve(input.targetWorkdir)), input.sessionId);
    if (same) {
      try { return lstatSync(from).isDirectory() && !lstatSync(from).isSymbolicLink(); } catch { return false; }
    }
    return copyDirNoSymlink(from, to) > 0;
  }
  return false;
}

export interface CloneRequestBody {
  source_node_id?: string;
  source_alias?: string;
  copy_session?: boolean;
  copy_secrets?: boolean;
  copy_skills?: boolean;
  copy_rules?: boolean;
  workdir_policy?: string;
  channels?: unknown;
}

interface ClonePull {
  ok?: boolean;
  error?: string;
  network_id?: string;
  node_spec?: { name?: string; runtime?: string; model?: string | null };
  child_token?: string;
  env_blob?: Record<string, string>;
  clone?: CloneRequestBody;
}

const RUNTIME_LABEL_ALIASES: Readonly<Record<string, string>> = {
  "opencode-sdk": "opencode-cli",
  opencode: "opencode-cli",
  "antigravity-sdk": "antigravity-acp",
  antigravity: "antigravity-acp",
  "antigravity-cli": "antigravity-acp",
  agy: "antigravity-acp",
};

export function normalizeClonedRuntime(raw: string): string {
  return RUNTIME_LABEL_ALIASES[raw] ?? raw;
}

const FORBIDDEN_CLONE_SECRET_KEY_RX = /^(COMMHUB_TOKEN|COMMHUB_AUTH_TOKEN|ANET_TOKEN|ANET_AUTH_TOKEN|AUTH_TOKEN)$/i;
const FORBIDDEN_CLONE_SECRET_VAL_RX = /^(ntok_|utok_|atok_)/i;

function filterClonedSecretMap(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") continue;
    if (!validScopedSecretKey(k) || FORBIDDEN_CLONE_SECRET_KEY_RX.test(k)) continue;
    if (!v || Buffer.byteLength(v) > 8192 || v.includes("\0") || FORBIDDEN_CLONE_SECRET_VAL_RX.test(v)) continue;
    out[k] = v;
  }
  return out;
}

function readLegacySecretsEnvFile(nodeDir: string): Record<string, string> {
  const path = join(nodeDir, "secrets.env");
  if (!existsSync(path)) return {};
  const before = lstatSync(path);
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  let text = "";
  try {
    const st = fstatSync(fd);
    if (
      !st.isFile() || before.isSymbolicLink() || st.nlink !== 1 || st.dev !== before.dev || st.ino !== before.ino
      || st.size > 256 * 1024
      || (process.getuid && st.uid !== process.getuid())
      || (process.platform !== "win32" && (st.mode & 0o077))
    ) {
      throw new Error("unsafe_legacy_secrets_env");
    }
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const raw: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const body = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    let val = body.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      const q = val[0];
      val = val.slice(1, -1);
      if (q === "\"") val = val.replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
    }
    raw[key] = val;
  }
  return filterClonedSecretMap(raw);
}

export interface CopyClonedSecretsResult {
  nodeSecretsCopied: number;
  daemonScopedCopied: number;
  legacyEnv: Record<string, string>;
}

/**
 * Copy source node's own secrets locally on the Daemon host (0 plaintext through Hub):
 *   1. `<sourceNodeDir>/node-secrets.json` → `<targetNodeDir>/node-secrets.json` (rewritten node_id)
 *   2. `<daemonDir>/scoped-secrets.json` `nodes[sourceNodeId]` → `nodes[targetNodeId]` (under `.scoped-secrets.lock`)
 *   3. Legacy `<sourceNodeDir>/secrets.env` → returned as filtered env map (never copies ntok_/utok_).
 */
export function copyClonedNodeSecrets(input: {
  sourceNodeDir: string;
  targetNodeDir: string;
  sourceNodeId?: string | null;
  targetNodeId: string;
  networkId: string;
  daemonDir?: string | null;
  daemonNodeId?: string | null;
  warn?: (msg: string) => void;
}): CopyClonedSecretsResult {
  const warn = input.warn ?? (() => {});
  let nodeSecretsCopied = 0;
  let daemonScopedCopied = 0;
  let legacyEnv: Record<string, string> = {};

  // 1. Independent node-secrets.json
  const srcNodeSecretsPath = join(input.sourceNodeDir, "node-secrets.json");
  if (existsSync(srcNodeSecretsPath) && input.networkId) {
    try {
      let ownValues: Record<string, string> = {};
      try {
        ownValues = readIndependentNodeEnv(input.sourceNodeDir);
      } catch {
        const s = scopedSecretJson(srcNodeSecretsPath);
        if (
          s?.schema === 1 && s?.values && typeof s.values === "object" && !Array.isArray(s.values)
          && (!input.sourceNodeId || s.node_id === input.sourceNodeId)
        ) {
          ownValues = s.values as Record<string, string>;
        }
      }
      const filtered = filterClonedSecretMap(ownValues);
      const keys = Object.keys(filtered);
      if (keys.length > 0 && keys.length <= 128) {
        mkdirSync(input.targetNodeDir, { recursive: true, mode: 0o700 });
        atomicWriteJson(join(input.targetNodeDir, "node-secrets.json"), {
          schema: 1,
          node_id: input.targetNodeId,
          network_id: input.networkId,
          revision: 0,
          values: filtered,
        });
        nodeSecretsCopied = keys.length;
      }
    } catch (e: any) {
      warn(`[clone-node] node-secrets.json copy skipped: ${e?.message || e}`);
    }
  }

  // 2. Daemon-scoped per-node secrets (<daemonDir>/scoped-secrets.json -> nodes[sourceNodeId])
  if (input.daemonDir && input.daemonNodeId && input.sourceNodeId && input.networkId) {
    const storePath = join(input.daemonDir, "scoped-secrets.json");
    if (existsSync(storePath)) {
      const lockPath = join(input.daemonDir, ".scoped-secrets.lock");
      let fd: number | null = null;
      try {
        fd = openSync(lockPath, "wx", 0o600);
        const s = scopedSecretJson(storePath);
        if (
          s?.schema === 1
          && s.network_id === input.networkId
          && s.daemon_node_id === input.daemonNodeId
          && Number.isSafeInteger(s.revision) && s.revision >= 0
          && s.nodes && typeof s.nodes === "object" && !Array.isArray(s.nodes)
        ) {
          const srcOwn = s.nodes[input.sourceNodeId];
          if (srcOwn && typeof srcOwn === "object" && !Array.isArray(srcOwn)) {
            const filtered = filterClonedSecretMap(srcOwn as Record<string, unknown>);
            const keys = Object.keys(filtered);
            const nodeCount = Object.keys(s.nodes).length;
            if (keys.length > 0 && keys.length <= 128 && (Object.hasOwn(s.nodes, input.targetNodeId) || nodeCount < 200)) {
              s.nodes[input.targetNodeId] = filtered;
              s.revision += 1;
              atomicWriteJson(storePath, s);
              daemonScopedCopied = keys.length;
            }
          }
        }
      } catch (e: any) {
        warn(`[clone-node] daemon scoped-secrets copy skipped: ${e?.message || e}`);
      } finally {
        if (fd !== null) {
          try { closeSync(fd); } catch { /* ignore */ }
          try { unlinkSync(lockPath); } catch { /* ignore */ }
        }
      }
    }
  }

  // 3. Legacy <sourceNodeDir>/secrets.env
  try {
    legacyEnv = readLegacySecretsEnvFile(input.sourceNodeDir);
  } catch (e: any) {
    warn(`[clone-node] legacy secrets.env copy skipped: ${e?.message || e}`);
  }

  return { nodeSecretsCopied, daemonScopedCopied, legacyEnv };
}

export async function handleCloneNodeDoorbell(
  event: { request_id: string },
  deps: CreateNodeDeps & { adoptRoots?: readonly string[] },
): Promise<void> {
  const { request_id } = event;
  const req = await deps.callCommHub("get_create_request", { request_id, expect_clone: true }) as ClonePull;
  if (!req?.ok || !req.node_spec?.name || !req.child_token || !req.clone?.source_alias) {
    deps.warn(`[clone-node] get_create_request failed: ${req?.error || "unknown"}`);
    if (req?.error !== "clone_request") {
      await deps.callCommHub("ack_create_request", {
        request_id, status: "failed", error: req?.error || "get_failed",
      }).catch(() => {});
    }
    return;
  }

  const alias = req.clone.source_alias;
  const policy = req.clone.workdir_policy === "share_source" ? "share_source" : "new_empty";
  const copySession = req.clone.copy_session !== false;
  const copySecrets = req.clone.copy_secrets === true;
  let sourceWorkdir: string;
  let sourceNodeDir: string;
  let source: Record<string, unknown> = {};
  // Opt in at the CLI wiring point, which must supply the current roots, not a
  // copy persisted at adoption. Existing Linux lifecycle clones are unchanged.
  const verifyRegistration = deps.adoptRoots !== undefined && (process.platform === "win32" || process.platform === "darwin");
  let adoptedSource = false;
  try {
    const live = verifyRegistration ? await deps.callCommHub("list_my_children", {}) : null;
    if (verifyRegistration && (!live?.ok || !Array.isArray(live.children))) throw Error("adopt_binding_unavailable");
    const adopted = verifyRegistration ? live.children.filter((c: any) => c?.managed === "adopted" &&
      (c.alias === alias || c.child_node_id === req.clone!.source_node_id)) : [];
    if (verifyRegistration && !adopted.length && adoptedChild(deps.workDir, alias)) throw Error("adopt_active_binding_required");
    if (adopted.length) {
      adoptedSource = true;
      const entry = adoptedChild(deps.workDir, alias);
      const networkId = deps.providerScope?.networkId;
      if (adopted.length !== 1 || !networkId || req.network_id !== networkId || !entry?.configPath ||
          entry.binding_mode !== "registration_only" || !req.clone.source_node_id ||
          req.clone.source_node_id !== entry.node_id || adopted[0].alias !== alias ||
          adopted[0].child_node_id !== entry.node_id || adopted[0].binding_request_id !== entry.request_id)
        throw Error("adopt_active_binding_required");
      const identity = verifyRegistrationIdentity({ node_id: entry.node_id, alias, network_id: networkId, workdir: entry.workdir }, {
        home: resolveChildHome(process.env, process.platform), hubUrl: deps.hubUrl, networkId,
        adoptRoots: deps.adoptRoots ?? [], uid: process.getuid?.() ?? -1, daemonEnv: process.env,
      }, entry.configPath);
      if (identity.nodeDir !== entry.nodeDir) throw Error("adopt_identity_changed");
      sourceWorkdir = identity.workdir;
      sourceNodeDir = identity.nodeDir;
      source = identity.config;
    } else {
      sourceWorkdir = verifyRegistration ? childWorkDirFor(deps.workDir, alias) : sourceWorkdirFor(deps.workDir, alias);
      const nodesRoot = join(sourceWorkdir, ".anet", "nodes");
      const sourceDirName = resolveChildDirName(nodesRoot, alias);
      sourceNodeDir = sourceDirName ? join(nodesRoot, sourceDirName) : "";
      source = JSON.parse(readFileSync(sourceNodeDir ? join(sourceNodeDir, "config.json") : "", "utf-8"));
    }
  } catch (e: any) {
    const msg = adoptedSource || verifyRegistration && /^adopt_/.test(e?.message ?? "")
      ? "adopt_clone_source_unverified" : `source_config_missing:${alias}`;
    deps.warn(`[clone-node] ${msg}`);
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: msg,
    }).catch(() => {});
    return;
  }
  if (source.role === "host_supervisor") {
    await deps.callCommHub("ack_create_request", {
      request_id, status: "rejected", error: "cannot_clone_daemon",
    }).catch(() => {});
    return;
  }
  const rawRuntime = typeof source.runtime === "string" ? source.runtime : (req.node_spec.runtime || "");
  const runtime = normalizeClonedRuntime(rawRuntime);
  if (deps.allowedRuntimes && deps.allowedRuntimes.length > 0 && !deps.allowedRuntimes.includes(runtime)) {
    await deps.callCommHub("ack_create_request", {
      request_id, status: "rejected", error: `runtime_not_in_local_allowlist: ${runtime}`,
    }).catch(() => {});
    return;
  }

  const disk = planCloneWorkdir({
    policy, sourceWorkdir, daemonWorkdir: deps.workDir, newName: req.node_spec.name, taken: existsSync,
  });
  let childWorkDir = disk.workdir;
  const childDirName = childDirNameForCreate(req.node_spec.name, policy === "new_empty" ? childWorkDir : sourceWorkdir);
  if (policy === "new_empty") {
    try {
      childWorkDir = prepareChildWorkdir(disk.workdir, childDirName, {
        home: resolveChildHome(process.env, process.platform),
        platform: process.platform,
      });
    } catch (e: any) {
      const msg = e instanceof WorkdirError ? e.message : `workdir_invalid:${e?.message || e}`;
      deps.warn(`[clone-node] ${msg} (${disk.workdirReason})`);
      await deps.callCommHub("ack_create_request", {
        request_id, status: "rejected", error: `validate: ${msg}`.slice(0, 800),
      }).catch(() => {});
      return;
    }
  }
  deps.log(`[clone-node] workdir ${childWorkDir} — ${disk.workdirReason}`);
  if (policy === "new_empty") {
    if (req.clone.copy_rules !== false) {
      const seeded = seedCloneInstructions(sourceWorkdir, childWorkDir, { from: alias, to: req.node_spec.name });
      if (seeded.length) deps.log(`[clone-node] seeded ${seeded.join(", ")} from ${sourceWorkdir}`);
    }
    if (req.clone.copy_skills !== false) {
      const copiedSkills = copyCloneSkills(sourceWorkdir, childWorkDir);
      if (copiedSkills.length) deps.log(`[clone-node] copied skills ${copiedSkills.join(", ")} from ${sourceWorkdir}`);
    }
  }

  const childDir = join(childWorkDir, ".anet", "nodes", childDirName);
  try {
    const prev = JSON.parse(readFileSync(join(childDir, "config.json"), "utf-8"));
    const existingAlias = prev?.alias ?? prev?.node_name;
    if (existingAlias !== undefined && existingAlias !== req.node_spec.name) {
      const msg = `node_name_conflict: ${childDirName} already holds "${String(existingAlias).slice(0, 80)}"`;
      await deps.callCommHub("ack_create_request", {
        request_id, status: "rejected", error: msg.slice(0, 800),
      }).catch(() => {});
      return;
    }
  } catch { /* no config yet */ }

  const picked = sessionField(runtime, source);
  const home = resolveChildHome(process.env, process.platform);
  const nodeId = cloneNodeIdFromRequest(request_id);
  let transcriptFound = false;
  if (copySession && picked && runtime !== "opencode-cli") {
    transcriptFound = copySessionTranscript({
      runtime,
      sessionId: picked.id,
      sourceWorkdir,
      targetWorkdir: childWorkDir,
      sourceNodeDir,
      targetNodeDir: childDir,
      home,
    });
  }
  const session = planSessionCopy({
    runtime,
    copySession,
    sessionId: picked?.id ?? null,
    transcriptFound: runtime === "opencode-cli" ? false : transcriptFound,
    field: picked?.field ?? null,
    policy,
  });
  if (session.capability !== "files_copied" && runtime !== "opencode-cli") {
    // A failed or skipped copy must not leave a half-written transcript under the new cwd.
    if (picked && (runtime === "claude-agent-sdk" || runtime === "claude-code-cli")) {
      const stray = claudeTranscriptPath(home, childWorkDir, picked.id);
      if (resolve(stray) !== resolve(claudeTranscriptPath(home, sourceWorkdir, picked.id))) {
        try { rmSync(stray, { force: true }); } catch { /* ok */ }
      }
    }
  }
  const effectiveNetworkId = (typeof source.network_id === "string" && source.network_id)
    ? source.network_id
    : (deps.providerScope?.networkId || req.network_id || "");
  const { config, skipped } = buildClonedConfig({
    source: { ...source, ...(runtime ? { runtime } : {}) },
    name: req.node_spec.name, nodeId, token: req.child_token,
    hubUrl: cloneHubUrl(source, deps.hubUrl),
    session, targetWorkdir: childWorkDir,
  });
  if (!config.network_id && effectiveNetworkId) config.network_id = effectiveNetworkId;
  if (Array.isArray(req.clone.channels) && !config.channels) {
    const ch = safeChannels(req.clone.channels, skipped);
    if (ch) config.channels = ch;
  }
  if (config.token !== req.child_token || config.token === source.token) {
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: "refusing to write the source token",
    }).catch(() => {});
    return;
  }
  deps.log(`[clone-node] session ${session.capability}: ${session.reason}`);
  if (skipped.length) deps.log(`[clone-node] skipped secrets/channels: ${skipped.join(", ")}`);


  const childCfgPath = join(childDir, "config.json");
  try {
    if (runtime === "opencode-cli") writeCreatedOpencodeProfile(childDir, config);
    else {
      mkdirSync(childDir, { recursive: true, mode: 0o700 });
      atomicWriteJson(childCfgPath, config);
    }
    if (config.codexCopresence === true && runtime === "codex-app-server") {
      try { writeCopresenceYoloToCodexHome(join(childDir, "codex-home")); } catch (e: any) {
        deps.warn(`[clone-node] codex-home yolo seed failed: ${e?.message || e}`);
      }
    }
  } catch (e: any) {
    deps.warn(`[clone-node] write config failed: ${e?.message || e}`);
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: `write_config: ${e?.message || e}`.slice(0, 800),
    }).catch(() => {});
    return;
  }
  try {
    recordChildWorkdir(deps.workDir, req.node_spec.name, childWorkDir);
  } catch (e: any) {
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: `workdir_registry: ${e?.message || e}`.slice(0, 800),
    }).catch(() => {});
    return;
  }

  // Bind cloned child to the owning Daemon's scoped secrets store (same as create_node),
  // so it inherits Daemon-level defaults and any per-node secrets copied below.
  const daemonDir = deps.providerScope
    ? join(deps.workDir, ".anet", "nodes", deps.providerScope.alias)
    : null;
  if (deps.providerScope && daemonDir && effectiveNetworkId) {
    try {
      atomicWriteJson(join(childDir, "secrets-source.json"), {
        schema: 1,
        daemon_dir: daemonDir,
        network_id: effectiveNetworkId,
        daemon_node_id: deps.providerScope.daemonId,
        node_id: nodeId,
      });
    } catch (e: any) {
      deps.warn(`[clone-node] secrets-source.json write failed: ${e?.message || e}`);
    }
  }

  let mergedEnvBlob: Record<string, string> = {};
  if (copySecrets) {
    const sourceNodeId = req.clone.source_node_id
      || (typeof source.node_id === "string" ? source.node_id : null);
    const copiedSecrets = copyClonedNodeSecrets({
      sourceNodeDir,
      targetNodeDir: childDir,
      sourceNodeId,
      targetNodeId: nodeId,
      networkId: effectiveNetworkId,
      daemonDir,
      daemonNodeId: deps.providerScope?.daemonId ?? null,
      warn: deps.warn,
    });
    const legacyCount = Object.keys(copiedSecrets.legacyEnv).length;
    if (copiedSecrets.nodeSecretsCopied || copiedSecrets.daemonScopedCopied || legacyCount) {
      deps.log(
        `[clone-node] copied secrets: node_secrets=${copiedSecrets.nodeSecretsCopied}, daemon_scoped=${copiedSecrets.daemonScopedCopied}, legacy_env=${legacyCount}`,
      );
    }
    mergedEnvBlob = { ...copiedSecrets.legacyEnv };
  }
  if (req.env_blob && Object.keys(req.env_blob).length > 0) {
    mergedEnvBlob = { ...mergedEnvBlob, ...req.env_blob };
  }
  if (Object.keys(mergedEnvBlob).length > 0) {
    try { writeChildSecretsEnv(childWorkDir, childDirName, mergedEnvBlob, deps.serializeEnvLocal); }
    catch (e: any) { deps.warn(`[clone-node] secrets.env write failed: ${e?.message || e}`); }
  }

  let anetBin: string;
  try { anetBin = getAnetBinAbs(); }
  catch (e: any) {
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: `bin: ${e?.message || e}`.slice(0, 800),
    }).catch(() => {});
    return;
  }

  let childPid = -1;
  try {
    const launch = deps.spawnChild ?? ((bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) =>
      spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "ignore", "ignore"], detached: true }));
    const child = launch(anetBin, ["node", "start", childDirName], { cwd: childWorkDir, env: daemonChildCliEnv(deps.hubUrl) });
    childPid = child.pid || -1;
    try { child.stdin?.destroy(); } catch { /* ok */ }
    try { child.stdout?.destroy(); } catch { /* ok */ }
    try { child.stderr?.destroy(); } catch { /* ok */ }
    child.unref();
    if (childPid > 0) process.kill(childPid, 0);
  } catch (e: any) {
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: `fork_start: ${e?.message || e}`.slice(0, 800),
    }).catch(() => {});
    return;
  }
  if (childPid > 0) {
    try {
      const { recordSpawnedChild } = await import("./stop-daemon.js");
      recordSpawnedChild(nodeId, req.node_spec.name, childPid);
    } catch (e: any) {
      deps.warn(`[clone-node] childrenMap record failed: ${e?.message || e}`);
    }
  }
  const waitMs = deps.capabilityCheckMs ?? 5_000;
  if (waitMs > 0) await new Promise<void>((r) => setTimeout(r, waitMs));
  if (childPid > 0) {
    try { process.kill(childPid, 0); }
    catch {
      try {
        const { forgetSpawnedChild } = await import("./stop-daemon.js");
        forgetSpawnedChild(nodeId);
      } catch { /* ok */ }
      await deps.callCommHub("ack_create_request", {
        request_id, status: "runtime_capability_check_failed",
        error: `clone child died within ${waitMs}ms`, runtime,
      }).catch(() => {});
      return;
    }
  }
  await deps.callCommHub("ack_create_request", {
    request_id, status: "started", child_pid: childPid,
  }).catch((e: any) => deps.warn(`[clone-node] ack failed: ${e?.message || e}`));
}
