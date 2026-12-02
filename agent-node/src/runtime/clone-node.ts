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

import { ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { childDirNameForCreate } from "./child-dir-name.js";
import { assertWorkdirAllowed, assertWorkdirAscii, prepareChildWorkdir, recordChildWorkdir, WorkdirError } from "./child-workdir.js";
import { assertClonePath, canonicalWindowsClonePath, readCloneFile, readCloneInstructions, sameCloneEntry, sameCloneFile, streamCloneSnapshot } from "./clone-source-proof.js";
import { isValidNodeName, nodeDirNameFor, NODE_FOLDER_RE } from "../shared/node-name.js";
import { atomicWriteJson, atomicWritePrivateText } from "./config-apply.js";
import { mergeCopresenceYoloIntoToml } from "./codex-copresence-yolo.js";
import {
  daemonChildCliEnv,
  getAnetBinAbs,
  minimalEnv,
  resolveChildHome,
  type CreateNodeDeps,
} from "./create-node-daemon.js";
import { daemonCliLaunch } from "./daemon-cli-launch.js";
import { writeCreatedOpencodeProfile } from "./opencode-create-profile.js";
import { validScopedSecretKey } from "../shared/scoped-secret-contract.js";
import { parseWindowsAclProbe, readWindowsAcl } from "../shared/private-file.js";
import { renameOverExistingSync } from "../shared/windows-rename-retry.js";

/** Legacy ANet archive key, retained for source lookup only. */
export function encodeCwd(cwd: string): string {
  const t = cwd.replace(/[^a-zA-Z0-9\-_]/g, "-");
  return t === "" ? "unknown" : t;
}

const CLAUDE_PROJECT_KEY_MAX = 200;
export function claudeProjectKey(cwd: string): string {
  const key = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (key.length <= CLAUDE_PROJECT_KEY_MAX) return key;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = ((hash << 5) - hash + cwd.charCodeAt(i)) | 0;
  return `${key.slice(0, CLAUDE_PROJECT_KEY_MAX)}-${Math.abs(hash).toString(36)}`;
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
    const sourceBase = basename(source);
    const useNodeName = /[^\x20-\x7e]/.test(sourceBase);
    const base = useNodeName ? folder : sourceBase.replace(/-\d+$/, "") || sourceBase;
    for (let n = useNodeName ? 1 : 2; n < 1000; n++) {
      const candidate = join(dirname(source), n === 1 ? base : `${base}-${n}`);
      if (!input.taken(candidate)) {
        return { workdir: candidate, workdirReason: `new_empty: next free sibling folder ${basename(candidate)}; only AGENTS.md / CLAUDE.md are seeded from the source` };
      }
    }
    if (useNodeName) throw new WorkdirError("workdir_create_failed", "no_available_sibling");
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
const NEVER_COPY = new Set(["vault-grants.json", "token", "revoked-vault-keys.json", "managed-children.json",
  "active-turn.json", "auth.json", ".anet-copresence.env", "node-secrets.json", "scoped-secrets.json", "secrets-source.json", "secrets.env"]);
function cloneFileAllowed(name: string): boolean {
  const lower = name.toLowerCase();
  return !NEVER_COPY.has(lower) && !/^(?:\.?opencode-attach\.sh|\.?vault-grants)(?:$|[.~-])/.test(lower);
}

function prepareCopyDirectory(path: string, created?: Map<string, BigIntStats>): void {
  if (dirname(path) !== path) {
    try { assertClonePath(dirname(path), true); } catch (e: any) {
      if (e?.code !== "ENOENT") throw e;
      prepareCopyDirectory(dirname(path), created);
    }
  }
  let made = false;
  try { mkdirSync(path, { mode: 0o700 }); made = true; } catch (e: any) { if (e?.code !== "EEXIST") throw e; }
  const identity = assertClonePath(path, true);
  if (made) created?.set(path, identity);
}

type CloneCreated = Map<string, BigIntStats>;

function writeNewCloneFile(path: string, body: string | Buffer, created?: CloneCreated): void {
  prepareCopyDirectory(dirname(path), created);
  const parent = assertClonePath(dirname(path), true);
  if (process.getuid && (parent.uid !== BigInt(process.getuid()) || (parent.mode & 0o022n) !== 0n)) throw Error("clone_parent_not_private");
  const temp = join(dirname(path), `.clone-${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  let identity: BigIntStats | undefined;
  try {
    identity = fstatSync(fd, { bigint: true });
    writeFileSync(fd, body);
    if (!sameCloneFile(parent, assertClonePath(dirname(path), true))) throw Error("clone_parent_changed");
    linkSync(temp, path);
    created?.set(path, identity);
  } finally {
    closeSync(fd);
    if (identity) removeOwnedCloneEntry(temp, identity);
  }
}

function recordCloneRegistry(workDir: string, alias: string, workdir: string, created: CloneCreated,
  finish: ((commit: boolean) => void)[]): void {
  const daemonRoot = realpathSync.native(workDir);
  const path = join(daemonRoot, ".anet", "child-workdirs.json");
  const prior = lstatSync(path, { throwIfNoEntry: false });
  const original = prior ? readCloneFile(path, 4 * 1024 * 1024, process.platform !== "win32").toString("utf8") : undefined;
  const entries = original === undefined ? {} : JSON.parse(original);
  const recorded = Object.hasOwn(entries, alias);
  if (recorded && typeof entries[alias] !== "string") throw Error("adopt_registry_conflict");
  const useDaemonCwd = sameCloneEntry(resolve(workdir), daemonRoot);
  if (useDaemonCwd ? !recorded : entries[alias] === workdir) return;
  if (useDaemonCwd) delete entries[alias];
  else entries[alias] = workdir;
  prepareCopyDirectory(dirname(path), created);
  recordChildWorkdir(daemonRoot, alias, useDaemonCwd ? daemonRoot : workdir);
  const installed = assertClonePath(path, false);
  const expected = JSON.stringify(entries, null, 2) + "\n";
  finish.push(commit => {
    if (commit || !sameCloneFile(installed, assertClonePath(path, false)) ||
        readCloneFile(path, 4 * 1024 * 1024, process.platform !== "win32").toString("utf8") !== expected) return;
    if (original === undefined) removeOwnedCloneEntry(path, installed);
    else atomicWritePrivateText(path, original);
  });
}

function forkFailureDetail(error: unknown, phase?: string): string {
  const message = error instanceof Error ? error.message : undefined;
  // The trusted CLI pin diagnostic is intentionally actionable, like create_node.
  if (phase === "bin" && message?.startsWith("anet_bin_unsafe_path:")) return message;
  if (phase === "fork_start" && message === "child process was not created") {
    return "The launcher did not start. Check that anet can run, then retry Fork.";
  }
  if (phase === "write_config" && (message === "OpenCode Fork refuses an existing node config" ||
      message === "OpenCode Fork refuses an existing runtime binding")) return "Choose a new name for the Fork.";
  if (error instanceof WorkdirError) {
    if (error.code === "workdir_not_ascii") return "请选一个全英文的文件夹";
    return /^[a-z_]+$/.test(error.code) ? `${error.code}: Choose another folder and retry Fork.` : "Choose another folder and retry Fork.";
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(code)) {
    return `${code}: Check folder permissions or choose another folder, then retry Fork.`;
  }
  switch (message) {
    case "clone_parent_not_private": return "clone_parent_not_private: Make the folder writable only by you, or choose another name and retry Fork.";
    case "adopt_registry_conflict": return "adopt_registry_conflict: Choose a name not used by an adopted node and retry Fork.";
    default: return "Fork could not finish. Check the [clone-node] line in the local daemon log, then retry Fork.";
  }
}

function copySkillTreeBounded(
  from: string,
  to: string,
  budget: { files: number; bytes: number },
  skipped: () => void,
  created?: CloneCreated,
): number {
  let st;
  try { st = assertClonePath(from, true); } catch { skipped(); return 0; }
  if (!st.isDirectory() || st.isSymbolicLink()) return 0;
  try { prepareCopyDirectory(to, created); } catch (e) { if (created) throw e; skipped(); return 0; }
  let copied = 0;
  let names: string[];
  try { names = readdirSync(from); } catch { skipped(); return 0; }
  for (const name of names) {
    if (name === ".git" || name === "node_modules" || !cloneFileAllowed(name)) continue;
    if (budget.files <= 0 || budget.bytes <= 0) { skipped(); break; }
    const a = join(from, name);
    const b = join(to, name);
    let child;
    try { child = lstatSync(a); } catch { skipped(); continue; }
    if (child.isSymbolicLink()) { skipped(); continue; }
    if (child.isDirectory()) {
      copied += copySkillTreeBounded(a, b, budget, skipped, created);
    } else if (child.isFile()) {
      if (child.size > SKILL_FILE_MAX_BYTES || child.size > budget.bytes || existsSync(b)) { skipped(); continue; }
      let data: Buffer;
      try { data = readCloneFile(a, Math.min(SKILL_FILE_MAX_BYTES, budget.bytes)); }
      catch { skipped(); continue; }
      try {
        writeNewCloneFile(b, data, created);
        budget.files -= 1;
        budget.bytes -= data.length;
        copied += 1;
      } catch (e) { if (created) throw e; skipped(); }
    }
  }
  return copied;
}

/** Copy project-level skills directories from sourceWorkdir to targetWorkdir (no symlinks, bounded size). */
export function copyCloneSkills(sourceWorkdir: string, targetWorkdir: string, skipped = () => {}, created?: CloneCreated): string[] {
  if (resolve(sourceWorkdir) === resolve(targetWorkdir)) return [];
  const budget = { files: SKILL_TOTAL_MAX_FILES, bytes: SKILL_TOTAL_MAX_BYTES };
  const copiedDirs: string[] = [];
  for (const rel of CLONE_SKILL_DIRS) {
    const from = join(sourceWorkdir, rel);
    let st;
    try { st = lstatSync(from); } catch (e: any) { if (e?.code !== "ENOENT") skipped(); continue; }
    if (!st.isDirectory() || st.isSymbolicLink()) { skipped(); continue; }
    const to = join(targetWorkdir, rel);
    const count = copySkillTreeBounded(from, to, budget, skipped, created);
    if (count > 0) copiedDirs.push(rel);
  }
  return copiedDirs;
}

export function seedCloneInstructions(sourceWorkdir: string, targetWorkdir: string,
  rename?: { from: string; to: string }, created?: CloneCreated): string[] {
  if (resolve(sourceWorkdir) === resolve(targetWorkdir)) return [];
  const copied: string[] = [];
  for (const name of CLONE_SEED_FILES) {
    const from = join(sourceWorkdir, name);
    const to = join(targetWorkdir, name);
    let st;
    try { st = lstatSync(from); } catch { continue; }
    if (!st.isFile() || st.isSymbolicLink() || st.size > SEED_MAX_BYTES) continue;
    if (existsSync(to)) continue;
    let data: Buffer;
    try {
      assertClonePath(targetWorkdir, true);
      data = readCloneInstructions(from, SEED_MAX_BYTES);
      // Adjust just the heading, before creating the destination file.
      if (rename && rename.from && rename.to && rename.from !== rename.to) {
        const lines = data.toString("utf8").split("\n");
        const i = lines.findIndex((l) => l.trim().length > 0);
        if (i >= 0 && lines[i].replace(/\r$/, "").trim() === `# ${rename.from}`) {
          lines[i] = lines[i].replace(`# ${rename.from}`, `# ${rename.to}`);
          data = Buffer.from(lines.join("\n"));
        }
      }
    } catch { continue; }
    try {
      writeNewCloneFile(to, data, created);
      copied.push(name);
    } catch (e) { if (created) throw e; }
  }
  return copied;
}

