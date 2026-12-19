// #1957 — the human's `opencode attach` TUI outlives a config restart.
//
// The attach launcher (`opencode-attach.sh`) is regenerated per serve
// generation, but the process a human started from the previous generation's
// launcher keeps running against the killed serve: its window still shows
// the old session and the old model bar, and it is the "live descendant"
// that defers launch-root cleanup. This module gives the launcher a way to
// record *itself* (pid + start ticks + tmux pane) so the runtime can stop
// exactly that process on close and relaunch the new launcher in the same
// tmux pane once the next generation is ready.
//
// Identity, not pattern: the record is written by the launcher (`$$`) and
// verified against /proc start ticks before any signal is sent. Nothing here
// greps command lines — see the repo rule about `pgrep -f`/`pkill -f`
// matching unrelated shells.

import { execFileSync } from "child_process";
import { darwinLaunchSnapshot } from "./darwin-health";
import { execTmux } from "../../tmux";
import { tmuxUtf8Args } from "../../tmux-format";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { basename, dirname, join, resolve, sep } from "path";
import { randomBytes } from "crypto";

export const ATTACH_GEN_ENV = "ANET_OPENCODE_ATTACH_GEN";
/** Non-secret marker exported exclusively by clean-env (`exec env -i`) V2 attach launchers. */
export const ATTACH_CLEAN_ENV = "ANET_OPENCODE_ATTACH_CLEAN";
export const ATTACH_RECORD_FILE = "opencode-attach.json";
export const ATTACH_PREVIOUS_RECORD_FILE = "opencode-attach.prev.json";
export const ATTACH_LEGACY_LIVE_FILE = "opencode-attach.legacy.json";

export interface AttachRecord {
  pid: number;
  /** Linux /proc start ticks of the attach process (string, as process-group.ts keeps it); absent on other platforms. */
  startTicks?: string;
  /** Optional macOS `ps -o lstart=` identity captured when snapshotting a startTicks-less record. */
  startLstart?: string;
  /** Optional host kernel boot id (`boot_id` on Linux, `kern.boottime` on macOS) so machine reboot clears stale startTicks-less records. */
  hostBootId?: string;
  /** `$TMUX_PANE` at launch, e.g. `%12`; empty when not inside tmux. */
  pane: string;
  /** The serve generation (session id) the launcher belonged to. */
  gen: string;
  /** True when launched from a secret-free whitelisted (`exec env -i`) V2 attach script. */
  cleanEnv?: boolean;
}

// Fail-closed in-memory tracking for directories where persisting `opencode-attach.legacy.json`
// or scanning `/proc` failed (e.g., EACCES / EROFS / ENOSPC / symlinked legacy file). Keeps
// `countLiveLegacyAttachTuis` returning >= 1 until the legacy TUI exits or disk/proc recovers.
const inMemoryLegacyAttachByDir = new Map<string, Map<string, AttachRecord>>();
const legacyAttachWriteFailedDirs = new Set<string>();
const procScanFailedDirs = new Set<string>();

let cachedAttachHostBootId: string | null | undefined = undefined;
function readAttachHostBootId(): string | undefined {
  if (cachedAttachHostBootId !== undefined) return cachedAttachHostBootId ?? undefined;
  if (process.platform === "linux") {
    try {
      const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (raw.length > 0 && raw.length <= 128) {
        cachedAttachHostBootId = raw;
        return raw;
      }
    } catch { /* ignore */ }
    cachedAttachHostBootId = null;
    return undefined;
  }
  if (process.platform === "darwin") {
    try {
      const raw = execFileSync("sysctl", ["-n", "kern.boottime"], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3_000,
      }).trim();
      if (raw.length > 0 && raw.length <= 128) {
        cachedAttachHostBootId = raw;
        return raw;
      }
    } catch { /* ignore */ }
    cachedAttachHostBootId = null;
    return undefined;
  }
  cachedAttachHostBootId = null;
  return undefined;
}

function normWorkDir(workDir: string): string {
  try {
    return resolve(workDir);
  } catch {
    return workDir;
  }
}

function recordIdentityKey(rec: Pick<AttachRecord, "pid" | "startTicks">): string {
  return `${rec.pid}:${rec.startTicks ?? ""}`;
}

export function hasInMemoryLegacyAttachBlock(workDir: string): boolean {
  if (!workDir) return false;
  const key = normWorkDir(workDir);
  if (legacyAttachWriteFailedDirs.has(key) || procScanFailedDirs.has(key)) return true;
  const mem = inMemoryLegacyAttachByDir.get(key);
  return Boolean(mem && mem.size > 0);
}

export function resetLegacyAttachStateForTest(workDir?: string): void {
  if (workDir) {
    const key = normWorkDir(workDir);
    inMemoryLegacyAttachByDir.delete(key);
    legacyAttachWriteFailedDirs.delete(key);
    procScanFailedDirs.delete(key);
  } else {
    inMemoryLegacyAttachByDir.clear();
    legacyAttachWriteFailedDirs.clear();
    procScanFailedDirs.clear();
  }
}

/**
 * Start ticks of one pid: field 22 of /proc/<pid>/stat, read after the
 * closing paren so a comm containing spaces or parens cannot shift it.
 * Pid-based on purpose — the launcher's own `$$` read and this live read
 * are the same field, so a record and a live process can only disagree
 * when the pid was reused. (process-group.ts's identity helper also demands
 * pgrp > 1, which is false for any child of a PID-1 test runner inside a
 * container; that guard is about signalling a *group*, not about identity.)
 */
export function readStartTicks(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    const ticks = stat.slice(close + 2).trim().split(/\s+/)[19];
    return /^\d+$/.test(ticks ?? "") ? ticks : undefined;
  } catch {
    return undefined;
  }
}

function readDarwinLstart(pid: number): string | undefined {
  if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try {
    const raw = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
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

function processExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // EPERM means the PID exists (owned by another user or restricted); ONLY ESRCH confirms dead.
    return error?.code !== "ESRCH";
  }
}

/**
 * Liveness check for an attach TUI record (fail-closed when `startTicks` is absent).
 *
 * - When `startTicks` is present on Linux: returns true ONLY when the process is non-zombie
 *   and its live `/proc/<pid>/stat` startTicks exactly match (reused PIDs return false).
 * - When `startTicks` is absent (e.g. macOS / non-`/proc` launcher): MUST NOT assume dead;
 *   returns true while the PID still exists (`kill(pid, 0)` succeeds or throws `EPERM`),
 *   and false ONLY when the PID is gone (`ESRCH`) or (on macOS) its recorded `lstart` changed.
 */
