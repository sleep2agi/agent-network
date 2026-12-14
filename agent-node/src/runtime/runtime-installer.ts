// #6197 PR 1 — Host-supervisor whitelisted isolated runtime CLI installer.
//
// Security & reliability invariants:
//   - Strict Phase 1 whitelist: ONLY `runtime === "codex"` -> fixed npm package `@openai/codex`.
//     Never accepts arbitrary package names, version specs, registries, or shell arguments.
//   - Zero shell interpolation: ALWAYS executes with `shell: false` and a fixed argv array:
//     `execFile("npm", ["install", "--no-audit", "--no-fund", "--prefix", stageDir, "@openai/codex"], { shell: false })`
//     (on Windows, resolves `npm-cli.js` beside `process.execPath` so `shell: false` holds on every OS).
//   - Allowlist-only installer env: inherits daemon proxy vars (`HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`
//     etc.), `PATH` (+ `dirname(process.execPath)`), and `HOME` / npm CA/registry vars, while
//     explicitly excluding CommHub tokens and AI/GitHub provider secrets.
//   - Isolated directory + atomic staging swap: installs into `<daemonHome>/.anet-tools/.codex-cli.staging-<id>`,
//     verifies `<stageDir>/node_modules/.bin/codex --version`, then atomically swaps into
//     `<daemonHome>/.anet-tools/codex-cli` (rolling back to `.prev` if swap fails, leaving any
//     existing working installation untouched on error).
//   - Single-flight lock per runtime: duplicate `start("codex")` calls reuse the active `request_id`
//     and return live state/stage without launching a second install.
//   - Strictly redacted errors & outputs: never leaks tokens, proxy credentials, or host paths.

import { execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, posix, win32 } from "node:path";
import { renameOverExistingSync } from "../shared/windows-rename-retry.js";

export const INSTALLABLE_RUNTIMES = ["codex"] as const;
export type InstallableRuntime = (typeof INSTALLABLE_RUNTIMES)[number];

export const MANAGED_TOOLS_DIRNAME = ".anet-tools";
export const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 15_000;
export const DEFAULT_POST_INSTALL_HOOK_TIMEOUT_MS = 15_000;
const MAX_STORED_JOBS = 32;
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

interface RuntimePackageSpec {
  readonly pkg: string;
  readonly toolDirName: string;
  readonly binName: string;
}

const RUNTIME_PACKAGES: Readonly<Record<InstallableRuntime, RuntimePackageSpec>> = Object.freeze({
  codex: Object.freeze({
    pkg: "@openai/codex",
    toolDirName: "codex-cli",
    binName: "codex",
  }),
});