/** Translate only the two root-owned macOS aliases at the registry boundary.
 * The remaining path is left untouched for the normal no-symlink proof. */
function registeredClonePath(path: string): string {
  if (process.platform !== "darwin") return path;
  const root = path === "/tmp" || path.startsWith("/tmp/") ? "/tmp"
    : path === "/var" || path.startsWith("/var/") ? "/var" : undefined;
  if (root === undefined) return path;
  const expected = `private${root}`;
  const st = lstatSync(root);
  if (!st.isSymbolicLink() || st.uid !== 0 || readlinkSync(root) !== expected) throw Error("source_path_unsafe");
  return `/${expected}${path.slice(root.length)}`;
}

/** Workdir of a source child: daemon-created entries are plain strings in the
 * registry; adopted ones are objects (`adopted: true`, `workdir`). */
const WINDOWS_VOLUME_PROBE_CODE = /^(?:ENOENT|EACCES|EPERM|ETIMEDOUT|ENOBUFS|OTHER|EXIT_[0-9]{1,10}|PARSE_(?:EMPTY|JSON|SID|FIELDS|ACE)|DRIVE_EMPTY)$/;
class WindowsVolumeProbeError extends Error {
  constructor(readonly diagnostic: string) { super("source_volume_probe_failed"); }
}
export function assertWindowsCloneSourceVolume(probe: ReturnType<typeof readWindowsAcl>): void {
  if ("error" in probe) {
    const code = probe.diagnostic ?? "";
    throw new WindowsVolumeProbeError(WINDOWS_VOLUME_PROBE_CODE.test(code) ? code : "OTHER");
  }
  const parsed = parseWindowsAclProbe(probe.raw);
  if (!("snapshot" in parsed)) throw new WindowsVolumeProbeError(parsed.diagnostic);
  if (!parsed.snapshot.driveFormat.trim()) throw new WindowsVolumeProbeError("DRIVE_EMPTY");
  if (parsed.snapshot.isReparsePoint || parsed.snapshot.isDirectory) throw Error("source_path_unsafe");
  if (!/^NTFS$/i.test(parsed.snapshot.driveFormat.trim())) throw Error("source_os_unsupported");
}

