// Managed owned child registry & SIGKILL orphan reclamation (P1 ③ / ④b / per-turn SIGKILL).
//
// Why this exists:
// - When `agent-node` is killed abruptly (`SIGKILL`), normal `shutdown()` never runs.
// - Both owned resident children (`opencode serve`, owned `codex app-server`) AND
//   in-flight per-turn children (`claude-agent-sdk` `claude`, `antigravity-acp` `agy acp`,
//   `grok-build-acp` `grok agent stdio`, `codex-sdk`) can survive `SIGKILL` reparented to
//   PID 1 or a user subreaper (e.g. `systemd --user`) while still holding revoked secrets
//   in `/proc/<pid>/environ`.
// - If a replacement `agent-node` starts with a fresh `boot_id` without reclaiming (or
//   detecting) surviving prior-boot children, Hub would falsely flip
//   `revoked_pending_restart` / `revoked_pending_idle` -> `revoked_cleaned` while the
//   secret still lives in RAM.
//
// Fail-closed safety invariants (false kills are worse than missed kills — when in doubt,
// DO NOT kill; warn and report a live orphan so Hub refuses premature `revoked_cleaned`):
// 1. ONLY owned children are ever registered (never shared/borrowed/external servers).
// 2. Every record pins `(pid, pgrp, startTicks)`, `ownerPid` + `ownerStartTicks`,
//    `ownerBootId`, `hostBootId` (`/proc/sys/kernel/random/boot_id`), and `nodeId`.
// 3. If `hostBootId` changed (host rebooted), prior-boot records are discarded without signaling.
// 4. If the owning `agent-node` `(ownerPid, ownerStartTicks)` is STILL ALIVE, its child is
//    NEVER signaled (protects against a second copy of the node killing a live owner's server).
// 5. Before signaling on Linux, `/proc/<pid>` MUST pass ALL THREE verifications:
//      a) `ppid` is PID 1 or a verified init/subreaper (e.g. `systemd --user`, `tini`, `dumb-init`),
//      b) `/proc/<pid>/exe` or `/proc/<pid>/cmdline` matches the recorded runtime kind,
//      c) `/proc/<pid>/environ` proves ownership by THIS exact node (`ANET_MANAGED_NODE_ID` /
//         `ANET_MANAGED_NODE_DIR` + `ANET_MANAGED_BOOT_ID`, or legacy OpenCode/Codex node-dir env).
//    If ANY check fails or `/proc` cannot be read, DO NOT signal; keep the record in `stillAlive`.
// 6. Detached process-group leaders (`detached && pgrp === pid && pgrp > 1`) are signaled by
//    `-pgrp`; all other children are signaled by exact `pid` only.
// 7. If writing `managed-children.json` or `active-turn.json` fails (or an existing file is
//    corrupt/unreadable), fail-closed tracking keeps `hasLiveOrphanChild` true so Hub never
//    auto-converges `revoked_cleaned`.

import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { verifyDarwinCodexOrphan } from "./codex-app-server/darwin-process";
import { atomicWriteJson } from "./config-apply.js";
import {
  ATTACH_CLEAN_ENV,
  countLiveLegacyAttachTuis,
} from "./opencode-copresence/attach-tui.js";
import { LAUNCH_HEALTH_FILE, readLiveProcess } from "./opencode-copresence/launcher-health.js";
import {
  sameLinuxProcessGroupIdentity,
  type LinuxProcessGroupIdentity,
} from "./opencode-copresence/process-group.js";
import { getProcessBootId } from "./vault-grants.js";

export const ANET_MANAGED_NODE_ID_ENV = "ANET_MANAGED_NODE_ID";
export const ANET_MANAGED_BOOT_ID_ENV = "ANET_MANAGED_BOOT_ID";
export const ANET_MANAGED_NODE_DIR_ENV = "ANET_MANAGED_NODE_DIR";
export const ANET_MANAGED_CHILD_ENV_KEYS = [
  ANET_MANAGED_NODE_ID_ENV,
  ANET_MANAGED_BOOT_ID_ENV,
  ANET_MANAGED_NODE_DIR_ENV,
] as const;

const MANAGED_CHILD_ENV_KEY_SET = new Set(ANET_MANAGED_CHILD_ENV_KEYS.map((k) => k.toUpperCase()));

/** Remove any inherited `ANET_MANAGED_*` ownership markers from an env object (case-insensitive). */
export function scrubAnetManagedChildEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (MANAGED_CHILD_ENV_KEY_SET.has(key.toUpperCase())) delete env[key];
  }
}

export const MANAGED_CHILDREN_FILE = "managed-children.json";
export const ACTIVE_TURN_FILE = "active-turn.json";

export type ManagedChildKind =
  | "opencode-serve"
  | "codex-app-server"
  | "acp-turn-child"
  | "claude-sdk-child"
  | "codex-sdk-child";

const VALID_KINDS = new Set<ManagedChildKind>([
  "opencode-serve",
  "codex-app-server",
  "acp-turn-child",
  "claude-sdk-child",
  "codex-sdk-child",
]);

export interface ManagedChildRecord {
  kind: ManagedChildKind;
  pid: number;
  pgrp: number;
  startTicks: string;
  detached: boolean;
  ownerBootId: string;
  ownerPid: number;
  ownerStartTicks?: string;
  hostBootId?: string;
  nodeId?: string;
  recordedAt: number;
}

interface ManagedChildrenFile {
  schema: 1;
  children: ManagedChildRecord[];
}

export interface ActiveTurnRecord {
  runtime: string;
  ownerBootId: string;
  ownerPid: number;
  ownerStartTicks?: string;
  hostBootId?: string;
  nodeId?: string;
  startedAt: number;
}

interface ActiveTurnFile {
  schema: 1;
  turns: ActiveTurnRecord[];
}

// Fail-closed in-process latch: if writing `managed-children.json` or `active-turn.json`
// fails for a nodeDir (e.g. ENOSPC, EACCES, bad permissions), keep `hasLiveOrphanChild`
// true so Hub never prematurely converges `revoked_cleaned`.
const registryWriteFailedDirs = new Set<string>();

function normDir(nodeDir: string): string {
  try {
    return resolve(nodeDir);
  } catch {
    return nodeDir;
  }
}

export function hasManagedChildWriteFailure(nodeDir: string): boolean {
  if (!nodeDir) return false;
  return registryWriteFailedDirs.has(normDir(nodeDir));
}

export function _resetManagedChildWriteFailuresForTest(nodeDir?: string): void {
  if (nodeDir) registryWriteFailedDirs.delete(normDir(nodeDir));
  else registryWriteFailedDirs.clear();
}

let cachedHostBootId: string | null | undefined = undefined;

/** Read stable host kernel boot identifier (Linux `/proc/sys/kernel/random/boot_id`, macOS `kern.boottime`). */
export function readHostBootId(): string | undefined {
  if (cachedHostBootId !== undefined) return cachedHostBootId ?? undefined;
  if (process.platform === "linux") {
    try {
      const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (raw.length > 0 && raw.length <= 128) {
        cachedHostBootId = raw;
        return raw;
      }
    } catch { /* fall through */ }
    cachedHostBootId = null;
    return undefined;
  }
  if (process.platform === "darwin") {
    try {
      const raw = execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], {
        timeout: 1200,
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (raw.length > 0 && raw.length <= 128) {
        cachedHostBootId = raw;
        return raw;
      }
    } catch { /* fall through */ }
    cachedHostBootId = null;
    return undefined;
  }
  cachedHostBootId = null;
  return undefined;
}

/**
 * Read `(pid, pgrp, startTicks)` for an owned managed child.
 * Unlike `readProcessGroupIdentity` (which rejects `pgrp <= 1` because its caller
 * always group-kills `-pgrp`), non-detached children inside containers routinely
 * inherit `pgrp === 1` while having `pid > 1`. We accept `pgrp >= 1` here and
 * strictly guard `-pgrp` signaling with `rec.detached && rec.pgrp === rec.pid && rec.pgrp > 1`.
 */
export function readManagedChildIdentity(pid: number): LinuxProcessGroupIdentity | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close < 0) return undefined;
      const fields = stat.slice(close + 2).trim().split(/\s+/);
      const pgrp = Number(fields[2]);
      const startTicks = fields[19];
      if (!Number.isSafeInteger(pgrp) || pgrp < 1 || !/^\d+$/.test(startTicks ?? "")) return undefined;
      return { pid, pgrp, startTicks };
    } catch {
      return undefined;
    }
  }
  if (process.platform === "darwin") {
    try {
      const raw = execFileSync("/bin/ps", ["-o", "pgid=,lstart=", "-p", String(pid)], {
        timeout: 1200,
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"],
      });
      const line = raw.split("\n").map((l) => l.trim()).filter(Boolean)[0];
      if (!line) return undefined;
      const m = /^(\d+)\s+(.+)$/.exec(line);
      if (!m) return undefined;
      const pgrp = Number(m[1]);
      const startTicks = m[2].trim();
      if (!Number.isSafeInteger(pgrp) || pgrp < 1 || startTicks.length === 0) return undefined;
      return { pid, pgrp, startTicks };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readLinuxProcPpid(pid: number): number | undefined {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const ppid = Number(fields[1]);
    return Number.isSafeInteger(ppid) && ppid >= 0 ? ppid : undefined;
  } catch {
    return undefined;
  }
}

const KNOWN_SUBREAPER_COMMS = new Set([
  "init",
  "tini",
  "dumb-init",
  "docker-init",
  "catatonit",
  "s6-svscan",
  "runsvdir",
  "supervisord",
  "upstart",
  "pid1",
  "conmon",
  "containerd-shim",
]);

/**
 * Verify that `ppid` is PID 1 or a recognized Linux init/user-session subreaper
 * (e.g. `systemd --user` on Ubuntu 24.04, `tini`, `dumb-init`, `docker-init`).
 * Rejects live shells, test runners, or the original owner process.
 */
export function isLinuxInitOrSubreaperParent(ppid: number | undefined, ownerPid?: number): boolean {
  if (ppid === undefined || !Number.isSafeInteger(ppid) || ppid < 1) return false;
  if (ppid === 1) return true;
  if (ppid === process.pid || (ownerPid !== undefined && ppid === ownerPid)) return false;
  if (process.platform !== "linux") return false;
  try {
    const comm = readFileSync(`/proc/${ppid}/comm`, "utf8").trim().toLowerCase();
    if (KNOWN_SUBREAPER_COMMS.has(comm)) return true;
    if (comm === "systemd") {
      const argv = readFileSync(`/proc/${ppid}/cmdline`, "utf8").split("\0").filter(Boolean);
      return argv.includes("--user") || argv.includes("--system");
    }
    return false;
  } catch {
    return false;
  }
}

function readLinuxProcArgv(pid: number): string[] | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const argv = raw.split("\0").filter((s) => s.length > 0);
    return argv.length > 0 ? argv : undefined;
  } catch {
    return undefined;
  }
}

