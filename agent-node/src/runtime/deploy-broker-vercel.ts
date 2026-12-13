// #6188 PR 1 — Least-privilege single-purpose Vercel deploy command kernel.
//
// Security boundaries:
//   1. Strict fixed input schema (`additionalProperties: false`): NEVER accepts
//      raw CLI args/flags, `--token`, `--debug`, `--env`, `--build-env`, or
//      local `vercel build` (which executes untrusted package.json scripts).
//   2. `project_dir` is canonicalized via `realpathSync` and strictly contained
//      within the node's workspace root (blocks `..`, sibling-prefix traps,
//      and symlink escape).
//   3. `vercel` executable MUST be resolved outside the workspace/forbidden
//      roots, must be a regular executable file owned by root or current uid,
//      and on POSIX must not be group/world-writable or sit inside a
//      world-writable directory.
//   4. Child `env` is constructed from scratch from a strict baseline allowlist
//      plus ONLY Hub-leased broker keys (`VERCEL_TOKEN`, optional
//      `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`). NEVER mutates `process.env` or
//      the shared OpenCode V2 server environment, and NEVER places tokens in
//      CLI argv (`/proc/<pid>/cmdline`).
//   5. All stdout/stderr bytes pass through `buildSanitizedDeploySummary` with
//      every leased secret value (multi-encoding exact match + pattern scrub).

import { spawn } from "node:child_process";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { modeIsJudgeable } from "../shared/posix-modes";
import { isWithinWorkspacePath } from "./opencode-copresence/workspace-path";
import {
  buildSanitizedDeploySummary,
  DEFAULT_MAX_DEPLOY_OUTPUT_TAIL_BYTES,
  type SanitizedDeploySummary,
} from "./deploy-broker-scrub";

export const DEPLOY_VERCEL_PURPOSE = "deploy_vercel" as const;
export const DEPLOY_VERCEL_USAGE_SCOPE = "broker_deploy_vercel" as const;

export const DEPLOY_VERCEL_REQUIRED_SECRET_KEYS = ["VERCEL_TOKEN"] as const;
export const DEPLOY_VERCEL_ALLOWED_SECRET_KEYS = [
  "VERCEL_TOKEN",
  "VERCEL_ORG_ID",
  "VERCEL_PROJECT_ID",
] as const;

export type DeployVercelAllowedSecretKey = (typeof DEPLOY_VERCEL_ALLOWED_SECRET_KEYS)[number];

const ALLOWED_SECRET_KEY_SET: ReadonlySet<string> = new Set(DEPLOY_VERCEL_ALLOWED_SECRET_KEYS);
const ALLOWED_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "call_nonce",
  "target",
  "prebuilt",
  "project_dir",
  "archive",
]);

const CALL_NONCE_RE = /^[A-Za-z0-9._-]{16,128}$/;
const MAX_PROJECT_DIR_LEN = 512;
const DEFAULT_DEPLOY_TIMEOUT_MS = 5 * 60_000;
const MAX_RAW_CAPTURE_BYTES = 512 * 1024;

const BASELINE_SAFE_ENV_KEYS = [
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "PATHEXT",
] as const;

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

const FORBIDDEN_ENV_PREFIXES = ["ANET_", "COMMHUB_", "OPENCODE_", "DYLD_", "LD_"] as const;
const FORBIDDEN_EXACT_ENV_KEYS: ReadonlySet<string> = new Set([
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_PATH",
  "BASH_ENV",
  "ENV",
  "CDPATH",
  "VERCEL_TOKEN",
  "VERCEL_ORG_ID",
  "VERCEL_PROJECT_ID",
]);

export type DeployBrokerErrorCode =
  | "invalid_deploy_args"
  | "invalid_project_dir"
  | "untrusted_vercel_binary"
  | "vercel_binary_not_found"
  | "invalid_leased_secrets"
  | "deploy_spawn_failed";

export class DeployBrokerError extends Error {
  readonly code: DeployBrokerErrorCode;
  readonly detail?: Record<string, unknown>;

  constructor(code: DeployBrokerErrorCode, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = "DeployBrokerError";
    this.code = code;
    this.detail = detail;
  }
}