export function verifyCloneSource(daemonWorkDir: string, alias: string, id: unknown) {
  if (typeof id !== "string" || !id.trim() || !isValidNodeName(alias)) throw Error("source_identity_mismatch");
  const daemonRoot = realpathSync.native(daemonWorkDir);
  const registryPath = join(daemonRoot, ".anet", "child-workdirs.json");
  let registry;
  try {
    registry = JSON.parse(readCloneFile(registryPath, 4 * 1024 * 1024, process.platform !== "win32").toString("utf8"));
  } catch (e: any) {
    if (e?.code !== "ENOENT" || lstatSync(registryPath, { throwIfNoEntry: false })) throw e;
    // If .anet exists, it must not be a symlink, including a dangling one.
    const parent = dirname(registryPath);
    if (lstatSync(parent, { throwIfNoEntry: false })) assertClonePath(parent, true);
    registry = {};
  }
  if (!registry || typeof registry !== "object" || Array.isArray(registry)) throw Error("source_config_missing");
  const recorded = Object.hasOwn(registry, alias);
  const entry = recorded ? registry[alias] : undefined;
  const adopted = recorded && typeof entry !== "string";
  if (adopted && (entry?.adopted !== true || entry.node_id !== id)) throw Error("source_identity_mismatch");
  const registeredWorkdir = !recorded ? daemonRoot : adopted ? entry.workdir : entry;
  if (typeof registeredWorkdir !== "string") throw Error("source_config_missing");
  const workdir = canonicalWindowsClonePath(recorded ? registeredClonePath(registeredWorkdir) : registeredWorkdir, true);
  const root = join(workdir, ".anet", "nodes");
  const adoptedNodeDir = adopted && typeof entry.nodeDir === "string" ? registeredClonePath(entry.nodeDir) : undefined;
  if (adopted) {
    if (adoptedNodeDir === undefined) throw Error("source_path_unsafe");
    const parent = dirname(adoptedNodeDir);
    if (process.platform === "win32"
      ? !sameCloneFile(assertClonePath(parent, true), assertClonePath(root, true))
      : !sameCloneEntry(parent, root)) throw Error("source_path_unsafe");
  }
  const derived = nodeDirNameFor(alias);
  // Match resolveChildDirName's order, without its unchecked config reads.
  const names = derived === alias ? [alias] : [alias, ...(NODE_FOLDER_RE.test(basename(workdir)) ? [basename(workdir)] : []), derived];
  let mismatch = false;
  for (const candidate of adoptedNodeDir === undefined ? [...new Set(names)].map(name => join(root, name)) : [adoptedNodeDir]) {
    try {
      const nodeDir = canonicalWindowsClonePath(candidate, true);
      const configPath = join(nodeDir, "config.json");
      const read = () => JSON.parse(readCloneFile(configPath, 4 * 1024 * 1024).toString("utf8"));
      let config;
      try { config = read(); } catch (e: any) {
        if (e?.message !== "source_changed_since_registration" && e?.code !== "ENOENT") throw e;
        config = read();
      }
      if (config?.node_id === id) {
        if (process.platform === "win32") assertWindowsCloneSourceVolume(readWindowsAcl(configPath));
        return { daemonRoot, workdir, registeredWorkdir, nodeDir, configPath, config };
      }
      mismatch = true;
    } catch (e: any) {
      if (e?.code !== "ENOENT") throw e;
    }
  }
  throw Error(mismatch ? "source_identity_mismatch" : "source_config_missing");
}