function readLinuxProcExe(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return undefined;
  }
}

function readLinuxProcEnviron(pid: number): Map<string, string> | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
    const map = new Map<string, string>();
    for (const entry of raw.split("\0")) {
      const idx = entry.indexOf("=");
      if (idx > 0) {
        map.set(entry.slice(0, idx), entry.slice(idx + 1));
      }
    }
    return map;
  } catch {
    return undefined;
  }
}

function basenameMatches(target: string | undefined, pattern: RegExp): boolean {
  if (!target) return false;
  // Strip Linux "(deleted)" suffix from /proc/<pid>/exe if binary was upgraded in-place.
  const cleaned = target.replace(/ \(deleted\)$/, "");
  return pattern.test(basename(cleaned));
}

function argvPrefixMatches(argv: string[], pattern: RegExp): boolean {
  for (const tok of argv.slice(0, 3)) {
    if (basenameMatches(tok, pattern)) return true;
  }
  return false;
}

/**
 * Strict binary + argv check for each managed child kind.
 * Rejects unrelated processes (e.g. `sleep 30`, generic `node`/`bun` scripts).
 */
export function matchesManagedChildProcessKind(
  kind: ManagedChildKind,
  exePath: string | undefined,
  argv: string[] | undefined,
): boolean {
  if (!argv || argv.length === 0) return false;
  switch (kind) {
    case "opencode-serve": {
      const binPat = /^(?:fake-)?opencode(?:2)?(?:\.(?:exe|ts|js|mjs|sh))?$/i;
      return (basenameMatches(exePath, binPat) || argvPrefixMatches(argv, binPat))
        && argv.includes("serve");
    }
    case "codex-app-server": {
      const binPat = /^(?:fake-)?codex(?:\.(?:exe|ts|js|mjs|sh))?$/i;
      return (basenameMatches(exePath, binPat) || argvPrefixMatches(argv, binPat))
        && argv.includes("app-server");
    }
    case "acp-turn-child": {
      const agyPat = /^(?:fake-)?(?:agy|antigravity)(?:\.(?:exe|ts|js|mjs|sh))?$/i;
      const grokPat = /^(?:fake-)?grok(?:\.(?:exe|ts|js|mjs|sh))?$/i;
      const isAgy = (basenameMatches(exePath, agyPat) || argvPrefixMatches(argv, agyPat))
        && argv.includes("acp");
      const isGrok = (basenameMatches(exePath, grokPat) || argvPrefixMatches(argv, grokPat))
        && argv.includes("agent")
        && argv.includes("stdio");
      return isAgy || isGrok;
    }
    case "claude-sdk-child": {
      const claudePat = /^(?:fake-)?claude(?:-[a-z0-9._-]+)?(?:\.(?:exe|ts|js|mjs|sh))?$/i;
      return (basenameMatches(exePath, claudePat) || argvPrefixMatches(argv, claudePat))
        && (argv.includes("stream-json") || argv.includes("--output-format"));
    }
    case "codex-sdk-child": {
      const binPat = /^(?:fake-)?codex(?:\.(?:exe|ts|js|mjs|sh))?$/i;
      return (basenameMatches(exePath, binPat) || argvPrefixMatches(argv, binPat))
        && argv.includes("exec");
    }
    default:
      return false;
  }
}

function runtimeToPerTurnChildKind(runtime: string): ManagedChildKind | null {
  switch (runtime) {
    case "claude":
    case "claude-agent-sdk":
      return "claude-sdk-child";
    case "antigravity":
    case "antigravity-acp":
    case "grok":
    case "grok-build-acp":
      return "acp-turn-child";
    case "codex":
    case "codex-sdk":
      return "codex-sdk-child";
    case "codex-app-server":
      return "codex-app-server";
    case "opencode":
    case "opencode-cli":
      return "opencode-serve";
    default:
      return null;
  }
}

function isPidAliveOs(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    // EPERM means process exists (owned by another user); ESRCH means dead.
    return e?.code !== "ESRCH";
  }
}

function isOwnerProcessStillAlive(
  ownerPid: number,
  ownerStartTicks: string | undefined,
  readId: (pid: number) => LinuxProcessGroupIdentity | undefined,
): boolean {
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return false;
  if (ownerPid === process.pid) {
    if (!ownerStartTicks) return true;
    const selfId = readId(process.pid);
    return !selfId || selfId.startTicks === ownerStartTicks;
  }
  const curOwner = readId(ownerPid);
  if (curOwner) {
    // Without recorded ownerStartTicks, fail-closed if ownerPid is alive.
    if (!ownerStartTicks) return true;
    return curOwner.startTicks === ownerStartTicks;
  }
  // If readId returned undefined (e.g. non-proc platform or EPERM), double-check OS liveness.
  // Note: when a test injects a custom readId for mock PIDs, process.kill(4194303, 0) returns ESRCH -> false.
  return isPidAliveOs(ownerPid);
}

function isValidRecord(r: unknown): r is ManagedChildRecord {
  if (!r || typeof r !== "object" || Array.isArray(r)) return false;
  const o = r as Record<string, unknown>;
  return typeof o.kind === "string" && VALID_KINDS.has(o.kind as ManagedChildKind)
    && typeof o.pid === "number" && Number.isSafeInteger(o.pid) && o.pid > 1
    && typeof o.pgrp === "number" && Number.isSafeInteger(o.pgrp) && o.pgrp >= 1
    && typeof o.startTicks === "string" && o.startTicks.length > 0 && o.startTicks.length <= 64
    && typeof o.detached === "boolean"
    && typeof o.ownerBootId === "string" && o.ownerBootId.length > 0 && o.ownerBootId.length <= 128
    && typeof o.ownerPid === "number" && Number.isSafeInteger(o.ownerPid) && o.ownerPid > 0
    && (o.ownerStartTicks === undefined || (typeof o.ownerStartTicks === "string" && o.ownerStartTicks.length > 0 && o.ownerStartTicks.length <= 64))
    && (o.hostBootId === undefined || (typeof o.hostBootId === "string" && o.hostBootId.length > 0 && o.hostBootId.length <= 128))
    && (o.nodeId === undefined || (typeof o.nodeId === "string" && o.nodeId.length > 0 && o.nodeId.length <= 128))
    && typeof o.recordedAt === "number" && Number.isFinite(o.recordedAt);
}

function isValidActiveTurnRecord(r: unknown): r is ActiveTurnRecord {
  if (!r || typeof r !== "object" || Array.isArray(r)) return false;
  const o = r as Record<string, unknown>;
  return typeof o.runtime === "string" && o.runtime.length > 0 && o.runtime.length <= 64
    && typeof o.ownerBootId === "string" && o.ownerBootId.length > 0 && o.ownerBootId.length <= 128
    && typeof o.ownerPid === "number" && Number.isSafeInteger(o.ownerPid) && o.ownerPid > 0
    && (o.ownerStartTicks === undefined || (typeof o.ownerStartTicks === "string" && o.ownerStartTicks.length > 0 && o.ownerStartTicks.length <= 64))
    && (o.hostBootId === undefined || (typeof o.hostBootId === "string" && o.hostBootId.length > 0 && o.hostBootId.length <= 128))
    && (o.nodeId === undefined || (typeof o.nodeId === "string" && o.nodeId.length > 0 && o.nodeId.length <= 128))
    && typeof o.startedAt === "number" && Number.isFinite(o.startedAt);
}

type PrivateJsonReadResult =
  | { status: "missing" }
  | { status: "ok"; value: unknown }
  | { status: "invalid"; reason: string };

function readPrivateJsonFileDetailed(path: string): PrivateJsonReadResult {
  let st;
  try {
    st = lstatSync(path);
  } catch (e: any) {
    if (e?.code === "ENOENT") return { status: "missing" };
    return { status: "invalid", reason: e?.code || "lstat_failed" };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > 65536) {
    return { status: "invalid", reason: "unsafe_file_type" };
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) return { status: "invalid", reason: "uid_mismatch" };
  if (process.platform !== "win32" && (st.mode & 0o022) !== 0) {
    return { status: "invalid", reason: "unsafe_permissions" };
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  } catch (e: any) {
    return { status: "invalid", reason: e?.code || "open_failed" };
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino) {
      return { status: "invalid", reason: "file_replaced_during_read" };
    }
    return { status: "ok", value: JSON.parse(readFileSync(fd, "utf8")) };
  } catch {
    return { status: "invalid", reason: "invalid_json" };
  } finally {
    closeSync(fd);
  }
}