export function isAttachRecordAlive(
  pid: number,
  startTicks: string | undefined,
  opts?: { startLstart?: string; hostBootId?: string; currentHostBootId?: string },
): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  const curHostBootId = opts?.currentHostBootId ?? readAttachHostBootId();
  if (opts?.hostBootId && curHostBootId && opts.hostBootId !== curHostBootId) {
    return false;
  }
  const hasStartTicks = typeof startTicks === "string" && /^\d+$/.test(startTicks);
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close < 0) return processExists(pid);
      const fields = stat.slice(close + 2).trim().split(/\s+/);
      const state = fields[0] ?? "";
      if (state === "Z" || state === "X" || state === "x") return false;
      if (hasStartTicks) return fields[19] === startTicks;
      // Missing startTicks (e.g. legacy/non-Linux record): live non-zombie PID counts as alive/unconfirmed.
      return true;
    } catch (error: any) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") return false;
      return processExists(pid);
    }
  }
  // Non-Linux (macOS / BSD / etc.): no /proc startTicks -> fail-closed while PID exists.
  if (!processExists(pid)) return false;
  if (hasStartTicks && process.platform === "darwin") {
    const now = darwinLaunchSnapshot(pid);
    // Unreadable identity must not turn an existing attach into a dead one.
    if (now && now.ticks !== startTicks) return false;
  }
  if (opts?.startLstart && process.platform === "darwin") {
    const curLstart = readDarwinLstart(pid);
    if (curLstart !== undefined && curLstart !== opts.startLstart) return false;
  }
  return true;
}

export function attachRecordPath(workDir: string): string {
  return join(workDir, ATTACH_RECORD_FILE);
}

export function previousAttachRecordPath(workDir: string): string {
  return join(workDir, ATTACH_PREVIOUS_RECORD_FILE);
}

export function legacyAttachRecordPath(workDir: string): string {
  return join(workDir, ATTACH_LEGACY_LIVE_FILE);
}

/**
 * Shell lines the launcher runs *before* `exec`ing opencode, so the recorded
 * pid is the pid that becomes the attach TUI. Start ticks come from field 22
 * of /proc/self/stat, read after the closing paren so a comm containing
 * spaces cannot shift the field.
 */
export function renderAttachRecordShell(
  recordPath: string,
  gen: string,
  opts?: { cleanEnv?: boolean },
): string[] {
  const q = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const jsonFmt = opts?.cleanEnv === true
    ? `'{"pid":%d,"startTicks":%s,"pane":"%s","gen":"%s","cleanEnv":true}\\n'`
    : `'{"pid":%d,"startTicks":%s,"pane":"%s","gen":"%s"}\\n'`;
  return [
    "umask 077",
    `export ${ATTACH_GEN_ENV}=${q(gen)}`,
    // This stamp survives exec into the TUI. Missing evidence stays null.
    process.platform === "darwin"
      ? `__anet_ticks=$(export LC_ALL=C TZ=UTC0; start=$(/bin/ps -p "$$" -o lstart=) && /bin/date -j -u -f '%a %b %e %T %Y' "$start" '+%s' 2>/dev/null || true)`
      : `__anet_ticks=$( { cut -d')' -f2- /proc/$$/stat 2>/dev/null || true; } | awk '{print $20}' )`,
    `printf ${jsonFmt} "$$" "\${__anet_ticks:-null}" "\${TMUX_PANE:-}" ${q(gen)} > ${q(recordPath)}.tmp-$$ && mv -f ${q(recordPath)}.tmp-$$ ${q(recordPath)}`,
  ];
}

type RegularFileReadResult =
  | { status: "missing" }
  | { status: "ok"; text: string }
  | { status: "unreadable"; reason: string };

function readRegularRecordTextDetailed(path: string): RegularFileReadResult {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  } catch (error: any) {
    if (error?.code === "ENOENT") return { status: "missing" };
    return { status: "unreadable", reason: error?.code || "open_failed" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > 64 * 1024) {
      return { status: "unreadable", reason: "unsafe_file_type" };
    }
    if (process.getuid && st.uid !== process.getuid()) {
      return { status: "unreadable", reason: "uid_mismatch" };
    }
    return { status: "ok", text: readFileSync(fd, "utf8") };
  } catch (error: any) {
    return { status: "unreadable", reason: error?.code || "read_failed" };
  } finally {
    try { closeSync(fd); } catch {}
  }
}

function parseAttachRecordObject(raw: any): AttachRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  if (!Number.isSafeInteger(raw.pid) || raw.pid <= 1) return undefined;
  const startTicks = Number.isSafeInteger(raw.startTicks) ? String(raw.startTicks)
    : (typeof raw.startTicks === "string" && /^\d+$/.test(raw.startTicks) ? raw.startTicks : undefined);
  const startLstart = typeof raw.startLstart === "string" && raw.startLstart.trim().length > 0 && raw.startLstart.length <= 128
    ? raw.startLstart.trim()
    : undefined;
  const hostBootId = typeof raw.hostBootId === "string" && raw.hostBootId.trim().length > 0 && raw.hostBootId.length <= 128
    ? raw.hostBootId.trim()
    : undefined;
  return {
    pid: raw.pid,
    ...(startTicks !== undefined ? { startTicks } : {}),
    ...(startLstart !== undefined ? { startLstart } : {}),
    ...(hostBootId !== undefined ? { hostBootId } : {}),
    pane: typeof raw.pane === "string" ? raw.pane : "",
    gen: typeof raw.gen === "string" ? raw.gen : "",
    ...(raw.cleanEnv === true ? { cleanEnv: true } : {}),
  };
}

export type AttachRecordReadResult =
  | { status: "missing" }
  | { status: "ok"; record: AttachRecord }
  | { status: "unreadable"; reason: string }
  | { status: "corrupt"; reason: string };

export function readAttachRecordDetailed(path: string): AttachRecordReadResult {
  const raw = readRegularRecordTextDetailed(path);
  if (raw.status === "missing") return { status: "missing" };
  if (raw.status === "unreadable") return { status: "unreadable", reason: raw.reason };
  try {
    const parsed = JSON.parse(raw.text);
    const record = parseAttachRecordObject(parsed);
    if (!record) return { status: "corrupt", reason: "invalid_record_schema" };
    return { status: "ok", record };
  } catch {
    return { status: "corrupt", reason: "invalid_json" };
  }
}

export function readAttachRecord(path: string): AttachRecord | undefined {
  const res = readAttachRecordDetailed(path);
  return res.status === "ok" ? res.record : undefined;
}