function sessionField(runtime: string, source: Record<string, unknown>): { field: string; id: string } | null {
  const pick = (field: string): { field: string; id: string } | null => {
    const v = source[field];
    if (typeof v !== "string" || !v.trim() || v === "." || v === ".." || /[\\/\0]/.test(v)) return null;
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

type SessionCopies = Map<string, BigIntStats>;
const recentSessionCopies = new Map<string, SessionCopies>();
function sessionCopiesFor(request: string): SessionCopies {
  const copies = recentSessionCopies.get(request) ?? new Map();
  recentSessionCopies.delete(request);
  recentSessionCopies.set(request, copies);
  if (recentSessionCopies.size > 64) recentSessionCopies.delete(recentSessionCopies.keys().next().value!);
  return copies;
}

const SESSION_FAILURES = {
  source_changed: "The session file changed while it was being copied. Retry Fork when the source is stable.",
  unsafe_source: "The session file or its directory is unsafe. Restore it as a regular file in a local directory and retry Fork.",
  destination_conflict: "The destination session already exists and is not owned by this request. Choose a new destination and retry Fork.",
  too_large: "The session exceeds the supported file size. Start a shorter session and retry Fork.",
  incomplete_jsonl: "The session has no complete history line. Wait for the source to finish writing and retry Fork.",
  read_or_write: "The session could not be copied. Check file permissions and free disk space, then retry Fork.",
} as const;
type SessionFailure = keyof typeof SESSION_FAILURES;
class SessionCopyError extends Error {
  constructor(readonly reason: SessionFailure) { super(reason); }
}

function copyFilePrivate(from: string, to: string, copies: SessionCopies, created?: Map<string, BigIntStats>, shareSource = false): boolean {
  if (!cloneFileAllowed(basename(from))) throw new SessionCopyError("unsafe_source");
  if (shareSource && lstatSync(to, { bigint: true, throwIfNoEntry: false })) {
    const source = assertClonePath(from, false);
    try {
      if (sameCloneFile(source, assertClonePath(to, false))) return true;
    } catch { /* Existing but unsafe is still a conflict, never a write target. */ }
    throw new SessionCopyError("destination_conflict");
  }
  let temp: string | undefined;
  let tempIdentity: BigIntStats | undefined;
  let fd: number | undefined;
  try {
    prepareCopyDirectory(dirname(to), created);
    const parent = assertClonePath(dirname(to), true);
    const candidate = join(dirname(to), `.clone-${randomUUID()}.tmp`);
    fd = openSync(candidate, "wx", 0o600);
    temp = candidate;
    tempIdentity = fstatSync(fd, { bigint: true });
    try { streamCloneSnapshot(from, fd, from.toLowerCase().endsWith(".jsonl")); }
    catch (e: any) {
      throw new SessionCopyError(e?.code === "ENOENT" || e?.message === "source_changed_since_registration" ? "source_changed"
        : e?.code === "ELOOP" || e?.code === "ENOTDIR" || e?.message === "source_path_unsafe" ? "unsafe_source"
        : e?.code === "EFBIG" || e?.message === "session_size_unsupported" ? "too_large"
        : e?.message === "session_no_complete_lines" ? "incomplete_jsonl" : "read_or_write");
    }
    const installed = fstatSync(fd, { bigint: true });
    closeSync(fd);
    fd = undefined;
    if (!sameCloneFile(parent, assertClonePath(dirname(to), true))) throw new SessionCopyError("destination_conflict");
    const previous = lstatSync(to, { bigint: true, throwIfNoEntry: false });
    if (previous) {
      if (shareSource) throw new SessionCopyError("destination_conflict");
      const own = copies.get(to);
      if (!own || !previous.isFile() || previous.nlink !== 1n || previous.uid !== own.uid ||
          previous.mtimeNs !== own.mtimeNs || previous.ctimeNs !== own.ctimeNs || !sameCloneFile(own, previous)) throw new SessionCopyError("destination_conflict");
      if (process.getuid && (parent.uid !== BigInt(process.getuid()) || (parent.mode & 0o022n) !== 0n)) throw new SessionCopyError("destination_conflict");
      renameOverExistingSync(temp, to);
      temp = undefined;
    } else {
      linkSync(temp, to); // Atomic no-clobber publication of a new file.
      unlinkSync(temp);
      temp = undefined;
    }
    const actual = assertClonePath(to, false);
    if (!sameCloneFile(actual, installed)) throw new SessionCopyError("destination_conflict");
    copies.set(to, actual);
    created?.set(to, actual);
    return true;
  } catch (e: any) {
    if (e?.code === "EEXIST") throw new SessionCopyError("destination_conflict");
    throw e;
  }
  finally {
    if (fd !== undefined) closeSync(fd);
    if (temp && tempIdentity) removeOwnedCloneEntry(temp, tempIdentity);
  }
}

function removeOwnedCloneEntry(path: string, identity: BigIntStats): void {
  try {
    if (!sameCloneFile(identity, assertClonePath(path, identity.isDirectory()))) return;
    if (identity.isDirectory()) rmdirSync(path); // Never recurse into untracked children.
    else unlinkSync(path);
  } catch { /* Refuse to remove a missing, changed, unsafe, or non-empty entry. */ }
}

function copyDirNoSymlink(from: string, to: string, copies: SessionCopies, warn: () => void, created?: Map<string, BigIntStats>, shareSource = false): number {
  let n = 0;
  assertClonePath(from, true);
  for (const name of readdirSync(from)) {
    if (!cloneFileAllowed(name)) continue;
    const a = join(from, name);
    const b = join(to, name);
    if (lstatSync(a, { throwIfNoEntry: false })?.isDirectory()) {
      n += copyDirNoSymlink(a, b, copies, warn, created, shareSource);
      continue;
    }
    for (let attempt = 0; ; attempt++) {
      try {
        if (!lstatSync(a).isFile()) { warn(); break; }
        if (copyFilePrivate(a, b, copies, created, shareSource)) n += 1;
        break;
      } catch (e: any) {
        if (e instanceof SessionCopyError && e.reason === "incomplete_jsonl" && name.toLowerCase() !== "chat_history.jsonl") {
          warn(); break;
        }
        if (e?.code !== "ENOENT" && !(e instanceof SessionCopyError && e.reason === "source_changed")) throw e;
        if (attempt === 3) throw new SessionCopyError("source_changed");
      }
    }
  }
  return n;
}

export function claudeTranscriptPath(home: string, cwd: string, sessionId: string): string {
  return join(home, ".claude", "projects", claudeProjectKey(cwd), `${sessionId}.jsonl`);
}

function sessionSourceExists(path: string, directory: boolean): boolean {
  // Check existing ancestors even when the leaf is missing: a dangling link
  // must not be mistaken for a source that never had a session.
  const parent = dirname(path);
  if (parent !== path && !sessionSourceExists(parent, true)) return false;
  try { assertClonePath(path, directory); return true; }
  catch (e: any) {
    if (e?.code === "ENOENT") return false;
    if (e?.message === "source_path_unsafe" || e?.code === "ELOOP" || e?.code === "ENOTDIR") throw new SessionCopyError("unsafe_source");
    throw e;
  }
}

type CloneRollout = { file: string; parts: string[] };
type RolloutAncestor = string | BigIntStats;

function rolloutAncestor(dir: string): RolloutAncestor {
  return process.platform === "darwin" ? lstatSync(dir, { bigint: true }) : dir;
}

function findCloneRollout(dir: string, suffix: string, followArchives: boolean, links: { seen: boolean },
  parts: string[] = [], ancestors: RolloutAncestor[] = [rolloutAncestor(dir)]): CloneRollout | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (parts.length === 3) {
      if (entry.name.startsWith("rollout-") && entry.name.endsWith(suffix)) return { file: path, parts: [...parts, entry.name] };
      continue;
    }
    let next = path;
    if (entry.isSymbolicLink()) {
      links.seen = true;
      if (!followArchives) continue;
      try { next = realpathSync.native(path); } catch { continue; }
      if (!lstatSync(next, { throwIfNoEntry: false })?.isDirectory()) continue;
    } else if (!entry.isDirectory()) continue;
    const identity = rolloutAncestor(next);
    if (ancestors.some(ancestor => typeof identity === "string" ?
      typeof ancestor === "string" && sameCloneEntry(ancestor, identity) :
      typeof ancestor !== "string" && sameCloneFile(ancestor, identity))) continue;
    if (!sessionSourceExists(next, true)) throw new SessionCopyError("source_changed");
    const hit = findCloneRollout(next, suffix, followArchives, links, [...parts, entry.name], [...ancestors, identity]);
    if (hit) return hit;
  }
}