function readNodeIdFromConfig(nodeDir: string): string | undefined {
  const res = readPrivateJsonFileDetailed(join(nodeDir, "config.json"));
  if (res.status !== "ok" || !res.value || typeof res.value !== "object") return undefined;
  const nid = (res.value as Record<string, unknown>).node_id;
  return typeof nid === "string" && nid.trim().length > 0 ? nid.trim() : undefined;
}

function readManagedChildrenDetailed(nodeDir: string): { records: ManagedChildRecord[]; unreadable: boolean } {
  const res = readPrivateJsonFileDetailed(join(nodeDir, MANAGED_CHILDREN_FILE));
  if (res.status === "missing") return { records: [], unreadable: false };
  if (res.status === "invalid") return { records: [], unreadable: true };
  const parsed = res.value;
  if (!parsed || typeof parsed !== "object" || (parsed as any).schema !== 1 || !Array.isArray((parsed as any).children)) {
    return { records: [], unreadable: true };
  }
  return { records: (parsed as any).children.filter(isValidRecord), unreadable: false };
}

export function readManagedChildren(nodeDir: string): ManagedChildRecord[] {
  return readManagedChildrenDetailed(nodeDir).records;
}

function writeManagedChildren(
  nodeDir: string,
  records: ManagedChildRecord[],
  warn?: (msg: string) => void,
): boolean {
  const path = join(nodeDir, MANAGED_CHILDREN_FILE);
  if (records.length === 0) {
    if (existsSync(path)) {
      try {
        rmSync(path, { force: true });
      } catch (e: any) {
        registryWriteFailedDirs.add(normDir(nodeDir));
        warn?.(`[managed-children] failed to clear ${MANAGED_CHILDREN_FILE}: ${e?.code || e?.message || e}`);
        return false;
      }
    }
    return true;
  }
  const payload: ManagedChildrenFile = { schema: 1, children: records.slice(0, 32) };
  try {
    atomicWriteJson(path, payload);
    return true;
  } catch (e: any) {
    registryWriteFailedDirs.add(normDir(nodeDir));
    warn?.(`[managed-children] failed to persist ${MANAGED_CHILDREN_FILE}: ${e?.code || e?.message || e}`);
    return false;
  }
}

export function registerManagedChild(
  nodeDir: string,
  input: {
    kind: ManagedChildKind;
    pid: number;
    detached: boolean;
    ownerBootId?: string;
    ownerPid?: number;
    ownerStartTicks?: string;
    hostBootId?: string;
    nodeId?: string;
    identity?: LinuxProcessGroupIdentity;
    warn?: (msg: string) => void;
  },
): ManagedChildRecord | null {
  if (!nodeDir || !Number.isSafeInteger(input.pid) || input.pid <= 1) return null;
  const identity = input.identity ?? readManagedChildIdentity(input.pid);
  if (!identity) return null;
  const ownerPid = input.ownerPid ?? process.pid;
  const ownerStartTicks = input.ownerStartTicks ?? readManagedChildIdentity(ownerPid)?.startTicks;
  const hostBootId = input.hostBootId ?? readHostBootId();
  const nodeId = input.nodeId ?? readNodeIdFromConfig(nodeDir);
  const record: ManagedChildRecord = {
    kind: input.kind,
    pid: identity.pid,
    pgrp: identity.pgrp,
    startTicks: identity.startTicks,
    detached: input.detached,
    ownerBootId: input.ownerBootId ?? getProcessBootId(),
    ownerPid,
    ...(ownerStartTicks ? { ownerStartTicks } : {}),
    ...(hostBootId ? { hostBootId } : {}),
    ...(nodeId ? { nodeId } : {}),
    recordedAt: Date.now(),
  };
  const { records: existing, unreadable } = readManagedChildrenDetailed(nodeDir);
  if (unreadable) {
    registryWriteFailedDirs.add(normDir(nodeDir));
    input.warn?.(`[managed-children] existing ${MANAGED_CHILDREN_FILE} unreadable; marking fail-closed orphan tracking`);
    return null;
  }
  const filtered = existing.filter((r) => !(r.pid === record.pid && r.startTicks === record.startTicks));
  filtered.push(record);
  const written = writeManagedChildren(nodeDir, filtered, input.warn);
  return written ? record : null;
}

export function unregisterManagedChild(
  nodeDir: string,
  pid: number,
  startTicks?: string,
  warn?: (msg: string) => void,
): void {
  if (!nodeDir || !Number.isSafeInteger(pid) || pid <= 1) return;
  const { records: existing, unreadable } = readManagedChildrenDetailed(nodeDir);
  if (unreadable || existing.length === 0) return;
  const remaining = existing.filter((r) => {
    if (r.pid !== pid) return true;
    if (startTicks !== undefined && r.startTicks !== startTicks) return true;
    return false;
  });
  if (remaining.length !== existing.length) {
    writeManagedChildren(nodeDir, remaining, warn);
  }
}

function readActiveTurnsDetailed(nodeDir: string): { turns: ActiveTurnRecord[]; unreadable: boolean } {
  const res = readPrivateJsonFileDetailed(join(nodeDir, ACTIVE_TURN_FILE));
  if (res.status === "missing") return { turns: [], unreadable: false };
  if (res.status === "invalid") return { turns: [], unreadable: true };
  const parsed = res.value;
  if (!parsed || typeof parsed !== "object" || (parsed as any).schema !== 1 || !Array.isArray((parsed as any).turns)) {
    return { turns: [], unreadable: true };
  }
  return { turns: (parsed as any).turns.filter(isValidActiveTurnRecord), unreadable: false };
}

export function readActiveTurnMarkers(nodeDir: string): ActiveTurnRecord[] {
  return readActiveTurnsDetailed(nodeDir).turns;
}

function writeActiveTurnMarkers(
  nodeDir: string,
  turns: ActiveTurnRecord[],
  warn?: (msg: string) => void,
): boolean {
  const path = join(nodeDir, ACTIVE_TURN_FILE);
  if (turns.length === 0) {
    if (existsSync(path)) {
      try {
        rmSync(path, { force: true });
      } catch (e: any) {
        registryWriteFailedDirs.add(normDir(nodeDir));
        warn?.(`[managed-children] failed to clear ${ACTIVE_TURN_FILE}: ${e?.code || e?.message || e}`);
        return false;
      }
    }
    return true;
  }
  const payload: ActiveTurnFile = { schema: 1, turns: turns.slice(0, 16) };
  try {
    atomicWriteJson(path, payload);
    return true;
  } catch (e: any) {
    registryWriteFailedDirs.add(normDir(nodeDir));
    warn?.(`[managed-children] failed to persist ${ACTIVE_TURN_FILE}: ${e?.code || e?.message || e}`);
    return false;
  }
}

/**
 * Persist an atomic 0600 marker while a turn is actively executing (P1 ③).
 * If `agent-node` is `SIGKILL`ed mid-turn (e.g. `claude-agent-sdk` or `antigravity-acp`),
 * the replacement boot inspects this marker to detect and reclaim surviving per-turn
 * subprocesses before allowing Hub to converge `revoked_cleaned`.
 */
export function markActiveTurnStarted(
  nodeDir: string,
  input: {
    runtime: string;
    nodeId?: string;
    ownerBootId?: string;
    ownerPid?: number;
    ownerStartTicks?: string;
    hostBootId?: string;
    warn?: (msg: string) => void;
  },
): boolean {
  if (!nodeDir) return false;
  const ownerBootId = input.ownerBootId ?? getProcessBootId();
  const ownerPid = input.ownerPid ?? process.pid;
  const ownerStartTicks = input.ownerStartTicks ?? readManagedChildIdentity(ownerPid)?.startTicks;
  const hostBootId = input.hostBootId ?? readHostBootId();
  const nodeId = input.nodeId ?? readNodeIdFromConfig(nodeDir);
  const { turns: existing, unreadable } = readActiveTurnsDetailed(nodeDir);
  if (unreadable) {
    registryWriteFailedDirs.add(normDir(nodeDir));
    input.warn?.(`[managed-children] existing ${ACTIVE_TURN_FILE} unreadable; marking fail-closed orphan tracking`);
    return false;
  }
  const filtered = existing.filter((t) => t.ownerBootId !== ownerBootId);
  filtered.push({
    runtime: input.runtime,
    ownerBootId,
    ownerPid,
    ...(ownerStartTicks ? { ownerStartTicks } : {}),
    ...(hostBootId ? { hostBootId } : {}),
    ...(nodeId ? { nodeId } : {}),
    startedAt: Date.now(),
  });
  return writeActiveTurnMarkers(nodeDir, filtered, input.warn);
}

/** Clear ONLY the current boot's active-turn marker; preserves unresolved crash markers from prior boots. */
export function clearActiveTurnMarker(
  nodeDir: string,
  ownerBootId: string = getProcessBootId(),
  warn?: (msg: string) => void,
): void {
  if (!nodeDir) return;
  const { turns: existing, unreadable } = readActiveTurnsDetailed(nodeDir);
  if (unreadable || existing.length === 0) return;
  const remaining = existing.filter((t) => t.ownerBootId !== ownerBootId);
  if (remaining.length !== existing.length) {
    writeActiveTurnMarkers(nodeDir, remaining, warn);
  }
}