export function isInstallableRuntime(raw: unknown): raw is InstallableRuntime {
  return typeof raw === "string" && (INSTALLABLE_RUNTIMES as readonly string[]).includes(raw);
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

/** Root directory for a daemon-managed isolated CLI install (e.g. `<home>/.anet-tools/codex-cli`). */
export function managedRuntimeToolRoot(
  home: string,
  runtime: InstallableRuntime,
  platform: NodeJS.Platform = process.platform,
): string {
  return joinForPlatform(platform, home, MANAGED_TOOLS_DIRNAME, RUNTIME_PACKAGES[runtime].toolDirName);
}

/** Executable `.bin` directory for a daemon-managed isolated CLI install. */
export function managedRuntimeToolBinDir(
  home: string,
  runtime: InstallableRuntime,
  platform: NodeJS.Platform = process.platform,
): string {
  return joinForPlatform(platform, managedRuntimeToolRoot(home, runtime, platform), "node_modules", ".bin");
}

/**
 * Returns existing daemon-managed tool `.bin` directories under `home` for PATH auto-discovery.
 * Returns `[]` when none have been installed, keeping `minimalEnv().PATH` unchanged by default.
 */
export function existingManagedRuntimeToolBinDirs(
  home: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (typeof home !== "string" || !home.trim()) return [];
  const out: string[] = [];
  for (const runtime of INSTALLABLE_RUNTIMES) {
    const binDir = managedRuntimeToolBinDir(home.trim(), runtime, platform);
    try {
      if (statSync(binDir).isDirectory()) out.push(binDir);
    } catch {
      // Not installed yet — omit so untouched machines stay byte-identical.
    }
  }
  return out;
}

export type RuntimeInstallState = "installing" | "verifying" | "succeeded" | "failed";
export type RuntimeInstallStage =
  | "npm_install"
  | "verify_version"
  | "atomic_swap"
  | "refresh_readiness"
  | "done"
  | "failed";

export type RuntimeInstallErrorCode =
  | "unsupported_runtime"
  | "not_found"
  | "npm_not_found"
  | "install_timeout"
  | "npm_install_failed"
  | "verify_failed"
  | "swap_failed"
  | "cancelled";

export interface RuntimeInstallStatusView {
  ok: true;
  request_id: string;
  runtime: InstallableRuntime;
  state: RuntimeInstallState;
  stage: RuntimeInstallStage;
  version?: string;
  error_code?: RuntimeInstallErrorCode;
  error_message?: string;
}

export interface RuntimeInstallErrorView {
  ok: false;
  request_id?: string;
  error_code: RuntimeInstallErrorCode;
  error_message: string;
}

export type RuntimeInstallStartResult = RuntimeInstallStatusView | RuntimeInstallErrorView;
export type RuntimeInstallReadResult = RuntimeInstallStatusView | RuntimeInstallErrorView;

export interface RuntimeInstaller {
  start(runtime: unknown, preferredRequestId?: string): RuntimeInstallStartResult;
  read(requestId: unknown): RuntimeInstallReadResult;
  close(): void;
}

export interface NpmExecInvocation {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  cwd: string;
}

export type NpmExecOutcome =
  | { ok: true }
  | { ok: false; code: "npm_not_found" | "install_timeout" | "npm_install_failed" | "cancelled"; detail?: string };

export type VerifyCliOutcome =
  | { ok: true; stdout: string }
  | { ok: false; detail?: string };

export interface RuntimeInstallerOptions {
  home: string;
  platform?: NodeJS.Platform;
  daemonEnv?: Record<string, string | undefined>;
  execPath?: string;
  installTimeoutMs?: number;
  verifyTimeoutMs?: number;
  postInstallHookTimeoutMs?: number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  /** Called right after atomic swap (in `verifying`/`refresh_readiness`) to refresh `runtime_readiness` + `report_status`. */
  onInstallSuccess?: (info: { runtime: InstallableRuntime; version: string; binDir: string }) => void | Promise<void>;
  /** Test injection for running npm install (receives exact zero-shell command/args/env). */
  runNpmInstall?: (inv: NpmExecInvocation, onCancelRegister: (cancel: () => void) => void) => Promise<NpmExecOutcome>;
  /** Test injection for running `<stagedBin> --version`. */
  runVerifyVersion?: (binPath: string, env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<VerifyCliOutcome>;
}

const SAFE_INSTALLER_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "npm_config_registry",
  "NPM_CONFIG_REGISTRY",
  "npm_config_cache",
  "NPM_CONFIG_CACHE",
  "npm_config_proxy",
  "npm_config_https_proxy",
  "npm_config_noproxy",
] as const;

/**
 * Builds an allowlist-only env for `npm install` and `--version` verification.
 * Preserves daemon proxy/CA/npm settings and prepends `dirname(execPath)` to `PATH`
 * so `node`/`npm` resolve under nvm/fnm/Homebrew without leaking any CommHub or provider secrets.
 */
export function buildSafeInstallerEnv(
  daemonEnv: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of SAFE_INSTALLER_ENV_KEYS) {
    const val = daemonEnv[key];
    if (typeof val === "string" && val !== "") {
      out[key] = val;
    }
  }
  const sep = platform === "win32" ? ";" : ":";
  const execDir = execPath ? (platform === "win32" ? win32.dirname(execPath) : dirname(execPath)) : "";
  const existingPath = out.PATH || (platform === "win32" ? "" : "/usr/local/bin:/usr/bin:/bin");
  const parts = existingPath.split(sep).filter(Boolean);
  if (execDir && !parts.includes(execDir)) {
    parts.unshift(execDir);
  }
  if (platform === "darwin" && !parts.includes("/opt/homebrew/bin")) {
    parts.push("/opt/homebrew/bin");
  }
  out.PATH = parts.join(sep);
  return out;
}