type SessionCopyInput = {
  runtime: string;
  sessionId: string;
  sourceWorkdir: string;
  registeredSourceWorkdir?: string;
  targetWorkdir: string;
  policy?: "share_source" | "new_empty";
  sourceNodeDir: string;
  targetNodeDir: string;
  home: string;
  copies?: SessionCopies;
  warn?: () => void;
};

/** Only the explicitly selected home vendor roots may be resolved through links. */
function vendorSessionRoot(path: string): string | undefined {
  try {
    const canonical = realpathSync.native(path);
    assertClonePath(canonical, true);
    return canonical;
  } catch (e: any) {
    if (e?.code === "ENOENT") return undefined;
    throw e;
  }
}

export function copySessionTranscript(input: SessionCopyInput): boolean {
  try { return copySessionTranscriptChecked(input); } catch { return false; }
}

/** Native vendors key their archive by physical cwd. An absent target still has only a lexical spelling. */
function nativeSessionCwd(cwd: string): string {
  const path = resolve(cwd);
  if (process.platform !== "darwin" && process.platform !== "win32") return cwd;
  if (!sessionSourceExists(path, true)) return path;
  if (process.platform === "win32") return canonicalWindowsClonePath(path, true);
  const canonical = realpathSync.native(path);
  if (!sameCloneEntry(path, canonical)) throw new SessionCopyError("source_changed");
  assertClonePath(canonical, true);
  return canonical;
}

function firstSessionSource(canonical: string, registered: string, directory: boolean): string | undefined {
  if (sessionSourceExists(canonical, directory)) return canonical;
  if (canonical !== registered && sessionSourceExists(registered, directory)) return registered;
}