function readLegacyOpencodeLaunchHealthOrphan(
  nodeDir: string,
  knownKeys: ReadonlySet<string>,
): ManagedChildRecord | null {
  if (process.platform !== "linux") return null;
  const res = readPrivateJsonFileDetailed(join(nodeDir, LAUNCH_HEALTH_FILE));
  if (res.status !== "ok") return null;
  const raw = res.value as any;
  if (!raw || raw.version !== 1 || raw.serveOwnership === "shared") return null;
  const bridgePid = Number(raw.bridge?.pid);
  const bridgeTicks = String(raw.bridge?.ticks ?? "");
  const servePid = Number(raw.serve?.pid);
  const serveTicks = String(raw.serve?.ticks ?? "");
  if (!Number.isSafeInteger(bridgePid) || bridgePid <= 1 || !bridgeTicks) return null;
  if (!Number.isSafeInteger(servePid) || servePid <= 1 || !serveTicks) return null;
  if (bridgePid === process.pid) return null;
  // Only treat as orphan if the owning bridge is dead while its owned serve still lives.
  const liveBridge = readLiveProcess(bridgePid);
  if (liveBridge && liveBridge.ticks === bridgeTicks) return null;
  const serveId = readManagedChildIdentity(servePid);
  if (!serveId || serveId.startTicks !== serveTicks) return null;
  const key = `${serveId.pid}:${serveId.startTicks}`;
  if (knownKeys.has(key)) return null;
  const hostBootId = readHostBootId();
  const nodeId = readNodeIdFromConfig(nodeDir);
  return {
    kind: "opencode-serve",
    pid: serveId.pid,
    pgrp: serveId.pgrp,
    startTicks: serveId.startTicks,
    detached: serveId.pgrp === serveId.pid,
    ownerBootId: `legacy_bridge_${bridgePid}_${bridgeTicks}`,
    ownerPid: bridgePid,
    ownerStartTicks: bridgeTicks,
    ...(hostBootId ? { hostBootId } : {}),
    ...(nodeId ? { nodeId } : {}),
    recordedAt: Number(raw.writtenAt) || Date.now(),
  };
}

export type VerifyManagedChildResult =
  | { ok: true }
  | { ok: false; reason: string };

function verifyLinuxEnvironOwnership(
  env: Map<string, string>,
  rec: Pick<ManagedChildRecord, "kind" | "ownerBootId" | "nodeId">,
  nodeDir: string,
  expectedNodeId: string | undefined,
): boolean {
  const absDir = normDir(nodeDir);
  const envNodeId = env.get(ANET_MANAGED_NODE_ID_ENV);
  const envBootId = env.get(ANET_MANAGED_BOOT_ID_ENV);
  const envNodeDir = env.get(ANET_MANAGED_NODE_DIR_ENV);
  const isLegacyBoot = rec.ownerBootId.startsWith("legacy_bridge_");

  if (expectedNodeId && envNodeId) {
    if (envNodeId !== expectedNodeId) return false;
    if (!isLegacyBoot && envBootId && envBootId !== rec.ownerBootId) return false;
    return true;
  }
  if (envNodeDir && normDir(envNodeDir) === absDir) {
    if (!isLegacyBoot && envBootId && envBootId !== rec.ownerBootId) return false;
    return true;
  }
  // Legacy fallback (pre-tag OpenCode / Codex owned children) — strictly pinned to nodeDir.
  if (rec.kind === "opencode-serve" && env.get("OPENCODE_SERVER_USERNAME") === "opencode") {
    const xdg = env.get("XDG_CONFIG_HOME");
    const home = env.get("HOME");
    const cfg = env.get("OPENCODE_CONFIG_CONTENT") ?? "";
    if (xdg && normDir(xdg) === join(absDir, ".config")) return true;
    if (home && normDir(home) === absDir) return true;
    if (cfg.includes(absDir)) return true;
  }
  if (rec.kind === "codex-app-server") {
    const codexHome = env.get("CODEX_HOME");
    if (codexHome && (normDir(codexHome) === join(absDir, ".codex") || normDir(codexHome).startsWith(absDir + "/"))) {
      return true;
    }
  }
  return false;
}

/**
 * Fail-closed verification before signaling a recorded orphan process (Repro ID).
 * On Linux, verifies ALL THREE:
 *   1. `ppid` is PID 1 or a verified init/subreaper,
 *   2. `/proc/<pid>/exe` or `/proc/<pid>/cmdline` matches `rec.kind`,
 *   3. `/proc/<pid>/environ` confirms this exact node.
 * macOS: only registered, orphaned Codex processes with matching private
 * open files can pass. Other processes/platforms remain unsupported.
 */
export function verifyManagedChildProcessForKill(
  rec: ManagedChildRecord,
  nodeDir: string,
  expectedNodeId: string | undefined,
  records?: readonly ManagedChildRecord[],
): VerifyManagedChildResult {
  if (process.platform === "darwin") {
    return verifyDarwinCodexOrphan(rec, nodeDir, expectedNodeId, readHostBootId(), undefined, records);
  }
  if (process.platform !== "linux") {
    return { ok: false, reason: "unsupported_platform_proc_verify" };
  }
  const ppid = readLinuxProcPpid(rec.pid);
  if (!isLinuxInitOrSubreaperParent(ppid, rec.ownerPid)) {
    return { ok: false, reason: `ppid_not_reaper(${ppid ?? "unreadable"})` };
  }
  const exePath = readLinuxProcExe(rec.pid);
  const argv = readLinuxProcArgv(rec.pid);
  if (!matchesManagedChildProcessKind(rec.kind, exePath, argv)) {
    return { ok: false, reason: "exe_cmdline_mismatch" };
  }
  const env = readLinuxProcEnviron(rec.pid);
  if (!env) {
    return { ok: false, reason: "environ_unreadable" };
  }
  if (!verifyLinuxEnvironOwnership(env, rec, nodeDir, expectedNodeId)) {
    return { ok: false, reason: "environ_node_mismatch" };
  }
  return { ok: true };
}

interface ActiveTurnProcScanResult {
  scanSupported: boolean;
  killable: ManagedChildRecord[];
  unverifiedPids: number[];
}

function scanLinuxActiveTurnOrphans(
  turn: ActiveTurnRecord,
  nodeDir: string,
  expectedNodeId: string | undefined,
): ActiveTurnProcScanResult {
  if (process.platform !== "linux") {
    return { scanSupported: false, killable: [], unverifiedPids: [] };
  }
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return { scanSupported: false, killable: [], unverifiedPids: [] };
  }
  const absDir = normDir(nodeDir);
  const expectedKind = runtimeToPerTurnChildKind(turn.runtime);
  const killable: ManagedChildRecord[] = [];
  const unverifiedPids: number[] = [];

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 1 || pid === process.pid || pid === turn.ownerPid) continue;
    const env = readLinuxProcEnviron(pid);
    if (!env) continue;
    if (env.get(ANET_MANAGED_BOOT_ID_ENV) !== turn.ownerBootId) continue;
    const nodeMatched = expectedNodeId
      ? env.get(ANET_MANAGED_NODE_ID_ENV) === expectedNodeId
      : (env.get(ANET_MANAGED_NODE_DIR_ENV) ? normDir(env.get(ANET_MANAGED_NODE_DIR_ENV)!) === absDir : false);
    if (!nodeMatched) continue;

    const id = readManagedChildIdentity(pid);
    if (!id) continue;
    const ppid = readLinuxProcPpid(pid);
    const exePath = readLinuxProcExe(pid);
    const argv = readLinuxProcArgv(pid);
    if (
      expectedKind
      && isLinuxInitOrSubreaperParent(ppid, turn.ownerPid)
      && matchesManagedChildProcessKind(expectedKind, exePath, argv)
    ) {
      killable.push({
        kind: expectedKind,
        pid: id.pid,
        pgrp: id.pgrp,
        startTicks: id.startTicks,
        detached: false,
        ownerBootId: turn.ownerBootId,
        ownerPid: turn.ownerPid,
        ownerStartTicks: turn.ownerStartTicks,
        hostBootId: turn.hostBootId,
        nodeId: expectedNodeId,
        recordedAt: turn.startedAt,
      });
    } else {
      // Descendant of our crashed turn holding this boot's env tag, but NOT a recognized
      // runtime binary (or unexpected ppid) -> DO NOT kill, report live orphan (fail-closed).
      unverifiedPids.push(pid);
    }
  }
  return { scanSupported: true, killable, unverifiedPids };
}

export interface ReclaimOrphanManagedChildrenOptions {
  currentBootId?: string;
  currentHostBootId?: string;
  nodeId?: string;
  graceMs?: number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  /** Test seams */
  readIdentity?: (pid: number) => LinuxProcessGroupIdentity | undefined;
  signalTarget?: (targetPidOrNegPgrp: number, signal: NodeJS.Signals) => void;
  verifyProcess?: (rec: ManagedChildRecord) => VerifyManagedChildResult;
  sleep?: (ms: number) => Promise<void>;
}

export interface ReclaimOrphanManagedChildrenResult {
  reclaimed: ManagedChildRecord[];
  stillAlive: ManagedChildRecord[];
  unresolvedActiveTurns: number;
}

function defaultSignal(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch (e: any) {
    if (e?.code === "ESRCH") return;
    throw e;
  }
}

async function waitUntilIdentityGone(
  expected: LinuxProcessGroupIdentity,
  budgetMs: number,
  readIdentity: (pid: number) => LinuxProcessGroupIdentity | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (!sameLinuxProcessGroupIdentity(expected, readIdentity(expected.pid))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(50, Math.max(10, deadline - Date.now())));
  }
}