const REDACT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:ntok|utok|atok|stok)_[A-Za-z0-9_-]{3,}\b/g, "[REDACTED]"],
  [/\bghp_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "[REDACTED]"],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED]"],
  [/(\b(?:proxy-)?authorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;'"}\]]+/gi, "$1[REDACTED]"],
  [/(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{4,}/gi, "$1[REDACTED]"],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^@\s/]+@/gi, "$1[REDACTED]@"],
  [/(\b[A-Za-z0-9_]*(?:token|secret|password|passwd|api_?key|auth)\s*[:=]\s*["']?)[^\s,;'"}\]]+/gi, "$1[REDACTED]"],
  [/([?&](?:token|access_token|api_key|apikey|key|secret|password|auth)=)[^&\s]+/gi, "$1[REDACTED]"],
  [/(^|[\s(:='"\[])(\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*)/g, "$1[REDACTED_PATH]"],
  [/\b[A-Za-z]:\\(?:[^\s\\/:*?"<>|]+\\)*[^\s\\/:*?"<>|]*/g, "[REDACTED_PATH]"],
];

/** Scrubs secrets, credentials, and host filesystem paths from any installer diagnostic string. */
export function sanitizeInstallerText(raw: unknown, maxLen = 220): string {
  let text = typeof raw === "string" ? raw : String(raw ?? "");
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, replacement);
  }
  text = text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!text) return "";
  const cap = Math.max(32, maxLen);
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}

function extractCliVersion(stdout: string): string | undefined {
  const m = /\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]+)?/.exec(stdout);
  return m ? m[0].slice(0, 64) : undefined;
}

function resolveWindowsNpmCliJs(execPath: string): string | null {
  const nodeDir = win32.dirname(execPath);
  const candidates = [
    win32.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    win32.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const cand of candidates) {
    try {
      if (existsSync(cand)) return cand;
    } catch {
      /* next */
    }
  }
  return null;
}

function killChildProcessTree(child: ChildProcess, platform: NodeJS.Platform): void {
  const pid = child.pid;
  if (!pid) return;
  if (platform === "win32") {
    try {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { shell: false, windowsHide: true }, () => {});
    } catch {
      try { child.kill("SIGKILL"); } catch {}
    }
    return;
  }
  // Best-effort process group kill (if child created its own pgid), plus direct child kill.
  try { process.kill(-pid, "SIGTERM"); } catch {}
  try { child.kill("SIGTERM"); } catch {}
  const hardKill = setTimeout(() => {
    try { process.kill(-pid, "SIGKILL"); } catch {}
    try { child.kill("SIGKILL"); } catch {}
  }, 1_500);
  (hardKill as any).unref?.();
}

function defaultRunNpmInstall(
  inv: NpmExecInvocation,
  platform: NodeJS.Platform,
  execPath: string,
  onCancelRegister: (cancel: () => void) => void,
): Promise<NpmExecOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;

    const finish = (outcome: NpmExecOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    let command = inv.command;
    let args = [...inv.args];
    if (platform === "win32" && command === "npm") {
      const npmCliJs = resolveWindowsNpmCliJs(execPath);
      if (npmCliJs) {
        command = execPath;
        args = [npmCliJs, ...args];
      }
    }

    let child: ChildProcess;
    try {
      child = execFile(
        command,
        args,
        {
          cwd: inv.cwd,
          env: inv.env,
          shell: false,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
        },
        (err: any, _stdout, stderr) => {
          if (cancelled) {
            finish({ ok: false, code: "cancelled", detail: "install cancelled" });
            return;
          }
          if (timedOut) {
            finish({ ok: false, code: "install_timeout", detail: `npm install timed out after ${Math.round(inv.timeoutMs / 1000)}s` });
            return;
          }
          if (err) {
            if (err.code === "ENOENT") {
              finish({ ok: false, code: "npm_not_found", detail: "npm command not found on host" });
              return;
            }
            const rawDetail = String(stderr || err.message || "npm install failed");
            finish({ ok: false, code: "npm_install_failed", detail: sanitizeInstallerText(rawDetail, 200) });
            return;
          }
          finish({ ok: true });
        },
      );
    } catch (e: any) {
      if (e?.code === "ENOENT") {
        finish({ ok: false, code: "npm_not_found", detail: "npm command not found on host" });
      } else {
        finish({ ok: false, code: "npm_install_failed", detail: sanitizeInstallerText(e?.message || e, 200) });
      }
      return;
    }

    onCancelRegister(() => {
      if (settled) return;
      cancelled = true;
      killChildProcessTree(child, platform);
    });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChildProcessTree(child, platform);
    }, inv.timeoutMs);
    (timer as any).unref?.();
  });
}