type LegacyAttachRecordsReadResult =
  | { status: "missing"; records: AttachRecord[] }
  | { status: "ok"; records: AttachRecord[] }
  | { status: "unreadable"; records: AttachRecord[]; reason: string };

function readLegacyAttachRecordsDetailed(workDir: string): LegacyAttachRecordsReadResult {
  const path = legacyAttachRecordPath(workDir);
  const raw = readRegularRecordTextDetailed(path);
  if (raw.status === "missing") return { status: "missing", records: [] };
  if (raw.status === "unreadable") return { status: "unreadable", records: [], reason: raw.reason };
  try {
    const parsed = JSON.parse(raw.text);
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === "object" && Array.isArray((parsed as any).records)
          ? (parsed as any).records
          : null);
    if (!list) return { status: "unreadable", records: [], reason: "invalid_legacy_schema" };
    const out: AttachRecord[] = [];
    for (const item of list) {
      const rec = parseAttachRecordObject(item);
      if (!rec) return { status: "unreadable", records: [], reason: "invalid_legacy_entry" };
      if (rec.cleanEnv !== true) out.push(rec);
    }
    return { status: "ok", records: out };
  } catch {
    return { status: "unreadable", records: [], reason: "invalid_legacy_json" };
  }
}

function storeInMemoryLegacyRecords(workDir: string, records: readonly AttachRecord[]): void {
  const key = normWorkDir(workDir);
  const map = inMemoryLegacyAttachByDir.get(key) ?? new Map<string, AttachRecord>();
  for (const rec of records) {
    if (rec.cleanEnv === true) continue;
    map.set(recordIdentityKey(rec), rec);
  }
  if (map.size > 0) inMemoryLegacyAttachByDir.set(key, map);
}

function writeLegacyAttachRecords(workDir: string, records: readonly AttachRecord[]): boolean {
  const key = normWorkDir(workDir);
  const path = legacyAttachRecordPath(workDir);
  if (records.length === 0) {
    try {
      rmSync(path, { force: true });
      legacyAttachWriteFailedDirs.delete(key);
      inMemoryLegacyAttachByDir.delete(key);
      return true;
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        legacyAttachWriteFailedDirs.delete(key);
        inMemoryLegacyAttachByDir.delete(key);
        return true;
      }
      legacyAttachWriteFailedDirs.add(key);
      return false;
    }
  }
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmp, JSON.stringify({ records }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
    legacyAttachWriteFailedDirs.delete(key);
    inMemoryLegacyAttachByDir.delete(key);
    return true;
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
    legacyAttachWriteFailedDirs.add(key);
    storeInMemoryLegacyRecords(workDir, records);
    return false;
  }
}

/**
 * Persist a confirmed-alive legacy (pre-whitelist) attach TUI identity into
 * `opencode-attach.legacy.json` so `revoked_cleaned` convergence remains blocked
 * until that TUI actually exits or is relaunched — without ever killing the
 * user's tmux session or window.
 *
 * Fail-closed: returns `false` if persistence fails or `opencode-attach.legacy.json`
 * is unreadable/corrupt, while latching the live entry in process memory so
 * `countLiveLegacyAttachTuis` still blocks convergence.
 */
export function recordLiveLegacyAttach(
  workDir: string,
  record: AttachRecord,
  opts: { isAlive?: (pid: number, startTicks: string | undefined) => boolean } = {},
): boolean {
  if (!workDir || record.cleanEnv === true) return false;
  const checkAlive = opts.isAlive ?? ((pid, ticks) => isAttachRecordAlive(pid, ticks, {
    startLstart: record.startLstart,
    hostBootId: record.hostBootId,
  }));
  if (!checkAlive(record.pid, record.startTicks)) return false;

  const hostBootId = record.hostBootId ?? readAttachHostBootId();
  const entry: AttachRecord = {
    pid: record.pid,
    ...(record.startTicks !== undefined ? { startTicks: record.startTicks } : {}),
    ...(!record.startTicks && !record.startLstart && process.platform === "darwin"
      ? (() => {
          const lstart = readDarwinLstart(record.pid);
          return lstart ? { startLstart: lstart } : {};
        })()
      : (record.startLstart ? { startLstart: record.startLstart } : {})),
    ...(hostBootId ? { hostBootId } : {}),
    pane: record.pane,
    gen: record.gen,
  };

  const key = normWorkDir(workDir);
  const legacyRes = readLegacyAttachRecordsDetailed(workDir);
  if (legacyRes.status === "unreadable") {
    legacyAttachWriteFailedDirs.add(key);
    storeInMemoryLegacyRecords(workDir, [entry]);
    return false;
  }

  const mergedByKey = new Map<string, AttachRecord>();
  const isEntryAlive = (r: AttachRecord) =>
    opts.isAlive ? opts.isAlive(r.pid, r.startTicks) : isAttachRecordAlive(r.pid, r.startTicks, {
      startLstart: r.startLstart,
      hostBootId: r.hostBootId,
    });

  for (const r of legacyRes.records) {
    if (isEntryAlive(r)) mergedByKey.set(recordIdentityKey(r), r);
  }
  const inMem = inMemoryLegacyAttachByDir.get(key);
  if (inMem) {
    for (const r of inMem.values()) {
      if (isEntryAlive(r)) mergedByKey.set(recordIdentityKey(r), r);
    }
  }
  mergedByKey.set(recordIdentityKey(entry), entry);

  return writeLegacyAttachRecords(workDir, [...mergedByKey.values()]);
}

function hasCliFlag(argv: readonly string[], flag: string): boolean {
  const eqPrefix = `${flag}=`;
  return argv.some((tok) => tok === flag || tok.startsWith(eqPrefix));
}

/**
 * Inspect a process's `/proc/<pid>/cmdline` argv when `/proc/<pid>/environ`
 * returned `EACCES`/`EPERM` (e.g. non-dumpable / capability-bearing same-uid
 * processes such as Ubuntu 24.04 `systemd --user` with `CAP_WAKE_ALARM`,
 * `(sd-pam)`, or browser sandboxes).
 *
 * Returns `true` (fail-closed) when `argv` is empty or matches V1/V2 attach shapes:
 *   - V2 attach: `--server` + `--session`
 *   - V1 attach: `attach` subcommand
 *   - `opencode` executable or attach-launcher script name
 *
 * Known tradeoff: a child process spawned by a legacy attach TUI whose own
 * `/proc/<pid>/environ` happens to be unreadable (`EACCES`/`EPERM`) and whose
 * cmdline does not resemble attach/opencode will be skipped.
 */
function looksLikeAttachProcessArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return true;
  if (hasCliFlag(argv, "--server") && hasCliFlag(argv, "--session")) return true;
  if (argv.slice(1).includes("attach")) return true;
  if (argv.some((tok) => {
    if (tok.startsWith("-")) return false;
    const base = basename(tok);
    return !base.includes("=") && /opencode/i.test(base);
  })) return true;
  return false;
}

/**
 * Non-secret path/home environment variables that users legitimately put as plain
 * strings in `config.json` `env` (for example custom `PATH` so `#!/usr/bin/env <rt>`
 * launchers resolve, or `HOME` / `XDG_*`). Plain non-secret values for these keys
 * are NOT excluded from V2 `opencode-attach.sh` by `config.env` membership alone;
 * `_envRef` entries, secret-shaped values, vault/node secrets, and `providers.*.env`
 * credential names STILL exclude them.
 */
export const V2_ATTACH_PLAIN_PATH_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
]);

const CONFIG_ENV_PLAIN_SECRET_VALUE_RE = /^(?:sk-|utok_|ntok_|atok_|ak-|gsk_|key-|Bearer\s)/i;

/**
 * Collect env var names from `config.json` `env` that MUST be excluded from
 * V2 `opencode-attach.sh`.
 *
 * - `_envRef` entries exclude BOTH the alias key and the referenced secret env name
 *   (even when the key is `PATH` / `HOME` / `XDG_*`).
 * - Plain strings for `PATH` / `HOME` / `XDG_*` that do not look like secrets are
 *   NOT excluded here (vault/node secrets and `providers.*.env` still exclude them
 *   in the caller if a secret shares the same name).
 * - All other `config.env` entries (including `COLORTERM`, `HTTP_PROXY`, `LC_*`,
 *   secret-shaped strings, and non-string values) are excluded fail-closed.
 */
export function collectConfigEnvAttachExclusions(
  configEnv: Record<string, unknown> | null | undefined,
): Set<string> {
  const excluded = new Set<string>();
  if (!configEnv || typeof configEnv !== "object") return excluded;
  for (const [key, value] of Object.entries(configEnv)) {
    if (value && typeof value === "object" && typeof (value as { _envRef?: unknown })._envRef === "string") {
      excluded.add(key);
      const ref = (value as { _envRef: string })._envRef.trim();
      if (ref) excluded.add(ref);
      continue;
    }
    if (
      typeof value === "string"
      && V2_ATTACH_PLAIN_PATH_ENV_KEYS.has(key)
      && !CONFIG_ENV_PLAIN_SECRET_VALUE_RE.test(value.trim())
    ) {
      continue;
    }
    excluded.add(key);
  }
  return excluded;
}

const NODE_SCOPED_PATH_ENV_KEYS = [
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "HOME",
  "ANET_MANAGED_NODE_DIR",
] as const;

function canonicalWorkDirVariants(workDir: string): string[] {
  const variants = new Set<string>();
  const resolved = normWorkDir(workDir).replace(/\/+$/, "") || "/";
  variants.add(resolved);
  try {
    const real = realpathSync(workDir).replace(/\/+$/, "") || "/";
    variants.add(real);
  } catch { /* workDir may not exist yet */ }
  return [...variants];
}

function isPathWithinAnyDir(candidate: string | undefined, dirs: readonly string[]): boolean {
  if (!candidate || candidate.length === 0) return false;
  let norm: string;
  try {
    norm = resolve(candidate).replace(/\/+$/, "") || "/";
  } catch {
    return false;
  }
  for (const dir of dirs) {
    if (norm === dir) return true;
    const prefix = dir === sep ? sep : dir + sep;
    if (norm.startsWith(prefix)) return true;
  }
  return false;
}

const LAUNCH_ROOT_DIR_PREFIX = ".anet-opencode-launch-";
const LAUNCH_OWNER_MARKER_FILE = ".anet-opencode-launch-owner.json";
const LAUNCH_OWNER_MARKER_FORMAT = "anet-opencode-launch-v1";
const LAUNCH_SCOPED_PATH_ENV_KEYS = [
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
] as const;

type LaunchRootMarkerCheck =
  | { status: "matched" }
  | { status: "other" }
  | { status: "missing" }
  | { status: "unreadable"; reason: string };

function checkLaunchRootOwnerMarker(
  candidateSubdir: string | undefined,
  dirVariants: readonly string[],
  cache: Map<string, LaunchRootMarkerCheck>,
): LaunchRootMarkerCheck {
  if (!candidateSubdir) return { status: "missing" };
  let launchRoot: string;
  try {
    launchRoot = dirname(resolve(candidateSubdir));
  } catch {
    return { status: "missing" };
  }
  if (!basename(launchRoot).startsWith(LAUNCH_ROOT_DIR_PREFIX)) {
    return { status: "missing" };
  }
  const cached = cache.get(launchRoot);
  if (cached) return cached;

  const markerPath = join(launchRoot, LAUNCH_OWNER_MARKER_FILE);
  const raw = readRegularRecordTextDetailed(markerPath);
  let verdict: LaunchRootMarkerCheck;
  if (raw.status === "missing") {
    verdict = { status: "missing" };
  } else if (raw.status === "unreadable") {
    verdict = { status: "unreadable", reason: `launch_owner_${raw.reason}` };
  } else {
    try {
      const parsed = JSON.parse(raw.text);
      if (
        !parsed
        || typeof parsed !== "object"
        || parsed.format !== LAUNCH_OWNER_MARKER_FORMAT
        || typeof parsed.workDir !== "string"
        || parsed.workDir.length === 0
      ) {
        verdict = { status: "unreadable", reason: "launch_owner_invalid_schema" };
      } else {
        const markerVariants = canonicalWorkDirVariants(parsed.workDir);
        const matches = markerVariants.some((mv) => dirVariants.includes(mv));
        verdict = matches ? { status: "matched" } : { status: "other" };
      }
    } catch {
      verdict = { status: "unreadable", reason: "launch_owner_invalid_json" };
    }
  }
  cache.set(launchRoot, verdict);
  return verdict;
}

export interface ProcLegacyAttachScanResult {
  matches: AttachRecord[];
  scanFailed: boolean;
  reason?: string;
}

// Linux `include/linux/sched.h`: `PF_EXITING = 0x00000004` in `/proc/<pid>/stat` field 9
// (`fields[6]` after `)`). Set exclusively by kernel `do_exit()` BEFORE `exit_mm()` drops
// `task->mm` (which causes `/proc/<pid>/environ` to return `EACCES` and `cmdline` to become
// empty while `state` is still `R`/`S` before `EXIT_ZOMBIE`).
const LINUX_PF_EXITING = 0x4n;