async function terminateVerifiedOrphan(
  rec: ManagedChildRecord,
  graceMs: number,
  readId: (pid: number) => LinuxProcessGroupIdentity | undefined,
  sendSignal: (target: number, signal: NodeJS.Signals) => void,
  sleep: (ms: number) => Promise<void>,
  warn?: (msg: string) => void,
): Promise<boolean> {
  const expected: LinuxProcessGroupIdentity = {
    pid: rec.pid,
    pgrp: rec.pgrp,
    startTicks: rec.startTicks,
  };
  const target = rec.detached && rec.pgrp === rec.pid && rec.pgrp > 1 ? -rec.pgrp : rec.pid;
  let signalFailed = false;
  try {
    // ps/lsof may have taken time. Recheck PID identity immediately before
    // the first signal as well as before escalation.
    if (!sameLinuxProcessGroupIdentity(expected, readId(rec.pid))) return true;
    sendSignal(target, "SIGTERM");
  } catch (e: any) {
    signalFailed = true;
    warn?.(`[managed-children] failed to SIGTERM orphan ${rec.kind} pid=${rec.pid}: ${e?.code || e?.message || e}`);
  }
  let gone = await waitUntilIdentityGone(expected, graceMs, readId, sleep);
  if (!gone && !signalFailed) {
    try {
      if (sameLinuxProcessGroupIdentity(expected, readId(rec.pid))) {
        sendSignal(target, "SIGKILL");
      }
    } catch (e: any) {
      warn?.(`[managed-children] failed to SIGKILL orphan ${rec.kind} pid=${rec.pid}: ${e?.code || e?.message || e}`);
    }
    gone = await waitUntilIdentityGone(expected, graceMs, readId, sleep);
  }
  return gone;
}

/** npm's child may outlive its launcher. Only the launcher exit handler
 * may invoke this for a verified child of our own current process. */
export async function reclaimExitedCodexWrapperChild(
  nodeDir: string, rec: ManagedChildRecord, warn: (message: string) => void,
): Promise<void> {
  if (process.platform !== "darwin" || rec.kind !== "codex-app-server"
    || rec.ownerPid !== process.pid || rec.ownerBootId !== getProcessBootId()) return;
  if (sameLinuxProcessGroupIdentity(rec, readManagedChildIdentity(rec.pid))) {
    const verified = verifyManagedChildProcessForKill(rec, nodeDir, readNodeIdFromConfig(nodeDir));
    const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    // A wrapper may already have forwarded TERM. During native teardown
    // the DB and lock close before the PID disappears. Observe that exit
    // without signaling a process whose ownership we can no longer prove.
    const gone = verified.ok
      ? await terminateVerifiedOrphan(rec, 500, readManagedChildIdentity, defaultSignal, pause, warn)
      : await waitUntilIdentityGone(rec, 500, readManagedChildIdentity, pause);
    if (!gone) {
      const reason = verified.ok ? "still running" : verified.reason;
      warn(`[managed-children] orphaned Codex listener pid=${rec.pid} (${reason}); keeping record`);
      return;
    }
  }
  unregisterManagedChild(nodeDir, rec.pid, rec.startTicks, warn);
}

/**
 * Inspect `managed-children.json`, `active-turn.json`, and legacy Linux
 * `opencode-launch-health.json` on node startup and safely terminate any verified
 * surviving orphan child from a previous `boot_id` (e.g. after `SIGKILL` of the
 * prior `agent-node`).
 *
 * Fail-closed: if the previous owner is still alive, or host/process verification
 * fails, the process is NEVER signaled and is surfaced in `stillAlive` so Hub is
 * blocked from falsely converging `revoked_cleaned`.
 */
export async function reclaimOrphanManagedChildren(
  nodeDir: string,
  opts: ReclaimOrphanManagedChildrenOptions = {},
): Promise<ReclaimOrphanManagedChildrenResult> {
  if (!nodeDir) return { reclaimed: [], stillAlive: [], unresolvedActiveTurns: 0 };
  const currentBootId = opts.currentBootId ?? getProcessBootId();
  const currentHostBootId = opts.currentHostBootId ?? readHostBootId();
  const expectedNodeId = opts.nodeId ?? readNodeIdFromConfig(nodeDir);
  const graceMs = Math.max(50, opts.graceMs ?? 1_500);
  const readId = opts.readIdentity ?? readManagedChildIdentity;
  const sendSignal = opts.signalTarget ?? defaultSignal;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { records, unreadable: registryUnreadable } = readManagedChildrenDetailed(nodeDir);
  const verify = opts.verifyProcess ?? ((rec: ManagedChildRecord) => verifyManagedChildProcessForKill(
    rec, nodeDir, process.platform === "darwin" ? expectedNodeId : rec.nodeId ?? expectedNodeId, records,
  ));
  if (registryUnreadable) {
    registryWriteFailedDirs.add(normDir(nodeDir));
    opts.warn?.(`[managed-children] ${MANAGED_CHILDREN_FILE} is unreadable or unsafe; blocking revoked_cleaned convergence`);
  }
  const knownKeys = new Set(records.map((r) => `${r.pid}:${r.startTicks}`));
  const legacyOrphan = readLegacyOpencodeLaunchHealthOrphan(nodeDir, knownKeys);
  const candidates = legacyOrphan ? [...records, legacyOrphan] : records;

  const reclaimed: ManagedChildRecord[] = [];
  const stillAlive: ManagedChildRecord[] = [];
  const kept: ManagedChildRecord[] = [];

  for (const rec of candidates) {
    if (rec.ownerBootId === currentBootId) {
      kept.push(rec);
      continue;
    }
    // Machine rebooted -> old PID records from a previous kernel boot are safely discarded.
    if (currentHostBootId && rec.hostBootId && rec.hostBootId !== currentHostBootId) {
      opts.log?.(`[managed-children] host rebooted; discarding stale ${rec.kind} pid=${rec.pid} record`);
      continue;
    }
    const expected: LinuxProcessGroupIdentity = {
      pid: rec.pid,
      pgrp: rec.pgrp,
      startTicks: rec.startTicks,
    };
    if (!sameLinuxProcessGroupIdentity(expected, readId(rec.pid))) {
      // Already dead or PID was reused by a different process (Repro IC) -> prune safely.
      continue;
    }

    // Repro IA: If the owning agent-node is STILL ALIVE, NEVER touch its child!
    if (isOwnerProcessStillAlive(rec.ownerPid, rec.ownerStartTicks, readId)) {
      stillAlive.push(rec);
      kept.push(rec);
      opts.warn?.(`[managed-children] owner pid=${rec.ownerPid} is still alive; refusing to signal ${rec.kind} pid=${rec.pid}`);
      continue;
    }

    // On Linux, require hostBootId to be present on managed-children.json records so forged/incomplete
    // records fail closed without signaling (unless overridden via test seam verifyProcess).
    if (!opts.verifyProcess && process.platform === "linux" && currentHostBootId && !rec.hostBootId) {
      stillAlive.push(rec);
      kept.push(rec);
      opts.warn?.(`[managed-children] missing hostBootId on ${rec.kind} pid=${rec.pid}; refusing to signal and blocking revoked_cleaned convergence`);
      continue;
    }

    // Repro ID: Verify ppid (init/subreaper) + exe/cmdline + node environ before signaling.
    const verdict = verify(rec);
    if (!verdict.ok) {
      stillAlive.push(rec);
      kept.push(rec);
      opts.warn?.(`[managed-children] refusing to signal unverified ${rec.kind} pid=${rec.pid} (${verdict.reason}); blocking revoked_cleaned convergence`);
      continue;
    }

    const gone = await terminateVerifiedOrphan(rec, graceMs, readId, sendSignal, sleep, opts.warn);
    if (gone) {
      reclaimed.push(rec);
      opts.log?.(`[managed-children] reclaimed orphan ${rec.kind} pid=${rec.pid} from previous boot`);
    } else {
      stillAlive.push(rec);
      kept.push(rec);
      opts.warn?.(`[managed-children] orphan ${rec.kind} pid=${rec.pid} still alive after termination attempt; blocking revoked_cleaned convergence`);
    }
  }

  // Re-read before persisting so any entry registered concurrently under `currentBootId`
  // during async SIGTERM/SIGKILL waits is never clobbered.
  if (!registryUnreadable) {
    const latest = readManagedChildren(nodeDir);
    const stillAliveKeys = new Set(stillAlive.map((r) => `${r.pid}:${r.startTicks}`));
    const mergedKept: ManagedChildRecord[] = [...stillAlive];
    for (const r of latest) {
      if (r.ownerBootId === currentBootId) {
        const k = `${r.pid}:${r.startTicks}`;
        if (!stillAliveKeys.has(k)) mergedKept.push(r);
      }
    }
    writeManagedChildren(nodeDir, mergedKept, opts.warn);
  }

  // P1 ③ — Active-turn crash recovery (per-turn runtimes such as `claude-agent-sdk`,
  // `antigravity-acp`, `grok-build-acp`, `codex-sdk` that were mid-turn when SIGKILLed).
  let unresolvedActiveTurns = 0;
  const { turns: activeTurns, unreadable: turnsUnreadable } = readActiveTurnsDetailed(nodeDir);
  if (turnsUnreadable) {
    registryWriteFailedDirs.add(normDir(nodeDir));
    unresolvedActiveTurns += 1;
    opts.warn?.(`[managed-children] ${ACTIVE_TURN_FILE} is unreadable or unsafe; blocking revoked_cleaned convergence`);
  } else if (activeTurns.length > 0) {
    const remainingTurns: ActiveTurnRecord[] = [];
    for (const turn of activeTurns) {
      if (turn.ownerBootId === currentBootId) {
        remainingTurns.push(turn);
        continue;
      }
      if (currentHostBootId && turn.hostBootId && turn.hostBootId !== currentHostBootId) {
        opts.log?.(`[managed-children] host rebooted; discarding stale active-turn marker for ${turn.runtime}`);
        continue;
      }
      if (isOwnerProcessStillAlive(turn.ownerPid, turn.ownerStartTicks, readId)) {
        remainingTurns.push(turn);
        unresolvedActiveTurns += 1;
        opts.warn?.(`[managed-children] active-turn owner pid=${turn.ownerPid} is still alive; blocking revoked_cleaned convergence`);
        continue;
      }
      const turnNodeId = turn.nodeId ?? expectedNodeId;
      const scan = scanLinuxActiveTurnOrphans(turn, nodeDir, turnNodeId);
      if (!scan.scanSupported) {
        // Non-Linux or unreadable /proc -> cannot prove mid-turn subprocess exited; fail-closed!
        remainingTurns.push(turn);
        unresolvedActiveTurns += 1;
        opts.warn?.(`[managed-children] prior ${turn.runtime} turn crashed (owner pid=${turn.ownerPid}); cannot verify per-turn child exit on ${process.platform}, blocking revoked_cleaned convergence`);
        continue;
      }
      let anySurvived = scan.unverifiedPids.length > 0;
      if (scan.unverifiedPids.length > 0) {
        opts.warn?.(`[managed-children] prior ${turn.runtime} turn left unverified descendant pid(s)=${scan.unverifiedPids.join(",")}; refusing to signal and blocking revoked_cleaned convergence`);
      }
      for (const orphan of scan.killable) {
        const gone = await terminateVerifiedOrphan(orphan, graceMs, readId, sendSignal, sleep, opts.warn);
        if (gone) {
          reclaimed.push(orphan);
          opts.log?.(`[managed-children] reclaimed mid-turn orphan ${orphan.kind} pid=${orphan.pid} from crashed ${turn.runtime} boot`);
        } else {
          anySurvived = true;
          stillAlive.push(orphan);
          opts.warn?.(`[managed-children] mid-turn orphan ${orphan.kind} pid=${orphan.pid} still alive; blocking revoked_cleaned convergence`);
        }
      }
      if (anySurvived) {
        remainingTurns.push(turn);
        unresolvedActiveTurns += 1;
      }
    }
    const latestTurns = readActiveTurnMarkers(nodeDir);
    const mergedTurns: ActiveTurnRecord[] = [...remainingTurns];
    for (const t of latestTurns) {
      if (t.ownerBootId === currentBootId && !mergedTurns.some((x) => x.ownerBootId === currentBootId)) {
        mergedTurns.push(t);
      }
    }
    writeActiveTurnMarkers(nodeDir, mergedTurns, opts.warn);
  }

  return { reclaimed, stillAlive, unresolvedActiveTurns };
}