export interface VercelDeployRequest {
  call_nonce: string;
  target: "preview" | "production";
  prebuilt: boolean;
  project_dir?: string;
  archive?: "tgz";
}

export function isAllowedVercelBrokerSecretKey(key: string): key is DeployVercelAllowedSecretKey {
  return ALLOWED_SECRET_KEY_SET.has(key);
}

/**
 * Parse and strictly validate the fixed deploy request schema (`additionalProperties: false`).
 * Returns a normalized request object suitable for both execution and canonical input matching.
 */
export function parseVercelDeployRequest(raw: unknown): VercelDeployRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DeployBrokerError("invalid_deploy_args", "Deploy request must be a plain JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const unknownKeys: string[] = [];
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_REQUEST_KEYS.has(key) || key === "__proto__" || key === "constructor" || key === "prototype") {
      unknownKeys.push(key);
    }
  }
  if (unknownKeys.length > 0) {
    throw new DeployBrokerError(
      "invalid_deploy_args",
      `Unsupported deploy argument(s): ${unknownKeys.sort().join(", ")}`,
      { unknown_keys: unknownKeys.sort() },
    );
  }

  const callNonce = obj.call_nonce;
  if (typeof callNonce !== "string" || !CALL_NONCE_RE.test(callNonce)) {
    throw new DeployBrokerError(
      "invalid_deploy_args",
      "call_nonce is required and must match /^[A-Za-z0-9._-]{16,128}$/",
    );
  }

  let target: "preview" | "production" = "preview";
  if (obj.target !== undefined) {
    if (obj.target !== "preview" && obj.target !== "production") {
      throw new DeployBrokerError("invalid_deploy_args", 'target must be "preview" or "production"');
    }
    target = obj.target;
  }

  let prebuilt = false;
  if (obj.prebuilt !== undefined) {
    if (typeof obj.prebuilt !== "boolean") {
      throw new DeployBrokerError("invalid_deploy_args", "prebuilt must be a boolean");
    }
    prebuilt = obj.prebuilt;
  }

  let projectDir: string | undefined;
  if (obj.project_dir !== undefined) {
    if (
      typeof obj.project_dir !== "string"
      || obj.project_dir.length === 0
      || obj.project_dir.length > MAX_PROJECT_DIR_LEN
      || obj.project_dir.includes("\0")
      || /[\r\n]/.test(obj.project_dir)
    ) {
      throw new DeployBrokerError("invalid_deploy_args", "project_dir must be a valid single-line path");
    }
    projectDir = obj.project_dir;
  }

  let archive: "tgz" | undefined;
  if (obj.archive !== undefined) {
    if (obj.archive !== "tgz") {
      throw new DeployBrokerError("invalid_deploy_args", 'archive only supports "tgz"');
    }
    archive = "tgz";
  }

  return {
    call_nonce: callNonce,
    target,
    prebuilt,
    ...(projectDir !== undefined ? { project_dir: projectDir } : {}),
    ...(archive !== undefined ? { archive } : {}),
  };
}

/**
 * Construct the strictly allowlisted `vercel` CLI argv.
 * Never passes `--token`, `--debug`, `--env`, `--build-env`, or `build`.
 */
export function buildVercelDeployArgv(req: VercelDeployRequest): string[] {
  const argv = ["deploy", "--yes", "--no-color"];
  if (req.target === "production") argv.push("--prod");
  if (req.prebuilt) argv.push("--prebuilt");
  if (req.archive === "tgz") argv.push("--archive=tgz");
  return argv;
}

/**
 * Resolve `requestedDir` and guarantee via `realpathSync` that it stays strictly
 * inside `workspaceRoot` (blocking `..`, sibling-prefix paths, and symlink escapes).
 */