function parseProcStatLiveness(statText: string): { deadOrExiting: boolean; startTicks?: string } {
  const close = statText.lastIndexOf(")");
  if (close < 0) return { deadOrExiting: false };
  const fields = statText.slice(close + 2).trim().split(/\s+/);
  const state = fields[0] ?? "";
  if (state === "Z" || state === "X" || state === "x") {
    return { deadOrExiting: true };
  }
  const flagsTok = fields[6] ?? "";
  if (/^\d+$/.test(flagsTok) && (BigInt(flagsTok) & LINUX_PF_EXITING) !== 0n) {
    return { deadOrExiting: true };
  }
  const startTicks = /^\d+$/.test(fields[19] ?? "") ? fields[19] : undefined;
  return { deadOrExiting: false, startTicks };
}

function isProcPidDeadOrExiting(pidDir: string): boolean {
  try {
    return parseProcStatLiveness(readFileSync(join(pidDir, "stat"), "utf8")).deadOrExiting;
  } catch (error: any) {
    return error?.code === "ENOENT" || error?.code === "ESRCH";
  }
}

/**
 * Linux `/proc` identity scan for live legacy (non-`ANET_OPENCODE_ATTACH_CLEAN=1`)
 * attach TUI processes belonging to `workDir`.
 *
 * Catches concurrent legacy attach windows (both unsafe-mode where `HOME`/`XDG_CONFIG_HOME`
 * sit under `workDir` AND safe-mode where `HOME`/`XDG_*` sit under a private
 * `.anet-opencode-launch-*` root whose `.anet-opencode-launch-owner.json` pins `workDir`)
 * even when the single-slot `opencode-attach.json` was overwritten by a later attach window.
 *
 * Only inspects same-uid processes; fails closed (`scanFailed: true`) if `/proc`,
 * a live same-uid process's `environ` (unless `/proc/<pid>/cmdline` is readable, non-empty,
 * and unrelated to attach/opencode), or a matching launch-root owner marker cannot be read.
 */
export function scanProcLegacyAttachTuis(
  workDir: string,
  opts: { procRoot?: string; uid?: number } = {},
): ProcLegacyAttachScanResult {
  const procRoot = opts.procRoot ?? "/proc";
  if (!opts.procRoot && process.platform !== "linux") {
    return { matches: [], scanFailed: false };
  }
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch (error: any) {
    return { matches: [], scanFailed: true, reason: `proc_readdir_${error?.code || "failed"}` };
  }

  const myUid = opts.uid ?? process.getuid?.();
  const dirVariants = canonicalWorkDirVariants(workDir);
  const launchMarkerCache = new Map<string, LaunchRootMarkerCheck>();
  const matches: AttachRecord[] = [];
  let scanFailed = false;
  let failReason: string | undefined;

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;

    const pidDir = join(procRoot, entry);
    let st;
    try {
      st = lstatSync(pidDir);
    } catch (error: any) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") continue;
      scanFailed = true;
      failReason = failReason ?? `proc_stat_${error?.code || "failed"}`;
      continue;
    }
    if (myUid !== undefined && st.uid !== myUid) continue;

    // Skip zombies / irreversibly exiting (`PF_EXITING`) processes and extract startTicks.
    let startTicks: string | undefined;
    try {
      const statInfo = parseProcStatLiveness(readFileSync(join(pidDir, "stat"), "utf8"));
      if (statInfo.deadOrExiting) continue;
      startTicks = statInfo.startTicks;
    } catch (error: any) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") continue;
      // Non-ENOENT stat failure on a same-uid process -> fail-closed.
      scanFailed = true;
      failReason = failReason ?? `proc_pid_stat_${error?.code || "failed"}`;
      continue;
    }

    let rawEnv: string;
    try {
      rawEnv = readFileSync(join(pidDir, "environ"), "utf8");
    } catch (error: any) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") continue;
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        // `/proc/<pid>/cmdline` stays readable even for capability-bearing / non-dumpable
        // same-uid processes (e.g. Ubuntu 24.04 `systemd --user` with CAP_WAKE_ALARM).
        // Skip only when argv is readable, non-empty, and does not match attach/opencode
        // shapes, OR when a re-read of `/proc/<pid>/stat` confirms the process entered
        // kernel `do_exit()` (`PF_EXITING` / `Z` / `ENOENT`) mid-scan; otherwise fail closed.
        // Known tradeoff: a child spawned by a legacy attach TUI whose own `environ` is
        // unreadable and whose cmdline does not resemble attach/opencode will be skipped.
        let rawCmd: string;
        try {
          rawCmd = readFileSync(join(pidDir, "cmdline"), "utf8");
        } catch (cmdErr: any) {
          if (cmdErr?.code === "ENOENT" || cmdErr?.code === "ESRCH") continue;
          if (isProcPidDeadOrExiting(pidDir)) continue;
          scanFailed = true;
          failReason = failReason ?? `proc_cmdline_${cmdErr?.code || "failed"}`;
          continue;
        }
        const argv = rawCmd.split("\0").filter((tok) => tok.length > 0);
        if (argv.length > 0 && !looksLikeAttachProcessArgv(argv)) {
          continue;
        }
        if (isProcPidDeadOrExiting(pidDir)) continue;
        scanFailed = true;
        failReason = failReason ?? (argv.length === 0
          ? `proc_environ_${error.code}_empty_cmdline`
          : `proc_environ_${error.code}_attach_like`);
        continue;
      }
      scanFailed = true;
      failReason = failReason ?? `proc_environ_${error?.code || "failed"}`;
      continue;
    }

    if (!rawEnv.includes(`${ATTACH_GEN_ENV}=`)) continue;

    const envMap = new Map<string, string>();
    for (const pair of rawEnv.split("\0")) {
      const eq = pair.indexOf("=");
      if (eq > 0) envMap.set(pair.slice(0, eq), pair.slice(eq + 1));
    }

    const gen = envMap.get(ATTACH_GEN_ENV);
    if (!gen) continue;
    // Clean V2 launcher (`exec env -i`) sets ANET_OPENCODE_ATTACH_CLEAN=1 -> never a legacy TUI.
    if (envMap.get(ATTACH_CLEAN_ENV) === "1") continue;

    let matchesNodeDir = NODE_SCOPED_PATH_ENV_KEYS.some((k) =>
      isPathWithinAnyDir(envMap.get(k), dirVariants),
    );
    if (!matchesNodeDir) {
      for (const k of LAUNCH_SCOPED_PATH_ENV_KEYS) {
        const markerCheck = checkLaunchRootOwnerMarker(envMap.get(k), dirVariants, launchMarkerCache);
        if (markerCheck.status === "matched") {
          matchesNodeDir = true;
          break;
        }
        if (markerCheck.status === "unreadable") {
          scanFailed = true;
          failReason = failReason ?? markerCheck.reason;
        }
      }
    }
    if (!matchesNodeDir) continue;

    matches.push({
      pid,
      ...(startTicks !== undefined ? { startTicks } : {}),
      pane: envMap.get("TMUX_PANE") ?? "",
      gen,
    });
  }

  return { matches, scanFailed, ...(failReason ? { reason: failReason } : {}) };
}