export interface CountLiveOrphanManagedChildrenOptions {
  /** Whether to scan same-uid `/proc` on Linux for untracked concurrent legacy attach TUIs (default: true). */
  scanProcForLegacyAttach?: boolean;
  /** Throttle interval (ms) for dynamically re-checking `staleAttachCleanupBlockedDirs` (default: 2000ms). */
  staleAttachRecheckIntervalMs?: number;
  /** Optional clock override (test seam). */
  now?: () => number;
  /** Optional stale `.tmp-*` mtime threshold override (default: 60000ms). */
  staleTmpAgeMs?: number;
  /** Test seams forwarded to stale-attach re-check. */
  readLiveProc?: (pid: number) => { pid: number; ticks: string } | undefined;
  readCmdline?: (pid: number) => string | undefined;
  unlinkFile?: (path: string) => void;
  ancestorPids?: ReadonlySet<number>;
  warn?: (msg: string) => void;
}

/**
 * Live check (zero signaling) of whether any prior-boot orphan child, unresolved
 * mid-turn crash marker, stale attach launcher block, live legacy attach TUI, or
 * registry persistence failure exists.
 * Returns >= 1 whenever Hub MUST NOT auto-converge prior revoked grants to `revoked_cleaned`.
 */
export function countLiveOrphanManagedChildren(
  nodeDir: string,
  currentBootId: string = getProcessBootId(),
  readIdentity: (pid: number) => LinuxProcessGroupIdentity | undefined = readManagedChildIdentity,
  currentHostBootId: string | undefined = readHostBootId(),
  opts: CountLiveOrphanManagedChildrenOptions = {},
): number {
  if (!nodeDir) return 0;
  let live = 0;
  const seenPids = new Set<number>();

  if (registryWriteFailedDirs.has(normDir(nodeDir))) {
    live += 1;
  }

  const { records, unreadable: registryUnreadable } = readManagedChildrenDetailed(nodeDir);
  if (registryUnreadable) {
    live += 1;
  } else {
    for (const rec of records) {
      if (rec.ownerBootId === currentBootId) continue;
      if (currentHostBootId && rec.hostBootId && rec.hostBootId !== currentHostBootId) continue;
      const expected: LinuxProcessGroupIdentity = {
        pid: rec.pid,
        pgrp: rec.pgrp,
        startTicks: rec.startTicks,
      };
      if (sameLinuxProcessGroupIdentity(expected, readIdentity(rec.pid))) {
        if (!seenPids.has(rec.pid)) {
          seenPids.add(rec.pid);
          live += 1;
        }
      }
    }
  }

  const { turns, unreadable: turnsUnreadable } = readActiveTurnsDetailed(nodeDir);
  if (turnsUnreadable) {
    live += 1;
  } else if (turns.length > 0) {
    const expectedNodeId = readNodeIdFromConfig(nodeDir);
    let prunedAny = false;
    const keptTurns: ActiveTurnRecord[] = [];
    for (const turn of turns) {
      if (turn.ownerBootId === currentBootId) {
        keptTurns.push(turn);
        continue;
      }
      if (currentHostBootId && turn.hostBootId && turn.hostBootId !== currentHostBootId) {
        prunedAny = true;
        continue;
      }
      if (isOwnerProcessStillAlive(turn.ownerPid, turn.ownerStartTicks, readIdentity)) {
        keptTurns.push(turn);
        live += 1;
        continue;
      }
      const scan = scanLinuxActiveTurnOrphans(turn, nodeDir, turn.nodeId ?? expectedNodeId);
      if (!scan.scanSupported) {
        keptTurns.push(turn);
        live += 1;
        continue;
      }
      const turnPids = [...scan.killable.map((k) => k.pid), ...scan.unverifiedPids];
      if (turnPids.length > 0) {
        keptTurns.push(turn);
        for (const p of turnPids) {
          if (!seenPids.has(p)) {
            seenPids.add(p);
            live += 1;
          }
        }
      } else {
        prunedAny = true;
      }
    }
    if (prunedAny) {
      writeActiveTurnMarkers(nodeDir, keptTurns);
    }
  }

  const dirKey = normDir(nodeDir);
  const blockedEntry = staleAttachCleanupBlockedDirs.get(dirKey);
  if (blockedEntry) {
    const nowMs = opts.now?.() ?? Date.now();
    const recheckInterval = opts.staleAttachRecheckIntervalMs ?? DEFAULT_STALE_ATTACH_RECHECK_INTERVAL_MS;
    if (nowMs - blockedEntry.lastRecheckAt >= recheckInterval) {
      cleanupStaleAttachScripts(nodeDir, {
        currentBootId,
        currentHostBootId,
        skip: blockedEntry.skip,
        recheck: true,
        now: opts.now,
        staleTmpAgeMs: opts.staleTmpAgeMs,
        readIdentity,
        readLiveProc: opts.readLiveProc,
        readCmdline: opts.readCmdline,
        unlinkFile: opts.unlinkFile,
        ancestorPids: opts.ancestorPids,
        scanProcForLegacyAttach: false,
        warn: opts.warn,
      });
    }
    if (staleAttachCleanupBlockedDirs.has(dirKey)) {
      live += 1;
    }
  }

  const liveLegacyTuis = countLiveLegacyAttachTuis(nodeDir, {
    scanProc: opts.scanProcForLegacyAttach,
    warn: opts.warn,
  });
  if (liveLegacyTuis > 0) {
    live += liveLegacyTuis;
  }

  return live;
}

const ATTACH_SCRIPT_FILE = "opencode-attach.sh";
/** Strict match for temp files produced by `writeAttachScript` (`${path}.tmp-${pid}-${16hex}`). */
const ATTACH_SCRIPT_TMP_STRICT_RE = /^opencode-attach\.sh\.tmp-([1-9]\d*)-([0-9a-f]{16})$/;
const DEFAULT_ATTACH_TMP_STALE_MS = 60_000;
const DEFAULT_STALE_ATTACH_RECHECK_INTERVAL_MS = 2_000;
const staleAttachCleanupBlockedDirs = new Map<string, { lastRecheckAt: number; skip?: boolean }>();