/** False means no source session file; failed attempts throw. */
function copySessionTranscriptChecked(input: SessionCopyInput, created?: Map<string, BigIntStats>, launchCwd?: string): boolean {
  // Legacy callers of the fixture helper infer the policy; doorbells always
  // pass it explicitly. Identity of cwd never decides whether to copy a file.
  const shareSource = input.policy === "share_source" || (input.policy === undefined &&
    sameCloneEntry(resolve(input.sourceWorkdir), resolve(input.targetWorkdir)));
  const registered = input.registeredSourceWorkdir ?? input.sourceWorkdir;
  // The doorbell supplies the exact spelling passed to spawn. Do not derive
  // a second spelling for the target archive after choosing that cwd.
  const targetCwd = () => launchCwd ?? nativeSessionCwd(input.targetWorkdir);
  const copies = input.copies ?? new Map();
  const home = realpathSync.native(input.home);
  if (input.runtime === "claude-agent-sdk" || input.runtime === "claude-code-cli") {
    const root = vendorSessionRoot(join(home, ".claude", "projects"));
    if (!root) return false;
    const archive = (key: string) => join(root, key, `${input.sessionId}.jsonl`);
    const canonical = nativeSessionCwd(input.sourceWorkdir);
    const sourceKeys = new Set([claudeProjectKey(canonical), claudeProjectKey(registered),
      encodeCwd(canonical), encodeCwd(registered)]);
    const from = [...sourceKeys].map(archive).find(path => sessionSourceExists(path, false));
    if (!from) return false;
    const to = archive(claudeProjectKey(targetCwd()));
    return copyFilePrivate(from, to, copies, created, shareSource);
  }
  if (input.runtime === "codex-sdk" || input.runtime === "codex-app-server") {
    const roots = [join(input.sourceNodeDir, "codex-home", "sessions"), join(home, ".codex", "sessions")];
    for (const [i, path] of roots.entries()) {
      const sessionsRoot = i === 0 ? path : vendorSessionRoot(path);
      if (!sessionsRoot) continue;
      if (!sessionSourceExists(sessionsRoot, true)) continue;
      const links = { seen: false };
      const suffix = `-${input.sessionId}.jsonl`;
      let match = findCloneRollout(sessionsRoot, suffix, false, links);
      if (!match && links.seen) {
        if (i === 0) throw new SessionCopyError("unsafe_source");
        match = findCloneRollout(sessionsRoot, suffix, true, links);
      }
      if (!match) continue;
      const destHome = join(input.targetNodeDir, "codex-home");
      if (!sessionSourceExists(match.file, false)) throw new SessionCopyError("source_changed");
      const to = join(destHome, "sessions", ...match.parts);
      return copyFilePrivate(match.file, to, copies, created, shareSource);
    }
    return false;
  }
  if (input.runtime === "grok-build-acp" || input.runtime === "grok-build-cli") {
    const root = vendorSessionRoot(join(home, ".grok", "sessions"));
    if (!root) return false;
    const archive = (cwd: string) => join(root, encodeURIComponent(cwd), input.sessionId);
    const from = firstSessionSource(archive(nativeSessionCwd(resolve(input.sourceWorkdir))), archive(resolve(registered)), true);
    if (!from) return false;
    const to = archive(resolve(targetCwd()));
    return copyDirNoSymlink(from, to, copies, input.warn ?? (() => {}), created, shareSource) > 0;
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
  const text = readCloneFile(path, 256 * 1024, true).toString("utf8");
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
  sourceNodeId: string;
  targetNodeId: string;
  networkId: string;
  daemonDir?: string | null;
  daemonNodeId?: string | null;
  warn?: (msg: string) => void;
  transaction?: { created: CloneCreated; finish: ((commit: boolean) => void)[] };
}): CopyClonedSecretsResult {
  const warn = input.warn ?? (() => {});
  let nodeSecretsCopied = 0;
  let daemonScopedCopied = 0;
  let legacyEnv: Record<string, string> = {};

  // 1. Independent node-secrets.json
  const srcNodeSecretsPath = join(input.sourceNodeDir, "node-secrets.json");
  if (existsSync(srcNodeSecretsPath) && input.networkId) {
    let pending: Record<string, unknown> | undefined;
    try {
      const s = JSON.parse(readCloneFile(srcNodeSecretsPath, 4 * 1024 * 1024, true).toString("utf8"));
      const ownValues = s?.schema === 1 && s.node_id === input.sourceNodeId && s.network_id === input.networkId &&
        s.values && typeof s.values === "object" && !Array.isArray(s.values) ? s.values : {};
      const filtered = filterClonedSecretMap(ownValues);
      const keys = Object.keys(filtered);
      if (keys.length > 0 && keys.length <= 128) {
        pending = {
          schema: 1,
          node_id: input.targetNodeId,
          network_id: input.networkId,
          revision: 0,
          values: filtered,
        };
        nodeSecretsCopied = keys.length;
      }
    } catch (e: unknown) {
      warn(`[clone-node] node-secrets.json copy skipped: ${forkFailureDetail(e)}`);
    }
    if (pending) {
      const path = join(input.targetNodeDir, "node-secrets.json");
      writeNewCloneFile(path, JSON.stringify(pending, null, 2) + "\n", input.transaction?.created);
    }
  }

  // 2. Daemon-scoped per-node secrets (<daemonDir>/scoped-secrets.json -> nodes[sourceNodeId])
  if (input.daemonDir && input.daemonNodeId && input.sourceNodeId && input.networkId) {
    const storePath = join(input.daemonDir, "scoped-secrets.json");
    if (existsSync(storePath)) {
      const lockPath = join(input.daemonDir, ".scoped-secrets.lock");
      let fd: number | null = null;
      let lockId: BigIntStats | undefined;
      let writing = false;
      try {
        assertClonePath(input.daemonDir, true);
        fd = openSync(lockPath, "wx", 0o600);
        lockId = fstatSync(fd, { bigint: true });
        const original = readCloneFile(storePath, 4 * 1024 * 1024, true).toString("utf8");
        const s = JSON.parse(original);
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
            if (keys.length > 0 && keys.length <= 128 && !Object.hasOwn(s.nodes, input.targetNodeId) && nodeCount < 200) {
              writing = true;
              s.nodes[input.targetNodeId] = filtered;
              s.revision += 1;
              if (input.transaction) {
                const lockFd = fd;
                const ownedLock = lockId;
                let installed: BigIntStats | undefined;
                const expected = JSON.stringify(s, null, 2) + "\n";
                input.transaction.finish.push(commit => {
                  try {
                    if (!commit && installed && sameCloneFile(ownedLock, assertClonePath(lockPath, false)) &&
                        sameCloneFile(installed, assertClonePath(storePath, false)) &&
                        readCloneFile(storePath, 4 * 1024 * 1024, true).toString("utf8") === expected) {
                      // Under the same lock, revert exactly our added entry and revision.
                      atomicWritePrivateText(storePath, original);
                    }
                  } finally {
                    closeSync(lockFd);
                    removeOwnedCloneEntry(lockPath, ownedLock);
                  }
                });
                fd = null;
                atomicWritePrivateText(storePath, expected);
                installed = assertClonePath(storePath, false);
              } else atomicWriteJson(storePath, s);
              daemonScopedCopied = keys.length;
            }
          }
        }
      } catch (e: unknown) {
        if (input.transaction && (writing || fd === null)) throw Error("could not update child scoped secrets");
        warn(`[clone-node] daemon scoped-secrets copy skipped: ${forkFailureDetail(e)}`);
      } finally {
        if (fd !== null) {
          try { closeSync(fd); } catch { /* ignore */ }
          if (lockId) removeOwnedCloneEntry(lockPath, lockId);
        }
      }
    }
  }

  // 3. Legacy <sourceNodeDir>/secrets.env
  try {
    legacyEnv = readLegacySecretsEnvFile(input.sourceNodeDir);
  } catch (e: unknown) {
    warn(`[clone-node] legacy secrets.env copy skipped: ${forkFailureDetail(e)}`);
  }

  return { nodeSecretsCopied, daemonScopedCopied, legacyEnv };
}