export function resolveSafeDeployProjectDir(
  workspaceRoot: string,
  requestedDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!workspaceRoot || typeof workspaceRoot !== "string" || workspaceRoot.includes("\0")) {
    throw new DeployBrokerError("invalid_project_dir", "Valid workspaceRoot is required");
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(workspaceRoot));
    if (!statSync(realRoot).isDirectory()) {
      throw new DeployBrokerError("invalid_project_dir", "workspaceRoot is not a directory");
    }
  } catch (err) {
    if (err instanceof DeployBrokerError) throw err;
    throw new DeployBrokerError("invalid_project_dir", "workspaceRoot does not exist");
  }

  if (requestedDir === undefined) return realRoot;
  if (!requestedDir || requestedDir.includes("\0") || /[\r\n]/.test(requestedDir)) {
    throw new DeployBrokerError("invalid_project_dir", "Invalid project_dir");
  }

  const candidate = isAbsolute(requestedDir) ? resolve(requestedDir) : resolve(realRoot, requestedDir);
  if (!existsSync(candidate)) {
    throw new DeployBrokerError("invalid_project_dir", "Requested project_dir does not exist");
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
    if (!statSync(realTarget).isDirectory()) {
      throw new DeployBrokerError("invalid_project_dir", "Requested project_dir is not a directory");
    }
  } catch (err) {
    if (err instanceof DeployBrokerError) throw err;
    throw new DeployBrokerError("invalid_project_dir", "Requested project_dir is unreadable");
  }

  if (!isWithinWorkspacePath(realTarget, realRoot, platform)) {
    throw new DeployBrokerError("invalid_project_dir", "project_dir escapes the authorized workspace");
  }
  return realTarget;
}

export interface ResolveTrustedVercelBinaryOptions {
  /** Authorized node workspace root — executables inside this tree are ALWAYS refused. */
  workspaceRoot: string;
  /** Optional explicit binary path from host/node config (must be absolute and trusted). */
  configuredBin?: string | null;
  /** Trusted search PATH (defaults to process.env.PATH). Relative/empty entries are skipped. */
  searchPath?: string;
  /** Additional forbidden root directories (e.g., private nodeDir). */
  forbiddenRoots?: readonly string[];
  platform?: NodeJS.Platform;
  /** Override uid check in unit tests; defaults to process.getuid?.(). */
  currentUid?: number;
}

function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function assertSafePosixOwnerAndMode(
  targetPath: string,
  kind: "binary" | "parent_dir",
  currentUid: number | undefined,
): void {
  const st = statSync(targetPath);
  if (kind === "binary") {
    if (!st.isFile()) {
      throw new DeployBrokerError("untrusted_vercel_binary", "Vercel binary must be a regular file");
    }
    if ((st.mode & 0o111) === 0) {
      throw new DeployBrokerError("untrusted_vercel_binary", "Vercel binary is not executable");
    }
    if ((st.mode & 0o022) !== 0) {
      throw new DeployBrokerError("untrusted_vercel_binary", "Vercel binary must not be group- or world-writable");
    }
    if (currentUid !== undefined && st.uid !== 0 && st.uid !== currentUid) {
      throw new DeployBrokerError("untrusted_vercel_binary", "Vercel binary is owned by an untrusted user");
    }
    return;
  }

  // Parent directory: never world-writable (blocks `/tmp/vercel`); non-root dirs must also not be group-writable.
  if (!st.isDirectory()) {
    throw new DeployBrokerError("untrusted_vercel_binary", "Vercel binary parent is not a directory");
  }
  if ((st.mode & 0o002) !== 0) {
    throw new DeployBrokerError("untrusted_vercel_binary", "Vercel binary directory must not be world-writable");
  }
  if (st.uid !== 0 && (st.mode & 0o020) !== 0) {
    throw new DeployBrokerError("untrusted_vercel_binary", "Non-root Vercel binary directory must not be group-writable");
  }
  if (currentUid !== undefined && st.uid !== 0 && st.uid !== currentUid) {
    throw new DeployBrokerError("untrusted_vercel_binary", "Vercel binary directory is owned by an untrusted user");
  }
}