export interface CleanupStaleAttachScriptsOptions {
  currentBootId?: string;
  currentHostBootId?: string;
  /** Skip completely (e.g., borrowed V1 or host_supervisor). */
  skip?: boolean;
  /** When true (runtime re-check), never remove an active clean V2 attach script written by this boot. */
  recheck?: boolean;
  /** Whether to scan `/proc` for legacy attach TUIs during this call (default: true). */
  scanProcForLegacyAttach?: boolean;
  /** Optional clock override (test seam). */
  now?: () => number;
  /** Age threshold (ms) after which an unmatched `.tmp-<pid>-<16hex>` writer is treated as stale (default: 60000ms). */
  staleTmpAgeMs?: number;
  /** Override ancestor PID exemption set for `.pid` owner checks (test seam). */
  ancestorPids?: ReadonlySet<number>;
  readIdentity?: (pid: number) => LinuxProcessGroupIdentity | undefined;
  readLiveProc?: (pid: number) => { pid: number; ticks: string } | undefined;
  readCmdline?: (pid: number) => string | undefined;
  unlinkFile?: (path: string) => void;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface CleanupStaleAttachScriptsResult {
  removed: string[];
  skippedLiveOwner: boolean;
  blocked: boolean;
  liveLegacyTuis: number;
}

function readProcessPpidOs(pid: number): number | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (process.platform === "linux") return readLinuxProcPpid(pid);
  if (process.platform === "darwin") {
    try {
      const raw = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3_000,
      }).trim();
      const ppid = Number(raw);
      return Number.isSafeInteger(ppid) && ppid >= 0 ? ppid : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Walk the ancestor PID chain of `startPid` (up to `maxDepth` hops) so intermediate
 * launcher wrappers (`anet node start` -> shell/bun/tmux -> `agent-node`, or daemon ->
 * wrapper -> `agent-node`) written into `<nodeDir>/.pid` are never mistaken for a
 * competing live prior owner. Never includes PID 1 or init/subreapers, and never
 * includes sibling processes.
 */
export function collectProcessAncestorPids(
  startPid: number = process.pid,
  maxDepth: number = 32,
): Set<number> {
  const ancestors = new Set<number>();
  if (!Number.isSafeInteger(startPid) || startPid <= 1) return ancestors;
  ancestors.add(startPid);
  let cur = startPid;
  for (let depth = 0; depth < maxDepth; depth++) {
    const ppid = readProcessPpidOs(cur);
    if (ppid === undefined) {
      if (cur === process.pid && Number.isSafeInteger(process.ppid) && process.ppid > 1 && !isLinuxInitOrSubreaperParent(process.ppid)) {
        ancestors.add(process.ppid);
      }
      break;
    }
    if (ppid <= 1 || ancestors.has(ppid)) break;
    if (isLinuxInitOrSubreaperParent(ppid)) break;
    ancestors.add(ppid);
    cur = ppid;
  }
  return ancestors;
}

function defaultReadLiveProcForAttach(pid: number): { pid: number; ticks: string } | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (process.platform === "linux") return readLiveProcess(pid);
  return isPidAliveOs(pid) ? { pid, ticks: "" } : undefined;
}

function defaultReadCmdlineForOwner(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
    } catch {
      return undefined;
    }
  }
  if (process.platform === "darwin") {
    try {
      const raw = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3_000,
      }).trim();
      return raw.length > 0 ? raw : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const ATTACH_LAUNCHER_HEADER = "#!/usr/bin/env bash\nset -eu\n";

function isGeneratedAttachLauncherContent(content: string): boolean {
  if (!content.startsWith(ATTACH_LAUNCHER_HEADER)) return false;
  return (
    content.includes("OPENCODE_SERVER_USERNAME=")
    || content.includes("ANET_OPENCODE_ATTACH_GEN=")
    || content.includes("opencode-attach.json")
  );
}

/** True for empty/truncated or full generated attach script tmp files (never unrelated user text). */
function isGeneratedAttachTmpContent(content: string): boolean {
  if (content.length === 0) return true;
  if (content.length < ATTACH_LAUNCHER_HEADER.length && ATTACH_LAUNCHER_HEADER.startsWith(content)) {
    return true;
  }
  if (content.startsWith(ATTACH_LAUNCHER_HEADER)) {
    // Allow partially written header/export lines from a mid-write crash (e.g. ENOSPC / SIGKILL).
    return (
      isGeneratedAttachLauncherContent(content)
      || content.includes("export ")
      || content.includes("__anet_env=")
      || content.includes("--anet-attach-scrubbed")
    );
  }
  return false;
}

/** True when `content` is a clean-env (`exec /usr/bin/env -i`) V2 attach script written by the hardened launcher. */
function isCleanV2AttachLauncherContent(content: string): boolean {
  return (
    isGeneratedAttachLauncherContent(content)
    && content.includes(`export ${ATTACH_CLEAN_ENV}='1'`)
    && content.includes("--anet-attach-scrubbed")
    && content.includes("/usr/bin/env -i")
  );
}

function isAgentNodeCommandLine(cmd: string | undefined): boolean {
  return typeof cmd === "string" && /agent-node|@sleep2agi\/agent-node|\banet\b/i.test(cmd);
}

function readAttachScriptFileSafe(
  full: string,
  expectedStat: { dev: number; ino: number },
): { status: "ok"; content: string } | { status: "missing" } | { status: "blocked"; reason: string } {
  try {
    const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== expectedStat.dev || opened.ino !== expectedStat.ino || opened.size > 256 * 1024) {
        return { status: "blocked", reason: "changed or oversized attach script" };
      }
      return { status: "ok", content: readFileSync(fd, "utf8") };
    } finally {
      try { closeSync(fd); } catch {}
    }
  } catch (e: any) {
    if (e?.code === "ENOENT") return { status: "missing" };
    return { status: "blocked", reason: e?.code || "err" };
  }
}

function hasLivePriorNodeOwnerForAttach(
  nodeDir: string,
  currentBootId: string,
  currentHostBootId: string | undefined,
  readId: (pid: number) => LinuxProcessGroupIdentity | undefined,
  readLiveProcFn: (pid: number) => { pid: number; ticks: string } | undefined,
  readCmdlineFn: (pid: number) => string | undefined,
  ancestorPids: ReadonlySet<number>,
): { alive: boolean; reason?: string } {
  const { records, unreadable: registryUnreadable } = readManagedChildrenDetailed(nodeDir);
  if (registryUnreadable) {
    return { alive: true, reason: "managed-children registry unreadable" };
  }
  for (const rec of records) {
    if (rec.ownerBootId === currentBootId) continue;
    if (currentHostBootId && rec.hostBootId && rec.hostBootId !== currentHostBootId) continue;
    if (rec.ownerPid !== process.pid && isOwnerProcessStillAlive(rec.ownerPid, rec.ownerStartTicks, readId)) {
      return { alive: true, reason: `managed-children owner pid=${rec.ownerPid} still alive` };
    }
  }

  const { turns, unreadable: turnsUnreadable } = readActiveTurnsDetailed(nodeDir);
  if (turnsUnreadable) {
    return { alive: true, reason: "active-turn registry unreadable" };
  }
  for (const turn of turns) {
    if (turn.ownerBootId === currentBootId) continue;
    if (currentHostBootId && turn.hostBootId && turn.hostBootId !== currentHostBootId) continue;
    if (turn.ownerPid !== process.pid && isOwnerProcessStillAlive(turn.ownerPid, turn.ownerStartTicks, readId)) {
      return { alive: true, reason: `active-turn owner pid=${turn.ownerPid} still alive` };
    }
  }

  // Check opencode-launch-health.json bridge identity (regular file, no symlinks).
  const healthPath = join(nodeDir, LAUNCH_HEALTH_FILE);
  try {
    const st = lstatSync(healthPath);
    if (!st.isSymbolicLink() && st.isFile() && st.size <= 16_384 && (!process.getuid || st.uid === process.getuid())) {
      const fd = openSync(healthPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        const parsed = JSON.parse(readFileSync(fd, "utf8"));
        const bPid = Number(parsed?.bridge?.pid);
        const bTicks = typeof parsed?.bridge?.ticks === "string" ? parsed.bridge.ticks : undefined;
        if (Number.isSafeInteger(bPid) && bPid > 1 && bPid !== process.pid && bTicks) {
          const live = readLiveProcFn(bPid);
          if (live && live.ticks === bTicks) {
            return { alive: true, reason: `launch-health bridge pid=${bPid} still alive` };
          }
        }
      } finally {
        try { closeSync(fd); } catch {}
      }
    }
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      return { alive: true, reason: `launch-health unreadable (${e?.code || "err"})` };
    }
  }

  // Check `<nodeDir>/.pid` if another live agent-node/anet process owns it (exempting
  // our own ancestor wrapper chain so `anet node start`, daemon wrappers, and tmux
  // bridges never trip false live-owner blocks).
  const pidPath = join(nodeDir, ".pid");
  try {
    const st = lstatSync(pidPath);
    if (!st.isSymbolicLink() && st.isFile() && st.size <= 64 && (!process.getuid || st.uid === process.getuid())) {
      const fd = openSync(pidPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        const raw = readFileSync(fd, "utf8").trim();
        const pid = /^\d+$/.test(raw) ? Number(raw) : 0;
        if (pid > 1 && !ancestorPids.has(pid)) {
          const live = readLiveProcFn(pid);
          if (live) {
            const cmd = readCmdlineFn(pid) ?? "";
            if (!cmd || isAgentNodeCommandLine(cmd)) {
              return { alive: true, reason: `.pid owner pid=${pid} still alive` };
            }
          }
        }
      } finally {
        try { closeSync(fd); } catch {}
      }
    }
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      return { alive: true, reason: `.pid unreadable (${e?.code || "err"})` };
    }
  }

  return { alive: false };
}