function resolveStagedBinary(stageDir: string, binName: string, platform: NodeJS.Platform): string | null {
  const binDir = join(stageDir, "node_modules", ".bin");
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const ext of exts) {
    const cand = join(binDir, binName + ext);
    try {
      if (statSync(cand).isFile()) return cand;
    } catch {
      /* next */
    }
  }
  return null;
}

function defaultRunVerifyVersion(
  binPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  platform: NodeJS.Platform,
): Promise<VerifyCliOutcome> {
  return new Promise((resolve) => {
    // Only Windows .cmd/.bat wrappers require shell execution; POSIX always stays shell: false.
    const shell = platform === "win32" && /\.(cmd|bat)$/i.test(binPath);
    try {
      execFile(
        binPath,
        ["--version"],
        {
          env,
          timeout: timeoutMs,
          killSignal: "SIGKILL",
          windowsHide: true,
          maxBuffer: 64 * 1024,
          shell,
        },
        (err: any, stdout, stderr) => {
          if (err) {
            const detail = err.killed || err.signal === "SIGKILL" || err.code === "ETIMEDOUT"
              ? "version check timed out"
              : sanitizeInstallerText(stderr || err.message || "version check failed", 180);
            resolve({ ok: false, detail });
            return;
          }
          resolve({ ok: true, stdout: String(stdout ?? "") });
        },
      );
    } catch (e: any) {
      resolve({ ok: false, detail: sanitizeInstallerText(e?.message || e, 180) });
    }
  });
}