function validateBinaryCandidate(
  candidatePath: string,
  forbiddenRealRoots: readonly string[],
  platform: NodeJS.Platform,
  currentUid: number | undefined,
): string {
  if (!isAbsolute(candidatePath) || candidatePath.includes("\0")) {
    throw new DeployBrokerError("untrusted_vercel_binary", "Vercel binary path must be absolute");
  }
  const absCandidate = resolve(candidatePath);
  let realCandidate: string;
  try {
    // Ensure entry exists (follow symlink for real target check, but check both link & target paths).
    lstatSync(absCandidate);
    realCandidate = realpathSync(absCandidate);
  } catch {
    throw new DeployBrokerError("vercel_binary_not_found", "Vercel binary does not exist");
  }

  for (const root of forbiddenRealRoots) {
    if (isWithinWorkspacePath(absCandidate, root, platform) || isWithinWorkspacePath(realCandidate, root, platform)) {
      throw new DeployBrokerError(
        "untrusted_vercel_binary",
        "Refusing Vercel binary inside workspace or forbidden directory",
      );
    }
  }

  const realStat = statSync(realCandidate);
  if (!realStat.isFile()) {
    throw new DeployBrokerError("untrusted_vercel_binary", "Vercel binary must be a regular file");
  }

  if (modeIsJudgeable(platform)) {
    assertSafePosixOwnerAndMode(realCandidate, "binary", currentUid);
    assertSafePosixOwnerAndMode(dirname(realCandidate), "parent_dir", currentUid);
    const linkParent = dirname(absCandidate);
    if (linkParent !== dirname(realCandidate)) {
      assertSafePosixOwnerAndMode(linkParent, "parent_dir", currentUid);
    }
  }

  return realCandidate;
}

/**
 * Locate and attest a trusted `vercel` executable strictly outside the workspace
 * and forbidden directories, rejecting relative, world/group-writable, or foreign-owned binaries.
 */
export function resolveTrustedVercelBinary(opts: ResolveTrustedVercelBinaryOptions): string {
  const platform = opts.platform ?? process.platform;
  const currentUid = opts.currentUid ?? process.getuid?.();
  if (!opts.workspaceRoot || typeof opts.workspaceRoot !== "string") {
    throw new DeployBrokerError("invalid_project_dir", "workspaceRoot is required to vet vercel binary");
  }
  const forbiddenRealRoots = [
    realOrResolved(opts.workspaceRoot),
    ...(opts.forbiddenRoots ?? []).filter((r) => typeof r === "string" && r.length > 0).map(realOrResolved),
  ];

  const configured = typeof opts.configuredBin === "string" ? opts.configuredBin.trim() : "";
  if (configured) {
    return validateBinaryCandidate(configured, forbiddenRealRoots, platform, currentUid);
  }

  const rawPath = opts.searchPath ?? process.env.PATH ?? "";
  const sep = platform === "win32" ? ";" : delimiter;
  const names = platform === "win32" ? ["vercel.cmd", "vercel.exe", "vercel"] : ["vercel"];
  let lastUntrustedError: DeployBrokerError | null = null;

  for (const rawEntry of rawPath.split(sep)) {
    const entry = rawEntry.trim();
    if (!entry || !isAbsolute(entry)) continue;
    const realEntry = realOrResolved(entry);
    if (forbiddenRealRoots.some((root) => isWithinWorkspacePath(realEntry, root, platform))) {
      continue;
    }
    for (const name of names) {
      const candidate = join(entry, name);
      if (!existsSync(candidate)) continue;
      try {
        return validateBinaryCandidate(candidate, forbiddenRealRoots, platform, currentUid);
      } catch (err) {
        if (err instanceof DeployBrokerError && err.code === "untrusted_vercel_binary") {
          lastUntrustedError = err;
        }
      }
    }
  }

  if (lastUntrustedError) throw lastUntrustedError;
  throw new DeployBrokerError("vercel_binary_not_found", "No trusted vercel executable found in PATH");
}

function sanitizeSearchPath(
  rawPath: string | undefined,
  forbiddenRealRoots: readonly string[],
  platform: NodeJS.Platform,
): string {
  if (!rawPath) return "";
  const sep = platform === "win32" ? ";" : delimiter;
  const kept: string[] = [];
  for (const rawEntry of rawPath.split(sep)) {
    const entry = rawEntry.trim();
    if (!entry || !isAbsolute(entry)) continue;
    const realEntry = realOrResolved(entry);
    if (forbiddenRealRoots.some((root) => isWithinWorkspacePath(realEntry, root, platform))) continue;
    kept.push(entry);
  }
  return kept.join(sep);
}