/**
 * Startup cleanup (and throttled runtime re-check) for stale `opencode-attach.sh`
 * and strict `opencode-attach.sh.tmp-<pid>-<16hex>` files BEFORE `preStartSyncVaultGrants`.
 *
 * Boundaries:
 * - Skipped for borrowed V1 / host_supervisor (`opts.skip === true`).
 * - Runs for ALL other runtimes (so a node switched away from OpenCode still cleans old scripts).
 * - Only deletes when prior owner is confirmed dead; never touches scripts while prior owner is alive.
 * - Regular files owned by current UID only; never follows symlinks; never deletes unowned user scripts
 *   or misspelled `.tmp-*` filenames that do not match `tmp-<pid>-<16hex>`.
 * - Stale `.tmp-<pid>-<16hex>` whose mtime > 1 min and whose PID is NOT a verified `agent-node`/`anet`
 *   process is cleaned (prevents PID reuse by unrelated `node` processes from blocking forever).
 * - Never throws/prevents node startup on failure; instead logs without secret names/values and
 *   blocks `revoked_cleaned` convergence via `countLiveOrphanManagedChildren` (re-checked dynamically).
 * - Also snapshots any confirmed-alive legacy (pre-whitelist) attach TUI into
 *   `opencode-attach.legacy.json` without killing the user's tmux/window.
 */
export function cleanupStaleAttachScripts(
  nodeDir: string,
  opts: CleanupStaleAttachScriptsOptions = {},
): CleanupStaleAttachScriptsResult {
  if (!nodeDir || opts.skip) {
    return { removed: [], skippedLiveOwner: false, blocked: false, liveLegacyTuis: 0 };
  }
  const key = normDir(nodeDir);
  const nowMs = opts.now?.() ?? Date.now();
  const staleTmpAgeMs = opts.staleTmpAgeMs ?? DEFAULT_ATTACH_TMP_STALE_MS;
  const currentBootId = opts.currentBootId ?? getProcessBootId();
  const currentHostBootId = opts.currentHostBootId ?? readHostBootId();
  const readId = opts.readIdentity ?? readManagedChildIdentity;
  const readLiveProcFn = opts.readLiveProc ?? defaultReadLiveProcForAttach;
  const readCmdlineFn = opts.readCmdline ?? defaultReadCmdlineForOwner;
  const doUnlink = opts.unlinkFile ?? ((p: string) => unlinkSync(p));
  const ancestorPids = opts.ancestorPids ?? collectProcessAncestorPids(process.pid);

  const liveLegacyTuis = opts.recheck
    ? 0
    : countLiveLegacyAttachTuis(nodeDir, {
        snapshotToLegacy: true,
        scanProc: opts.scanProcForLegacyAttach,
        warn: opts.warn,
      });
  if (liveLegacyTuis > 0) {
    opts.warn?.(`[managed-children] detected ${liveLegacyTuis} live legacy attach TUI process(es); blocking revoked_cleaned convergence until exited or relaunched`);
  }

  let entries: string[];
  try {
    entries = readdirSync(nodeDir);
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      staleAttachCleanupBlockedDirs.delete(key);
      return { removed: [], skippedLiveOwner: false, blocked: false, liveLegacyTuis };
    }
    staleAttachCleanupBlockedDirs.set(key, { lastRecheckAt: nowMs, skip: opts.skip });
    opts.warn?.(`[managed-children] failed to inspect node directory for stale attach scripts (${e?.code || "err"}); blocking revoked_cleaned convergence`);
    return { removed: [], skippedLiveOwner: false, blocked: true, liveLegacyTuis };
  }

  const candidates = entries.filter((name) => name === ATTACH_SCRIPT_FILE || ATTACH_SCRIPT_TMP_STRICT_RE.test(name));
  if (candidates.length === 0) {
    staleAttachCleanupBlockedDirs.delete(key);
    return { removed: [], skippedLiveOwner: false, blocked: false, liveLegacyTuis };
  }

  const myUid = process.getuid?.();

  // During a runtime re-check, if a new clean V2 session has ALREADY overwritten
  // `opencode-attach.sh` and no matching `.tmp-<pid>-<16hex>` remains, clear the
  // stale-attach block immediately without touching the active clean launcher.
  if (opts.recheck && candidates.length === 1 && candidates[0] === ATTACH_SCRIPT_FILE) {
    const full = join(nodeDir, ATTACH_SCRIPT_FILE);
    try {
      const st = lstatSync(full);
      if (!st.isSymbolicLink() && st.isFile() && (myUid === undefined || st.uid === myUid)) {
        const inspected = readAttachScriptFileSafe(full, st);
        if (inspected.status === "ok" && (isCleanV2AttachLauncherContent(inspected.content) || !isGeneratedAttachLauncherContent(inspected.content))) {
          staleAttachCleanupBlockedDirs.delete(key);
          return { removed: [], skippedLiveOwner: false, blocked: false, liveLegacyTuis };
        }
      }
    } catch (e: any) {
      if (e?.code === "ENOENT") {
        staleAttachCleanupBlockedDirs.delete(key);
        return { removed: [], skippedLiveOwner: false, blocked: false, liveLegacyTuis };
      }
    }
  }

  const ownerCheck = hasLivePriorNodeOwnerForAttach(
    nodeDir,
    currentBootId,
    currentHostBootId,
    readId,
    readLiveProcFn,
    readCmdlineFn,
    ancestorPids,
  );
  if (ownerCheck.alive) {
    staleAttachCleanupBlockedDirs.set(key, { lastRecheckAt: nowMs, skip: opts.skip });
    opts.warn?.(`[managed-children] skipping stale attach launcher cleanup (${ownerCheck.reason}); blocking revoked_cleaned convergence`);
    return { removed: [], skippedLiveOwner: true, blocked: true, liveLegacyTuis };
  }

  const removed: string[] = [];
  let blocked = false;

  for (const name of candidates) {
    const full = join(nodeDir, name);
    let st;
    try {
      st = lstatSync(full);
    } catch (e: any) {
      if (e?.code === "ENOENT") continue;
      blocked = true;
      opts.warn?.(`[managed-children] failed to stat stale attach launcher (${e?.code || "err"}); blocking revoked_cleaned convergence`);
      continue;
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      blocked = true;
      opts.warn?.(`[managed-children] refusing to remove non-regular or symlink attach path (${name}); blocking revoked_cleaned convergence`);
      continue;
    }
    if (myUid !== undefined && st.uid !== myUid) {
      blocked = true;
      opts.warn?.(`[managed-children] refusing to remove attach path owned by another uid (${name}); blocking revoked_cleaned convergence`);
      continue;
    }

    if (name === ATTACH_SCRIPT_FILE) {
      const inspected = readAttachScriptFileSafe(full, st);
      if (inspected.status === "missing") continue;
      if (inspected.status === "blocked") {
        blocked = true;
        opts.warn?.(`[managed-children] failed to inspect attach script (${inspected.reason}); blocking revoked_cleaned convergence`);
        continue;
      }
      if (!isGeneratedAttachLauncherContent(inspected.content)) {
        // User-authored or unrelated file not managed by agent-node -> do not touch.
        opts.log?.(`[managed-children] leaving unmanaged ${name} untouched`);
        continue;
      }
      if (opts.recheck && isCleanV2AttachLauncherContent(inspected.content)) {
        // Active clean V2 script already replaced the legacy one -> leave in place and do not block.
        continue;
      }
    } else {
      const m = ATTACH_SCRIPT_TMP_STRICT_RE.exec(name);
      if (!m) continue;
      const writerPid = Number(m[1]);
      if (Number.isSafeInteger(writerPid) && writerPid > 1 && writerPid !== process.pid) {
        const liveWriter = readLiveProcFn(writerPid);
        if (liveWriter) {
          const cmd = readCmdlineFn(writerPid);
          const ageMs = nowMs - st.mtimeMs;
          const verifiedAgentNode = isAgentNodeCommandLine(cmd);
          if (verifiedAgentNode || ageMs <= staleTmpAgeMs) {
            blocked = true;
            opts.warn?.(`[managed-children] active writer pid=${writerPid} owns ${name}; skipping cleanup and blocking revoked_cleaned convergence`);
            continue;
          }
          // mtime > 1 minute AND writer identity does not match agent-node/anet -> PID reuse; safe to clean.
        }
      }
      const inspectedTmp = readAttachScriptFileSafe(full, st);
      if (inspectedTmp.status === "missing") continue;
      if (inspectedTmp.status === "blocked") {
        blocked = true;
        opts.warn?.(`[managed-children] failed to inspect attach tmp file (${inspectedTmp.reason}); blocking revoked_cleaned convergence`);
        continue;
      }
      if (!isGeneratedAttachTmpContent(inspectedTmp.content)) {
        opts.log?.(`[managed-children] leaving unmanaged ${name} untouched`);
        continue;
      }
    }

    try {
      doUnlink(full);
      removed.push(name);
    } catch (e: any) {
      if (e?.code === "ENOENT") continue;
      blocked = true;
      opts.warn?.(`[managed-children] failed to remove stale attach file ${name} (${e?.code || "err"}); blocking revoked_cleaned convergence`);
    }
  }

  if (removed.length > 0) {
    opts.log?.(`[managed-children] removed ${removed.length} stale attach launcher file(s) from previous boot`);
  }
  if (blocked) staleAttachCleanupBlockedDirs.set(key, { lastRecheckAt: nowMs, skip: opts.skip });
  else staleAttachCleanupBlockedDirs.delete(key);

  return { removed, skippedLiveOwner: false, blocked, liveLegacyTuis };
}

export function resetStaleAttachCleanupBlockedForTest(nodeDir?: string): void {
  if (nodeDir) staleAttachCleanupBlockedDirs.delete(normDir(nodeDir));
  else staleAttachCleanupBlockedDirs.clear();
}