/**
 * Count live legacy (non-`cleanEnv`) attach TUI processes tracked in
 * `opencode-attach.json`, `opencode-attach.prev.json`, `opencode-attach.legacy.json`,
 * in-memory fail-closed latches, and (on Linux when `scanProc !== false`) same-uid `/proc`.
 *
 * Fail-closed guarantees:
 * - Only `ENOENT` means "no record (0)"; symlinks, unreadable files, corrupt JSON,
 *   write failures, and `/proc` scan errors each add >= 1 so Hub never falsely converges
 *   `revoked_cleaned`.
 * - Missing `startTicks` (macOS / non-Linux) is NEVER treated as dead while `kill(pid, 0)`
 *   succeeds or returns `EPERM`.
 * - Never signals or kills any attach TUI or tmux pane/window.
 */
export function countLiveLegacyAttachTuis(
  workDir: string,
  opts: {
    isAlive?: (pid: number, startTicks: string | undefined) => boolean;
    snapshotToLegacy?: boolean;
    /** Scan same-uid `/proc` on Linux for untracked concurrent legacy TUIs (default: true). */
    scanProc?: boolean;
    /** Test seam for `/proc` scanning. */
    procRoot?: string;
    scanProcFn?: (workDir: string) => ProcLegacyAttachScanResult;
    warn?: (msg: string) => void;
  } = {},
): number {
  if (!workDir) return 0;
  const key = normWorkDir(workDir);
  const checkRecAlive = (rec: AttachRecord) =>
    opts.isAlive
      ? opts.isAlive(rec.pid, rec.startTicks)
      : isAttachRecordAlive(rec.pid, rec.startTicks, {
          startLstart: rec.startLstart,
          hostBootId: rec.hostBootId,
        });

  const liveByPid = new Map<number, AttachRecord>();
  let unreadableBlocks = 0;

  const attachRes = readAttachRecordDetailed(attachRecordPath(workDir));
  const prevRes = readAttachRecordDetailed(previousAttachRecordPath(workDir));

  const legacyRes = readLegacyAttachRecordsDetailed(workDir);
  const legacyAlive: AttachRecord[] = [];
  let legacyDirty = false;
  if (legacyRes.status === "unreadable") {
    unreadableBlocks += 1;
    opts.warn?.(`[opencode-copresence] ${ATTACH_LEGACY_LIVE_FILE} is unreadable/corrupt (${legacyRes.reason}); blocking revoked_cleaned convergence`);
  } else {
    for (const rec of legacyRes.records) {
      if (rec.cleanEnv !== true && checkRecAlive(rec)) {
        if (!liveByPid.has(rec.pid)) {
          liveByPid.set(rec.pid, rec);
          legacyAlive.push(rec);
        }
      } else {
        legacyDirty = true;
      }
    }
  }

  // Re-check any in-memory latched entries (from prior failed disk writes).
  const inMem = inMemoryLegacyAttachByDir.get(key);
  if (inMem) {
    for (const [entryKey, rec] of [...inMem.entries()]) {
      if (rec.cleanEnv !== true && checkRecAlive(rec)) {
        if (!liveByPid.has(rec.pid)) {
          liveByPid.set(rec.pid, rec);
          legacyAlive.push(rec);
          legacyDirty = true;
        }
      } else {
        inMem.delete(entryKey);
      }
    }
    if (inMem.size === 0) inMemoryLegacyAttachByDir.delete(key);
  }

  for (const [label, res] of [
    [ATTACH_RECORD_FILE, attachRes] as const,
    [ATTACH_PREVIOUS_RECORD_FILE, prevRes] as const,
  ]) {
    if (res.status === "missing") continue;
    if (res.status === "unreadable" || res.status === "corrupt") {
      unreadableBlocks += 1;
      opts.warn?.(`[opencode-copresence] ${label} is ${res.status} (${res.reason}); blocking revoked_cleaned convergence`);
      continue;
    }
    const rec = res.record;
    if (rec.cleanEnv === true) continue;
    if (!checkRecAlive(rec)) continue;
    if (!liveByPid.has(rec.pid)) {
      const snap: AttachRecord = {
        pid: rec.pid,
        ...(rec.startTicks !== undefined ? { startTicks: rec.startTicks } : {}),
        ...(rec.startLstart ? { startLstart: rec.startLstart } : {}),
        ...(rec.hostBootId ? { hostBootId: rec.hostBootId } : {}),
        pane: rec.pane,
        gen: rec.gen,
      };
      liveByPid.set(rec.pid, snap);
      if (opts.snapshotToLegacy) {
        legacyAlive.push(snap);
        legacyDirty = true;
      }
    }
  }

  // Linux /proc scan catches multiple concurrent legacy attach windows whose records
  // were overwritten in the single-slot `opencode-attach.json`.
  const shouldScanProc = opts.scanProc !== false
    && (process.platform === "linux" || opts.procRoot !== undefined || opts.scanProcFn !== undefined);
  if (shouldScanProc) {
    const scan = opts.scanProcFn
      ? opts.scanProcFn(workDir)
      : scanProcLegacyAttachTuis(workDir, { procRoot: opts.procRoot });
    if (scan.scanFailed) {
      unreadableBlocks += 1;
      procScanFailedDirs.add(key);
      opts.warn?.(`[opencode-copresence] /proc scan for legacy attach TUIs failed (${scan.reason ?? "err"}); blocking revoked_cleaned convergence`);
    } else {
      procScanFailedDirs.delete(key);
    }
    for (const rec of scan.matches) {
      if (!liveByPid.has(rec.pid)) {
        liveByPid.set(rec.pid, rec);
        if (opts.snapshotToLegacy) {
          legacyAlive.push(rec);
          legacyDirty = true;
        }
      }
    }
  } else if (procScanFailedDirs.has(key)) {
    unreadableBlocks += 1;
  }

  for (const rec of liveByPid.values()) {
    if (rec.startTicks === undefined) {
      opts.warn?.(
        `[opencode-copresence] legacy attach TUI pid=${rec.pid} has no startTicks identity (non-Linux/legacy record) and pid still exists; blocking revoked_cleaned convergence. Close and reopen all OpenCode attach windows (or restart after confirming all old windows are closed) to clear.`,
      );
    }
  }

  if (legacyRes.status !== "unreadable" && (legacyDirty || legacyAttachWriteFailedDirs.has(key))) {
    const wrote = writeLegacyAttachRecords(workDir, legacyAlive);
    if (!wrote && liveByPid.size === 0) {
      unreadableBlocks += 1;
    }
  } else if (legacyAttachWriteFailedDirs.has(key) && legacyRes.status === "unreadable") {
    // Already counted via legacyRes.status === "unreadable".
  }

  return liveByPid.size + unreadableBlocks;
}