async function runBoundedHook(fn: () => void | Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        (timer as any).unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface InternalInstallJob {
  request_id: string;
  runtime: InstallableRuntime;
  state: RuntimeInstallState;
  stage: RuntimeInstallStage;
  version?: string;
  error_code?: RuntimeInstallErrorCode;
  error_message?: string;
  cancel?: () => void;
}

function toStatusView(job: InternalInstallJob): RuntimeInstallStatusView {
  return {
    ok: true,
    request_id: job.request_id,
    runtime: job.runtime,
    state: job.state,
    stage: job.stage,
    ...(job.version ? { version: job.version } : {}),
    ...(job.error_code ? { error_code: job.error_code } : {}),
    ...(job.error_message ? { error_message: job.error_message } : {}),
  };
}

export function createRuntimeInstaller(opts: RuntimeInstallerOptions): RuntimeInstaller {
  const platform = opts.platform ?? process.platform;
  const execPath = opts.execPath ?? process.execPath;
  const installTimeoutMs = Math.max(1_000, Math.floor(opts.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS));
  const verifyTimeoutMs = Math.max(1_000, Math.floor(opts.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS));
  const postInstallHookTimeoutMs = Math.max(500, Math.floor(opts.postInstallHookTimeoutMs ?? DEFAULT_POST_INSTALL_HOOK_TIMEOUT_MS));

  const jobsById = new Map<string, InternalInstallJob>();
  const activeByRuntime = new Map<InstallableRuntime, InternalInstallJob>();
  let closed = false;

  const rememberJob = (job: InternalInstallJob) => {
    jobsById.set(job.request_id, job);
    while (jobsById.size > MAX_STORED_JOBS) {
      const oldestKey = jobsById.keys().next().value;
      if (!oldestKey || oldestKey === job.request_id) break;
      const oldest = jobsById.get(oldestKey);
      if (oldest && activeByRuntime.get(oldest.runtime) === oldest) break;
      jobsById.delete(oldestKey);
    }
  };

  const failJob = (job: InternalInstallJob, code: RuntimeInstallErrorCode, message: string) => {
    job.state = "failed";
    job.stage = "failed";
    job.error_code = code;
    job.error_message = sanitizeInstallerText(message, 220) || code;
    if (activeByRuntime.get(job.runtime) === job) {
      activeByRuntime.delete(job.runtime);
    }
  };

  const runPipeline = async (job: InternalInstallJob): Promise<void> => {
    const spec = RUNTIME_PACKAGES[job.runtime];
    const toolsRoot = join(opts.home, MANAGED_TOOLS_DIRNAME);
    const targetDir = join(toolsRoot, spec.toolDirName);
    const stageDir = join(toolsRoot, `.${spec.toolDirName}.staging-${job.request_id}`);
    const backupDir = join(toolsRoot, `.${spec.toolDirName}.prev-${job.request_id}`);

    const cleanupStage = () => {
      try { rmSync(stageDir, { recursive: true, force: true }); } catch {}
    };

    try {
      mkdirSync(toolsRoot, { recursive: true, mode: 0o700 });
      cleanupStage();
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });

      const installerEnv = buildSafeInstallerEnv(
        opts.daemonEnv ?? (process.env as Record<string, string | undefined>),
        platform,
        execPath,
      );

      // Fixed zero-shell argv array for whitelisted npm package.
      const npmInvocation: NpmExecInvocation = {
        command: "npm",
        args: ["install", "--no-audit", "--no-fund", "--prefix", stageDir, spec.pkg],
        env: installerEnv,
        timeoutMs: installTimeoutMs,
        cwd: toolsRoot,
      };

      const installRes = opts.runNpmInstall
        ? await opts.runNpmInstall(npmInvocation, (cancel) => { job.cancel = cancel; })
        : await defaultRunNpmInstall(npmInvocation, platform, execPath, (cancel) => { job.cancel = cancel; });
      job.cancel = undefined;

      if (closed) {
        cleanupStage();
        failJob(job, "cancelled", "daemon shutting down");
        return;
      }
      if (!installRes.ok) {
        cleanupStage();
        const defaultMsg = installRes.code === "npm_not_found"
          ? "npm not found on host; install Node.js/npm first"
          : installRes.code === "install_timeout"
            ? "npm install timed out"
            : installRes.code === "cancelled"
              ? "install cancelled"
              : "npm install failed";
        const detail = installRes.detail ? `${defaultMsg}: ${installRes.detail}` : defaultMsg;
        opts.warn?.(`[runtime-installer] ${job.runtime} (${job.request_id}) failed: ${installRes.code}`);
        failJob(job, installRes.code, detail);
        return;
      }

      // Stage 2: Verify staged binary (`codex --version`) BEFORE touching any live directory.
      job.state = "verifying";
      job.stage = "verify_version";
      const stagedBin = resolveStagedBinary(stageDir, spec.binName, platform);
      if (!stagedBin) {
        cleanupStage();
        opts.warn?.(`[runtime-installer] ${job.runtime} (${job.request_id}) missing staged binary`);
        failJob(job, "verify_failed", `installed ${spec.pkg} did not produce ${spec.binName} binary`);
        return;
      }

      const verifyRes = opts.runVerifyVersion
        ? await opts.runVerifyVersion(stagedBin, installerEnv, verifyTimeoutMs)
        : await defaultRunVerifyVersion(stagedBin, installerEnv, verifyTimeoutMs, platform);

      if (closed) {
        cleanupStage();
        failJob(job, "cancelled", "daemon shutting down");
        return;
      }
      const version = verifyRes.ok ? extractCliVersion(verifyRes.stdout) : undefined;
      if (!verifyRes.ok || !version) {
        cleanupStage();
        const detail = !verifyRes.ok && verifyRes.detail ? `: ${verifyRes.detail}` : "";
        opts.warn?.(`[runtime-installer] ${job.runtime} (${job.request_id}) verify failed`);
        failJob(job, "verify_failed", `${spec.binName} --version verification failed${detail}`);
        return;
      }

      // Stage 3: Atomic directory swap with rollback if swap fails.
      job.stage = "atomic_swap";
      let movedOldToBackup = false;
      try {
        try { rmSync(backupDir, { recursive: true, force: true }); } catch {}
        if (existsSync(targetDir)) {
          renameOverExistingSync(targetDir, backupDir);
          movedOldToBackup = true;
        }
        renameOverExistingSync(stageDir, targetDir);
      } catch (swapErr: any) {
        cleanupStage();
        if (movedOldToBackup && existsSync(backupDir) && !existsSync(targetDir)) {
          try { renameOverExistingSync(backupDir, targetDir); } catch {}
        }
        opts.warn?.(`[runtime-installer] ${job.runtime} (${job.request_id}) atomic swap failed`);
        failJob(job, "swap_failed", `atomic install swap failed: ${sanitizeInstallerText(swapErr?.message || swapErr, 160)}`);
        return;
      }
      if (movedOldToBackup) {
        try { rmSync(backupDir, { recursive: true, force: true }); } catch {}
      }

      // Stage 4: Immediately refresh daemon runtime_readiness & push report_status before marking succeeded.
      job.stage = "refresh_readiness";
      job.version = version;
      if (opts.onInstallSuccess) {
        const liveBinDir = managedRuntimeToolBinDir(opts.home, job.runtime, platform);
        await runBoundedHook(
          async () => {
            try {
              await opts.onInstallSuccess?.({ runtime: job.runtime, version, binDir: liveBinDir });
            } catch (hookErr: any) {
              opts.warn?.(`[runtime-installer] post-install readiness refresh failed: ${sanitizeInstallerText(hookErr?.message || hookErr, 160)}`);
            }
          },
          postInstallHookTimeoutMs,
        );
      }

      job.state = "succeeded";
      job.stage = "done";
      if (activeByRuntime.get(job.runtime) === job) {
        activeByRuntime.delete(job.runtime);
      }
      opts.log?.(`[runtime-installer] ${job.runtime}@${version} installed cleanly (${job.request_id})`);
    } catch (unexpected: any) {
      cleanupStage();
      opts.warn?.(`[runtime-installer] ${job.runtime} (${job.request_id}) unexpected error`);
      failJob(job, "npm_install_failed", `install error: ${sanitizeInstallerText(unexpected?.message || unexpected, 160)}`);
    }
  };

  return {
    start(rawRuntime: unknown, preferredRequestId?: string): RuntimeInstallStartResult {
      if (closed) {
        return { ok: false, error_code: "cancelled", error_message: "daemon shutting down" };
      }
      if (!isInstallableRuntime(rawRuntime)) {
        return {
          ok: false,
          error_code: "unsupported_runtime",
          error_message: `Only whitelisted runtime (${INSTALLABLE_RUNTIMES.join(", ")}) can be installed`,
        };
      }
      const existing = activeByRuntime.get(rawRuntime);
      if (existing && (existing.state === "installing" || existing.state === "verifying")) {
        return toStatusView(existing);
      }
      const normalizedId = typeof preferredRequestId === "string" && SAFE_REQUEST_ID_RE.test(preferredRequestId.trim())
        ? preferredRequestId.trim()
        : `rinst_${randomBytes(8).toString("hex")}`;
      const requestId = jobsById.has(normalizedId)
        ? `rinst_${randomBytes(8).toString("hex")}`
        : normalizedId;
      const job: InternalInstallJob = {
        request_id: requestId,
        runtime: rawRuntime,
        state: "installing",
        stage: "npm_install",
      };
      rememberJob(job);
      activeByRuntime.set(rawRuntime, job);
      void runPipeline(job);
      return toStatusView(job);
    },

    read(requestId: unknown): RuntimeInstallReadResult {
      const id = typeof requestId === "string" ? requestId.trim() : "";
      if (!id) {
        return { ok: false, error_code: "not_found", error_message: "missing request_id" };
      }
      const job = jobsById.get(id);
      if (!job) {
        return { ok: false, request_id: id, error_code: "not_found", error_message: "install request not found" };
      }
      return toStatusView(job);
    },

    close(): void {
      closed = true;
      for (const job of activeByRuntime.values()) {
        try { job.cancel?.(); } catch {}
        failJob(job, "cancelled", "daemon shutting down");
      }
      activeByRuntime.clear();
    },
  };
}
