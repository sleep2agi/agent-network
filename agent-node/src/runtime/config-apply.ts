import { isParallelSettings } from "./parallel-sessions";
// RFC-024 — node-side config apply runtime.
//
// Called by cli.ts when an SSE `{type:"config_update"}` or
// `{type:"restart"}` doorbell arrives. Pulls the patch from hub via the
// commhub MCP tool, validates locally (defense-in-depth against hub
// validator drift), then routes to one of three paths per
// `apply_mode`:
//   - "hot"          → atomic write file + update in-process mutable
//                      flags obj + ack applied immediately (zero restart)
//   - "restart"      → atomic write file + .prev backup + drain
//                      in-flight think + ack restarting + exit(75)
//   - "restart_only" → no file write, drain + ack restarting + exit(75)
//
// Pure-ish module: pulls in MCP client lazily, exposes the validator
// as a top-level pure helper so unit tests don't need a real hub. The
// exit(75) is gated behind an injected `exit` hook so tests can verify
// the path without terminating the test runner.

import type { RuntimeReadiness } from "./runtime-readiness.js";
import {
  windowsRuntimeBoundariesSummary,
  windowsRuntimeInstallSupported,
  type WindowsRuntimeBoundary,
} from "../shared/windows-runtime.js";
import { renameOverExistingSync } from "../shared/windows-rename-retry";
import { isModelReasoningEffort, REASONING_EFFORT_VALUES, validateCodexConfigFlag } from "./codex-config-flags.js";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { parseUploadAllowlistValue } from "../controlled-upload.js";

/** Sentinel exit code for "supervisor please restart me with the new
 * config" — borrows BSD EX_TEMPFAIL semantics. The parent supervisor
 * (W1, see launchAgent wrap) keys on this exact code to differentiate
 * restart-intent from a fatal exit. */
export const RESTART_SENTINEL = 75;

/** #605 —— `flags.timeout` 是**毫秒**(cli.ts currentClaudeTimeoutMs / currentCodexTimeoutMs →
 *  util/timeout.ts resolveTimeoutMs、runtime/opencode-timeout.ts,默认 300000)。
 *  0 = 不设上限,否则 1000..3_600_000。1..999 是「按秒填的」形状(600 想要 10 分钟 → 0.6 秒),拒绝。
 *  hub server/src/create-node-validate.ts isValidTimeoutMs 的副本(两个包之间没有依赖);
 *  create-node-daemon.ts 的 validateFlagValueDaemon 也用这一份。 */
export const TIMEOUT_MS_MIN = 1000;
export const TIMEOUT_MS_MAX = 3_600_000;
export function isValidTimeoutMs(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && (v === 0 || (v >= TIMEOUT_MS_MIN && v <= TIMEOUT_MS_MAX));
}

/** Defense-in-depth local validation. Same allowlist as hub but
 * intentionally duplicated — if hub validator drifts loose, the node
 * still refuses anything outside this set.
 *
 * NB on teammateMode (dropped from P1 scope per #290 review):
 *   The dashboard schema in RFC-024 §4 originally listed teammateMode
 *   as one of the 6 dashboard-editable flags. Investigation found
 *   teammateMode is ONLY consumed by `claude-code-cli` runtime via
 *   agent-network/bin/cli.ts (passed as --teammate-mode CLI arg at
 *   spawn). The agent-node-driven runtimes (claude-agent-sdk /
 *   codex-sdk / grok-build-acp) that PR B's config-apply runtime
 *   targets do NOT consume it. Including it in the allowlist would
 *   silently ack `applied` for changes that have zero effect — same
 *   class of issue as BLOCKER 2 (budget/timeout schema mismatch).
 *   P2 to add a claude-code-cli config-apply path.
 */
const ALLOWED_FLAGS = new Set<string>([
  "permissionMode",
  "dangerouslySkipPermissions",
  "maxTurns",
  "budget",
  "timeout",
  "approvalPolicy",
  "sandboxMode",
  "skipGitRepoCheck",
  "copresenceFullAccess",
  "modelReasoningEffort",
  "uploadAllowlist",
  "experimentalMultiSession",
]);

const RESTART_REQUIRED_FLAGS = new Set<string>([
  "permissionMode",
  "dangerouslySkipPermissions",
  "timeout",
  "approvalPolicy",
  "sandboxMode",
  "skipGitRepoCheck",
  "copresenceFullAccess",
  "modelReasoningEffort",
  "uploadAllowlist",
  "experimentalMultiSession",
]);

export const UPLOAD_ALLOWLIST_MAX_ITEMS = 16;
export const UPLOAD_ALLOWLIST_MAX_ENTRY_LEN = 200;

const UPLOAD_ALLOWLIST_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_UPLOAD_ALLOWLIST_SEGMENTS = new Set<string>([
  ".git", ".anet", ".ssh", ".gnupg", ".aws", ".codex", ".claude", ".grok", "codex-home",
]);

function normalizeTrailingSlash(p: string): string {
  return p.replace(/[\\/]+$/, "") || p;
}

/** Local symmetric validator for one `flags.uploadAllowlist` entry (#6391, aligned with #6388 + hub). */
export function validateUploadAllowlistEntry(raw: unknown, homeDir?: string): string | null {
  if (typeof raw !== "string") return "each entry must be a string";
  if (UPLOAD_ALLOWLIST_CONTROL_RE.test(raw)) return "entries must not contain control characters or newlines";
  if (raw.length > UPLOAD_ALLOWLIST_MAX_ENTRY_LEN) return `each entry must be ≤ ${UPLOAD_ALLOWLIST_MAX_ENTRY_LEN} chars`;
  const trimmed = raw.trim();
  if (!trimmed) return "entries must be non-empty strings";
  if (/^[\\/]+$/.test(trimmed) || /^[A-Za-z]:[\\/]*$/.test(trimmed) || /^\\\\[^\\/]+[\\/]*$/.test(trimmed)) {
    return "must not allowlist filesystem root";
  }
  if (
    trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")
    || trimmed === "$HOME" || trimmed === "${HOME}" || trimmed.toLowerCase() === "%userprofile%"
  ) {
    return "must not allowlist home directory or tilde path";
  }
  const resolvedHome = (homeDir ?? homedir()).trim();
  if (resolvedHome && normalizeTrailingSlash(trimmed) === normalizeTrailingSlash(resolvedHome)) {
    return "must not allowlist home directory";
  }
  const segs = trimmed.replace(/\\/g, "/").split("/").filter(Boolean);
  if (segs.length === 0 || segs.every((s) => s === ".")) return "must not allowlist root or current directory";
  for (const seg of segs) {
    if (seg === "..") return "must not contain '..' traversal segments";
    const low = seg.toLowerCase();
    if (FORBIDDEN_UPLOAD_ALLOWLIST_SEGMENTS.has(low)) return `must not allowlist sensitive directory (${seg})`;
    if (low === ".env" || low.startsWith(".env.") || low.endsWith(".env") || low === ".envrc" || low.startsWith(".envrc.")) {
      return "must not allowlist sensitive env path";
    }
  }
  return null;
}