/** Runs one tmux command; tests substitute a runner bound to a throwaway `-L` server. */
export type TmuxRunner = (args: string[]) => string;

export const defaultTmuxRunner: TmuxRunner = (args) =>
  execTmux(args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 });

/** Text the placeholder prints; also how a placeholder pane is recognised later. */
export const ATTACH_PLACEHOLDER_MARKER = "[anet] node restarting, TUI will reattach";

function placeholderCommand(): string {
  return `bash -c ${shellQuote(`printf '%s\\n' ${shellQuote(ATTACH_PLACEHOLDER_MARKER + "…")}; exec sleep 3600`)}`;
}

function paneField(tmux: TmuxRunner, pane: string, field: string): string | undefined {
  try {
    // `-u`: outside a UTF-8 locale tmux rewrites every non-ASCII byte of the value to `_` (#556).
    return tmux(tmuxUtf8Args(["display-message", "-p", "-t", pane, `#{${field}}`])).trim();
  } catch {
    return undefined;
  }
}

/**
 * Replace the attach process in its tmux pane with a visible placeholder.
 * `respawn-pane -k` kills the pane's current command *and keeps the pane*,
 * which plain SIGTERM does not: with tmux's default `remain-on-exit off`
 * the pane (and a one-window session) is destroyed the moment the attach
 * exits, so the ready-time relaunch found nothing to respawn into. The
 * pane's own pid is compared to the record first so we never `-k` a pane
 * some other process has since taken over.
 */
function replaceWithPlaceholder(tmux: TmuxRunner, pane: string, expectedPid: number): boolean {
  const panePid = Number(paneField(tmux, pane, "pane_pid"));
  if (panePid !== expectedPid) return false;
  try {
    tmux(["respawn-pane", "-k", "-t", pane, placeholderCommand()]);
    return true;
  } catch {
    return false;
  }
}

/** True when the pane exists and is running our placeholder (not a human's shell). */
export function paneIsPlaceholder(tmux: TmuxRunner, pane: string): boolean {
  const start = paneField(tmux, pane, "pane_start_command") ?? "";
  return start.includes(ATTACH_PLACEHOLDER_MARKER);
}

export type StopAttachOutcome =
  | { action: "placeholder"; pid: number; pane: string }
  | { action: "signalled"; pid: number; pane: string }
  | { action: "gone"; pid: number; pane: string }
  | { action: "skipped"; pid?: number; pane: string; reason: string };

/**
 * Stop the attach TUI *this* runtime's launcher recorded. The record moves
 * to the `.prev` file so the next generation can relaunch into the same
 * tmux pane. A pid whose start ticks differ from the record is a reused pid
 * and is never signalled.
 */
export function stopRecordedAttach(
  workDir: string,
  opts: {
    /** true on a config restart: keep the pane alive with a placeholder for the next generation. */
    restart?: boolean;
    signal?: NodeJS.Signals;
    log?: (m: string) => void;
    warn?: (m: string) => void;
    kill?: (pid: number, signal: NodeJS.Signals) => void;
    tmux?: TmuxRunner;
  } = {},
): StopAttachOutcome {
  const tmux = opts.tmux ?? defaultTmuxRunner;
  const recordPath = attachRecordPath(workDir);
  const prev = previousAttachRecordPath(workDir);
  if (!opts.restart) {
    // A stopped node must not leave a sleeping placeholder pane behind
    // (a previous restart that never reached `ready`, then a stop).
    const staleRes = readAttachRecordDetailed(prev);
    if (staleRes.status === "ok") {
      const stale = staleRes.record;
      if (stale.pane && paneIsPlaceholder(tmux, stale.pane)) {
        try { tmux(["kill-pane", "-t", stale.pane]); opts.log?.(`[opencode-copresence] removed placeholder pane ${stale.pane}`); } catch {}
      }
      const keepPrev = stale.cleanEnv !== true
        && isAttachRecordAlive(stale.pid, stale.startTicks, { startLstart: stale.startLstart, hostBootId: stale.hostBootId })
        && !recordLiveLegacyAttach(workDir, stale);
      if (!keepPrev) rmSync(prev, { force: true });
    } else if (staleRes.status === "missing") {
      // nothing to clean
    } else {
      opts.warn?.(`[opencode-copresence] leaving ${staleRes.status} ${ATTACH_PREVIOUS_RECORD_FILE} intact (${staleRes.reason})`);
    }
  }
  const recordRes = readAttachRecordDetailed(recordPath);
  if (recordRes.status === "missing") {
    return { action: "skipped", pane: "", reason: "no attach record (no human TUI was launched from this generation)" };
  }
  if (recordRes.status === "unreadable" || recordRes.status === "corrupt") {
    opts.warn?.(`[opencode-copresence] attach record is ${recordRes.status} (${recordRes.reason}); leaving intact to fail-closed`);
    return { action: "skipped", pane: "", reason: `attach record ${recordRes.status} (${recordRes.reason})` };
  }
  const record = recordRes.record;
  const liveTicks = readStartTicks(record.pid);
  if (liveTicks === undefined && !processExists(record.pid)) {
    if (opts.restart) {
      try { renameSync(recordPath, prev); } catch { rmSync(recordPath, { force: true }); }
    } else {
      rmSync(recordPath, { force: true });
    }
    opts.log?.(`[opencode-copresence] attach TUI pid ${record.pid} already gone`);
    return { action: "gone", pid: record.pid, pane: record.pane };
  }
  if (record.startTicks === undefined || liveTicks !== record.startTicks) {
    const reason = record.startTicks === undefined
      ? "record carries no start ticks (non-Linux launcher)"
      : liveTicks === undefined
        ? "live start ticks unreadable (no /proc); refusing to signal by pid alone"
        : `start ticks differ (record ${record.startTicks}, live ${liveTicks}); pid was reused`;
    opts.warn?.(`[opencode-copresence] not signalling attach TUI pid ${record.pid}: ${reason}`);
    // On non-Linux (startTicks absent) or unreadable /proc while PID still exists, preserve
    // any legacy TUI identity BEFORE consuming `opencode-attach.json`.
    let keepRecordFile = false;
    if (record.cleanEnv !== true && isAttachRecordAlive(record.pid, record.startTicks, { startLstart: record.startLstart, hostBootId: record.hostBootId })) {
      if (!recordLiveLegacyAttach(workDir, record)) {
        keepRecordFile = true;
      }
    }
    if (opts.restart) {
      try { renameSync(recordPath, prev); } catch { if (!keepRecordFile) rmSync(recordPath, { force: true }); }
    } else if (!keepRecordFile) {
      rmSync(recordPath, { force: true });
    }
    return { action: "skipped", pid: record.pid, pane: record.pane, reason };
  }
  const consumeRecordFailClosed = (stillAliveLegacy: boolean) => {
    let keepRecordFile = false;
    if (stillAliveLegacy && !recordLiveLegacyAttach(workDir, record)) {
      keepRecordFile = true;
    }
    if (opts.restart) {
      try {
        renameSync(recordPath, prev);
      } catch {
        if (!keepRecordFile) rmSync(recordPath, { force: true });
      }
    } else if (!keepRecordFile) {
      rmSync(recordPath, { force: true });
    }
  };
  if (opts.restart && record.pane && replaceWithPlaceholder(tmux, record.pane, record.pid)) {
    opts.log?.(`[opencode-copresence] replaced attach TUI pid ${record.pid} in tmux pane ${record.pane} with a restart placeholder`);
    consumeRecordFailClosed(record.cleanEnv !== true && isAttachRecordAlive(record.pid, record.startTicks, { startLstart: record.startLstart, hostBootId: record.hostBootId }));
    return { action: "placeholder", pid: record.pid, pane: record.pane };
  }
  const signal = opts.signal ?? "SIGTERM";
  try {
    (opts.kill ?? ((pid, sig) => process.kill(pid, sig)))(record.pid, signal);
  } catch (error: any) {
    if (error?.code !== "ESRCH") throw error;
    consumeRecordFailClosed(false);
    return { action: "gone", pid: record.pid, pane: record.pane };
  }
  // If a legacy (pre-whitelist) attach TUI is still alive immediately after SIGTERM,
  // track its identity in `opencode-attach.legacy.json` BEFORE consuming `opencode-attach.json`
  // so disk write failure never drops the record before shutdown/restart.
  consumeRecordFailClosed(
    record.cleanEnv !== true
      && isAttachRecordAlive(record.pid, record.startTicks, { startLstart: record.startLstart, hostBootId: record.hostBootId }),
  );
  opts.log?.(`[opencode-copresence] stopped attach TUI pid ${record.pid} (${signal})${record.pane ? ` in tmux pane ${record.pane}` : ""}`);
  return { action: "signalled", pid: record.pid, pane: record.pane };
}