export async function handleCloneNodeDoorbell(
  event: { request_id: string },
  deps: CreateNodeDeps,
  afterStageForTest?: (stage: string) => void,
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
  const sourceNodeId = req.clone.source_node_id;
  let verified: ReturnType<typeof verifyCloneSource>;
  try {
    if (typeof sourceNodeId !== "string" || !sourceNodeId.trim()) throw Error("source_identity_mismatch");
    verified = verifyCloneSource(deps.workDir, alias, sourceNodeId);
  } catch (e: any) {
    const msg = ["source_identity_mismatch", "source_path_unsafe", "source_changed_since_registration", "source_os_unsupported", "source_volume_probe_failed"].includes(e?.message)
      ? e.message : e?.code === "EACCES" || e?.code === "EPERM" ? "source_permission_denied"
        : e?.code === "ELOOP" || e?.code === "ENOTDIR" ? "source_path_unsafe" : "source_config_missing";
    deps.warn(`[clone-node] ${msg}`);
    const hint = typeof sourceNodeId !== "string" || !sourceNodeId.trim() ? "Upgrade the Hub to a version that sends the source node ID, then retry Fork."
      : msg === "source_os_unsupported" ? "This drive is not supported. Move the source node to a local NTFS drive and re-register it."
      : msg === "source_volume_probe_failed" ? "The daemon could not verify the Windows source drive. Check that Windows PowerShell runs under the daemon account and that account can read the source configuration and its permissions, then retry Fork."
      : msg === "source_permission_denied" ? "Allow the daemon account to traverse source directories and read the source configuration, then retry Fork."
      : "Check the source node configuration and re-register the source before retrying Fork.";
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: `${msg}${e instanceof WindowsVolumeProbeError ? ` (${e.diagnostic})` : ""}: ${hint}`,
    }).catch(() => {});
    return;
  }
  const { daemonRoot, workdir: provenSourceWorkdir, registeredWorkdir, nodeDir: sourceNodeDir, config: source } = verified;
  let sourceWorkdir = provenSourceWorkdir;
  try { sourceWorkdir = nativeSessionCwd(provenSourceWorkdir); }
  catch {
    await deps.callCommHub("ack_create_request", { request_id, status: "failed", error: "source_changed_since_registration: Check the source workdir and retry Fork." }).catch(() => {});
    return;
  }
  if (copySecrets && process.platform === "win32") {
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: "source_secret_permissions_unverified: Windows file permissions could not be verified. Uncheck Copy secrets and retry Fork.",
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

  let disk: CloneDiskPlan;
  try {
    disk = planCloneWorkdir({ policy, sourceWorkdir, daemonWorkdir: daemonRoot,
      newName: req.node_spec.name, taken: path => Boolean(lstatSync(path, { throwIfNoEntry: false })) });
  } catch {
    await deps.callCommHub("ack_create_request", { request_id, status: "rejected", error: "No available Fork folder. Choose another node name and retry." }).catch(() => {});
    return;
  }
  let childWorkDir = disk.workdir;
  const childDirName = childDirNameForCreate(req.node_spec.name, policy === "new_empty" ? childWorkDir : sourceWorkdir);
  const rejectNameConflict = () => deps.callCommHub("ack_create_request", {
    request_id, status: "rejected", error: "node_name_conflict: Choose a new name for the Fork.",
  }).catch(() => {});
  const plannedChildDir = join(childWorkDir, ".anet", "nodes", childDirName);
  if (policy === "share_source" && sameCloneEntry(plannedChildDir, sourceNodeDir)) {
    await rejectNameConflict();
    return;
  }
  try {
    // lstat also sees corrupt, unreadable and dangling-link configs, and never
    // parses an existing profile to decide whether it can be overwritten.
    if (lstatSync(join(plannedChildDir, "config.json"), { throwIfNoEntry: false })) {
      await rejectNameConflict();
      return;
    }
  } catch {
    await rejectNameConflict(); // Cannot prove absence; do not start copying.
    return;
  }
  const created = new Map<string, BigIntStats>();
  const finish: ((commit: boolean) => void)[] = [];
  const finishShared = (commit: boolean) => {
    for (const finalize of finish.splice(0).reverse()) {
      try { finalize(commit); } catch { deps.warn("[clone-node] could not finalize request-owned shared state"); }
    }
  };
  const cleanup = () => {
    finishShared(false);
    for (const [path, identity] of [...created].reverse()) removeOwnedCloneEntry(path, identity);
  };
  if (policy === "new_empty") {
    try {
      const env = {
        home: resolveChildHome(process.env, process.platform),
        platform: process.platform,
      };
      assertWorkdirAllowed(childWorkDir, env);
      assertWorkdirAscii(childWorkDir, env);
      prepareCopyDirectory(childWorkDir, created);
      childWorkDir = prepareChildWorkdir(childWorkDir, childDirName, env);
      childWorkDir = nativeSessionCwd(childWorkDir);
    } catch (e: unknown) {
      cleanup();
      const msg = forkFailureDetail(e);
      deps.warn(`[clone-node] validate: ${msg}`);
      await deps.callCommHub("ack_create_request", {
        request_id, status: "rejected", error: `validate: ${msg}`.slice(0, 800),
      }).catch(() => {});
      return;
    }
  }
  deps.log(`[clone-node] workdir ${childWorkDir} — ${disk.workdirReason}`);

  const childDir = join(childWorkDir, ".anet", "nodes", childDirName);

  let phase = "prepare";
  const next = (stage: string) => { afterStageForTest?.(phase); phase = stage; };
  let childPid = -1;
  let spawned = false;
  const nodeId = cloneNodeIdFromRequest(request_id);
  try {
    const picked = sessionField(runtime, source);
    const home = resolveChildHome(process.env, process.platform);
    let transcriptFound = false;
    if (copySession && picked && runtime !== "opencode-cli") {
      phase = "session_copy";
      try {
        transcriptFound = copySessionTranscriptChecked({ runtime, sessionId: picked.id, sourceWorkdir, registeredSourceWorkdir: registeredWorkdir, policy,
          targetWorkdir: childWorkDir, sourceNodeDir, targetNodeDir: childDir, home,
          copies: sessionCopiesFor(request_id), warn: () => deps.warn("[clone-node] Skipped an unsupported Grok session file.") }, created, childWorkDir);
      } catch (e) {
        cleanup();
        const reason = e instanceof SessionCopyError ? e.reason : "read_or_write";
        await deps.callCommHub("ack_create_request", {
          request_id, status: "failed", error: `session_copy_failed:${reason}: ${SESSION_FAILURES[reason]}`,
        }).catch(() => {});
        return;
      }
    }
    if (policy === "new_empty") {
      next("seed_rules");
      if (req.clone.copy_rules !== false) seedCloneInstructions(sourceWorkdir, childWorkDir, { from: alias, to: req.node_spec.name }, created);
      next("copy_skills");
      if (req.clone.copy_skills !== false) {
        let skippedSkills = false;
        copyCloneSkills(sourceWorkdir, childWorkDir, () => { skippedSkills = true; }, created);
        if (skippedSkills) deps.warn("[clone-node] Some skills were not copied. Check file sizes and permissions.");
      }
    }
    const session = planSessionCopy({
      runtime,
      copySession,
      sessionId: picked?.id ?? null,
      transcriptFound: runtime === "opencode-cli" ? false : transcriptFound,
      field: picked?.field ?? null,
      policy,
    });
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
      cleanup();
      await deps.callCommHub("ack_create_request", {
        request_id, status: "failed", error: "refusing to write the source token",
      }).catch(() => {});
      return;
    }
    deps.log(`[clone-node] session ${session.capability}: ${session.reason}`);
    if (skipped.length) deps.log(`[clone-node] skipped secrets/channels: ${skipped.join(", ")}`);


    next("write_config");
    const childCfgPath = join(childDir, "config.json");
    if (runtime === "opencode-cli") {
      prepareCopyDirectory(childDir, created);
      writeCreatedOpencodeProfile(childDir, config, home, {
        prepareDirectory: path => prepareCopyDirectory(path, created),
        recordFile: (path, identity) => created.set(path, identity),
        writeConfig: body => writeNewCloneFile(childCfgPath, body, created),
      });
    } else writeNewCloneFile(childCfgPath, JSON.stringify(config, null, 2) + "\n", created);
    if (config.codexCopresence === true && runtime === "codex-app-server") {
      next("codex_config");
      writeNewCloneFile(join(childDir, "codex-home", "config.toml"), mergeCopresenceYoloIntoToml(""), created);
    }

    // Bind cloned child to the owning Daemon's scoped secrets store (same as create_node),
    // so it inherits Daemon-level defaults and any per-node secrets copied below.
    const daemonDir = deps.providerScope
      ? join(deps.workDir, ".anet", "nodes", deps.providerScope.alias)
      : null;
    if (deps.providerScope && daemonDir && effectiveNetworkId) {
      next("secrets_source");
      writeNewCloneFile(join(childDir, "secrets-source.json"), JSON.stringify({
          schema: 1,
          daemon_dir: daemonDir,
          network_id: effectiveNetworkId,
          daemon_node_id: deps.providerScope.daemonId,
          node_id: nodeId,
      }, null, 2) + "\n", created);
    }

    let mergedEnvBlob: Record<string, string> = {};
    if (copySecrets && sourceNodeId) {
      next("copy_secrets");
      const copiedSecrets = copyClonedNodeSecrets({
        sourceNodeDir,
        targetNodeDir: childDir,
        sourceNodeId,
        targetNodeId: nodeId,
        networkId: effectiveNetworkId,
        daemonDir,
        daemonNodeId: deps.providerScope?.daemonId ?? null,
        warn: deps.warn,
        transaction: { created, finish },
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
      next("secrets_env");
      writeNewCloneFile(join(childDir, "secrets.env"), deps.serializeEnvLocal(mergedEnvBlob), created);
    }

    next("bin");
    const anetBin = getAnetBinAbs();
    const launchOptions = { cwd: childWorkDir, env: daemonChildCliEnv(deps.hubUrl) };
    next("workdir_registry");
    recordCloneRegistry(deps.workDir, req.node_spec.name, childWorkDir, created, finish);
    next("fork_start");
    const launch = deps.spawnChild ?? ((bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) =>
      spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "ignore", "ignore"], detached: true }));
    const plan = daemonCliLaunch(anetBin, ["node", "start", childDirName]);
    const child = launch(plan.command, plan.args, launchOptions);
    childPid = child.pid || -1;
    if (childPid < 1) {
      if (child instanceof ChildProcess) child.once("error", () => {});
      throw Error("child process was not created");
    }
    spawned = true;
    finishShared(true);
    try { child.stdin?.destroy(); } catch { /* ok */ }
    try { child.stdout?.destroy(); } catch { /* ok */ }
    try { child.stderr?.destroy(); } catch { /* ok */ }
    child.unref();
    if (childPid > 0) process.kill(childPid, 0);
  } catch (e: unknown) {
    if (!spawned) cleanup();
    const sensitive = phase === "secrets_env" || phase === "copy_secrets" || phase === "write_config";
    const localDetail = sensitive ? "Fork could not write private node state."
      : e instanceof Error ? e.message : typeof e === "string" ? e : "Unknown error.";
    deps.warn(`[clone-node] ${phase}: ${localDetail}`);
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: `${phase}: ${forkFailureDetail(e, phase)}`,
    }).catch(() => {});
    return;
  }
  if (childPid > 0) {
    try {
      const { recordSpawnedChild } = await import("./stop-daemon.js");
      recordSpawnedChild(nodeId, req.node_spec.name, childPid);
    } catch (e: unknown) {
      deps.warn(`[clone-node] childrenMap record failed: ${forkFailureDetail(e)}`);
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
  }).catch((e: unknown) => deps.warn(`[clone-node] ack failed: ${forkFailureDetail(e)}`));
}