function validateUploadAllowlistFlag(val: unknown, homeDir?: string): ValidationResult {
  if (val === null) return null;
  if (!Array.isArray(val)) return { field: "flags.uploadAllowlist", reason: "must be an array of directory paths or null" };
  if (val.length > UPLOAD_ALLOWLIST_MAX_ITEMS) return { field: "flags.uploadAllowlist", reason: `too many entries (max ${UPLOAD_ALLOWLIST_MAX_ITEMS})` };
  for (const entry of val) {
    const err = validateUploadAllowlistEntry(entry, homeDir);
    if (err) return { field: "flags.uploadAllowlist", reason: err };
  }
  return null;
}

function normalizeValidUploadAllowlist(sources: unknown[], homeDir?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    for (const entry of parseUploadAllowlistValue(src)) {
      if (out.length >= UPLOAD_ALLOWLIST_MAX_ITEMS) return out;
      if (validateUploadAllowlistEntry(entry, homeDir) !== null || seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

/**
 * Channel keys the dashboard may enable/disable on this node via
 * update_node_config. Restart-tier — the boot flow in cli.ts reads
 * `config.channels` once and forks per-channel workers from it, so a
 * swap here takes effect the next time the parent supervisor respawns
 * this process (see #260 P5). MUST match server/src/config-apply-
 * validate.ts EDITABLE_CHANNELS.
 *
 * Only telegram + feishu are wired here: cli.ts:673 rejects any other
 * channel type with `process.exit(1)` at boot, so accepting anything
 * else in a patch would ship a "smuggle-a-crash" foot-gun. `commhub`
 * is the RPC transport (always present, not a channel worker).
 */
const EDITABLE_CHANNELS = new Set<string>([
  "telegram",
  "feishu",
]);

export type ApplyMode = "hot" | "restart" | "restart_only";

export interface ConfigPatch {
  model?: string;
  /** Missing preserves; null clears; string selects a native model variant. */
  modelVariant?: string | null;
  /** Missing preserves; string selects an OpenCode V2 agent (POST
   *  /api/session/<id>/agent). Verified hot on a real server: 204 plus a
   *  readback that actually reports the new agent. */
  agent?: string | null;
  flags?: Record<string, unknown>;
  /** #260 P5 — dashboard-driven channel enable/disable. Restart-tier
   *  (agent-node boot forks channel workers from config.channels).
   *  Only telegram / feishu / commhub keys are accepted here; anything
   *  else is dropped by the hub before the patch reaches this node. */
  channels?: string[];
}

export interface ConfigUpdate {
  update_id: string;
  patch: ConfigPatch;
  apply_mode: ApplyMode;
  base_revision: number;
}

/** Validation outcome. `null` = pass; otherwise the rejection envelope. */
export type ValidationResult = { field: string; reason: string } | null;

export function validateLocalPatch(
  patch: ConfigPatch,
  opts?: { runtime?: string | null; home?: string },
): ValidationResult {
  if (patch.modelVariant !== undefined) {
    if (opts?.runtime !== "opencode" && opts?.runtime !== "opencode-cli") return { field: "modelVariant", reason: "requires OpenCode V2" };
    if (patch.modelVariant !== null && (typeof patch.modelVariant !== "string" || !/^[^\s\x00-\x1f\x7f]{1,200}$/.test(patch.modelVariant))) return { field: "modelVariant", reason: "invalid variant" };
    if (patch.channels !== undefined || Object.keys(patch.flags ?? {}).length) return { field: "modelVariant", reason: "must not be combined with flags or channels" };
  }
  if (patch.agent !== undefined) {
    if (opts?.runtime !== "opencode" && opts?.runtime !== "opencode-cli") return { field: "agent", reason: "requires OpenCode V2" };
    if (patch.agent !== null && (typeof patch.agent !== "string" || !/^[^\s\x00-\x1f\x7f]{1,200}$/.test(patch.agent))) return { field: "agent", reason: "invalid agent" };
    if (patch.channels !== undefined || Object.keys(patch.flags ?? {}).length) return { field: "agent", reason: "must not be combined with flags or channels" };
  }
  if (patch.model !== undefined) {
    if (typeof patch.model !== "string" || patch.model.length === 0 || patch.model.length > 200) {
      return { field: "model", reason: "must be a non-empty string ≤ 200 chars" };
    }
  }
  if (patch.channels !== undefined) {
    if (!Array.isArray(patch.channels)) {
      return { field: "channels", reason: "must be an array of strings" };
    }
    if (patch.channels.length > 16) {
      return { field: "channels", reason: "too many entries (max 16)" };
    }
    for (const c of patch.channels) {
      if (typeof c !== "string") {
        return { field: "channels", reason: "must contain only strings" };
      }
      if (!EDITABLE_CHANNELS.has(c)) {
        return { field: `channels.${c}`, reason: "not in local editable channels allowlist" };
      }
    }
  }
  const flags = patch.flags || {};
  for (const [key, val] of Object.entries(flags)) {
    if (!ALLOWED_FLAGS.has(key)) {
      return { field: `flags.${key}`, reason: "not in local allowlist" };
    }
    if (key === "modelReasoningEffort" && isGrokAcpRuntime(opts?.runtime)) {
      if (!isModelReasoningEffort(val)) {
        return { field: "flags.modelReasoningEffort", reason: `must be one of ${REASONING_EFFORT_VALUES.join("/")}` };
      }
      continue;
    }
    const codexFail = validateCodexConfigFlag(key, val, opts?.runtime ?? null);
    if (codexFail) return codexFail;
    switch (key) {
      case "permissionMode":
        if (
          typeof val !== "string" ||
          !["default", "auto", "bypassPermissions", "acceptEdits", "plan"].includes(val)
        ) {
          return { field: "flags.permissionMode", reason: "invalid enum" };
        }
        break;
      case "dangerouslySkipPermissions":
        if (typeof val !== "boolean") return { field: `flags.${key}`, reason: "must be boolean" };
        break;
      case "maxTurns":
        if (typeof val !== "number" || !Number.isInteger(val) || val < 0 || val > 10000) {
          return { field: "flags.maxTurns", reason: "must be int in [0, 10000]" };
        }
        break;
      case "budget":
        if (typeof val !== "number" || val < 0 || val > 1_000_000) {
          return { field: "flags.budget", reason: "must be number in [0, 1_000_000]" };
        }
        break;
      case "timeout":
        // #605 —— 同 hub:毫秒,0 或 1000..3_600_000(1..999 是按秒填的形状)。
        if (!isValidTimeoutMs(val)) {
          return { field: "flags.timeout", reason: "timeout is in milliseconds: 0 (no limit) or an integer 1000..3600000" };
        }
        break;
      case "experimentalMultiSession":
        if (patch.model !== undefined || patch.channels !== undefined || Object.keys(flags).length !== 1) {
          return { field: "flags.experimentalMultiSession", reason: "send session controls separately" };
        }
        if (!isParallelSettings(val)) return { field: "flags.experimentalMultiSession", reason: "expected enabled and 2–8 slots" };
        if (val.enabled && !isAntigravityRuntime(opts?.runtime) && !isGrokAcpRuntime(opts?.runtime)
            && opts?.runtime !== "codex-app-server" && opts?.runtime !== "codex-sdk" && opts?.runtime !== "codex") {
          return { field: "flags.experimentalMultiSession", reason: "requires managed Codex App Server, Codex SDK, Antigravity ACP or Grok ACP" };
        }
        break;
      case "uploadAllowlist": {
        const allowlistFail = validateUploadAllowlistFlag(val, opts?.home);
        if (allowlistFail) return allowlistFail;
        break;
      }
    }
  }
  return null;
}

const ANTIGRAVITY_RUNTIME_LABELS = new Set<string>([
  "antigravity-acp",
  "antigravity-sdk",
  "antigravity",
  "antigravity-cli",
  "agy",
]);

export function isAntigravityRuntime(runtime: string | null | undefined): boolean {
  return !!runtime && ANTIGRAVITY_RUNTIME_LABELS.has(runtime);
}

const GROK_ACP_RUNTIME_LABELS = new Set<string>([
  "grok-build-acp",
  "grok-build",
  "grok-acp",
  "grok",
]);

export function isGrokAcpRuntime(runtime: string | null | undefined): boolean {
  return !!runtime && GROK_ACP_RUNTIME_LABELS.has(runtime);
}

/** Classify whether a patch needs restart vs hot apply. Empty patch
 * → "restart_only" (used by restart_node tool). Mirrors hub helper —
 * see config-apply-validate.ts. */
export function computeApplyMode(patch: ConfigPatch, opts?: {
  runtime?: string | null;
  opencodeGeneration?: string | null;
  requestedMode?: ApplyMode;
  hotModelSwitchAvailable?: boolean;
  codexHotConfigCapable?: boolean;
  grokHotConfigCapable?: boolean;
}): ApplyMode {
  const hasModel = patch.model !== undefined;
  const flags = patch.flags || {};
  const flagKeys = Object.keys(flags);
  const hasChannels = patch.channels !== undefined;
  if (patch.modelVariant !== undefined) return "hot";
  // Agent selection is a hot session-level write (verified: POST
  // /api/session/<id>/agent → 204 + readback). Same reasoning as modelVariant:
  // a restart would reopen the previous agent.
  if (patch.agent !== undefined) return "hot";
  if (!hasModel && flagKeys.length === 0 && !hasChannels) return "restart_only";
  // Codex app-server supports per-turn `model` and `effort` overrides in `turn/start`,
  // so model and/or modelReasoningEffort updates can apply hot without restarting the node.
  if (
    opts?.codexHotConfigCapable === true
    && (opts?.runtime === "codex-app-server" || opts?.runtime === "codex-app-server-sdk")
    && !hasChannels
    && flagKeys.every((k) => k === "modelReasoningEffort")
    && (hasModel || flagKeys.length > 0)
  ) {
    return "hot";
  }
  // #6174 — Grok ACP supports hot `session/set_model` and `session/set_config_option`
  // (`reasoning_effort`) on the warm ACP session (degrading cleanly to cold respawn on
  // older builds without restarting agent-node).
  if (
    opts?.grokHotConfigCapable === true
    && isGrokAcpRuntime(opts?.runtime)
    && !hasChannels
    && flagKeys.every((k) => k === "modelReasoningEffort")
    && (hasModel || flagKeys.length > 0)
  ) {
    return "hot";
  }
  // Antigravity (agy) spawns `agy acp` per turn and runs `session/set_model(MODEL)`
  // before each prompt, so a model-only change applies immediately on the next turn
  // without restarting agent-node (preserving the in-process agySessionId).
  if (hasModel && flagKeys.length === 0 && !hasChannels && isAntigravityRuntime(opts?.runtime)) {
    return "hot";
  }
  // OpenCode V2 switches the live TUI session and writes config.model so the
  // dashboard poll can finish. A restart would reopen the old session model.
  //
  // #3146 —— `runtime` here is the RAW config value (`fileConfig.runtime`),
  // and agent-node accepts both spellings ("opencode-cli" and the short
  // alias "opencode", see RUNTIME_MAP). Matching only the long form made a
  // node configured with the alias restart on every model change while its
  // twin hot-swapped — same build, different config string.
  if (hasModel && flagKeys.length === 0 && !hasChannels
    && (opts?.runtime === "opencode-cli" || opts?.runtime === "opencode")
    && opts?.opencodeGeneration === "v2") {
    // #2050: a missing hot capability must not veto a Hub-requested restart.
    // This decision is made before any model API call; an attempted/failed
    // hot switch must never be replayed as a restart here.
    if (opts.hotModelSwitchAvailable === false && opts.requestedMode === "restart") return "restart";
    return "hot";
  }
  if (hasModel) return "restart";
  if (hasChannels) return "restart";
  for (const key of flagKeys) {
    if (RESTART_REQUIRED_FLAGS.has(key)) return "restart";
  }
  return "hot";
}

/** Atomic JSON write — temp + rename. Mirrors writeAccessJsonAtomic
 * in agent-network/bin/cli.ts (PR #261 P0-1 catch). Crash-safe; on
 * Ctrl-C / disk-full / concurrent write the target file is never
 * left half-written.
 *
 * Cleans up the tmp file on either write or rename failure so a
 * disk-full event doesn't leak `.tmp.<pid>.<ts>` litter every retry
 * (caught by cross-agent review on PR B).
 */
export function atomicWriteJson(path: string, data: unknown): void {
  atomicWritePrivateText(path, JSON.stringify(data, null, 2) + "\n");
}

export function atomicWritePrivateText(path: string, body: string): void {
  const parent = dirname(path);
  repairPrivateDirectory(parent, isManagedAnetDirectory(parent));
  const tmp = join(parent, `.${basename(path)}.${randomBytes(12).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0),
      0o600,
    );
    writeFileSync(fd, body, "utf8");
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameOverExistingSync(tmp, path);
  } catch (e) {
    if (fd !== undefined) try { closeSync(fd); } catch {}
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Only Agent Network-owned state below a literal `.anet` path component has
 * a product contract that its directory is private. `--config` is a public
 * flag and may point at `$HOME/agent.json`, a project checkout, or another
 * operator-owned directory; changing that parent to 0700 would be a
 * destructive, surprising side effect. Files are still repaired/written as
 * 0600 everywhere, but directory tightening is scoped to managed state.
 */
function isManagedAnetDirectory(path: string): boolean {
  return resolve(path).split(sep).includes(".anet");
}

function repairPrivateDirectory(path: string, tightenMode: boolean): void {
  const before = lstatSync(path);
  if (before.isSymbolicLink() || !before.isDirectory()) {
    throw new Error(`private config refuses non-directory or linked parent: ${path}`);
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(fd);
    const uid = process.getuid?.();
    if (!opened.isDirectory()
      || (uid !== undefined && opened.uid !== uid)
      || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error(`private config parent is not owner-controlled: ${path}`);
    }
    if (tightenMode && posixFileModesSupported()) fchmodSync(fd, 0o700);
  } finally { closeSync(fd); }
}

/**
 * POSIX 文件模式位（0600/0700）在这个平台上有没有意义。
 *
 * 🔴 Windows 的 NTFS 走 ACL，没有 mode 位；`fchmod` 直接 EPERM，
 *    实测报错是 `Refusing unsafe global config: EPERM: operation not permitted, fchmod`。
 *    ⇒ 在那里跳过的只有【收紧模式位】这一个动作；
 *      symlink / nlink / 正规文件 / dev+ino 一致 / uid 这些校验**一条都不放过**。
 *      把它们一起跳掉会把这个函数变成恒真的空壳。
 */
function posixFileModesSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

/** Tighten legacy umask-derived config state before reading any token. */
export function repairPrivateConfigPermissions(path: string): void {
  if (!existsSync(path) && !existsSync(`${path}.prev`)) return;
  const parent = dirname(path);
  repairPrivateDirectory(parent, isManagedAnetDirectory(parent));
  for (const candidate of [path, `${path}.prev`]) {
    if (!existsSync(candidate)) continue;
    const before = lstatSync(candidate);
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) {
      throw new Error(`private config refuses linked or non-regular file: ${candidate}`);
    }
    const fd = openSync(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const opened = fstatSync(fd);
      const uid = process.getuid?.();
      if (!opened.isFile() || opened.nlink !== 1
        || (uid !== undefined && opened.uid !== uid)
        || opened.dev !== before.dev || opened.ino !== before.ino) {
        throw new Error(`private config is not owner-controlled: ${candidate}`);
      }
      if (posixFileModesSupported()) fchmodSync(fd, 0o600);
    } finally { closeSync(fd); }
  }
}

/** Copy the current config to a .prev sidecar so a restart can roll
 * back if the new config wedges the node. Tolerates a missing
 * config (first-write case) — caller handles. */
export function backupConfigPrev(path: string): { backedUp: boolean } {
  if (!existsSync(path)) return { backedUp: false };
  atomicWritePrivateText(`${path}.prev`, readFileSync(path, "utf8"));
  return { backedUp: true };
}

/** Boot self-heal — read config.json, on parse / validate fail try
 * the .prev sidecar. Returns the loaded config + a flag describing
 * which path produced it. Throws only if BOTH primary and .prev are
 * unusable (truly bricked — surfaced for caller to log + exit). */
export interface SelfHealOutcome {
  config: any;
  source: "primary" | "prev";
  primaryError?: string;
}
export function loadConfigWithSelfHeal(path: string): SelfHealOutcome {
  let primaryError: string | undefined;
  try {
    const txt = readFileSync(path, "utf-8");
    const parsed = JSON.parse(txt);
    return { config: parsed, source: "primary" };
  } catch (e: any) {
    primaryError = String(e?.message || e);
  }
  // Primary failed — try .prev.
  const prevPath = `${path}.prev`;
  if (!existsSync(prevPath)) {
    throw new Error(`config.json parse failed (${primaryError}) and no .prev backup exists`);
  }
  try {
    const prevTxt = readFileSync(prevPath, "utf-8");
    const prevParsed = JSON.parse(prevTxt);
    // Recovery: copy .prev back to primary so the next boot uses it.
    atomicWritePrivateText(path, prevTxt);
    return { config: prevParsed, source: "prev", primaryError };
  } catch (e: any) {
    throw new Error(
      `config.json parse failed (${primaryError}); .prev parse also failed (${String(e?.message || e)})`,
    );
  }
}

/** Parse a channel spec into its bare type key. Mirrors
 * `parseChannelSpec` in cli.ts but only extracts the type — the caller
 * doesn't need the path. Malformed specs (empty, starts with `:`, ends
 * with `:`) return null so mergePatch can drop them defensively rather
 * than propagate the corruption. */
function channelSpecType(spec: unknown): string | null {
  if (typeof spec !== "string") return null;
  const sep = spec.indexOf(":");
  if (sep < 0) return spec || null;
  if (sep === 0 || sep === spec.length - 1) return null;
  return spec.slice(0, sep);
}

/** The SDK and ACP persist primary session IDs between heartbeats. A slot
 * change must not write the boot-time copy over the latest ID. */
export function mergeParallelRestart(path: string, patch: ConfigPatch, liveResize = false) {
  let current: unknown;
  try {
    current = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("parallel_config_unreadable");
  }
  if (!current || typeof current !== "object" || Array.isArray(current)) {
    throw new Error("parallel_config_unreadable");
  }
  if (liveResize) {
    const saved = (current as { flags?: Record<string, unknown> }).flags?.experimentalMultiSession;
    if (saved !== true && (!saved || typeof saved !== "object" || (saved as { enabled?: unknown }).enabled !== true)) {
      throw new Error("parallel_mode_changed");
    }
  }
  return mergePatch(current, patch);
}

/** Merge a patch into the existing file config. Returns the new
 * config object — caller writes it. Defensive: clones the input so
 * the live mutable flag obj isn't accidentally shared with the
 * file representation. */
export function mergePatch(existing: any, patch: ConfigPatch): any {
  const next = JSON.parse(JSON.stringify(existing || {}));
  if (patch.model !== undefined) next.model = patch.model;
  if (patch.flags) {
    next.flags = { ...(next.flags || {}), ...patch.flags };
    if (isParallelSettings(patch.flags.experimentalMultiSession)) {
      // Keep local-only isolation and review policy intact across a disable / re-enable.
      const prev = existing?.flags?.experimentalMultiSession;
      if (prev && typeof prev === "object" && !Array.isArray(prev)) {
        next.flags.experimentalMultiSession = { ...prev, ...patch.flags.experimentalMultiSession };
      }
    }
    if (patch.flags.copresenceFullAccess === true) next.codexCopresenceFullAccess = true;
    else if (patch.flags.copresenceFullAccess === false) delete next.codexCopresenceFullAccess;
    if (Object.prototype.hasOwnProperty.call(patch.flags, "uploadAllowlist")) {
      delete next.uploadAllowlist;
      delete next.upload_allowlist;
      delete next.uploadRoots;
      delete next.upload_roots;
      delete next.flags.upload_allowlist;
      delete next.flags.uploadRoots;
      delete next.flags.upload_roots;
      const raw = patch.flags.uploadAllowlist;
      const clean = raw === null ? [] : normalizeValidUploadAllowlist([raw]);
      if (clean.length > 0) next.flags.uploadAllowlist = clean;
      else delete next.flags.uploadAllowlist;
    }
  }
  if (patch.channels !== undefined) {
    // Channels replace-with-preserve-paths:
    //   - `patch.channels: []` disables everything (empty array
    //     survives; boot forks no workers).
    //   - Otherwise, for each type in the patch, if the existing
    //     config had a path-qualified spec of the same type
    //     ("telegram:/abs/path" or "feishu:/opt/foo"), keep the FULL
    //     spec so the .env / access.json under that dir stays
    //     wired up. A bare-key patch that arrived because the
    //     dashboard doesn't know about the path would otherwise
    //     drop that path and force the boot flow to
    //     `defaultChannelDir()` — which won't have the operator-
    //     provisioned secrets. Codex catch on PR #411.
    const existingByType = new Map<string, string>();
    const existingChannels = Array.isArray(next.channels) ? next.channels : [];
    for (const spec of existingChannels) {
      const t = channelSpecType(spec);
      if (t && !existingByType.has(t)) existingByType.set(t, String(spec));
    }
    next.channels = patch.channels.map((t) => existingByType.get(t) ?? t);
  }
  return next;
}

/** Build the masked config snapshot the node reports via
 * report_status's `config_snapshot` field. Strips secrets — env
 * `_envRef` placeholders stay opaque; nothing from `env` block at all
 * is included. Only model + the 6 dashboard-editable flags + role
 * (daemon discovery, see issue #338 / RFC-026 P2). */
export interface DaemonCapabilities {
  provider_reachability?: "provider_reachability_v1";
  codex_fork_recovery?: import("./codex-fork-capability.js").CodexForkCapability;
  /** RFC-026 §9.3 — list of runtimes this daemon advertises support
   * for (declaration only; D2 spawn fail-fast catches "declared but
   * binary missing" at create-time). */
  runtimes_supported?: string[];
  /** RFC-026 §9.3 — env-var keys this daemon accepts in env_blob
   * (fail-closed default per §9.7). */
  allowed_secret_keys?: string[];
  /** RFC-026 §9 — hub backpressure cap (tools.ts daemon_max_children).
   * Daemon-side enforcement also uses this. Default 20 if unset. */
  max_concurrent_children?: number;
  /** #1353 —— 这个 daemon **现在**能不能创建节点。
   *
   * 🔴 它和 `runtimes_supported` 不是一回事:后者是**声明**(我支持哪些 runtime),
   *    这个是**当下的实际能力**。一个 daemon 可以声明支持三种 runtime,
   *    同时因为 ANET_BIN pin 解析不出来而一种也创建不了。
   *
   * 为什么需要它:pin 只存在于 `/etc/anet-daemon/path.conf` 或(显式开启的)环境变量里,
   * **重启不带环境就会丢**。丢了之后 daemon 照常注册、在线、收 doorbell,
   * hub 返回 `ok:true` + request_id,而节点永远不出现 ——
   * 失败只写在 daemon 自己的日志里。**「在线」和「能干活」是两件事。** */
  can_create_nodes?: boolean;
  /** #1353 —— `can_create_nodes === false` 时的原因**代码**。
   *
   * 🔴 只报代码,**永远不报原始报错文本**。`unsafePathHelp()` 的消息里带
   *    完整的机器路径,而这个字段会一路走到 hub 和 Dashboard ——
   *    一条「哪台机器的哪个路径缺什么」本身就是一张地图。 */
  /** #1353 + #1545 —— `can_create_nodes` 是**多久以前**测出来的(毫秒)。
   *
   * 🔴 版本号带包名 + 完整版本号:仓里三个包各自独立编号,裸的 `preview.NN`
   *    同时是三个不同的时间点。此处曾写成「preview.67」—— 那是 **agent-network**
   *    的号,agent-node 根本没有 .67(写下时实测 npm 404;
   *    **别在这里记「当前最高版本」—— 它每次发版都会变成假话**)。
   *    实测边界:.54 的产物里无此字段,.55 起有。
   *
   * 🔴 缺席 ≠ 0。**agent-node ≤ 2.5.0-preview.54** 的 daemon 在**开机时算一次**就永久缓存,
   *    它们不发这一格;把缺席渲染成 0 等于替它们宣称"这是刚测的",
   *    正好朝「没问题」方向说谎。读的人必须能把
   *    「刚测的」「很久以前测的」「不知道」分成三件事说。
   *
   * 为什么是时长不是时间戳:见 buildConfigSnapshot 里的赋值处注释(时钟偏移)。 */
  create_capability_observed_ms_ago?: number;
  create_nodes_blocked_reason?: CreateNodesBlockedReason;
  /** app「新建节点」确认页的默认工作目录根(绝对路径);默认路径 = `<root>/<name>`。
   *  **出现即表示本 daemon 认 create_node 的 `node_spec.workdir`** —— 老 daemon 不报,
   *  app 据此藏起那一行、hub 据此拒掉带 workdir 的请求(否则老 daemon 会静默忽略它)。
   *  见 child-workdir.ts。 */
  default_workdir_root?: string;
  /** #622 —— 每个声明的 runtime **实测**能不能建出节点(CLI / 登录存在性 / 网络 / codex 共享登录数)。
   *  后台每 10 分钟自检一次,心跳只读缓存。首轮自检完成前不出现。
   *  🔴 不改变 `can_create_nodes` 的语义(旧 app 依赖它);这是**新增**的一格。 */
  runtime_readiness?: Record<string, RuntimeReadiness>;
  /** #6197 —— host_supervisor 支持受控白名单一键隔离安装运行时 CLI（Phase 1: ["codex"]）。 */
  runtime_install_capable?: boolean;
  /** #6197 —— 允许通过门铃触发隔离安装的运行时白名单。 */
  installable_runtimes?: string[];
  /** #6238 —— 仅在原生 Windows host_supervisor 上报宿主机平台与结构化运行时边界（不含路径/凭据）。 */
  host_platform?: NodeJS.Platform;
  /** #6238 —— 原生 Windows 下各运行时的向导可用性、真实命令行入口与不支持原因（供 Hub/App 展示）。 */
  windows_runtime_boundaries?: Record<string, WindowsRuntimeBoundary>;
  adopt_capable?: boolean;
  /** Board #654 — hand-started nodes this daemon could adopt. Published only
   * while discovery is running. Not a binding, and not co-presence / three-stage. */
  adoption_candidates?: Array<{
    node_id: string;
    alias: string;
    workdir: string;
    runtime: string | null;
    launch_hint: "bare" | "tmux" | "stopped" | "unverified";
  }>;
}

/** #622 —— 把后台自检的最新结果挂到快照的 daemon_capabilities 上。
 *  `readiness` 为 undefined(非 daemon / 首轮未完成)时快照逐字不变。 */
export function attachRuntimeReadiness<T extends { daemon_capabilities?: DaemonCapabilities }>(
  snapshot: T,
  readiness: Record<string, RuntimeReadiness> | undefined,
): T {
  if (!readiness || Object.keys(readiness).length === 0) return snapshot;
  return { ...snapshot, daemon_capabilities: { ...(snapshot.daemon_capabilities ?? {}), runtime_readiness: readiness } };
}

export function attachCodexForkCapability<T extends { daemon_capabilities?: DaemonCapabilities }>(
  snapshot: T, capability: DaemonCapabilities["codex_fork_recovery"],
): T {
  if (!capability) return snapshot;
  return { ...snapshot, daemon_capabilities: { ...(snapshot.daemon_capabilities ?? {}), codex_fork_recovery: capability } };
}

/** #6197 / #6238 —— 仅 host_supervisor 上报白名单隔离安装能力；非 daemon 节点完全不出现这两个字段。
 *  原生 Windows 上过滤掉 daemon 拒绝创建的运行时（如 codex），避免向导误展示一键安装后仍创建失败。 */
export function attachRuntimeInstallCapability<T extends { daemon_capabilities?: DaemonCapabilities }>(
  snapshot: T,
  installableRuntimes: readonly string[] | undefined,
  opts?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv },
): T {
  if (!installableRuntimes || installableRuntimes.length === 0) return snapshot;
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const supported = installableRuntimes.filter((rt) => windowsRuntimeInstallSupported(rt, platform, env));
  if (supported.length === 0) return snapshot;
  return {
    ...snapshot,
    daemon_capabilities: {
      ...(snapshot.daemon_capabilities ?? {}),
      runtime_install_capable: true,
      installable_runtimes: [...supported],
    },
  };
}

/** #6238 —— 仅原生 Windows host_supervisor 附加结构化运行时边界与入口指引；非 win32 或普通节点快照逐字不变。 */
export function attachWindowsRuntimeBoundaries<T extends { daemon_capabilities?: DaemonCapabilities }>(
  snapshot: T,
  opts?: {
    role?: unknown;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    hasSharedOpenCodeRegistry?: boolean;
  },
): T {
  const platform = opts?.platform ?? process.platform;
  if (opts?.role !== "host_supervisor" || platform !== "win32") return snapshot;
  return {
    ...snapshot,
    daemon_capabilities: {
      ...(snapshot.daemon_capabilities ?? {}),
      host_platform: "win32",
      windows_runtime_boundaries: windowsRuntimeBoundariesSummary(opts?.env ?? process.env, {
        hasSharedOpenCodeRegistry: opts?.hasSharedOpenCodeRegistry,
      }),
    },
  };
}

/** #1353 —— `can_create_nodes === false` 时的原因代码。
 *
 * 🔴 #1545:这个联合**只在这里定义一处**。此前 `agent-node/src/cli.ts` 里另有一份
 *    同样的 `CreateBlockedReason`,两份会各自漂移 —— 而漂移的表现是「daemon 报了个
 *    hub enum 里没有的值」,那会被 zod 静默丢掉(daemon_capabilities 非 strict),
 *    现场看起来像"daemon 明明发了、hub 上没有"。 */
export type CreateNodesBlockedReason =
  | "anet_bin_identity"     // 这个文件不是 anet 的 bin ⇒ 重装或 unset ANET_BIN_ABS
  | "anet_bin_source"       // pin 从哪来 ⇒ 写 /etc/anet-daemon/path.conf（要 sudo）
  | "anet_bin_shape"        // 路径形态 ⇒ 换成 realpath
  | "anet_bin_permission"   // 权限 ⇒ 一行 chmod go-w
  | "anet_bin_unknown";     // 拿不到类别时的兜底（见下）

export interface MaskedSnapshot {
  model?: string | null;
  flags: Record<string, unknown>;
  config_revision?: number;
  config_update_capable: boolean;
  /** #3146 follow-up —— 同一个布尔，换个说得清的名字。
   *
   *  `config_update_capable` 这个名字会让人以为它管“能不能改配置”，
   *  实际它只回答一件事：**exit 75 之后有没有东西把它拉起来**
   *  （`anet node start` 的 sentinel-aware supervisor 才会设 1）。
   *
   *  「不能热更新」蕴含「这次需要重启」，但**不蕴含「重启是安全的」** ——
   *  两个能力被一个名字合并过，导致有人在它上面写了错误的拦截规则。
   *  这里同时上报更具名的键；Hub 优先读 `restart_supervised`，
   *  旧字段保留以兼容存量客户端。两者永远同值。 */
  restart_supervised?: boolean;
  /**
   * 2026-10-31 —— systemd 托管状态（三态）。由 cli.ts 用 systemd-supervision-snapshot 填入。
   * 🔴 与 `restart_supervised` 的区别：后者是**声明**（env 说“我在被托管”），
   *    这个是**读数**（systemd 自己说这个 unit 的 Restart=/Type=/LoadState= 是什么）。
   *    两者不一致时，以读数优先，并把分歧暴露出来。
   */
  systemd_supervision?: "supervised" | "not_supervised" | "unknown";
  /** 判定为否/为是时，是哪个旋钮决定的（load_state:… / type:… / restart_no / restart_unset / ok） */
  systemd_supervision_knob?: string | null;
  /** **只在 unknown 时**出现，且一律 `missing:` 前缀 —— 它只回答「为什么判不出来」 */
  systemd_supervision_reason?: string | null;
  respawns_on_exit75?: boolean | null;
  /**
   * 2026-10-31 —— 实例身份（内核口径），让「它有没有重启过」不再只靠自报时间戳。
   *
   * 三个字段都是 **boot_ 快照语义**：启动时读一次，进程内永不变。
   *   boot_id                 /proc/sys/kernel/random/boot_id —— **机器**启动的标识
   *   pid                     进程 id
   *   proc_starttime_ticks    /proc/self/stat 第 22 字段 —— **进程**启动的刻度
   *
   * 🔴 为什么要它：`startedAt` 是自报的，而自报值可以被同一进程复用/伪造；
   *    (boot_id, pid, starttime) 是内核给的，重启后三者至少变一个。
   *    判据：两次读数三者全同 ⇔ 同一个进程代次；任一变化 ⇔ 换过一次。
   *    ⚠️ pid 会复用 ⇒ 单看 pid 不够，必须与 starttime 一起看。
   */
  boot_id?: string | null;
  pid?: number;
  proc_starttime_ticks?: number | null;
  /** #698 protocol capability. The Hub stores this bit only when the
   * reporting ntok is immutably bound to this exact node_id. */
  peer_reply_inbox_capable: true;
  /** Runtime-observed, fail-closed SideThread capability. No secrets or paths. */
  side_thread_capability?: {
    supported: boolean; runtime: string; runtimeVersion: string; topology: string;
    evidenceRevision: string; mode?: "native-exact-fork";
    exactBoundary?: { through: boolean; before: boolean };
    reason?: "runtime" | "version" | "topology" | "experimental-api" | "exact-boundary";
  };
  /** Node role surfaced to hub /api/nodes for daemon discovery (#337).
   * "host_supervisor" = anet daemon (receives create_node dispatches);
   * undefined / other values = regular agent-node. Read from config.json's
   * `role` field, narrow-typed (only string passes). */
  role?: string | null;
  /** Daemon-self-declare bundle. Nested under `daemon_capabilities`
   * because the hub's `create_node` tool already reads
   * `snapshot.daemon_capabilities.allowed_runtimes / .max_concurrent_children`
   * (tools.ts:2010/2075). PR1+PR2 mistakenly put the fields at the
   * top level → hub never saw them → max_concurrent_children stayed
   * the hardcoded 20 default + allowlist enforcement was bypassed.
   * 通信龙 nit ① decision: nest, don't delete. */
  daemon_capabilities?: DaemonCapabilities;
  /** #260 P5 — bare-type channel set currently in this process's
   *  forked worker map. Always emitted (even as `[]`) so the hub's
   *  content-match finalize (finalizePendingMatchingUpdates) can prove
   *  a channels-only restart landed and — separately — so
   *  /api/nodes reflects a disable-all instead of the stale COALESCE'd
   *  value. Path-qualified specs in config.channels are collapsed to
   *  the bare type key; anything unparseable is silently dropped.
   *
   *  Deployment: a channels update is restart-tier — the process
   *  drain + exit(75)'s and RELIES ON a supervisor to respawn it.
   *  Bare-spawn `agent-node ...` (no `anet node start` / systemd
   *  Restart / docker restart-policy) can't restart itself, so the
   *  node just disappears until an operator brings it back. RFC-024
   *  §6.7.1. Hub gates this via config_update_capable — bare-spawn
   *  should set ANET_CONFIG_UPDATE_CAPABLE=0 (default) so restart-
   *  tier POSTs are refused instead of quietly killing the node. */
  channels: string[];
}

/**
 * 2026-10-31 —— 实例身份：内核口径的三个 boot 快照值。
 *
 * 在模块加载时**读一次**（进程内不可能变），读不到就是 null/缺省 ——
 * 明确“我不知道”比回退成一个看起来像值的数要好。
 *
 * `/proc/self/stat` 第 22 字段是 starttime（单位：开机后的 clock ticks）。
 * 解析时注意 comm 字段可能含空格与括号，所以从**最后一个** ')' 之后切。
 */
function readProcStarttimeTicks(): number | null {
  try {
    const stat = readFileSync("/proc/self/stat", "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const rest = stat.slice(close + 1).trim().split(/\s+/);
    // 第 22 字段相对于整行；')' 之后从第 3 字段（state）开始 ⇒ rest[19] 是 starttime。
    const ticks = Number(rest[19]);
    return Number.isFinite(ticks) ? ticks : null;
  } catch {
    return null;
  }
}

function readBootId(): string | null {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return /^[0-9a-f-]{16,64}$/i.test(id) ? id : null;
  } catch {
    return null;
  }
}

const BOOT_BOOT_ID = readBootId();
const BOOT_PROC_STARTTIME = readProcStarttimeTicks();

/**
 * #5125 续 —— 节点上报自己的工作目录，Hub 的 `/api/nodes` 才能给出 `workdir_state=reported`。
 *
 * 为什么不塞进 `flags`：`flags` 参与 config content-match（Hub 按字段比对判定「配置是否已应用」），
 * 加键会让旧 Hub 的比对结果漂移。所以走快照顶层的新键，Hub 侧 `readReportedWorkdir` 已把它列为
 * 第三个候选（flags.workdir → flags.cwd → workdir），旧 Hub 不认识这个键也不会拒整份上报。
 *
 * 只报**绝对路径**：相对路径在 Hub 侧无意义（每个读者的 cwd 都不同）。形状不对 ⇒ 不报。
 */
export function workdirSnapshotField(cwd: string | undefined | null): { workdir?: string } {
  if (typeof cwd !== "string") return {};
  const v = cwd.trim();
  if (!v || v.length > 4096 || /[\0\r\n]/.test(v)) return {};
  const isAbsolute = v.startsWith("/") || /^[A-Za-z]:[\\/]/.test(v) || v.startsWith("\\\\");
  return isAbsolute ? { workdir: v } : {};
}

export function buildConfigSnapshot(
  fileConfig: any,
  configUpdateCapable: boolean,
  revision: number,
  /** #1353 —— daemon 当下能不能创建节点。**由调用方算好传进来**,不在这里算。
   *
   * 🔴 为什么是依赖注入而不是直接 import:算这个要用
   *    `create-node-daemon.ts` 的 `loadAndVerifyAnetBin()`,而**那个文件已经
   *    import 了本文件**(`atomicWriteJson` 等)。反向 import 会成环。
   *
   * `undefined` = 调用方没算(非 daemon 节点,或旧调用点)⇒ 不上报这两格,
   * 与改动前的行为逐字相同。 */
  createCapability?: {
    ok: boolean;
    /** 兼容:.40 及更早的调用点传 "anet_bin_pin_unresolved"(hub enum 仍收它)。 */
    reason?: CreateNodesBlockedReason | "anet_bin_pin_unresolved";
    /** #1545 —— 这次判断是什么时候做出来的(调用方的 `Date.now()`)。
     *  给了就换算成 `create_capability_observed_ms_ago` 一起上报;
     *  没给就**不上报那一格**(读的人据此说「年龄未知」)。 */
    probedAtMs?: number;
    /** 见 DaemonCapabilities.default_workdir_root。null/缺席 = 不报。 */
    defaultWorkdirRoot?: string | null;
  },
  /** #1545 测试注入点:默认取 `Date.now()`。**只为可测,不改语义。** */
  nowMs: number = Date.now(),
): MaskedSnapshot {
  const out: MaskedSnapshot = {
    model: typeof fileConfig?.model === "string" ? fileConfig.model : null,
    flags: {},
    config_revision: revision,
    config_update_capable: configUpdateCapable,
    restart_supervised: configUpdateCapable,
    // 内核口径的实例身份（boot 快照）：与自报的 startedAt 交叉校验用。
    boot_id: BOOT_BOOT_ID,
    pid: process.pid,
    proc_starttime_ticks: BOOT_PROC_STARTTIME,
    peer_reply_inbox_capable: true,
    role: typeof fileConfig?.role === "string" ? fileConfig.role : null,
    // Always emit — see MaskedSnapshot.channels comment. Sort +
    // dedup so the hub's Set-equality content-match doesn't care
    // about the order the operator listed them in.
    channels: (() => {
      const raw = fileConfig?.channels;
      if (!Array.isArray(raw)) return [];
      const seen = new Set<string>();
      const out2: string[] = [];
      for (const spec of raw) {
        const t = channelSpecType(spec);
        if (!t || seen.has(t)) continue;
        seen.add(t);
        out2.push(t);
      }
      return out2.sort();
    })(),
  };
  // Self-declare nested under daemon_capabilities — only emit fields
  // when valid (typeof + Array.isArray narrow per
  // per team rule: any typed scalar extracted from untrusted JSON must be typeof-narrowed at the boundary; don't trust user JSON).
  const caps: DaemonCapabilities = {};
  if (fileConfig?.role === "host_supervisor") caps.provider_reachability = "provider_reachability_v1";
  // Default deny. Local configuration is required; no roots means no adoption.
  if (fileConfig?.role === "host_supervisor" && process.platform === "linux" &&
      process.env.ANET_NODE_MARKER === undefined && Array.isArray(fileConfig.adopt_roots) &&
      fileConfig.adopt_roots.length > 0 && fileConfig.adopt_roots.every((p: unknown) => typeof p === "string" && p.startsWith("/"))) {
    caps.adopt_capable = true;
  }
  const rt = fileConfig?.runtimes_supported;
  if (Array.isArray(rt) && rt.every((s: unknown) => typeof s === "string")) {
    caps.runtimes_supported = rt;
  }
  const ask = fileConfig?.allowed_secret_keys;
  if (Array.isArray(ask) && ask.every((s: unknown) => typeof s === "string")) {
    caps.allowed_secret_keys = ask;
  }
  const mc = fileConfig?.max_concurrent_children;
  if (typeof mc === "number" && Number.isFinite(mc) && mc > 0) {
    caps.max_concurrent_children = mc;
  }
  // #1353 —— 只在调用方真的算过的时候才上报。没算过就完全不出现这两个字段,
  // 这样旧 hub 和旧调用点的行为逐字不变。
  if (createCapability) {
    caps.can_create_nodes = createCapability.ok;
    // #1545 —— 「能不能」旁边必须带上「**这是什么时候测的**」。
    //
    // 🔴 上报时长而不是绝对时间戳:这个值来自本机的钟,而 hub 拿它去和自己的钟
    //    比较。时钟偏移下,绝对时间戳算出的年龄既可能"永远新鲜"也可能"来自 1970",
    //    **错的方向不可预测**。时长对偏移免疫 —— hub 用自己的钟在收到时换算成绝对时间。
    //
    // 🔴 `Math.max(0, …)`:系统时钟可能被 NTP 往回拨,那会算出负数年龄。
    //    夹到 0 是**朝"更旧"方向保守**的那一侧吗?不是 —— 0 表示"刚测的",
    //    是朝"更新鲜"错。之所以仍然这么写,是因为负数会被 hub 的消毒直接丢掉
    //    (读取侧对 `rawAge >= 0` 有断言),那等于**整格消失**、读的人退回"年龄未知";
    //    而时钟回拨的量级(NTP 单次校正通常 < 1s)远小于这一格要分辨的尺度
    //    (分钟 vs 周)。两害相权,保住这一格。
    if (typeof createCapability.probedAtMs === "number"
        && Number.isFinite(createCapability.probedAtMs)) {
      caps.create_capability_observed_ms_ago =
        Math.max(0, nowMs - createCapability.probedAtMs);
    }
    if (!createCapability.ok && createCapability.reason) {
      caps.create_nodes_blocked_reason = createCapability.reason;
    }
    if (typeof createCapability.defaultWorkdirRoot === "string" && createCapability.defaultWorkdirRoot.length > 0) {
      caps.default_workdir_root = createCapability.defaultWorkdirRoot;
    }
  }
  if (Object.keys(caps).length > 0) {
    out.daemon_capabilities = caps;
  }
  const f = (fileConfig?.flags || {}) as Record<string, unknown>;
  for (const k of ALLOWED_FLAGS) {
    if (k === "experimentalMultiSession") {
      const value = f[k] as Record<string, unknown> | undefined;
      const masked = { enabled: value?.enabled, maxWriteWorkers: value?.maxWriteWorkers };
      if (isParallelSettings(masked)) out.flags[k] = masked;
      continue;
    }
    if (k === "uploadAllowlist") continue;
    if (k in f) out.flags[k] = f[k];
  }
  const echoedUploadAllowlist = normalizeValidUploadAllowlist([
    f.uploadAllowlist,
    f.upload_allowlist,
    f.uploadRoots,
    f.upload_roots,
    fileConfig?.uploadAllowlist,
    fileConfig?.upload_allowlist,
    fileConfig?.uploadRoots,
    fileConfig?.upload_roots,
  ]);
  if (echoedUploadAllowlist.length > 0) {
    out.flags.uploadAllowlist = echoedUploadAllowlist;
  }
  // Read-only echo for OpenCode manage/readback. These are not editable:
  // they stay out of ALLOWED_FLAGS, so update_node_config still rejects them.
  if (fileConfig?.runtime === "opencode-cli") {
    const generation = fileConfig.opencodeGeneration;
    if (generation === "v1" || generation === "v2") out.flags.opencodeGeneration = generation;
    const mode = fileConfig.opencodeMode;
    if (mode === "headless" || mode === "copresence") out.flags.opencodeMode = mode;
    if (typeof f.opencodeUnsafeTools === "boolean") out.flags.opencodeUnsafeTools = f.opencodeUnsafeTools;
  }
  return out;
}