export interface BuildVercelDeployChildEnvOptions {
  /** Trusted startup outer env (NEVER workspace `.env` or caller-supplied env). */
  trustedOuterEnv: Record<string, string | undefined>;
  /** Hub-leased broker secrets for THIS single deploy invocation. */
  leasedSecrets: Record<string, string>;
  /** Authorized workspace root (excluded from PATH). */
  workspaceRoot: string;
  /** Additional roots excluded from PATH. */
  forbiddenRoots?: readonly string[];
  /** Optional isolated HOME directory for the deploy subprocess. */
  isolatedHome?: string;
  /** Opt-in to forward HTTP(S)_PROXY / NO_PROXY from trustedOuterEnv (default false). */
  allowTrustedProxyEnv?: boolean;
  platform?: NodeJS.Platform;
}

/**
 * Build a minimal clean child environment from scratch (zero inheritance of
 * `NODE_OPTIONS`, `LD_PRELOAD`, `OPENCODE_*`, `COMMHUB_*`, `ANET_*`, or outer
 * `VERCEL_*`), injecting ONLY validated Hub-leased deploy broker keys.
 */
export function buildVercelDeployChildEnv(
  opts: BuildVercelDeployChildEnvOptions,
): Record<string, string> {
  const platform = opts.platform ?? process.platform;
  const leasedEntries = Object.entries(opts.leasedSecrets ?? {});
  const validatedSecrets: Record<string, string> = {};

  for (const [key, val] of leasedEntries) {
    if (!isAllowedVercelBrokerSecretKey(key)) {
      throw new DeployBrokerError(
        "invalid_leased_secrets",
        `Secret key "${key}" is not allowed for ${DEPLOY_VERCEL_PURPOSE}`,
      );
    }
    if (typeof val !== "string" || val.length === 0 || /[\0\r\n]/.test(val)) {
      throw new DeployBrokerError(
        "invalid_leased_secrets",
        `Leased secret "${key}" must be a non-empty single-line string`,
      );
    }
    validatedSecrets[key] = val;
  }

  for (const requiredKey of DEPLOY_VERCEL_REQUIRED_SECRET_KEYS) {
    if (!validatedSecrets[requiredKey]) {
      throw new DeployBrokerError(
        "invalid_leased_secrets",
        `Missing required leased secret "${requiredKey}"`,
      );
    }
  }

  const forbiddenRealRoots = [
    realOrResolved(opts.workspaceRoot),
    ...(opts.forbiddenRoots ?? []).filter((r) => typeof r === "string" && r.length > 0).map(realOrResolved),
  ];

  const env: Record<string, string> = {};
  const outer = opts.trustedOuterEnv ?? {};

  const safePath = sanitizeSearchPath(outer.PATH, forbiddenRealRoots, platform);
  if (safePath) env.PATH = safePath;

  const allowedKeys: string[] = [...BASELINE_SAFE_ENV_KEYS];
  if (opts.allowTrustedProxyEnv === true) {
    allowedKeys.push(...PROXY_ENV_KEYS);
  }

  for (const key of allowedKeys) {
    if (FORBIDDEN_EXACT_ENV_KEYS.has(key)) continue;
    if (FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    const val = outer[key];
    if (typeof val === "string" && val.length > 0 && !val.includes("\0")) {
      env[key] = val;
    }
  }

  if (opts.isolatedHome && isAbsolute(opts.isolatedHome) && !opts.isolatedHome.includes("\0")) {
    env.HOME = opts.isolatedHome;
  }

  // Harden subprocess against interactive prompts, telemetry, and npm lifecycle scripts.
  env.CI = "1";
  env.NO_UPDATE_NOTIFIER = "1";
  env.VERCEL_TELEMETRY_DISABLED = "1";
  env.HUSKY = "0";
  env.npm_config_ignore_scripts = "true";

  for (const [k, v] of Object.entries(validatedSecrets)) {
    env[k] = v;
  }
  return env;
}

export interface ExecuteVercelDeployOptions {
  request: unknown;
  workspaceRoot: string;
  leasedSecrets: Record<string, string>;
  trustedOuterEnv?: Record<string, string | undefined>;
  configuredBin?: string | null;
  searchPath?: string;
  forbiddenRoots?: readonly string[];
  isolatedHome?: string;
  allowTrustedProxyEnv?: boolean;
  timeoutMs?: number;
  maxTailBytes?: number;
  signal?: AbortSignal;
}

function appendCapped(current: string, chunk: string, maxBytes: number): string {
  if (Buffer.byteLength(current, "utf8") >= maxBytes) return current;
  const combined = current + chunk;
  const buf = Buffer.from(combined, "utf8");
  if (buf.length <= maxBytes) return combined;
  return buf.subarray(0, maxBytes).toString("utf8");
}

function killChildTree(pid: number | undefined, detached: boolean): void {
  if (!pid || pid <= 1) return;
  try {
    if (detached && process.platform !== "win32") {
      process.kill(-pid, "SIGKILL");
      return;
    }
  } catch {
    // Fall back to direct pid kill below.
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already exited */
  }
}

/**
 * Execute one validated, isolated `vercel deploy` subprocess with leased secrets
 * injected ONLY into the child process env and scrubbed from all outputs.
 */
export async function executeVercelDeploy(
  opts: ExecuteVercelDeployOptions,
): Promise<SanitizedDeploySummary> {
  const req = parseVercelDeployRequest(opts.request);
  const safeProjectDir = resolveSafeDeployProjectDir(opts.workspaceRoot, req.project_dir);
  const trustedBin = resolveTrustedVercelBinary({
    workspaceRoot: opts.workspaceRoot,
    configuredBin: opts.configuredBin,
    searchPath: opts.searchPath ?? opts.trustedOuterEnv?.PATH,
    forbiddenRoots: opts.forbiddenRoots,
  });
  const argv = buildVercelDeployArgv(req);
  const childEnv = buildVercelDeployChildEnv({
    trustedOuterEnv: opts.trustedOuterEnv ?? {},
    leasedSecrets: opts.leasedSecrets,
    workspaceRoot: opts.workspaceRoot,
    forbiddenRoots: opts.forbiddenRoots,
    isolatedHome: opts.isolatedHome,
    allowTrustedProxyEnv: opts.allowTrustedProxyEnv,
  });
  const leasedValues = Object.values(opts.leasedSecrets);
  const timeoutMs = Math.max(200, Math.min(15 * 60_000, opts.timeoutMs ?? DEFAULT_DEPLOY_TIMEOUT_MS));
  const startedAt = Date.now();
  const detached = process.platform !== "win32";

  try {
    const result = await new Promise<{
      code: number | null;
      signal: string | null;
      timedOut: boolean;
      stdout: string;
      stderr: string;
    }>((resolveRun, rejectRun) => {
      if (opts.signal?.aborted) {
        rejectRun(new DeployBrokerError("deploy_spawn_failed", "Deploy aborted before spawn"));
        return;
      }
      const child = spawn(trustedBin, argv, {
        cwd: safeProjectDir,
        env: childEnv,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        detached,
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout = appendCapped(stdout, chunk, MAX_RAW_CAPTURE_BYTES);
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr = appendCapped(stderr, chunk, MAX_RAW_CAPTURE_BYTES);
      });

      const onAbort = () => {
        killChildTree(child.pid, detached);
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        killChildTree(child.pid, detached);
      }, timeoutMs);
      timer.unref?.();

      const cleanupListeners = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };

      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        rejectRun(
          new DeployBrokerError(
            "deploy_spawn_failed",
            `Failed to spawn vercel executable (${(err as NodeJS.ErrnoException)?.code ?? "error"})`,
          ),
        );
      });

      child.once("close", (code, signal) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolveRun({
          code,
          signal: signal ?? null,
          timedOut,
          stdout,
          stderr,
        });
      });
    });

    return buildSanitizedDeploySummary({
      ok: !result.timedOut && result.code === 0,
      exitCode: result.code,
      signal: result.signal,
      timedOut: result.timedOut,
      durationMs: Date.now() - startedAt,
      stdout: result.stdout,
      stderr: result.stderr,
      leasedSecretValues: leasedValues,
      maxTailBytes: opts.maxTailBytes ?? DEFAULT_MAX_DEPLOY_OUTPUT_TAIL_BYTES,
    });
  } finally {
    // Wipe leased secrets from the local child env map immediately after spawn finishes.
    for (const key of DEPLOY_VERCEL_ALLOWED_SECRET_KEYS) {
      delete childEnv[key];
    }
  }
}