export type RelaunchAttachOutcome =
  | { action: "respawned"; pane: string }
  | { action: "manual"; reason: string };

/** Runs `tmux respawn-pane`; throws when tmux is missing or the pane is gone. */
export function defaultTmuxRespawn(pane: string, scriptPath: string, tmux: TmuxRunner = defaultTmuxRunner): void {
  tmux(["respawn-pane", "-k", "-t", pane, `bash ${shellQuote(scriptPath)}`]);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * After the new generation is ready: if the previous generation's attach ran
 * inside a tmux pane, relaunch the regenerated launcher there; otherwise tell
 * the human what to run. Consumes `.prev` ONLY when no live legacy TUI needs
 * persistence OR after `opencode-attach.legacy.json` is durably persisted.
 */
export function relaunchPreviousAttach(
  workDir: string,
  scriptPath: string,
  opts: {
    log?: (m: string) => void;
    warn?: (m: string) => void;
    respawn?: (pane: string, scriptPath: string) => void;
    tmux?: TmuxRunner;
    isAlive?: (pid: number, startTicks: string | undefined) => boolean;
  } = {},
): RelaunchAttachOutcome | undefined {
  const prev = previousAttachRecordPath(workDir);
  const prevRes = readAttachRecordDetailed(prev);
  if (prevRes.status === "missing") return undefined;
  if (prevRes.status === "unreadable" || prevRes.status === "corrupt") {
    const reason = `previous attach record is ${prevRes.status} (${prevRes.reason})`;
    opts.warn?.(`[opencode-copresence] ${reason}; keeping record intact to block premature revoked_cleaned`);
    return { action: "manual", reason };
  }
  const record = prevRes.record;
  const checkAlive = opts.isAlive
    ?? ((pid, ticks) => isAttachRecordAlive(pid, ticks, {
      startLstart: record.startLstart,
      hostBootId: record.hostBootId,
    }));
  const preserveIfLegacyAlive = (): boolean => {
    if (record.cleanEnv === true) return false;
    if (!checkAlive(record.pid, record.startTicks)) return false;
    const persisted = recordLiveLegacyAttach(workDir, record, { isAlive: checkAlive });
    if (!persisted) {
      opts.warn?.(`[opencode-copresence] failed to persist live legacy attach pid=${record.pid}; retaining ${ATTACH_PREVIOUS_RECORD_FILE}`);
      return true;
    }
    return false;
  };
  const consumePrevIfSafe = (keepPrev: boolean) => {
    if (keepPrev) return;
    try { rmSync(prev, { force: true }); } catch {}
  };

  const hint = `previous attach TUI (pid ${record.pid}) stopped; relaunch: ${scriptPath}`;
  if (!record.pane) {
    const keepPrev = preserveIfLegacyAlive();
    consumePrevIfSafe(keepPrev);
    opts.log?.(`[opencode-copresence] ${hint}`);
    return { action: "manual", reason: "previous attach was not inside a tmux pane" };
  }
  try {
    (opts.respawn ?? ((pane, script) => defaultTmuxRespawn(pane, script, opts.tmux)))(record.pane, scriptPath);
  } catch (error: any) {
    const keepPrev = preserveIfLegacyAlive();
    consumePrevIfSafe(keepPrev);
    const reason = `tmux respawn-pane ${record.pane} failed: ${error?.code === "ENOENT" ? "tmux not found" : (error?.message ?? error)}`;
    opts.warn?.(`[opencode-copresence] ${hint} (${reason})`);
    return { action: "manual", reason };
  }
  const keepPrev = preserveIfLegacyAlive();
  consumePrevIfSafe(keepPrev);
  opts.log?.(`[opencode-copresence] relaunched attach TUI in tmux pane ${record.pane}: ${scriptPath}`);
  return { action: "respawned", pane: record.pane };
}
