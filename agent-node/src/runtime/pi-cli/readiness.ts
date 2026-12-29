// Pi Coding Agent (`@mariozechner/pi-coding-agent` / `pi`) spawn-side readiness probe.
//
// Read-only version probe via `pi --version` with a short in-process TTL cache
// so turns do not repeatedly pay subprocess spawn overhead while still surfacing
// missing-binary (ENOENT) and broken-install errors clearly.
import { spawnSync } from "node:child_process";
import { withWindowsChildPath } from "../../shared/windows-child-env.js";

export interface PiReadiness {
  ok: boolean;
  bin: string;
  version: string | null;
  /** True when the `pi` executable itself was not found (ENOENT). */
  missingBinary?: boolean;
  message: string;
  /** Short plain-Chinese user-facing reply; raw diagnostics remain in node logs. */
  userReplyText?: string;
}

/** Default in-process TTL for successful `checkPiReadiness()` probes (5 minutes). */
export const PI_READINESS_CACHE_TTL_MS = 5 * 60_000;

export interface CheckPiReadinessOptions {
  /** Bypass the in-process success cache and run a fresh `pi --version` probe. */
  bypassCache?: boolean;
  /** Override cache TTL in ms (default 5 minutes). */
  ttlMs?: number;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
  /** Injectable env override for tests. */
  env?: Record<string, string | undefined>;
  /** Probe timeout in ms (default 15_000). */
  timeoutMs?: number;
}

interface ReadinessCacheEntry {
  key: string;
  expiresAt: number;
  result: PiReadiness;
}

let readinessCache: ReadinessCacheEntry | null = null;

/** Clear the in-process `checkPiReadiness()` success cache (for tests or after upgrades). */
export function clearPiReadinessCache(): void {
  readinessCache = null;
}

/** Resolve the `pi` CLI binary (`PI_BIN` override or `"pi"` on PATH). */
export function piBinary(env: Record<string, string | undefined> = process.env): string {
  const override = env.PI_BIN?.trim();
  return override || "pi";
}

/** Extract a semver-like version string from `pi --version` stdout/stderr. */
export function parsePiVersion(output: string): string | null {
  const match = /(?:^|[^0-9A-Za-z._-])v?(\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]+)?)/.exec(output);
  return match ? match[1]!.slice(0, 64) : null;
}

function buildReadinessCacheKey(bin: string, env: Record<string, string | undefined>): string {
  return JSON.stringify([bin, env.PATH ?? ""]);
}

export function checkPiReadiness(
  bin = piBinary(),
  opts: CheckPiReadinessOptions = {},
): PiReadiness {
  const baseEnv = opts.env ?? process.env;
  const nowMs = (opts.now ?? Date.now)();
  const ttlMs = opts.ttlMs ?? PI_READINESS_CACHE_TTL_MS;
  const cacheKey = buildReadinessCacheKey(bin, baseEnv);

  if (
    !opts.bypassCache
    && ttlMs > 0
    && readinessCache
    && readinessCache.key === cacheKey
    && nowMs < readinessCache.expiresAt
  ) {
    return readinessCache.result;
  }

  const env = withWindowsChildPath({ ...baseEnv });
  const ver = spawnSync(bin, ["--version"], {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 15_000,
    env,
  });

  const errCode = (ver.error as NodeJS.ErrnoException | undefined)?.code;
  const missingBinary = errCode === "ENOENT";
  const timedOut = errCode === "ETIMEDOUT";
  const combined = `${ver.stdout ?? ""}\n${ver.stderr ?? ""}`.trim();
  const version = ver.status === 0 ? parsePiVersion(combined) : null;

  if (ver.status === 0 && version) {
    const result: PiReadiness = {
      ok: true,
      bin,
      version,
      message: `Pi CLI ready (${bin} v${version})`,
    };
    if (ttlMs > 0) {
      readinessCache = { key: cacheKey, expiresAt: nowMs + ttlMs, result };
    }
    return result;
  }

  if (missingBinary) {
    return {
      ok: false,
      bin,
      version: null,
      missingBinary: true,
      message: `找不到 Pi CLI（${bin}，ENOENT）；请先安装：npm i -g @mariozechner/pi-coding-agent`,
      userReplyText: "这台机器上找不到 Pi CLI（pi）。请先安装 @mariozechner/pi-coding-agent 并确认 pi 在 PATH 中，再重试。",
    };
  }

  if (timedOut) {
    return {
      ok: false,
      bin,
      version: null,
      message: `Pi CLI（${bin} --version）探测超时`,
      userReplyText: "这台机器上的 Pi CLI 启动响应超时，请检查本机环境后再重试。",
    };
  }

  const detail = ver.error?.message || combined.slice(0, 200) || `exit=${String(ver.status)}`;
  return {
    ok: false,
    bin,
    version: null,
    message: `Pi CLI（${bin} --version）未返回有效版本号（${detail}）`,
    userReplyText: "这台机器上的 Pi CLI 未正常响应，读不到版本号。请确认它能正常启动后再重试。",
  };
}
