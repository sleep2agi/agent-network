// RFC-026 v4 daemon-side — handles SSE doorbell `type: create_node`,
// pulls the request from hub, validates again (defense in depth),
// fork-exec `anet node create + start` with strict env, acks hub.
//
// Only registered/active when this agent-node's config has
// `role: "host_supervisor"`. The supervisor wrap (RFC-024 W1) keeps
// the daemon itself respawning on crash; child nodes spawned here run
// in their own processes (detached) and get their own supervisor wrap
// once they hit `anet node start`.

import { execFile, execFileSync, spawn } from "node:child_process";
import { statSync, realpathSync, readFileSync, mkdirSync, openSync, closeSync, appendFileSync, copyFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { isReservedEnvKey } from "../shared/reserved-env.js";
import { checkNodeName } from "../shared/node-name.js";
import { childDirNameForCreate } from "./child-dir-name.js";
import {
  atomicWriteJson,
  atomicWritePrivateText,
  isValidTimeoutMs,
  TIMEOUT_MS_MIN,
  TIMEOUT_MS_MAX,
} from "./config-apply.js";
import { CODEX_CONFIG_ONLY_FLAG_KEYS, validateCodexConfigFlag } from "./codex-config-flags.js";
import { validProviderInitialization } from '../shared/provider-initialization.js';
import { isAcceptedOpencodeVersionFor } from "./opencode-versions.js";
import {
  applyCodexCopresenceFlagDefaults,
  writeCopresenceYoloToCodexHome,
} from "./codex-copresence-yolo.js";
import { expandWorkdir, forgetChildWorkdir, prepareChildWorkdir, recordChildWorkdir, WorkdirError } from "./child-workdir.js";
import {
  GitWorktreeError,
  parseGitWorktreeSpec,
  prepareGitWorktree,
  rollbackGitWorktree,
  type GitWorktreeSpec,
  type PreparedGitWorktree,
} from "./git-worktree.js";
import { NODE_SECRETS_FILE_NAME } from "../node-secrets.js";
import { inspectGrokBinary, resolveGrokBinary } from "./grok-binary-pin.js";
import { daemonCliLaunch } from "./daemon-cli-launch.js";
import { windowsCreateNodeRefusalError } from "../shared/windows-runtime.js";
import { writeCreatedOpencodeProfile } from "./opencode-create-profile.js";
import { existingManagedRuntimeToolBinDirs } from "./runtime-installer.js";
import {
  assertOpenCodeV2RequestedModel,
  OpenCodeV2AlignError,
  readOpenCodeConfiguredSelection,
  renderOpenCodeV2AlignedConfig,
  type OpenCodeConfiguredSelection,
} from "../opencode-v2-configured-model.js";
import { replaceOpencodeConfigJson } from "../shared/opencode-preset.js";
import { readHostSharedOpenCodeServer, withHostOpenCodeV2ClientPath } from "./opencode-shared-server-registry.js";
import { selectHostSharedOpenCodeForCreate } from "./opencode-host-shared-create.js";
import { logLaunchFailure, inspectLaunchHealth, liveLaunchResidue, readLiveProcess, successfulLauncherExit, waitForLaunchHealth } from "./opencode-copresence/launcher-health.js";
import { copresenceSessionResidue } from "./codex-copresence-session-residue.js";
import { copresenceTeardownFor } from "./stop-daemon.js";
import {
  execVersionReal,
  opencodeExplicitGenerationMismatch,
  realReadinessDeps,
  requiredCliStatus,
  resolveOnPathReal,
  STEP_TIMEOUT_MS,
} from "./runtime-readiness.js";

// ── §4.2.6 B2 — ANET_BIN install-time pin + boot 4-check ──────────
//
// Resolution order (first-match wins):
//   1. `/etc/anet-daemon/path.conf` (KEY=VALUE format; install scripts
//      write this on systemd-managed hosts)
//   2. `ANET_BIN_ABS` env var only when `ANET_DAEMON_ALLOW_ENV_BIN=1`
//      (Docker/dev/manual-ops convenience, not a production trust root)
//
// Runtime fork ALWAYS uses the resolved path. Daemon NEVER calls
// `which anet` or any other PATH lookup. CI lint guard greps
// `execFile.*"[^/"` to enforce.

interface PathPin {
  abs: string;
  sha256?: string;
}

function quoteSh(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** #1353 —— 二进制 pin 校验失败的**机器可读**类别。
 *
 * 在此之前 11 个语义完全不同的失败全部汇成同一条 `anet_bin_unsafe_path`,而修法差得很远:
 *   permission → 一行 `chmod go-w`
 *   source     → 写 `/etc/anet-daemon/path.conf`(**要 sudo,改系统配置**)
 *   identity   → 重装 anet 或 unset ANET_BIN_ABS
 *   shape      → 换成 realpath
 *
 * 🔴 2026-08-28 一天里撞到其中两类(source 和 permission),看到的是**同一条错误**。
 *    第一反应是去建 /etc/anet-daemon/path.conf —— 而那次实际只要 chmod。
 *    **把"要 sudo 改系统"和"一行 chmod"盖成同一句话,会让人修错方向。**
 */
/** vdev 2026-11-11 实测：挂共享 serve 的 OpenCode 节点从拉起到就绪要 35–60 秒
 * （启动 ~7s + 等共享 serve 按文件监听重载工作区配置 3–10s + MCP 就绪），35 秒的旧上限
 * 总在就绪前把它杀掉（launcher start_failed）。 */
export const OPENCODE_START_TIMEOUT_MS = 90_000;

/**
 * #4495 —— 失败时把子进程的 spawn 日志带出去。
 *
 * 为什么需要：`anet node start` 的 stdout/stderr 原来直接丢弃，子进程 5 秒内退出的真实
 * 原因无从查起（日志跟着 childDir 一起被 reap 收走）。这里做两件事：
 *   ① 取 spawn.log 尾部（脱敏后）拼进 ack 的 error，让报错自己说清「为什么」；
 *   ② 复制一份到 ~/.anet/failed-creates/<request_id>.log —— 越过 reap，事后仍可查。
 * 只读 + 尽力而为：任何异常都不影响失败路径本身。
 */
export function preserveSpawnLogDiagnostics(opts: {
  childDir: string;
  requestId: string;
  homeDir?: string;
  maxChars?: number;
}): string {
  const maxChars = opts.maxChars ?? 1200;
  const src = join(opts.childDir, "logs", "spawn.log");
  let text = "";
  try { text = readFileSync(src, "utf8"); } catch { return ""; }
  // 脱敏：任何凭据形态都不许进 error / 落盘文件
  const redacted = text.replace(/\b(ntok|utok|atok|tok)_[A-Za-z0-9_-]{6,}/g, "$1_[redacted]")
    .replace(/\b(sk-|gsk_|ak-)[A-Za-z0-9_-]{6,}/g, "$1[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer [redacted]");
  const tail = redacted.length > maxChars ? redacted.slice(-maxChars) : redacted;
  try {
    const destDir = join(opts.homeDir ?? process.env.HOME ?? ".", ".anet", "failed-creates");
    mkdirSync(destDir, { recursive: true });
    const dest = join(destDir, `${opts.requestId.replace(/[^A-Za-z0-9._-]/g, "_")}.log`);
    appendFileSync(dest, `--- ${new Date().toISOString()} ${opts.requestId}\n${redacted}\n`, "utf8");
  } catch { /* 诊断落盘失败不影响 create 结果 */ }
  return tail.trim();
}


export type AnetBinFailureCode =
  | "anet_bin_identity"
  | "anet_bin_source"
  | "anet_bin_shape"
  | "anet_bin_permission";

export interface AnetBinError extends Error { anetBinCode?: AnetBinFailureCode }

/** 🔴 消息前缀 `anet_bin_unsafe_path:` **保持不变**。全仓 10 个文件依赖它,
 *  其中 create-node-daemon.test.ts 有 6 条 `toThrow(/anet_bin_unsafe_path.*.../)`。
 *  改前缀会把它们全打断,而那和本次要解决的问题无关。
 *  **机器可读的类别挂在 Error 属性上,不动人读的那一句。** */
function unsafePathHelp(code: AnetBinFailureCode, reason: string, fix: string): AnetBinError {
  const e = new Error(`anet_bin_unsafe_path: ${reason}. Fix: ${fix}`) as AnetBinError;
  e.anetBinCode = code;
  return e;
}

function findPackageJsonDir(start: string): string | null {
  let dir = dirname(start);
  for (;;) {
    try {
      const pkg = join(dir, "package.json");
      statSync(pkg);
      return dir;
    } catch { /* keep walking */ }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function verifyAnetBinIdentity(abs: string): void {
  const pkgDir = findPackageJsonDir(abs);
  if (!pkgDir) {
    throw unsafePathHelp("anet_bin_identity", `not an anet package bin: no package.json above ${abs}`, "re-run via the installed anet command: anet daemon up");
  }
  let pkg: any;
  try {
    pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8"));
  } catch (e: any) {
    throw unsafePathHelp("anet_bin_identity", `not an anet package bin: cannot read package.json (${e?.message || e})`, "reinstall anet: npm i -g @sleep2agi/agent-network@latest");
  }
  if (pkg?.name !== "@sleep2agi/agent-network") {
    throw unsafePathHelp("anet_bin_identity", `not an anet package bin: package name is ${JSON.stringify(pkg?.name)}`, "unset ANET_BIN_ABS and re-run: anet daemon up");
  }

  const binRel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.anet;
  if (binRel) {
    try {
      if (realpathSync(resolve(pkgDir, binRel)) === abs) return;
    } catch { /* fall through to shim marker check */ }
  }

  // Source-tree/dev fallback: bin/anet.cjs is copied verbatim to dist/bin/anet.cjs
  // at build time, but package.json points at the dist path.
  const body = readFileSync(abs, "utf-8");
  if (/[\\/]anet\.cjs$/.test(abs) && body.includes("anet 的 bin 入口垫片") && body.includes("PARSE_FLOOR")) return;

  throw unsafePathHelp("anet_bin_identity", `not an anet package bin: package.json bin.anet does not point at ${abs}`, "unset ANET_BIN_ABS and re-run: anet daemon up");
}

function readPathConf(path: string): PathPin | null {
  try {
    const buf = readFileSync(path, "utf-8");
    const out: Record<string, string> = {};
    for (const line of buf.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.+)\s*$/);
      if (m) out[m[1]] = m[2];
    }
    if (!out.ANET_BIN_ABS) return null;
    return { abs: out.ANET_BIN_ABS, sha256: out.ANET_BIN_SHA256 };
  } catch { return null; }
}

/** §4.2.6 B2 hardened — install-time pin + 5-check (PR #299 BLOCKER #3).
 *  All five gates throw `anet_bin_unsafe_path:<reason>` and fail-fast
 *  the daemon on boot (RFC: better to lose 1 host than fork a poisoned
 *  binary). Non-root owners are allowed by default because nvm/homebrew
 *  installs intentionally place the user's own anet binary outside root
 *  ownership. */
/** Case-aware equality for a realpath round-trip.
 *  POSIX: byte-exact equality (`realpathSync` returns the canonical form
 *    and we require the input to already be that form).
 *  Windows: filesystem is case-insensitive and paths flow through junctions
 *    / short-name aliases, so `realpathSync` can return the same directory
 *    with a different case or resolved junction target. Normalize both via
 *    the win32 path helpers and compare case-folded — this preserves the
 *    "no symlink component" invariant without a false-positive on `C:\Users`
 *    vs `C:\users`. See #1290 for the realpath-on-Windows discussion.
 */
function realpathEquivalent(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();
  }
  return a === b;
}

// #1290 — Windows `statSync().mode` is a value Node SYNTHESIZES from Windows
// file attributes (ReadOnly bit + extension-based execute guess), not the
// actual filesystem ACL. `mode & 0o022` and `mode & 0o111` therefore either
// throw on files that are actually secure (a `.cjs` file that Node maps to
// 0o666 fails the group/other-writable check even though ACLs restrict it
// to Administrators + the current user), or silently accept files that
// aren't (a script pushed there by an unprivileged user gets the same
// 0o666 and passes). Neither direction expresses a real security property
// on Windows.
//
// This flag makes that skip visible + shown once per process, so the fact
// that Windows daemons are running WITHOUT the POSIX-mode supply-chain
// gate is not a silent security regression. An ACL-based Windows
// equivalent (icacls / SDDL check via the same `restrictWindowsAcl`
// pattern that ships in agent-network/src/private-state.ts as of #1137)
// is filed separately as a follow-up.
let _windowsPosixModeCheckWarned = false;
function warnOnceWindowsPosixModeSkipped(warn: (msg: string) => void = console.warn.bind(console)): void {
  if (_windowsPosixModeCheckWarned) return;
  _windowsPosixModeCheckWarned = true;
  warn(
    `[anet-daemon] #1290 — Windows POSIX-mode supply-chain checks ` +
    `(group/other writability, executability) SKIPPED. Node's synthetic ` +
    `st.mode does not reflect Windows filesystem ACLs; enforce with ` +
    `icacls that ANET_BIN_ABS is owned + writable only by trusted principals.`,
  );
}
/** Test-only: reset the once-per-process warning latch so a test can
 *  observe the warning firing on the first Windows-platform call. */
export function _resetWindowsPosixModeWarnLatchForTest(): void {
  _windowsPosixModeCheckWarned = false;
}

/** #1491 — platform-aware default for the ANET path.conf trust root.
 *
 *  POSIX: `/etc/anet-daemon/path.conf` (unchanged — the value that has
 *   shipped since RFC-026 §4.2.6 B2 and that install scripts write).
 *
 *  Windows: `%ProgramData%\anet-daemon\path.conf`, falling back to
 *   `C:\ProgramData\anet-daemon\path.conf` if `PROGRAMDATA` isn't set
 *   (rare — Windows always sets it on interactive sessions, but a
 *   stripped-env service context can lack it). `%ProgramData%` is the
 *   documented Windows location for system-wide daemon config
 *   (equivalent role to `/etc` on POSIX).
 *
 *  Before this fix the POSIX literal was the default on every platform,
 *  so on Windows the default `confPath` pointed at `/etc/anet-daemon/...`
 *  — a path that cannot exist on Windows filesystems and never
 *  resolves. Users had to know about the `ANET_BIN_ABS` +
 *  `ANET_DAEMON_ALLOW_ENV_BIN=1` env fallback (documented per #1291) to
 *  get anywhere. This makes the default do the right thing.
 */
export function defaultPathConf(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    const programData = env.PROGRAMDATA || "C:\\ProgramData";
    return win32.join(programData, "anet-daemon", "path.conf");
  }
  return "/etc/anet-daemon/path.conf";
}

export function loadAndVerifyAnetBin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  let pin: PathPin | null = null;
  const trustRoot = defaultPathConf(env, platform);
  const confPath = env.ANET_DAEMON_PATH_CONF || trustRoot;
  pin = readPathConf(confPath);
  if (!pin && env.ANET_BIN_ABS && env.ANET_DAEMON_ALLOW_ENV_BIN === "1") {
    pin = { abs: env.ANET_BIN_ABS, sha256: env.ANET_BIN_SHA256 };
  }
  if (!pin && env.ANET_BIN_ABS) {
    throw unsafePathHelp("anet_bin_source",
      `ANET_BIN_ABS env fallback disabled (set ANET_DAEMON_ALLOW_ENV_BIN=1 only for Docker/dev/manual ops; production trust root is ${trustRoot})`,
      platform === "win32"
        ? `New-Item -ItemType Directory -Force -Path "${win32.dirname(trustRoot)}" | Out-Null; "ANET_BIN_ABS=<absolute path to anet.cjs>" | Set-Content -Path "${trustRoot}" -Encoding ascii`
        // 🔴 这条命令在 2026-08-30 之前**两处都坏**，而它是 anet_bin_source 唯一给出的修法：
        //   ① **语法就不成立**：`"$(node -e \\"…\\" …)"` 里的 `\\"` 在 `$( )` 内不是转义、是语法错误，
        //      `bash -n` 直接 rc=2 —— 用户粘贴进去只会看到 `syntax error near unexpected token '('`。
        //      改用单引号包 node 脚本，脚本内部才用 `"fs"`，两层引号不再打架。
        //   ② **sudo 盖错了半边**：`install -d /etc/anet-daemon` 没有 sudo，普通用户下 exit 1
        //      （实测 `install: cannot change permissions of '/etc/anet-daemon'`），`&&` 当场断链，
        //      后面的 `sudo tee` **根本不执行**。用户照敲之后 path.conf 依旧不存在。
        //   一条跑不通的修复建议比没有建议更糟：它让人以为自己已经修过了。
        //   realpath 先在 sudo **之前**算好并存进变量 —— 否则 root 环境里 `command -v anet`
        //   可能解析到另一个（或找不到）二进制。
        //   🔴 说明文字走 `#` 注释行、命令各占一行 —— **整条 Fix 都要能 bash -n 过**。
        //   2026-08-31 的教训：我曾把说明直接拼在命令后面（`(no /etc, no sudo)` 里的
        //   括号不配对），整条从 rc=0 变成 rc=2；而当时那条 bash -n 测试只切了我新加的
        //   那半句去验，**结构上看不见自己要防的缺陷**。现在验的是整条 Fix 尾巴。
        //   同 CLI 侧 daemon-capability-display.ts 的结论：说明和命令拼成一句之后，
        //   没有一条能通过 bash -n。
        : "\n# needs root:\nANET_BIN_REAL=\"$(node -e 'console.log(require(\"fs\").realpathSync(process.argv[1]))' \"$(command -v anet)\")\" && sudo install -d -m 0755 /etc/anet-daemon && printf 'ANET_BIN_ABS=%s\\n' \"$ANET_BIN_REAL\" | sudo tee /etc/anet-daemon/path.conf >/dev/null\n# or keep the pin in a file you own (no /etc, no sudo) — put ANET_DAEMON_PATH_CONF in the daemon environment so it survives a restart:\nANET_BIN_REAL=\"$(node -e 'console.log(require(\"fs\").realpathSync(process.argv[1]))' \"$(command -v anet)\")\" && mkdir -p \"$HOME/.anet\" && printf 'ANET_BIN_ABS=%s\\n' \"$ANET_BIN_REAL\" > \"$HOME/.anet/path.conf\" && export ANET_DAEMON_PATH_CONF=\"$HOME/.anet/path.conf\"",
    );
  }
  if (!pin) {
    throw unsafePathHelp("anet_bin_source",
      `no ANET_BIN_ABS resolved from ${confPath}; env fallback is Docker/dev/manual-ops convenience and requires ANET_DAEMON_ALLOW_ENV_BIN=1`,
      platform === "win32"
        ? `New-Item -ItemType Directory -Force -Path "${win32.dirname(trustRoot)}" | Out-Null; "ANET_BIN_ABS=<absolute path to anet.cjs>" | Set-Content -Path "${trustRoot}" -Encoding ascii`
        // 🔴 这条命令在 2026-08-30 之前**两处都坏**，而它是 anet_bin_source 唯一给出的修法：
        //   ① **语法就不成立**：`"$(node -e \\"…\\" …)"` 里的 `\\"` 在 `$( )` 内不是转义、是语法错误，
        //      `bash -n` 直接 rc=2 —— 用户粘贴进去只会看到 `syntax error near unexpected token '('`。
        //      改用单引号包 node 脚本，脚本内部才用 `"fs"`，两层引号不再打架。
        //   ② **sudo 盖错了半边**：`install -d /etc/anet-daemon` 没有 sudo，普通用户下 exit 1
        //      （实测 `install: cannot change permissions of '/etc/anet-daemon'`），`&&` 当场断链，
        //      后面的 `sudo tee` **根本不执行**。用户照敲之后 path.conf 依旧不存在。
        //   一条跑不通的修复建议比没有建议更糟：它让人以为自己已经修过了。
        //   realpath 先在 sudo **之前**算好并存进变量 —— 否则 root 环境里 `command -v anet`
        //   可能解析到另一个（或找不到）二进制。
        //   🔴 说明文字走 `#` 注释行、命令各占一行 —— **整条 Fix 都要能 bash -n 过**。
        //   2026-08-31 的教训：我曾把说明直接拼在命令后面（`(no /etc, no sudo)` 里的
        //   括号不配对），整条从 rc=0 变成 rc=2；而当时那条 bash -n 测试只切了我新加的
        //   那半句去验，**结构上看不见自己要防的缺陷**。现在验的是整条 Fix 尾巴。
        //   同 CLI 侧 daemon-capability-display.ts 的结论：说明和命令拼成一句之后，
        //   没有一条能通过 bash -n。
        : "\n# needs root:\nANET_BIN_REAL=\"$(node -e 'console.log(require(\"fs\").realpathSync(process.argv[1]))' \"$(command -v anet)\")\" && sudo install -d -m 0755 /etc/anet-daemon && printf 'ANET_BIN_ABS=%s\\n' \"$ANET_BIN_REAL\" | sudo tee /etc/anet-daemon/path.conf >/dev/null\n# no-root alternative to try first: only `anet daemon init|start|up` auto-declares the pin, so a daemon started via `anet node start` / pm2 / systemd never receives it. Restart it with:\n# anet daemon start <name>\n\n# or keep the pin in a file you own (no /etc, no sudo) — put ANET_DAEMON_PATH_CONF in the daemon environment so it survives a restart:\nANET_BIN_REAL=\"$(node -e 'console.log(require(\"fs\").realpathSync(process.argv[1]))' \"$(command -v anet)\")\" && mkdir -p \"$HOME/.anet\" && printf 'ANET_BIN_ABS=%s\\n' \"$ANET_BIN_REAL\" > \"$HOME/.anet/path.conf\" && export ANET_DAEMON_PATH_CONF=\"$HOME/.anet/path.conf\"",
    );
  }
  // ① absolute — cross-platform. Was `startsWith("/")` which returned
  //    false for every Windows drive-letter path (`C:\...`), so the
  //    Windows daemon could register + heartbeat + receive doorbells
  //    but silently refused to fork any node. See #1290.
  if (!isAbsolute(pin.abs)) {
    throw unsafePathHelp("anet_bin_shape",
      `not absolute: ${pin.abs}`,
      `export ANET_BIN_ABS=$(node -e "console.log(require('fs').realpathSync(process.argv[1]))" ${quoteSh(pin.abs)})`,
    );
  }
  // ② no symlink path component (realpath equals self). Case-aware on
  //    Windows so a junction- or case-normalized `realpathSync` result
  //    doesn't fail this check on an otherwise-correct absolute path.
  const real = realpathSync(pin.abs);
  if (!realpathEquivalent(real, pin.abs, platform)) {
    throw unsafePathHelp("anet_bin_shape",
      `contains symlink: ${pin.abs} -> ${real}`,
      `export ANET_BIN_ABS=${quoteSh(real)}`,
    );
  }
  verifyAnetBinIdentity(pin.abs);
  const st = statSync(pin.abs);
  if (platform === "win32") {
    // Windows: st.mode is synthetic; POSIX bit checks don't apply. See
    // the docblock on warnOnceWindowsPosixModeSkipped for the rationale +
    // the ACL-based follow-up. Print the visible acknowledgement once
    // and skip ③④⑤ entirely on Windows.
    warnOnceWindowsPosixModeSkipped();
  } else {
    // ③ stat: non-root owner is acceptable for nvm/homebrew/user installs.
    if (st.uid !== 0 && env.ANET_DAEMON_STRICT_ROOT_BIN === "1") {
      throw unsafePathHelp("anet_bin_permission",
        `owner not root (uid=${st.uid})`,
        `sudo chown root:root ${quoteSh(pin.abs)} || unset ANET_DAEMON_STRICT_ROOT_BIN`,
      );
    }
    // ④ not group/other writable
    //
    // 🔴 #1353 —— `chmod go-w` 修的是**结果**,不是原因。若这个二进制是 npm 装的,
    //    它的权限由**安装时那个 shell 的 umask** 决定:npm 以 0777/0666 建文件再由
    //    umask 掩掉,所以 `umask 0002` 恒得 775/664(实测:775 的可执行 + 664 的
    //    package.json 就是这一对的指纹),而 775 & 0o022 !== 0 必然落到这里。
    //    ⇒ chmod 之后**下一次 `npm install -g` 会原样改回去**。持久修法是让安装
    //    发生在 `umask 0022` 下。两条都给,让读的人知道自己在选哪一种。
    if ((st.mode & 0o022) !== 0) {
      const before = (st.mode & 0o777).toString(8);
      const groupWritable = (st.mode & 0o020) !== 0;
      throw unsafePathHelp("anet_bin_permission",
        `writable by group/other (mode=${before})`,
        `chmod go-w ${quoteSh(pin.abs)}` +
        (groupWritable
          ? `   # 立即可用,但若它是 npm 装的,下次 \`npm install -g\` 会按安装时的 umask 改回去;` +
            ` 持久修法是在 \`umask 0022\` 下重装(见 #1353)`
          : ""),
      );
    }
    // ⑤ executable
    if ((st.mode & 0o111) === 0) {
      throw unsafePathHelp("anet_bin_permission", "not executable", `chmod +x ${quoteSh(pin.abs)}`);
    }
  }
  // hash match install-time witness (when provided, REQUIRED to match).
  // Runs on all platforms — sha256 is the strongest cross-platform
  // integrity check we have and does not care about mode bits or ACLs.
  if (pin.sha256) {
    const actual = createHash("sha256").update(readFileSync(pin.abs)).digest("hex");
    if (actual !== pin.sha256) {
      throw new Error(`anet_bin_unsafe_path: sha256 mismatch (install=${pin.sha256.slice(0,8)} vs now=${actual.slice(0,8)})`);
    }
  }
  return pin.abs;
}

// Cached once at module-load time. Throws if unsafe → daemon exits.
// Lazy so unit tests can mock env without firing on import; the cli
// boot path calls this explicitly + stashes the result.
let _anetBinAbs: string | null = null;
export function getAnetBinAbs(): string {
  if (_anetBinAbs) return _anetBinAbs;
  _anetBinAbs = loadAndVerifyAnetBin();
  return _anetBinAbs;
}
export function _resetAnetBinAbsForTest(): void { _anetBinAbs = null; }

// ── §4.2.6 B1 — minimalEnv (filter + fixed-keys-last + throw-on-collision) ──

const SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** #603 — Apple Silicon Homebrew prefix. bun/bunx, tmux and codex land in
 *  /opt/homebrew/bin there, and a daemon running under some other node
 *  (nvm, pkg) has none of them in its execDir — so a daemon-created codex
 *  co-presence node failed its bunx/tmux/codex preflight on macOS. Fixed,
 *  daemon-defined directories (not read from env.PATH), placed before the
 *  system dirs the way a macOS login shell's `brew shellenv` orders them.
 *  darwin only: Linux / Windows children keep SAFE_PATH unchanged. */
const DARWIN_HOMEBREW_PATH = "/opt/homebrew/bin:/opt/homebrew/sbin";
export function safePathFor(platform: NodeJS.Platform): string {
  return platform === "darwin" ? `${DARWIN_HOMEBREW_PATH}:${SAFE_PATH}` : SAFE_PATH;
}
// #1490 — fixed env keys split by platform. Windows children need
// USERPROFILE / HOMEDRIVE / HOMEPATH populated to resolve the home
// directory; POSIX children only need HOME. Both platforms get PATH +
// HOME + LANG. Extra keys passed to minimalEnv must NOT collide with any
// key we own — smuggling USERPROFILE on Windows would let an untrusted
// caller point the child at a different home, so it's fixed there too.
const FIXED_ENV_KEYS_POSIX = new Set(["PATH", "HOME", "LANG"]);
const FIXED_ENV_KEYS_WIN32 = new Set(["PATH", "HOME", "LANG", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP"]);
function fixedEnvKeysFor(platform: NodeJS.Platform): ReadonlySet<string> {
  return platform === "win32" ? FIXED_ENV_KEYS_WIN32 : FIXED_ENV_KEYS_POSIX;
}
// Back-compat export for anything still reading the old constant (kept
// as the union of both sets — matches "what keys minimalEnv WILL fix"
// across all supported platforms, which is what a caller sanity-checking
// the denylist actually wants).
const FIXED_ENV_KEYS = new Set([...FIXED_ENV_KEYS_POSIX, ...FIXED_ENV_KEYS_WIN32]);

/** #1490 — resolve the correct home directory for a spawned child, per
 *  platform. Windows populates USERPROFILE / HOMEDRIVE+HOMEPATH, NOT
 *  HOME — the existing `process.env.HOME!` was undefined-passed-through
 *  and crashed the child on the first path operation. Precedent + comment
 *  in agent-node/src/runtime/grok-child-env.ts:53-58.
 *
 *  Throws when no home can be resolved (rare — stripped env / non-root
 *  container / etc). Fail-closed is correct here: silently forking a
 *  child with an unresolved home leads to the same undefined-path crash
 *  we're trying to eliminate, just later.
 *
 *  Takes env as a parameter (not process.env directly) so the Windows
 *  branch can be exercised on a Linux CI runner via unit test injection —
 *  same testability pattern used by #1290's platform-param plumb-through.
 */
export function resolveChildHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    const home = env.HOME
      || env.USERPROFILE
      || (env.HOMEDRIVE && env.HOMEPATH ? env.HOMEDRIVE + env.HOMEPATH : "");
    if (!home) {
      throw new Error(
        "minimalEnv: cannot resolve Windows child HOME " +
        "(USERPROFILE, HOME, and HOMEDRIVE+HOMEPATH all missing). " +
        "Configure at least USERPROFILE for the daemon service account.",
      );
    }
    return home;
  }
  const home = env.HOME;
  if (!home) {
    throw new Error(
      "minimalEnv: cannot resolve POSIX child HOME (env.HOME missing). " +
      "Ensure the daemon service unit sets HOME.",
    );
  }
  return home;
}

/** #301 nvm fix (issue: spawned child shebang `#!/usr/bin/env node`
 *  finds no node when daemon runs under nvm / pnpm / Bun / custom
 *  installs where node is not in SAFE_PATH). Prepend daemon's own
 *  node bin dir to PATH for spawned children.
 *
 *  Trust root: process.execPath is daemon's own already-resolved
 *  node binary path (boot-time canonicalize, attacker can't change
 *  the running process's own argv0 dirname). NOT trusting env.PATH
 *  (that's C1 attacker surface). So no C1 / PATH-poison regression:
 *  hub-side validateEnvRefs still rejects env_refs:["PATH"] /
 *  ["LD_PRELOAD"] (G7/G8 invariant unchanged) — the only thing we
 *  add is a fixed dir name that the daemon process itself defines.
 */
export function computeChildPath(
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  systemRoot?: string,
): string {
  const execDir = platform === "win32" ? win32.dirname(execPath) : dirname(execPath);
  if (platform === "win32") return systemRoot && win32.isAbsolute(systemRoot)
    ? [execDir, win32.join(systemRoot, "System32"), win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0")].join(";")
    : execDir;
  const safe = safePathFor(platform);
  // Skip prepend if execDir is already a safe-PATH entry
  // (avoid duplicate path; canonical order wins).
  const safeParts = safe.split(":");
  if (safeParts.includes(execDir)) return safe;
  return `${execDir}:${safe}`;
}

/** #648 — daemon 节点 config.json 的字段名。只接受绝对路径数组,不读 PATH,不猜目录。 */
export const DAEMON_EXTRA_PATH_FIELD = "daemonExtraPath";

/** Extra directories follow the fixed PATH, using the platform delimiter. */
let daemonExtraPathDirs: readonly string[] = [];
/** 只给测试把「栽进去的 CLI」放到固定 PATH 之前。生产始终是空的:
 *  daemonExtraPath 仍然追加,配置项不能盖住 /usr/local/bin。 */
let childPathPrefixForTest: readonly string[] = [];

function canonicalExtraDir(raw: string, platform: NodeJS.Platform): string | null {
  const s = raw.trim();
  if (!s || /[\0\r\n]/.test(s)) return null;
  if (platform === "win32") {
    if (s.includes(";")) return null;
    if (!win32.isAbsolute(s)) return null;
    const stripped = s.replace(/[\\/]+$/, "");
    return stripped || s;
  }
  if (!s.startsWith("/") || s.includes(":")) return null;
  return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

/** 只接受字符串数组。相对路径、`~`、含分隔符的条目丢掉。顺序保留,自身去重。 */
export function parseDaemonExtraPath(raw: unknown, platform: NodeJS.Platform = process.platform): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const dir = canonicalExtraDir(item, platform);
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out;
}

export function applyDaemonExtraPath(raw: unknown, platform: NodeJS.Platform = process.platform): readonly string[] {
  daemonExtraPathDirs = parseDaemonExtraPath(raw, platform);
  return daemonExtraPathDirs;
}

/** 测试夹具目录,搜在固定 PATH 之前。空前缀时 minimalEnv 的 PATH 与未设时逐字相同。 */
export function _prependChildPathForTest(raw: unknown, platform: NodeJS.Platform = process.platform): readonly string[] {
  childPathPrefixForTest = parseDaemonExtraPath(raw, platform);
  return childPathPrefixForTest;
}

export function _resetDaemonExtraPathForTest(): void {
  daemonExtraPathDirs = [];
  childPathPrefixForTest = [];
}

function withChildPathTestPrefix(base: string, platform: NodeJS.Platform = process.platform): string {
  if (childPathPrefixForTest.length === 0) return base;
  const separator = platform === "win32" ? ";" : ":";
  return `${childPathPrefixForTest.join(separator)}${separator}${base}`;
}

/** 追加到固定 PATH 之后,并去掉已经在固定 PATH 里的目录。 */
export function appendExtraPath(
  base: string,
  extras: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  const separator = platform === "win32" ? ";" : ":";
  const have = new Set(base.split(separator).filter(Boolean));
  const add: string[] = [];
  for (const raw of extras) {
    const dir = canonicalExtraDir(raw, platform);
    if (!dir || have.has(dir)) continue;
    have.add(dir);
    add.push(dir);
  }
  if (add.length === 0) return base;
  return `${base}${separator}${add.join(separator)}`;
}

export function missingCliCreateError(command: string): string {
  return (
    `missing_cli: 新节点的 PATH 上找不到可用的 ${command} 命令` +
    `(或 \`${command} --version\` 运行失败)。` +
    `把该命令所在目录的绝对路径写进这个 daemon 节点 config.json 的 ${DAEMON_EXTRA_PATH_FIELD}` +
    `(字符串数组),然后重启 daemon。`
  );
}

/** Copied from the daemon's own env (never from `extra`) when set.
 *  USER / LOGNAME: Claude Code on macOS reads its Keychain login by account
 *  = $USER; without it every claude-agent-sdk child answered "Not logged in".
 *  Proxy keys: behind a local proxy the child otherwise connects directly and
 *  the vendor API refuses it (Anthropic: "403 Request not allowed"), while
 *  runtime-readiness — which runs with the daemon env — reports reachable.
 *  No credentials and no runtime-config keys; additions need review and a
 *  set-equality test update. */
export const DAEMON_CHILD_INHERITED_ENV_KEYS = [
  "USER",
  "LOGNAME",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  // Node's built-in fetch ignores the *_PROXY variables unless this is set, so a
  // child forked by a daemon behind a proxy could not reach the Hub (2026-11-09:
  // vdev fork child "fetch failed" → exit 1 while the daemon itself worked).
  "NODE_USE_ENV_PROXY",
] as const;

export function minimalEnv(
  extra: Record<string, string> = {},
  platform: NodeJS.Platform = process.platform,
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const inherited: Record<string, string> = {};
  for (const k of DAEMON_CHILD_INHERITED_ENV_KEYS) {
    const v = parentEnv[k];
    if (typeof v === "string" && v !== "") inherited[k] = v;
  }
  const filtered: Record<string, string> = {};
  const fixedKeys = fixedEnvKeysFor(platform);
  const managedChildKeys = new Set([
    "ANET_MANAGED_NODE_ID",
    "ANET_MANAGED_BOOT_ID",
    "ANET_MANAGED_NODE_DIR",
  ]);
  for (const [k, v] of Object.entries(extra)) {
    if (isReservedEnvKey(k)) {
      throw new Error(`minimalEnv: reserved env key ${k} reached fork (denylist gap — investigate)`);
    }
    if (fixedKeys.has(k)) {
      throw new Error(`minimalEnv: fixed env key ${k} reached fork`);
    }
    if (managedChildKeys.has(k.toUpperCase())) continue;
    filtered[k] = v;
  }
  const home = resolveChildHome(parentEnv, platform);
  // #648 + #6197 — fixed prefix (computeChildPath) first, then daemonExtraPath,
  // then existing daemon-managed isolated CLI bin dirs (e.g. ~/.anet-tools/codex-cli/node_modules/.bin).
  // Not process.env.PATH, and untouched machines stay byte-identical when no managed tool dir exists.
  const childPathWithExtra = appendExtraPath(computeChildPath(platform, process.execPath, parentEnv.SystemRoot || parentEnv.SYSTEMROOT), daemonExtraPathDirs, platform);
  const childPathWithManaged = appendExtraPath(childPathWithExtra, existingManagedRuntimeToolBinDirs(home, platform), platform);
  const base: NodeJS.ProcessEnv = {
    ...inherited,
    ...filtered,
    // The test prefix is empty in production, so this string stays the same.
    PATH: withChildPathTestPrefix(childPathWithManaged, platform),
    HOME: home,
    LANG: parentEnv.LANG || "C.UTF-8",
  };
  if (platform === "win32") {
    // OS/SDK subprocesses need these; never accept them from Hub extra keys.
    const systemRoot = parentEnv.SystemRoot || parentEnv.SYSTEMROOT;
    if (systemRoot) base.SystemRoot = systemRoot;
    for (const key of ["TEMP", "TMP"] as const) if (parentEnv[key]) base[key] = parentEnv[key];
    // #1490 — Windows-only. Node's os.homedir() and most tools read
    // USERPROFILE first; grok / claude / codex CLIs invoked as
    // grandchildren also need HOMEDRIVE+HOMEPATH to resolve %HOMEPATH%
    // in .bat wrappers and legacy Windows APIs.
    base.USERPROFILE = home;
    if (/^[A-Za-z]:/.test(home)) {
      // Standard drive-letter path — split at the 2nd char.
      // C:\Users\alice → HOMEDRIVE=C: HOMEPATH=\Users\alice
      base.HOMEDRIVE = home.slice(0, 2);
      base.HOMEPATH = home.slice(2);
    } else if (home.startsWith("\\\\")) {
      // Never fall back to the OS account's unrelated cloud home.
      const root = win32.parse(home).root;
      base.HOMEDRIVE = root.replace(/[\\/]+$/, "");
      base.HOMEPATH = "\\" + home.slice(root.length);
    }
  }
  return base;
}

// ── §4.2.2 daemon-side spec validators (mirror of create-node-validate) ──
// We duplicate the structural validation here so an attacker who
// compromises hub still can't smuggle a bad spec past the daemon.

// Board #652 — the name rule is shared with the hub: ../shared/node-name.ts (byte-identical
// copy of server/src/shared/node-name.ts, drift-tested). It used to be /^[a-z][a-z0-9_-]{0,63}$/.
// 与 server/src/create-node-validate.ts 同镜像:允许恰好一个 `/` 分隔的 provider/model(OpenCode 共存,
// 桌面向导 0.2.61 起发 `opencode/mimo-v2.5-free`),每段仍是原字符集且不能是纯点段。
const MODEL_SEGMENT = "[a-zA-Z0-9._:\\-]+";
const MODEL_RE = new RegExp(`^${MODEL_SEGMENT}(?:/${MODEL_SEGMENT})?$`);
const MODEL_DOT_ONLY_SEGMENT = /(^|\/)\.+(\/|$)/;
// #1298 — 必须与 agent-network/src/normalize-runtime.ts 的 SUPPORTED_RUNTIME_NAMES
// 逐字一致。两个包之间没有依赖关系（agent-node 不 import agent-network），所以这里
// 只能是一份副本；而副本靠纪律会漂 —— 本仓 im/access-resolve.ts 那对镜像就没有门。
// 因此 runtime-set-parity.test.ts 会跨包 import 两边并断言相等：改了 canonical 而
// 忘了这里，那条测试立刻红并告诉你差哪几个。
//
// 🔴 这个集合不能删。agent-network 的 createCommand 对未知 runtime 走的是
// else 分支（当作 claude-agent-sdk 继续），也就是**静默降级不报错**，所以
// launcher 目前不是权威。让 launcher 走 normalizeRuntimeStrict 是独立的一条。
const VALID_RUNTIMES = new Set([
  "claude-agent-sdk",
  "claude-code-cli",
  "codex-sdk",
  "codex-app-server",
  "grok-build-acp",
  "grok-build-cli",
  "opencode-cli",
  "antigravity-acp",
  "pi-cli",
]);
/** 测试钩子 —— 让 runtime-set-parity.test.ts 能拿到这份副本做跨包等价断言。
 *  只读用途，不要在产品代码里用它绕过 VALID_RUNTIMES 本身的检查。 */
export const _internals = { VALID_RUNTIMES };

const PERMISSION_MODES = new Set(["default", "acceptEdits", "plan", "bypassPermissions"]);

// §4.2.2 daemon-side flag VALUE validator — defense in depth, mirrors
// hub-side validateFlagValue (server/src/create-node-validate.ts). A
// compromised hub or mid-flight tampering could smuggle `maxTurns:
// "DROP TABLE"` or `dangerouslySkipPermissions: "true"` (string!) past
// hub's check; daemon catches it before the value reaches child config
// or fork argv. Per 通信牛 PR #299 BLOCKER #2.
export function validateFlagValueDaemon(k: string, v: unknown): void {
  switch (k) {
    case 'daemonProvider':
      if (!validProviderInitialization(v)) throw new Error('flag_value_invalid:daemonProvider');
      return;
    case "opencodeGeneration":
      if (v !== "v1" && v !== "v2") throw new Error(`flag_value_invalid:${k}:must be v1 or v2`);
      return;
    case "opencodeUnsafeTools":
    case "opencodeNewServer":
      if (typeof v !== "boolean") throw new Error(`flag_value_invalid:${k}:must be boolean`);
      return;
    case "permissionMode":
      if (typeof v !== "string" || !PERMISSION_MODES.has(v)) {
        throw new Error(`flag_value_invalid:${k}:must be default/acceptEdits/plan/bypassPermissions`);
      }
      return;
    case "dangerouslySkipPermissions":
      if (typeof v !== "boolean") throw new Error(`flag_value_invalid:${k}:must be boolean`);
      return;
    case "maxTurns":
      if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 9999) {
        throw new Error(`flag_value_invalid:${k}:must be integer 1..9999`);
      }
      return;
    case "budget":
      if (typeof v !== "number" || !Number.isFinite(v) || (v as number) < 0 || (v as number) > 1000) {
        throw new Error(`flag_value_invalid:${k}:must be number 0..1000`);
      }
      return;
    case "timeout":
      // #605 —— 毫秒(agent-node 就是按毫秒读的),同 hub isValidTimeoutMs:0 或 1000..3_600_000。
      if (!isValidTimeoutMs(v)) {
        throw new Error(`flag_value_invalid:${k}:timeout is in milliseconds: 0 (no limit) or an integer ${TIMEOUT_MS_MIN}..${TIMEOUT_MS_MAX}`);
      }
      return;
    case "copresence":
      if (typeof v !== "boolean") throw new Error(`flag_value_invalid:${k}:must be boolean`);
      return;
    default:
      if (CODEX_CONFIG_ONLY_FLAG_KEYS.has(k)) {
        const fail = validateCodexConfigFlag(k, v, null);
        if (fail) throw new Error(`flag_value_invalid:${k}:${fail.reason}`);
        return;
      }
      throw new Error(`flag_key_unknown:${k}`);
  }
}

export interface DaemonNodeSpec {
  name: string;
  runtime: string;
  model?: string | null;
  flags?: Record<string, unknown>;
  channels?: unknown;
  /** app「新建节点」确认页的工作目录。缺席 = 老行为(落 daemon cwd)。见 child-workdir.ts。 */
  workdir?: string | null;
  /** #6136 — optional Git worktree isolation for the created node. Absent / enabled=false = legacy behavior. */
  git_worktree?: GitWorktreeSpec | null;
}

function kebab(k: string): string { return k.replace(/([A-Z])/g, "-$1").toLowerCase(); }

/** #584 —— hub 的 COPRESENCE_FLAG_RUNTIMES 的副本(两个包之间没有依赖)。 */
const COPRESENCE_FLAG_RUNTIMES_DAEMON: ReadonlySet<string> = new Set(["codex-app-server"]);

/** Mirrors Hub validateFlagsForRuntime; never infer unsafe opt-in from a template. */
export function validateOpenCodeCreateFlags(runtime: string, flags: Record<string, unknown>): void {
  for (const field of ["opencodeGeneration", "opencodeUnsafeTools", "opencodeNewServer"]) {
    if (!Object.prototype.hasOwnProperty.call(flags, field)) continue;
    validateFlagValueDaemon(field, flags[field]);
    if (runtime !== "opencode-cli") throw new Error(`flag_not_applicable_to_runtime:${field}:${runtime}`);
  }
  if (Object.prototype.hasOwnProperty.call(flags, "opencodeUnsafeTools") && flags.opencodeGeneration !== "v2") {
    throw new Error("opencode_unsafe_requires_v2:opencodeUnsafeTools requires explicit opencodeGeneration=v2");
  }
  if (flags.opencodeGeneration === "v2" && flags.opencodeUnsafeTools !== true) {
    throw new Error("opencode_v2_requires_unsafe_opt_in:V2 preview enables every local tool; trusted tasks only. Explicit opencodeUnsafeTools=true required.");
  }
  if (Object.prototype.hasOwnProperty.call(flags, "opencodeNewServer") && flags.opencodeGeneration !== "v2") {
    throw new Error("opencode_new_server_requires_v2:opencodeNewServer requires explicit opencodeGeneration=v2");
  }
}

/** Mirrors Hub validateOpenCodeV2ProviderModel. Unsafe opt-in throws first. */
export function validateOpenCodeV2ProviderModelDaemon(spec: Pick<DaemonNodeSpec, "runtime" | "model" | "flags">): void {
  const flags = spec.flags || {};
  if (spec.runtime !== "opencode-cli") return;
  if (flags.opencodeGeneration !== "v2" || flags.opencodeUnsafeTools !== true) return;
  const model = spec.model;
  const native = typeof model === "string"
    && model.length > 0
    && model.length <= 100
    && MODEL_RE.test(model)
    && !MODEL_DOT_ONLY_SEGMENT.test(model)
    && model.includes("/")
    && model.indexOf("/") === model.lastIndexOf("/");
  if (!native) {
    throw new Error("opencode_v2_requires_provider_model:OpenCode V2 uses the installed OpenCode provider/model (exactly one slash). This API does not take an anet provider preset.");
  }
}

/**
 * #584 —— 把 node_spec.flags 拆成「写进子节点 config 的那份」和「建节点时的开关」。
 *
 * `flags.copresence` 不是 agent 的运行参数,是建节点时的开关(app 向导「Codex（TUI 共存）」):
 * true ⇒ 子节点 config 顶层写 `codexCopresence: true`,这是 `anet node start` 唯一会读的那个字段
 * (agent-network/src/codex-copresence-profile.ts codexCopresenceRequested)。daemon 不跑
 * `anet node create`,所以 CLI 的 codexCopresenceCreateFields 走不到 —— 这里是它在 daemon 侧的对应物。
 * 不拆出来的话,它会躺在 config.flags 里,任何人都不读,节点照样无头起来。
 */
export function childConfigFieldsFromSpec(spec: Pick<DaemonNodeSpec, "runtime" | "flags">): {
  flags: Record<string, unknown>;
  codexCopresence?: true;
  codexCopresenceFullAccess?: true;
  opencodeGeneration?: "v1" | "v2";
  opencodeMode?: "copresence";
} {
  const flags: Record<string, unknown> = { ...(spec.flags || {}) };
  delete flags.daemonProvider;
  validateOpenCodeCreateFlags(spec.runtime, flags);
  for (const [k, v] of Object.entries(flags)) {
    if (!CODEX_CONFIG_ONLY_FLAG_KEYS.has(k)) continue;
    const fail = validateCodexConfigFlag(k, v, spec.runtime);
    if (fail) throw new Error(`flag_value_invalid:${k}:${fail.reason}`);
  }
  const generation = flags.opencodeGeneration;
  delete flags.opencodeGeneration;
  delete flags.opencodeNewServer;
  const wanted = flags.copresence === true;
  delete flags.copresence;
  const fullAccessOpt = flags.copresenceFullAccess;
  delete flags.copresenceFullAccess;
  if (wanted && spec.runtime === "codex-app-server") {
    applyCodexCopresenceFlagDefaults(flags);
  }
  const fullAccess = wanted && spec.runtime === "codex-app-server" && fullAccessOpt !== false;
  const codexExtras = {
    ...(wanted && spec.runtime === "codex-app-server" ? { codexCopresence: true as const } : {}),
    ...(fullAccess ? { codexCopresenceFullAccess: true as const } : {}),
  };
  if (generation === "v1" || generation === "v2") {
    return { flags, opencodeGeneration: generation, ...(generation === "v2" ? { opencodeMode: "copresence" as const } : {}), ...codexExtras };
  }
  return { flags, ...codexExtras };
}

function hasSessionSourceReference(value: unknown): boolean {
  return !!value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "source_ref");
}

export function buildAnetArgsDaemon(spec: DaemonNodeSpec): string[] {
  if (hasSessionSourceReference(spec) || hasSessionSourceReference(spec.flags)) {
    throw new Error("session_source_unsupported");
  }
  for (const field of ["opencodeGeneration", "opencodeUnsafeTools", "opencodeNewServer"]) {
    if (Object.prototype.hasOwnProperty.call(spec, field)) throw new Error(`flag_location_invalid:${field}:use node_spec.flags`);
  }
  {
    // #652 — same rule as the hub. The hub forwards the trimmed name, so anything that
    // is not already in its normalized form here did not come through a current hub.
    const r = checkNodeName(spec.name);
    if (!r.ok) throw new Error(`node_name_invalid:${r.error}:${r.message}`);
    if (r.name !== spec.name) throw new Error("node_name_invalid:not_normalized");
  }
  if (!VALID_RUNTIMES.has(spec.runtime)) throw new Error("runtime_invalid");
  if (spec.model !== undefined && spec.model !== null &&
      (spec.model.length === 0 || spec.model.length > 100 || !MODEL_RE.test(spec.model) || MODEL_DOT_ONLY_SEGMENT.test(spec.model))) throw new Error("model_invalid");
  if (Array.isArray(spec.channels) && spec.channels.length > 0) throw new Error("channels_not_supported_in_p1");
  if (spec.flags?.daemonProvider !== undefined && (spec.runtime !== 'codex-app-server' || spec.flags.copresence !== true)) {
    throw new Error('flag_not_applicable_to_runtime:daemonProvider');
  }
  if (spec.flags?.daemonProvider !== undefined && (!validProviderInitialization(spec.flags.daemonProvider)
    || spec.model !== spec.flags.daemonProvider.model)) throw new Error('provider_create_model_mismatch');
  const args: string[] = ["node", "create", spec.name, "--runtime", spec.runtime];
  if (spec.model) args.push("--model", spec.model);
  validateOpenCodeCreateFlags(spec.runtime, spec.flags || {});
  validateOpenCodeV2ProviderModelDaemon(spec);
  parseGitWorktreeSpec(spec.git_worktree);
  for (const [k, v] of Object.entries(spec.flags || {})) {
    const allowed = [
      "permissionMode", "dangerouslySkipPermissions", "maxTurns", "budget", "timeout",
      "copresence", "opencodeGeneration", "opencodeUnsafeTools", "opencodeNewServer",
      "daemonProvider",
      ...CODEX_CONFIG_ONLY_FLAG_KEYS,
    ];
    if (!allowed.includes(k)) {
      throw new Error(`flag_key_unknown:${k}`);
    }
    // §4.2.2 daemon double-layer: defense in depth (per 通信牛 PR
    // #299 BLOCKER #2). hub already filters, but a compromised hub
    // could smuggle `maxTurns: "DROP TABLE"` etc; we type/range
    // check before String() coerces into argv.
    validateFlagValueDaemon(k, v);
    if (k === "opencodeUnsafeTools") { if (v === true) args.push("--opencode-unsafe-tools"); continue; }
    if (k === "opencodeNewServer") { if (v === true) args.push("--opencode-new-server"); continue; }
    if (k === "copresence") {
      // #584 —— 同 hub validateFlagsForRuntime:别的 runtime 收下它而不生效 = 又一个静默无头。
      if (!COPRESENCE_FLAG_RUNTIMES_DAEMON.has(spec.runtime)) throw new Error(`flag_not_applicable_to_runtime:${k}:${spec.runtime}`);
      if (v === true) args.push("--copresence");   // CLI 的布尔开关,不吃值
      continue;
    }
    if (CODEX_CONFIG_ONLY_FLAG_KEYS.has(k) || k === 'daemonProvider') continue;
    args.push(`--${kebab(k)}`, String(v));
  }
  return args;
}

// §4.4.7 — duplicate of hub serializeEnvLocal (same escape rules).
// Board #638 — the text is written to `<node dir>/secrets.env`, the file
// agent-node loads at start. The old unread dotenv name is not used.
export function serializeEnvLocalDaemon(env: Record<string, string>): string {
  return Object.entries(env).map(([k, v]) => {
    const esc = String(v)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r");
    return `${k}="${esc}"`;
  }).join("\n") + "\n";
}

/** Board #638 — write the create-time env blob to the file agent-node loads. 0600 via atomicWritePrivateText. */
export function writeChildSecretsEnv(
  childWorkDir: string,
  nodeName: string,
  blob: Record<string, string>,
  serialize: (env: Record<string, string>) => string,
): void {
  const envFile = join(childWorkDir, ".anet", "nodes", nodeName, NODE_SECRETS_FILE_NAME);
  atomicWritePrivateText(envFile, serialize(blob));
}

// ── §2.5 step 3 — handle SSE doorbell ──────────────────────────────
// Caller (cli.ts SSE handler) invokes this when an SSE event of
// type=create_node arrives. We pull the request from hub, run +
// wait for child, then ack.

export interface CreateNodeDeps {
  callCommHub: (tool: string, args: Record<string, unknown>) => Promise<any>;
  workDir: string;                     // §4.2.3 WORK_DIR enforced cwd
  hubUrl: string;                       // daemon propagates its hub to child via global config
  providerScope?: { alias: string; networkId: string; daemonId: string };
  log: (msg: string) => void;
  warn: (msg: string) => void;
  serializeEnvLocal: (env: Record<string, string>) => string;
  // §4.2 belt-and-suspenders: hub already filters runtime via the
  // daemon_capabilities.allowed_runtimes snapshot, but daemon repeats
  // the check using its own config — if hub is compromised or stale,
  // daemon still refuses runtimes the host operator hasn't whitelisted.
  // null/empty = accept any in the global enum (P1 default).
  allowedRuntimes?: ReadonlyArray<string> | null;
  /** 测试用。缺省就是真的 spawn(stdio ignore + detached)。 */
  spawnChild?: (
    bin: string,
    args: string[],
    opts: { cwd: string; env: NodeJS.ProcessEnv },
  ) => {
    pid?: number;
    stdin?: { destroy(): void } | null;
    stdout?: { destroy(): void } | null;
    stderr?: { destroy(): void } | null;
    once(event: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
    unref(): void;
  };
  /** 测试用。缺省 5000,与生产的能力检查等待相同。 */
  capabilityCheckMs?: number;
  /** Optional platform/env overrides for Windows simulation unit tests (defaults to process.platform / process.env). */
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

interface PendingCreateRequest {
  request_id?: unknown;
}

interface ListPendingCreateRequestsResult {
  ok?: boolean;
  error?: string;
  requests?: PendingCreateRequest[];
  clone_requests?: PendingCreateRequest[];
}

export interface ReconcilePendingCreateRequestsDeps {
  callCommHub: (tool: string, args: Record<string, unknown>) => Promise<any>;
  handleCreateNodeDoorbell: (event: { request_id: string }) => Promise<void>;
  /** Hub #938 — pending clone rows come back beside create rows. Absent on older hubs. */
  handleCloneNodeDoorbell?: (event: { request_id: string }) => Promise<void>;
  recentlyHandledRequestIds?: Set<string>;
  log: (msg: string) => void;
  warn: (msg: string) => void;
}

export async function reconcilePendingCreateRequestsOnConnect(
  deps: ReconcilePendingCreateRequestsDeps,
): Promise<void> {
  const res: ListPendingCreateRequestsResult = await deps.callCommHub("list_my_pending_create_requests", {});
  if (!res?.ok) {
    deps.warn(`[create-node] pending reconcile failed: ${res?.error || "unknown"}`);
    return;
  }
  const requests = Array.isArray(res.requests) ? res.requests : [];
  let handled = 0;
  for (const row of requests) {
    const requestId = typeof row?.request_id === "string" ? row.request_id : "";
    if (!requestId) continue;
    if (deps.recentlyHandledRequestIds?.has(requestId)) continue;
    deps.recentlyHandledRequestIds?.add(requestId);
    try {
      await deps.handleCreateNodeDoorbell({ request_id: requestId });
      handled += 1;
    } catch (e: any) {
      deps.recentlyHandledRequestIds?.delete(requestId);
      deps.warn(`[create-node] pending reconcile handler failed for ${requestId}: ${e?.message || e}`);
    }
  }
  const clones = Array.isArray(res.clone_requests) ? res.clone_requests : [];
  if (clones.length > 0 && !deps.handleCloneNodeDoorbell) {
    deps.warn(`[clone-node] ${clones.length} pending clone request(s) not replayed (no clone handler)`);
  }
  for (const row of clones) {
    const requestId = typeof row?.request_id === "string" ? row.request_id : "";
    if (!requestId || !deps.handleCloneNodeDoorbell) continue;
    if (deps.recentlyHandledRequestIds?.has(requestId)) continue;
    deps.recentlyHandledRequestIds?.add(requestId);
    try {
      await deps.handleCloneNodeDoorbell({ request_id: requestId });
      handled += 1;
    } catch (e: any) {
      deps.recentlyHandledRequestIds?.delete(requestId);
      deps.warn(`[clone-node] pending reconcile handler failed for ${requestId}: ${e?.message || e}`);
    }
  }
  if (handled > 0) deps.log(`[create-node] pending reconcile handled ${handled} request(s)`);
}

/** The daemon's Hub for a spawned `anet node start`. 2026-11-17: the child used
 *  to find it through the user's own ~/.anet/config.json, which this daemon
 *  rewrote on every create/clone (`ensureGlobalAnetConfig`). On a machine whose
 *  CLI is logged into a different Hub — the desktop App's local daemon next to a
 *  cloud login — that silently repointed the user's `anet` at the local Hub (and a
 *  missing or unreadable file was replaced by `{hub}` alone). The child profile
 *  already carries `hub`; the CLI also reads COMMHUB_URL before the global file,
 *  so the daemon passes it in the child env and never writes the user's config. */
export function daemonChildCliEnv(hubUrl: string, platform: NodeJS.Platform = process.platform, parentEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return minimalEnv(hubUrl ? { COMMHUB_URL: hubUrl } : {}, platform, parentEnv);
}

// #1861: even a daemonExtraPath hit must be safe before becoming an absolute override.
function trustedGrokOnPath(command: string, path: string, onBlocked?: () => void): string | null {
  const file = resolveOnPathReal(command, path);
  if (!file || inspectGrokBinary(file) === "trusted") return file;
  onBlocked?.();
  return null;
}

export function daemonReadinessDeps() {
  const deps = realReadinessDeps({ childEnv: minimalEnv() });
  const original = deps.resolveOnPath;
  deps.resolveOnPath = (bin, path) => bin === "grok" ? trustedGrokOnPath(bin, path) : original(bin, path);
  return deps;
}

// Only child-scoped envs enter here. Never merge the supervisor's GROK_* variables.
export function isDaemonGrok(runtime: unknown) {
  return runtime === "grok-build-acp" || runtime === "grok-build-cli";
}

export async function prepareDaemonGrok(env: NodeJS.ProcessEnv, pin?: unknown) {
  const hint = "检查 ~/.local/bin/grok 或 ~/.grok/bin/grok 的执行权限、所有者及目录组/其他用户写权限";
  try {
    let blocked = false;
    const choice = resolveGrokBinary({
      env: { HOME: env.HOME, USERPROFILE: env.USERPROFILE, PATH: env.PATH },
      config: { grokBinary: typeof pin === "string" ? pin : undefined },
      platform: process.platform,
      inspect(file) {
        const verdict = inspectGrokBinary(file);
        if (verdict === "untrusted") blocked = true;
        return verdict;
      },
      resolveOnPath(command, path) {
        return trustedGrokOnPath(command, path, () => { blocked = true; });
      },
    });
    if (!choice.binary) {
      return { error: (blocked ? "untrusted_grok" : "missing_cli") + ": " + choice.warning + ". " + hint };
    }
    env.GROK_BINARY = choice.binary;
    const probe = await execVersionReal(choice.binary, env, STEP_TIMEOUT_MS);
    if (probe.kind === "error") return { error: "grok_version_failed: 请检查 grok --version。 " + hint };
    // Like requiredCliStatus, a timeout is inconclusive. Keep the same path for launch.
    return { binary: choice.binary, status: probe.kind === "timeout" ? "unknown" as const : "found" as const };
  } catch {
    return { error: "grok_resolution_failed: " + hint };
  }
}

interface GetCreateRequestResult {
  ok: boolean;
  error?: string;
  request_id?: string;
  node_spec?: DaemonNodeSpec;
  child_token?: string;
  env_blob?: Record<string, string>;
  clone?: { source_alias?: string };
  network_id?: string;
}

/** #596 — a codex co-presence launcher (`anet node start` on a codexCopresence
 *  config) that has already ended at the +5 s check: did it START the node?
 *  Yes only when it exited 0 AND its identity marker is on disk (the marker is
 *  written before any tmux session exists, and every session carries it).
 *  Anything else — non-zero (e.g. 3 = needs codex login), a signal, an exit we
 *  never observed, or a 0 without a marker — is a failed start. */
export function copresenceLauncherVerdict(
  exit: { code: number | null; signal: NodeJS.Signals | null } | null,
  markerOnDisk: boolean,
): { started: true } | { started: false; how: string } {
  if (exit && exit.code === 0 && !exit.signal && markerOnDisk) return { started: true };
  const how = !exit ? "exit not observed" : exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
  return { started: false, how: markerOnDisk ? how : `${how}, no identity marker written` };
}

export async function handleCreateNodeDoorbell(
  event: { request_id: string },
  deps: CreateNodeDeps,
): Promise<void> {
  const { request_id } = event;
  const req: GetCreateRequestResult = await deps.callCommHub("get_create_request", { request_id });
  if (req?.error === "clone_request") {
    // A clone row must stay pending for handleCloneNodeDoorbell. Acking it
    // failed here would revoke the new token.
    deps.warn(`[create-node] ${request_id} is a clone request; not acking from the create handler`);
    return;
  }
  if (!req?.ok || !req.node_spec || !req.child_token) {
    deps.warn(`[create-node] get_create_request failed: ${req?.error || "unknown"}`);
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: req?.error || "get_failed",
    }).catch(() => {});
    return;
  }

  // #4150: until authenticated source grants are wired, never reinterpret a
  // source operation as ordinary creation, including null/empty placeholders.
  // This precedes CLI probes, directory preparation, config writes and spawn.
  if (hasSessionSourceReference(req) || hasSessionSourceReference(req.node_spec)
    || hasSessionSourceReference(req.node_spec.flags)) {
    await deps.callCommHub("ack_create_request", {
      request_id, status: "rejected", error: "session_source_unsupported",
    }).catch(() => {});
    return;
  }

  // §4.2 daemon-side runtime allowlist fallback (belt-and-suspenders;
  // hub already enforces, this catches hub-bypass / compromised-hub).
  const targetPlatform = deps.platform ?? process.platform;
  const targetEnv = deps.env ?? process.env;
  const windowsRefusal = windowsCreateNodeRefusalError(req.node_spec, targetPlatform, targetEnv);
  if (windowsRefusal) {
    await deps.callCommHub("ack_create_request", { request_id, status: "rejected", error: windowsRefusal }).catch(() => {});
    return;
  }
  if (deps.allowedRuntimes && deps.allowedRuntimes.length > 0 &&
      !deps.allowedRuntimes.includes(req.node_spec.runtime)) {
    deps.warn(`[create-node] runtime '${req.node_spec.runtime}' not in daemon's allowed_runtimes: [${deps.allowedRuntimes.join(",")}]`);
    await deps.callCommHub("ack_create_request", {
      request_id, status: "rejected", error: `runtime_not_in_local_allowlist: ${req.node_spec.runtime}`,
    }).catch(() => {});
    return;
  }

  let args: string[];
  try {
    args = buildAnetArgsDaemon(req.node_spec);
  } catch (e: any) {
    deps.warn(`[create-node] spec rejected by daemon-side validate: ${e?.message || e}`);
    await deps.callCommHub("ack_create_request", {
      request_id, status: "rejected", error: `validate: ${e?.message || e}`,
    }).catch(() => {});
    return;
  }
  if (req.node_spec.flags?.daemonProvider && !deps.providerScope) {
    await deps.callCommHub('ack_create_request', { request_id, status: 'rejected', error: 'provider_create_scope_unavailable' }).catch(() => {});
    return;
  }

  // #648 — missing_cli 在写 config 和 spawn 之前拒绝。判据与就绪自检同一函数,
  // PATH 与下面的 spawn 都来自 minimalEnv()。超时(unknown)不在这里拒绝。
  let sharedOpenCodeServerForCreate: ReturnType<typeof readHostSharedOpenCodeServer>;
  try {
    if (req.node_spec.runtime === "opencode-cli" && req.node_spec.flags?.opencodeGeneration === "v2") {
      sharedOpenCodeServerForCreate = readHostSharedOpenCodeServer(join(
        resolveChildHome(process.env, process.platform), ".anet", "opencode-shared-server.json"));
    }
  } catch (error: any) {
    if (req.node_spec.flags?.opencodeNewServer !== true) {
      await deps.callCommHub("ack_create_request", { request_id, status: "rejected",
        error: `shared_opencode_registry: ${error?.message || error}` }).catch(() => {});
      return;
    }
    // An explicit node-owned Server does not depend on the shared service.
    // Keep using the registered client when valid; otherwise the ordinary
    // CLI/version gates below must independently qualify the local binary.
    deps.warn("[create-node] ignoring invalid shared OpenCode registry for explicit new Server");
  }
  const childEnvForCli = withHostOpenCodeV2ClientPath(
    daemonChildCliEnv(deps.hubUrl) as Record<string, string | undefined>, sharedOpenCodeServerForCreate);
  const requestedOpenCodeGeneration = req.node_spec.flags?.opencodeGeneration;
  const grok = isDaemonGrok(req.node_spec.runtime) ? await prepareDaemonGrok(childEnvForCli) : undefined;
  if (grok?.error) {
    await deps.callCommHub("ack_create_request", { request_id, status: "rejected", error: grok.error }).catch(() => {});
    return;
  }
  const cliStatus = grok?.binary ? { cli: grok.status, command: "grok" } : await requiredCliStatus(
    req.node_spec.runtime,
    childEnvForCli.PATH ?? "",
    childEnvForCli,
    { resolveOnPath: resolveOnPathReal, execVersion: execVersionReal, platform: targetPlatform },
    STEP_TIMEOUT_MS,
    // #1611 — 显式 v1/v2：按 PATH 顺序找第一个「该代际接受」的候选，
    // 而不是 PATH 第一命中。同机装了两份 opencode 时，第一命中经常是另一代。
    requestedOpenCodeGeneration === "v1" || requestedOpenCodeGeneration === "v2"
      ? (version) => version !== undefined && isAcceptedOpencodeVersionFor(requestedOpenCodeGeneration, version)
      : undefined,
  );
  if (cliStatus.cli === "missing" && cliStatus.command) {
    const error = missingCliCreateError(cliStatus.command);
    deps.warn(`[create-node] ${error}`);
    await deps.callCommHub("ack_create_request", {
      request_id, status: "rejected", error: error.slice(0, 800),
    }).catch(() => {});
    return;
  }
  // Explicit v1/v2 must match an accepted install of that generation.
  // Omitted generation stays legacy V1. Timeout (cli=unknown) does not reject.
  const generationMismatch = opencodeExplicitGenerationMismatch(
    req.node_spec.flags?.opencodeGeneration,
    cliStatus,
  );
  if (generationMismatch) {
    deps.warn(`[create-node] ${generationMismatch}`);
    await deps.callCommHub("ack_create_request", {
      request_id, status: "rejected", error: generationMismatch.slice(0, 800),
    }).catch(() => {});
    return;
  }

  // Resolve anet binary (install-time pin, never PATH lookup at runtime)
  let anetBin: string;
  try {
    anetBin = getAnetBinAbs();
  } catch (e: any) {
    deps.warn(`[create-node] anet_bin_unsafe_path: ${e?.message || e}`);
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: `bin: ${e?.message || e}`,
    }).catch(() => {});
    return;
  }

  // Ensure WORK_DIR exists
  try { mkdirSync(deps.workDir, { recursive: true, mode: 0o700 }); } catch { /* ok */ }

  // #652 — the alias may be Chinese / Unicode; the directory under .anet/nodes/ is ASCII.
  // Names the old rule accepted keep their old directory (= the name), so nothing moves.
  // With a workdir (the app sends `<root>/<folder>`), a non-legacy name's dir is that folder
  // name, so what the wizard showed is what lands on disk (child-dir-name.ts).
  let childDirName = childDirNameForCreate(req.node_spec.name, req.node_spec.workdir);

  // 这个子节点的 .anet 根 = spawn cwd。请求带了 workdir 就用它(校验 + 0700 创建 +
  // 「里面不能住着别的节点」),否则沿用 daemon cwd —— 与改动前逐字相同。
  // #6136: when git_worktree.enabled === true, create an isolated Git worktree
  // outside the source repo and point childWorkDir at it; any later failure rolls
  // back both the worktree directory and newly created branch automatically.
  let childWorkDir = deps.workDir;
  let createdWorktree: PreparedGitWorktree | null = null;
  let worktreeRolledBack = false;
  const createdNodeName = req.node_spec.name;
  const rollbackCreatedWorktree = async (reason: string): Promise<void> => {
    if (!createdWorktree || worktreeRolledBack) return;
    worktreeRolledBack = true;
    try {
      forgetChildWorkdir(deps.workDir, createdNodeName);
    } catch { /* best-effort */ }
    const rb = await rollbackGitWorktree(createdWorktree);
    if (rb.ok) {
      deps.log(`[create-node] rolled back git worktree (${reason}): path=${createdWorktree.worktreePath} branch=${createdWorktree.branch}`);
    } else {
      deps.warn(`[create-node] git worktree rollback incomplete (${reason}): ${rb.errors.join("; ")}`);
    }
  };

  const worktreeSpec = parseGitWorktreeSpec(req.node_spec.git_worktree);
  const rawWorkdir = req.node_spec.workdir;
  if (worktreeSpec) {
    const workdirEnv = {
      home: resolveChildHome(process.env, process.platform),
      platform: process.platform,
    };
    let sourceDir = deps.workDir;
    if (rawWorkdir !== undefined && rawWorkdir !== null) {
      try {
        sourceDir = expandWorkdir(rawWorkdir, workdirEnv);
      } catch (e: any) {
        const msg = e instanceof WorkdirError ? e.message : `workdir_invalid:${e?.message || e}`;
        deps.warn(`[create-node] git_worktree source workdir rejected: ${msg}`);
        await deps.callCommHub("ack_create_request", {
          request_id, status: "rejected", error: `validate: ${msg}`.slice(0, 800),
        }).catch(() => {});
        return;
      }
    }
    try {
      createdWorktree = await prepareGitWorktree({
        sourceDir,
        nodeName: req.node_spec.name,
        spec: worktreeSpec,
        workdirEnv,
      });
      childWorkDir = createdWorktree.worktreePath;
      childDirName = childDirNameForCreate(req.node_spec.name, childWorkDir);
      deps.log(`[create-node] git worktree ready: path=${createdWorktree.worktreePath} branch=${createdWorktree.branch} source=${createdWorktree.sourceRepo}`);
    } catch (e: any) {
      const msg = e instanceof GitWorktreeError ? e.message : `git_worktree_add_failed: ${e?.message || e}`;
      deps.warn(`[create-node] git worktree rejected: ${msg}`);
      await deps.callCommHub("ack_create_request", {
        request_id, status: "rejected", error: `validate: ${msg}`.slice(0, 800),
      }).catch(() => {});
      return;
    }
  } else if (rawWorkdir !== undefined && rawWorkdir !== null) {
    try {
      childWorkDir = prepareChildWorkdir(rawWorkdir, childDirName, {
        home: resolveChildHome(process.env, process.platform),
        platform: process.platform,
      });
      // Lookups later go by the registered (realpath) workdir; derive from the same string.
      childDirName = childDirNameForCreate(req.node_spec.name, childWorkDir);
      deps.log(`[create-node] child workdir: ${childWorkDir}`);
    } catch (e: any) {
      const msg = e instanceof WorkdirError ? e.message : `workdir_invalid:${e?.message || e}`;
      deps.warn(`[create-node] workdir rejected: ${msg}`);
      await deps.callCommHub("ack_create_request", {
        request_id, status: "rejected", error: `validate: ${msg}`.slice(0, 800),
      }).catch(() => {});
      return;
    }
  }

  // The child learns the Hub from its profile + COMMHUB_URL (daemonChildCliEnv); never from the user's ~/.anet/config.json.

  // V2 co-presence must use the OpenCode model and provider already configured
  // on this machine. #2567's format gate (exactly one slash) already ran in
  // buildAnetArgsDaemon and rejects a missing or malformed model before this
  // check. A present model that does not match the machine config is rejected
  // here, before the node config is written. It is not replaced with a preset.
  let alignedOpenCode: OpenCodeConfiguredSelection | undefined;
  const openCodeV2Create = req.node_spec.runtime === "opencode-cli"
    && req.node_spec.flags?.opencodeGeneration === "v2"
    && req.node_spec.flags?.opencodeUnsafeTools === true;
  if (openCodeV2Create) {
    try {
      const homeDir = resolveChildHome(process.env, process.platform);
      alignedOpenCode = readOpenCodeConfiguredSelection({
        projectDir: childWorkDir,
        homeDir,
        xdgConfigHome: process.env.XDG_CONFIG_HOME,
      });
      const requested = typeof req.node_spec.model === "string" && req.node_spec.model.trim()
        ? req.node_spec.model.trim()
        : undefined;
      assertOpenCodeV2RequestedModel(alignedOpenCode, requested);
      const blob = req.env_blob ?? {};
      for (const name of alignedOpenCode.credentialEnv) {
        if (typeof blob[name] !== "string" || blob[name].length === 0) {
          throw new OpenCodeV2AlignError(
            "opencode_v2_provider_credential_missing",
            `OpenCode provider ${JSON.stringify(alignedOpenCode.providerId)} requires ${name}, which was not in the create env. The value is not printed.`,
          );
        }
      }
      deps.log(`[create-node] OpenCode V2 model ${alignedOpenCode.model} matches this machine's OpenCode config`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.warn(`[create-node] ${message}`);
      await rollbackCreatedWorktree("opencode_v2_align_failed");
      await deps.callCommHub("ack_create_request", {
        request_id, status: "rejected", error: `validate: ${message}`.slice(0, 800),
      }).catch(() => {});
      return;
    }
  }

  // Step 1 — write child config.json directly.
  //
  // P1 simplification: we bypass `anet node create` (which requires a
  // user-login utok in global config + would mint its own ntok we'd
  // overwrite anyway). Hub already minted the child-ntok via the
  // create_node MCP tool path; we just write a minimal but complete
  // per-node config and let `anet node start` boot from it.
  //
  // The `args` array (validated by buildAnetArgsDaemon) is the source
  // of truth for runtime/model/flags — we map it back to config keys.
  // F2 security: args were already structurally validated; this map
  // is a JSON write, no shell.
  const childDir = join(childWorkDir, ".anet", "nodes", childDirName);
  // #652 — two different aliases can map to the same derived directory (hash collision,
  // or `MyBot` / `mybot`). Re-creating the SAME alias (retry) overwrites as before; a
  // directory holding ANOTHER alias is refused instead of having its config replaced.
  {
    let existingAlias: unknown;
    try {
      const prev = JSON.parse(readFileSync(join(childDir, "config.json"), "utf-8"));
      existingAlias = prev?.alias ?? prev?.node_name;
    } catch { /* no config yet */ }
    if (existingAlias !== undefined && existingAlias !== req.node_spec.name) {
      const msg = `node_dir_taken: ${join(".anet", "nodes", childDirName)} in ${childWorkDir} already holds node "${String(existingAlias).slice(0, 80)}"`;
      deps.warn(`[create-node] ${msg}`);
      await rollbackCreatedWorktree("node_dir_taken");
      await deps.callCommHub("ack_create_request", {
        request_id, status: "rejected", error: `validate: ${msg}`.slice(0, 800),
      }).catch(() => {});
      return;
    }
  }
  // OpenCode creates and validates each path component without following
  // symlinks inside writeCreatedOpencodeProfile, before any token is written.
  if (req.node_spec.runtime !== "opencode-cli") {
    try { mkdirSync(childDir, { recursive: true, mode: 0o700 }); } catch { /* ok */ }
  }
  // #5152 —— 新节点默认带浏览器能力：把 SKILL.md（.agents/skills + .claude/skills）与
  // 不可绕过的 wrapper（.anet/bin/browser-use，平台参数已内置）铺进子节点的 workdir。
  // best-effort：铺不上只 warn，不让建节点失败（这是默认能力，不是前置条件）。
  // #6136: for git worktrees, install under childDir (`.anet/nodes/<dir>`) rather than the
  // worktree root so `.agents/` and `.claude/` do not dirty `git status`.
  try {
    const { installBrowserUseSkill } = await import("./browser-use-skill.js");
    const skillTarget = createdWorktree ? childDir : (childWorkDir ?? childDir);
    installBrowserUseSkill(skillTarget, { platform: process.platform });
    deps.log(`[create-node] browser-use skill installed under ${skillTarget}`);
  } catch (e: any) {
    deps.warn(`[create-node] browser-use skill skipped: ${e?.message ?? e}`);
  }
  const childCfgPath = join(childDir, "config.json");
  // #584 —— copresence 从 flags 里拆出来,变成 config 顶层的 codexCopresence。
  // #1027 — opencode-cli 缺省写 opencodeGeneration=v1,否则 anet node start 因
  // 「OpenCode runtime binding is missing」拒绝启动并在 5s 内退出 → daemon 记 ESRCH →
  // hub 撤 token → 之后所有调用 401。hub 的 get_create_request 现在也返回 network_id。
  const { flags: flagsObj, codexCopresence, codexCopresenceFullAccess, opencodeGeneration: rawGeneration, opencodeMode } = childConfigFieldsFromSpec(req.node_spec);
  const opencodeGeneration = req.node_spec.runtime === "opencode-cli"
    ? (rawGeneration ?? "v1")
    : rawGeneration;
  const opencodeCopresence = req.node_spec.runtime === "opencode-cli"
    && opencodeGeneration === "v2" && opencodeMode === "copresence";
  // Best-effort: also derive `permissionMode` etc into a `flags` block
  // for the agent-node config shape. anet-node consults config.flags +
  // flat keys; flat keys win, so we write flat for safety.
  try {
    const sharedSelection = opencodeCopresence ? selectHostSharedOpenCodeForCreate({
      candidate: sharedOpenCodeServerForCreate,
      nodeDir: childDir, projectDir: childWorkDir, searchPath: childEnvForCli.PATH ?? "",
      newServer: req.node_spec.flags?.opencodeNewServer === true,
    }) : undefined;
    if (sharedSelection) {
      deps.log(`[create-node] OpenCode shared ${sharedSelection.decision} reason=${sharedSelection.reason}`
        + (sharedSelection.pid === undefined ? "" : ` pid=${sharedSelection.pid} port=${sharedSelection.port}`));
    }
    const childCfg: Record<string, any> = {
      node_id: `node_${request_id.replace(/^cr_/, "")}`,
      node_name: req.node_spec.name,
      alias: req.node_spec.name,
      runtime: req.node_spec.runtime,
      ...(req.network_id ? { network_id: req.network_id } : {}),
      ...(alignedOpenCode
        ? { model: alignedOpenCode.model }
        : req.node_spec.model ? { model: req.node_spec.model } : {}),
      ...(alignedOpenCode && alignedOpenCode.credentialEnv.length
        ? { env: Object.fromEntries(alignedOpenCode.credentialEnv.map((name) => [name, { _envRef: name }])) }
        : {}),
      hub: deps.hubUrl,
      token: req.child_token,
      ...(Object.keys(flagsObj).length ? { flags: flagsObj } : {}),
      ...(codexCopresence ? { codexCopresence } : {}),
      ...(codexCopresenceFullAccess ? { codexCopresenceFullAccess } : {}),
      ...(opencodeGeneration ? { opencodeGeneration } : {}),
      ...(opencodeMode ? { opencodeMode } : {}),
      ...(createdWorktree ? {
        worktree_source_repo: createdWorktree.sourceRepo,
        worktree_branch: createdWorktree.branch,
        worktree_base_branch: createdWorktree.baseBranch,
      } : {}),
      ...sharedSelection?.fields,
    };
    let initializedReplay = false;
    if (req.node_spec.flags?.daemonProvider) {
      try { initializedReplay = JSON.parse(readFileSync(childCfgPath, 'utf8')).daemonProviderCreation?.request_id === request_id; } catch { /* new child */ }
    }
    if (initializedReplay) {
      // Preserve an already initialized child on a lost create ACK; the initializer
      // checks the exact request/model before permitting any subsequent launch.
    } else if (req.node_spec.runtime === "opencode-cli") {
      writeCreatedOpencodeProfile(childDir, childCfg);
      if (alignedOpenCode) replaceOpencodeConfigJson(childDir, renderOpenCodeV2AlignedConfig(alignedOpenCode));
    } else {
      atomicWriteJson(childCfgPath, childCfg);
    }
    if (!initializedReplay && codexCopresence && req.node_spec.runtime === "codex-app-server") {
      try {
        writeCopresenceYoloToCodexHome(join(childDir, "codex-home"));
        deps.log(`[create-node] seeded co-presence yolo config.toml under ${childDir}`);
      } catch (e: any) {
        deps.warn(`[create-node] codex-home yolo seed failed: ${e?.message || e}`);
      }
    }
    deps.log(`[create-node] wrote child config: ${childCfgPath}`);
  } catch (e: any) {
    deps.warn(`[create-node] write child config failed: ${e?.message || e}`);
    await rollbackCreatedWorktree("write_config_failed");
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: `write_config: ${e?.message || e}`,
    }).catch(() => {});
    return;
  }
  void args;     // args validated; we'll use them on Phase 2 follow-up if anet node create lands an --unattended flag
  // start / delete doorbell 要按 alias 找回这个目录(见 child-workdir.ts 登记一节)。
  // 写不进去就不 spawn:否则会建出一个之后「停了就再也启动不了、删了 token 原地残留」的节点。
  try {
    recordChildWorkdir(deps.workDir, req.node_spec.name, childWorkDir);
  } catch (e: any) {
    deps.warn(`[create-node] child workdir registry write failed: ${e?.message || e}`);
    await rollbackCreatedWorktree("workdir_registry_failed");
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: `workdir_registry: ${e?.message || e}`.slice(0, 800),
    }).catch(() => {});
    return;
  }
  if (req.env_blob && Object.keys(req.env_blob).length > 0) {
    try {
      writeChildSecretsEnv(childWorkDir, childDirName, req.env_blob, deps.serializeEnvLocal);
    } catch (e: any) {
      deps.warn(`[create-node] secrets.env write failed: ${e?.message || e}`);
      // not fatal — proceed to start; hub will see status=succeeded but
      // child might fail on first vendor call. Acceptable for P1.
    }
  }

  // New children read the owning Daemon's current defaults on each full start.
  // No key value enters config.json or the create request's public receipt.
  if (deps.providerScope) {
    try {
      atomicWriteJson(join(childWorkDir, '.anet', 'nodes', childDirName, 'secrets-source.json'), {
        schema: 1, daemon_dir: join(deps.workDir, '.anet', 'nodes', deps.providerScope.alias),
        // Legacy Daemon configs may omit network_id. get_create_request is
        // token-bound and returns the owning network checked by the Hub.
        network_id: deps.providerScope.networkId || req.network_id, daemon_node_id: deps.providerScope.daemonId,
        node_id: `node_${request_id.replace(/^cr_/, '')}`,
      });
    } catch {
      await rollbackCreatedWorktree("secret_source_write_failed");
      await deps.callCommHub('ack_create_request', { request_id, status: 'failed', error: 'secret_source_write_failed' }).catch(()=>{});
      return;
    }
  }

  if (req.node_spec.flags?.daemonProvider) {
    try {
      const input = JSON.stringify({ request_id, alias: req.node_spec.name, network_id: deps.providerScope!.networkId,
        daemon_node_id: deps.providerScope!.daemonId, selection: req.node_spec.flags.daemonProvider });
      const raw = await new Promise<string>((resolve, reject) => {
        const child = execFile(process.execPath, [anetBin, 'daemon', 'provider', 'initialize', deps.providerScope!.alias],
          { cwd: deps.workDir, env: minimalEnv(), timeout: STEP_TIMEOUT_MS, maxBuffer: 64 * 1024, encoding: 'utf8', windowsHide: true },
          (error, stdout) => error ? reject(new Error('provider_initialization_unavailable')) : resolve(stdout));
        child.stdin?.on('error', () => reject(new Error('provider_initialization_unavailable')));
        child.stdin?.end(input);
      });
      const result = JSON.parse(raw), receipt = result.initialization, wanted = req.node_spec.flags.daemonProvider;
      if (!validProviderInitialization(wanted) || result.ok !== true || receipt?.status !== 'initialized' || receipt.request_id !== request_id
        || receipt.node_id !== `node_${request_id.slice(3)}` || receipt.provider_revision !== wanted.revision
        || receipt.provider_id !== wanted.provider_id || receipt.auth_id !== wanted.auth_id || receipt.model !== wanted.model
        || receipt.verification !== 'configuration_only') throw new Error('provider_initialization_unconfirmed');
    } catch {
      // Initialization failure is terminal BEFORE spawn: never launch with a
      // default login or a silently omitted provider selection.
      await rollbackCreatedWorktree("provider_initialization_unconfirmed");
      await deps.callCommHub('ack_create_request', { request_id, status: 'failed', error: 'provider_initialization_unconfirmed' }).catch(() => {});
      return;
    }
  }

  // Step 3 — anet node start <name> in background (detached).
  //
  // N站马 N#19 联调 (通信龙 5149126c) — spawn hardening + immediate
  // kill-0 self-verify. Docker repro shows the chain stays alive
  // across daemon SIGTERM, but additive defenses for env-specific
  // edge cases (interactive terminal SIGHUP, inherited fd lifecycle,
  // child insta-crash post-spawn):
  //   - explicit stdio array [ignore, ignore, ignore] (no chance of
  //     ipc/inherit fd lifecycle coupling)
  //   - detached: true (Linux setsid; child becomes new session leader,
  //     immune to terminal SIGHUP + parent death by signal)
  //   - close any returned stream handles (belt — should be null
  //     under stdio:"ignore" array, harmless if not)
  //   - child.unref() removes child from this process's event loop
  //   - kill-0 self-verify: if child crashed in the few ms since spawn
  //     return, process.kill(pid, 0) throws ESRCH and we ack 'failed'
  //     rather than 'started' (catches N站马's "registered then dead"
  //     symptom if the real cause is insta-crash on first vendor call /
  //     missing API key / config issue)
  let childPid = -1;
  const launchedAt = Date.now();
  // #596 — how the launcher ended, if it did. A codex co-presence launcher
  // (`anet node start` on a codexCopresence config) brings the three tmux
  // sessions up and then EXITS 0 by design; without this, the +5 s check below
  // read that exit as "runtime missing" and acked runtime_capability_check_failed
  // for a node that was up.
  let launcherExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  // #1625 — the launcher handle, not its pid: killing the handle can never hit a
  // reused pid, and Node turns a kill on an already-exited child into a no-op.
  type SpawnedLauncher = ReturnType<NonNullable<CreateNodeDeps["spawnChild"]>>
    & { kill?: (signal?: NodeJS.Signals | number) => boolean };
  let launcher: SpawnedLauncher | null = null;
  const childNodeIdForMap = `node_${request_id.replace(/^cr_/, "")}`;
  try {
    // #4495 —— 子进程的 stdout/stderr 原来是 ignore：它**为什么**在 5 秒内退出，事后无人可见，
    // 只能靠猜（错误文案于是写了「likely missing runtime binary or auth」，把两次完全不同的
    // 事故指向同一个方向）。这里落一份 spawn 日志：失败时把它带进 ack 的 error，并复制一份到
    // ~/.anet/failed-creates/<request_id>.log —— reap 收走 childDir 之后仍然查得到。
    const spawnLogPath = join(childDir, "logs", "spawn.log");
    let spawnLogFd: number | null = null;
    try {
      mkdirSync(join(childDir, "logs"), { recursive: true });
      spawnLogFd = openSync(spawnLogPath, "a");
    } catch { spawnLogFd = null; }
    const launch = deps.spawnChild ?? ((bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) =>
      spawn(bin, args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: spawnLogFd === null ? ["ignore", "ignore", "ignore"] : ["ignore", spawnLogFd, spawnLogFd],
        detached: true,
      }));
    // #652 — start by directory name: exact within this .anet root, and always ASCII.
    const plan = daemonCliLaunch(anetBin, ["node", "start", childDirName]);
    const child = launch(plan.command, plan.args, {
      cwd: childWorkDir,
      env: childEnvForCli,
    });
    childPid = child.pid || -1;
    launcher = child;
    const spawnedPid = childPid;
    // `launch` 可能是 deps.spawnChild 注入的实现（类型比 ChildProcess 宽），
    // 于是 `once("exit")` 会挑到 stream 的那个重载：code 变成
    // `Error | Serializable | null | undefined`、signal 变成 `Signals | SendHandle | null`，
    // 与 launcherExit 的 `{code: number|null, signal: Signals|null}` 对不上（TS2322）。
    // 这里把处理函数**显式标注**再挂上去：判据仍在类型里，只是不让重载把参数类型带偏。
    const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
      launcherExit = { code, signal };
      // A co-presence launcher's pid is dead weight once it exits: keeping it in
      // the children map would let a later stop signal whoever reuses the number.
      // Stop/delete reach the generation through its identity marker instead.
      if (codexCopresence || opencodeCopresence) {
        import("./stop-daemon.js")
          .then(({ forgetSpawnedChildIfPid }) => { forgetSpawnedChildIfPid(childNodeIdForMap, spawnedPid); })
          .catch(() => { /* best-effort */ });
      }
    };
    (child as unknown as { once(ev: "exit", fn: typeof onChildExit): void }).once("exit", onChildExit);
    try { child.stdin?.destroy(); } catch { /* ok */ }
    try { child.stdout?.destroy(); } catch { /* ok */ }
    try { child.stderr?.destroy(); } catch { /* ok */ }
    child.unref();
    if (spawnLogFd !== null) { try { closeSync(spawnLogFd); } catch { /* ok */ } spawnLogFd = null; }
    deps.log(`[create-node] spawned child '${req.node_spec.name}' pid=${childPid} (spawn log: ${spawnLogPath})`);

    if (childPid > 0) {
      try {
        process.kill(childPid, 0);
        deps.log(`[create-node] post-spawn kill-0 verify OK: pid=${childPid} alive`);
      } catch (kerr: any) {
        const msg = `child died immediately after spawn: ${kerr?.message || kerr}`;
        deps.warn(`[create-node] ${msg}`);
        await rollbackCreatedWorktree("immediate_spawn_death");
        await deps.callCommHub("ack_create_request", {
          request_id, status: "failed", error: msg,
        }).catch(() => {});
        return;
      }
    }
  } catch (e: any) {
    const msg = (e?.message || String(e)).slice(0, 800);
    deps.warn(`[create-node] fork (start) failed: ${msg}`);
    await rollbackCreatedWorktree("fork_start_failed");
    await deps.callCommHub("ack_create_request", {
      request_id, status: "failed", error: `fork_start: ${msg}`,
    }).catch(() => {});
    return;
  }

  // RFC-027 §2.4 — record the spawned child in the daemon's children_map
  //
  // 🔴 #1293:这一块原本排在下面那个 +5000ms 能力检查**之后**。子节点在 spawn 的
  //    那一刻就已经对 hub 可见,于是「hub 认识它」和「daemon 能操作它」之间有约 5 秒缺口——
  //    这段时间内任何 stop_node / delete_node 都 ack `noop_not_my_child`,hub 侧不收敛。
  //    真机实测:13:17:28 spawned → 13:17:30 stop 找不到 map 条目 → 13:17:33 才记上。
  //
  //    搬到能力检查之前,并在能力检查失败的那条 return 上配一次 forgetSpawnedChild ——
  //    **只搬不配移除会留下死条目**,而 handleStopDoorbell 会照着它去 signal 一个不存在的 pid。
  //    那正是记录原本排在后面的理由,不是疏忽。
  // so a later SSE stop_node doorbell knows which PID to signal.
  //
  // Lookup key MUST exactly match the hub's canonical child node_id.
  // The hub mints it from request_id at child config write time (line
  // 363 above: `node_${request_id.replace(/^cr_/, "")}`); when the
  // child later calls register, that's the node_id row inserted in
  // `nodes`, and the same string flows back to the daemon via
  // get_stop_request as child_node_id (server/src/tools.ts ~2586).
  //
  // PR1 v2 BLOCKER-1 catch (通信龙 deep review): I previously fell back
  // to `node_${req.node_spec.name}` when (req as any).child_node_id was
  // absent — but get_create_request never carries child_node_id at all,
  // so the fallback ALWAYS fired and the recorded key never matched
  // the hub's. Every stop/delete dispatch then noop'd at the daemon
  // ("noop_not_my_child"), the hub never finalized state, and the
  // child process kept running. The fix is to mint the same string the
  // hub uses — request_id is in scope here.
  let createEpoch: number | null = null;
  let stopDaemonMod: typeof import("./stop-daemon.js") | null = null;
  if (childPid > 0 && typeof req.node_spec.name === "string") {
    try {
      const child_node_id = `node_${request_id.replace(/^cr_/, "")}`;
      stopDaemonMod = await import("./stop-daemon.js");
      createEpoch = stopDaemonMod.recordSpawnedChild(child_node_id, req.node_spec.name, childPid);
    } catch (e: any) {
      deps.warn(`[create-node] childrenMap record failed (stop-daemon won't see this child): ${e?.message || e}`);
    }
  }
  // #5943 — if a stop_node / delete_node / start_node doorbell supersedes this
  // create generation while the +5s liveness check is pending, stand down
  // immediately instead of reporting a bogus `runtime_capability_check_failed`
  // (which would wipe the restarted PID from childrenMap and cause Hub to revoke
  // the child's ntok_). Since the child process already passed post-spawn kill-0
  // and was stopped/restarted/deleted intentionally, still send the idempotent
  // `status: "started"` ack (never mutating childrenMap or reaping newer generations).
  const isLifecycleSuperseded = (): boolean =>
    createEpoch !== null && stopDaemonMod !== null
    && stopDaemonMod.getChildLifecycleEpoch(childNodeIdForMap) !== createEpoch;
  const ackSupersededCreate = async (stage: string): Promise<void> => {
    deps.log(`[create-node] +${Date.now() - launchedAt}ms ${stage} superseded by newer lifecycle action for ${childNodeIdForMap}; acking 'started' without capability fail-fast`);
    await deps.callCommHub("ack_create_request", {
      request_id, status: "started", child_pid: childPid,
    }).catch((e: any) => deps.warn(`[create-node] superseded started ack failed: ${e?.message || e}`));
  };

  // RFC-026 §9.3 D2 / #338 PR3 — capability fail-fast.
  // Survives-5-seconds is the real "started" signal: the existing kill-0
  // catches insta-die (binary missing / spawn-exec fail / SIGSEGV), but
  // a daemon that declared `runtimes_supported: ["codex-sdk"]` without
  // the codex binary or `OPENAI_API_KEY` configured produces a child
  // that starts OK then dies mid-bootstrap (vendor adapter init throws).
  // 通信龙 §9.3 nit: "declared ≠ guarantee" — declare is for dashboard
  // candidate filtering, spawn is the truth check.
  //
  // Wait 5s + re-kill-0. Dashboard's create flow tolerates ≤30s.
  // If dead → ack `runtime_capability_check_failed` so hub marks the
  // request failed with the right reason (audit_log "daemon_capability_lied"
  // surfaces the gap between declaration and reality).
  const FAIL_FAST_MS = deps.capabilityCheckMs ?? 5_000;
  if (createEpoch !== null && stopDaemonMod !== null) {
    const waited = await stopDaemonMod.waitForTimeoutOrLifecycleChange(childNodeIdForMap, createEpoch, FAIL_FAST_MS);
    if (waited.superseded) {
      await ackSupersededCreate("capability check");
      return;
    }
  } else {
    await new Promise<void>(resolve => setTimeout(resolve, FAIL_FAST_MS));
  }
  if (opencodeCopresence) {
    // A still-running launcher is not proof of runtime readiness.
    const deadline = launchedAt + (deps.capabilityCheckMs === undefined ? OPENCODE_START_TIMEOUT_MS : FAIL_FAST_MS);
    while (!launcherExit && Date.now() < deadline) {
      if (isLifecycleSuperseded()) break;
      await new Promise(r => setTimeout(r, 50));
    }
    if (isLifecycleSuperseded()) {
      await ackSupersededCreate("OpenCode capability check");
      return;
    }
    const ex = launcherExit as { code: number | null; signal: NodeJS.Signals | null } | null;
    const health = successfulLauncherExit(ex)
      ? await waitForLaunchHealth(childDir, childCfgPath, launchedAt, deadline)
      : inspectLaunchHealth(childDir, childCfgPath, launchedAt);
    if (isLifecycleSuperseded()) {
      await ackSupersededCreate("OpenCode capability check (post-health)");
      return;
    }
    const { forgetSpawnedChildIfPid, recordSpawnedChild } = stopDaemonMod ?? await import("./stop-daemon.js");
    forgetSpawnedChildIfPid(childNodeIdForMap, childPid);
    const worktreeAckFields = createdWorktree
      ? {
          worktree_path: createdWorktree.worktreePath,
          worktree_branch: createdWorktree.branch,
          worktree_source_repo: createdWorktree.sourceRepo,
        }
      : {};
    if (successfulLauncherExit(ex) && health.ok) {
      recordSpawnedChild(childNodeIdForMap, req.node_spec.name, health.bridgePid);
      deps.log(`[create-node] +${FAIL_FAST_MS}ms: OpenCode launcher exited 0; live bridge/serve/TUI generation verified`);
      await deps.callCommHub("ack_create_request", {
        request_id, status: "started", child_pid: health.bridgePid, launch_verified: true, ...worktreeAckFields,
      }).catch((e: any) => deps.warn(`[create-node] ack failed: ${e?.message || e}`));
      return;
    }
    const msg = `OpenCode launcher exit=${ex?.code ?? "unknown"} signal=${ex?.signal ?? "none"}; ${health.ok ? "live generation but unsuccessful launcher" : health.reason}`;
    deps.warn(`[create-node] runtime_capability_check_failed: ${msg}`);
    logLaunchFailure(childDir, msg);
    // #1625 — 校验失败的那条 return 必须连子进程一起收走,否则 Hub 说失败、盘上还活着。
    // 收尸结果写回 ack:残留(如果有)进 error,让「失败」与磁盘状态一致。
    const reap = await reapFailedOpencodeCreate({
      alias: req.node_spec.name,
      childWorkDir,
      childDir,
      childConfigPath: childCfgPath,
      launcherPid: childPid,
      launcher,
      log: deps.log,
      warn: deps.warn,
    });
    await rollbackCreatedWorktree("opencode_capability_check_failed");
    const cleanup = reap.status === "residue"
      ? `cleanup=residue residue_pids=${reap.residue.join(",")}`
      : `cleanup=${reap.status}`;
    await deps.callCommHub("ack_create_request", {
      request_id, status: "runtime_capability_check_failed",
      error: `${msg}; ${cleanup}`.slice(0, 800), runtime: req.node_spec.runtime,
    }).catch(() => {});
    return;
  }
  let stillAlive = false;
  if (childPid > 0) {
    if (isLifecycleSuperseded()) {
      await ackSupersededCreate("capability check (pre-kill-0)");
      return;
    }
    try {
      process.kill(childPid, 0);
      stillAlive = true;
      deps.log(`[create-node] +${FAIL_FAST_MS}ms capability check OK: pid=${childPid} still alive`);
    } catch (kerr: any) {
      if (isLifecycleSuperseded()) {
        await ackSupersededCreate(`capability check (old pid=${childPid} exited)`);
        return;
      }
      // #596 — a co-presence launcher that exited 0 after writing its identity
      // marker finished its job; that is a start, not a capability failure.
      if (codexCopresence) {
        for (let i = 0; i < 10 && !launcherExit; i++) {
          if (isLifecycleSuperseded()) break;
          await new Promise(r => setTimeout(r, 50));
        }
        if (isLifecycleSuperseded()) {
          await ackSupersededCreate("Codex capability check");
          return;
        }
        const ex = launcherExit as { code: number | null; signal: NodeJS.Signals | null } | null;
        const markerOnDisk = (() => { try { statSync(join(childDir, "copresence-identity.json")); return true; } catch { return false; } })();
        try {
          const { forgetSpawnedChildIfPid } = stopDaemonMod ?? await import("./stop-daemon.js");
          forgetSpawnedChildIfPid(childNodeIdForMap, childPid);
        } catch { /* best-effort */ }
        const verdict = copresenceLauncherVerdict(ex, markerOnDisk);
        if (verdict.started) {
          deps.log(`[create-node] +${FAIL_FAST_MS}ms: co-presence launcher pid=${childPid} exited 0 with its identity marker on disk — tmux sessions own the node now`);
          await deps.callCommHub("ack_create_request", {
            request_id,
            status: "started",
            child_pid: childPid,
            ...(createdWorktree ? {
              worktree_path: createdWorktree.worktreePath,
              worktree_branch: createdWorktree.branch,
              worktree_source_repo: createdWorktree.sourceRepo,
            } : {}),
          }).catch((e: any) => deps.warn(`[create-node] ack failed: ${e?.message || e}`));
          return;
        }
        const msg = `codex co-presence launcher ended within ${FAIL_FAST_MS}ms (${verdict.how}) — run \`anet node start ${childDirName}\` in ${childWorkDir} to see why`;
        deps.warn(`[create-node] runtime_capability_check_failed: ${msg}`);
        // #1650 — 与 #1625 同族:失败的那条 return 必须把这次起的 generation 收掉。
        // 归属门 = config 是我们的 + identity marker 在盘上;门不开就绝不跑
        // `anet node stop`(marker 缺失时它会按显示名清扫,#596 禁止)。
        const reap = await reapFailedCodexCreate({
          alias: req.node_spec.name,
          childWorkDir,
          childDirName,
          childNodeId: childNodeIdForMap,
          launcherPid: childPid,
          launcher,
          log: deps.log,
          warn: deps.warn,
        });
        await rollbackCreatedWorktree("codex_capability_check_failed");
        const cleanup = reap.status === "residue"
          ? `cleanup=residue residue_sessions=${reap.residue.join(",")}`
          : `cleanup=${reap.status}`;
        await deps.callCommHub("ack_create_request", {
          request_id, status: "runtime_capability_check_failed",
          error: `${msg}; ${cleanup}`.slice(0, 800), runtime: req.node_spec.runtime,
        }).catch(() => {});
        return;
      }
      const spawnTail = preserveSpawnLogDiagnostics({ childDir, requestId: request_id });
      const msg = `child died within ${FAIL_FAST_MS}ms post-spawn for runtime='${req.node_spec.runtime}': ${kerr?.message || kerr}`
        + (spawnTail ? ` | spawn log tail: ${spawnTail}` : " | spawn log: (empty)");
      deps.warn(`[create-node] runtime_capability_check_failed: ${msg}`);
      // #1293:记录已经提前到 spawn 之后,这条失败路径必须把它撤掉,
      // 否则 map 里留一条指向已死 pid 的条目,stop doorbell 会去 signal 它。
      // #5943:传 expectedPid=childPid 只撤自己 spawn 的条目,绝不误删重启后的新 PID。
      try {
        const { forgetSpawnedChild } = stopDaemonMod ?? await import("./stop-daemon.js");
        const removed = forgetSpawnedChild(`node_${request_id.replace(/^cr_/, "")}`, childPid);
        deps.log(`[create-node] childrenMap rollback after capability failure: removed=${removed}`);
      } catch (e: any) {
        deps.warn(`[create-node] childrenMap rollback failed: ${e?.message || e}`);
      }
      await rollbackCreatedWorktree("capability_check_failed");
      await deps.callCommHub("ack_create_request", {
        request_id,
        status: "runtime_capability_check_failed",
        error: msg.slice(0, 800),
        runtime: req.node_spec.runtime,
      }).catch(() => {});
      return;
    }
  }
  void stillAlive;

  // Step 4 — ack 'started' (success path; hub flips to 'succeeded' on
  // child's first report_status content-match)
  await deps.callCommHub("ack_create_request", {
    request_id,
    status: "started",
    child_pid: childPid,
    ...(createdWorktree ? {
      worktree_path: createdWorktree.worktreePath,
      worktree_branch: createdWorktree.branch,
      worktree_source_repo: createdWorktree.sourceRepo,
    } : {}),
  }).catch((e: any) => deps.warn(`[create-node] ack failed: ${e?.message || e}`));
}

/* ────────────────────────────────────────────────────────────────────────────
 * #1625 / #1650 —— 校验失败必须连尸体一起交。
 *
 * 两种共存 generation 的启动器都只是壳:opencode 的 bridge/serve/TUI、codex 的
 * app-server/桥/TUI 都交给 tmux,启动器自己退出。于是 post-spawn 校验失败时,
 * Hub 侧 ack 是「没建成」,盘上却是一整套活着的 generation(#1625 真机实测)。
 *
 * 停止权只有三处,按顺序用,**都不新造第二套判据**:
 *   1. 我们自己 spawn 的启动器**句柄**(身份就是这条 handle,不存在 pid 复用);
 *   2. `anet node stop <alias>` —— 与 stop doorbell 同一套生命周期收据;
 *   3. 生成方式自带的残留证据:opencode 用 launch-health/attach 记录的 pid+启动时刻,
 *      codex 用 identity marker 认领的三个 tmux 会话(只读)。
 *
 * 🔴 #1650 — 第 2 步有归属门:codex 的 marker 不在盘上时,CLI 的 stop 会退回按
 *    显示名清扫(按名字杀,#596 禁止),所以 `teardownGate() === false` 时**不跑**
 *    stop,也不认领同名会话,只能报 `no_live_generation`。
 *
 * 返回值直接进 ack:收干净了才说干净;收不干净就把残留报出去,让 Hub 上的
 * 「失败」与磁盘真实状态一致,而不是留一个看起来失败、实际在线的孤儿。
 */
export type FailedCreateReapStatus = "reaped" | "handed_to_host" | "no_live_generation" | "residue";

/** 残留物的种类决定 ack 字段名:进程用 `residue_pids`,tmux 会话用 `residue_sessions`。 */
export type ReapResidueKind = "pids" | "sessions";

export interface FailedCreateReap {
  status: FailedCreateReapStatus;
  detail: string;
  /** 仍活着的本 generation pid;只有 status === "residue" 时非空。 */
  residue: number[];
}

export interface FailedCreateCodexReap {
  status: FailedCreateReapStatus;
  detail: string;
  /** 仍活着的本 generation tmux 会话名;只有 status === "residue" 时非空。 */
  residue: string[];
  residueKind: "sessions";
}

interface ReapResidueEntry {
  /** 稳定标识:opencode 是 pid 字符串,codex 是 tmux 会话名。 */
  id: string;
  role: string;
  /** 额外身份证据(opencode: 启动时刻),由 `signal` 自己再核对一次。 */
  identity?: unknown;
}

interface ReapResidue {
  borrowed: boolean;
  alive: ReapResidueEntry[];
}

interface ReapGenerationArgs {
  alias: string;
  childWorkDir: string;
  launcherPid: number;
  /** 生产传 spawn 出来的 handle;测试可不传,退化成按 pid signal。 */
  launcher?: { kill?: (signal?: NodeJS.Signals | number) => boolean } | null;
  /** 归属门:false ⇒ 绝不跑 `anet node stop`(只用于 codex;opencode 缺省 true)。 */
  teardownGate?: () => boolean;
  /** 测试注入;缺省 `anet node stop <alias>`(pinned bin + minimalEnv)。 */
  stopChild?: (alias: string, childWorkDir: string) => Promise<{ ok: boolean; detail: string }>;
  /** 当前仍活着的残留物(每次调用都重新取证)。 */
  residueOf: () => ReapResidue;
  /** 直接结束残留物的能力。**不提供 = 只有 CLI 一个停止权**(codex 不自己 kill-session)。 */
  signal?: (entry: ReapResidueEntry, signal: NodeJS.Signals) => void;
  alive?: (pid: number) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  /** 启动器 SIGTERM→SIGKILL 之间的观察窗。 */
  launcherGraceMs?: number;
  /** 残留物 SIGTERM→SIGKILL 之间的观察窗。 */
  residueGraceMs?: number;
  residueKind: ReapResidueKind;
  log: (m: string) => void;
  warn: (m: string) => void;
}

/** 两种 generation 共用的收尸骨架;差异全部由 `teardownGate` / `residueOf` / `signal` 注入。 */
export async function reapFailedGeneration(
  args: ReapGenerationArgs,
): Promise<{ status: FailedCreateReapStatus; detail: string; residue: string[]; residueKind: ReapResidueKind }> {
  const alive = args.alive ?? ((pid: number) => {
    try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
  });
  const kill = args.kill ?? ((pid: number, sig: NodeJS.Signals) => { process.kill(pid, sig); });
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const launcherGraceMs = args.launcherGraceMs ?? 1_000;
  const residueGraceMs = args.residueGraceMs ?? 5_000;
  const notes: string[] = [];
  let acted = false;

  // 1) 启动器还在跑 = 它还没把 generation 交出去,先停它自己。
  if (args.launcherPid > 1 && alive(args.launcherPid)) {
    try {
      if (args.launcher?.kill) args.launcher.kill("SIGTERM");
      else kill(args.launcherPid, "SIGTERM");
      acted = true;
      for (let waited = 0; waited < launcherGraceMs && alive(args.launcherPid); waited += 50) await sleep(50);
      if (alive(args.launcherPid)) {
        if (args.launcher?.kill) args.launcher.kill("SIGKILL");
        else kill(args.launcherPid, "SIGKILL");
        notes.push(`launcher pid=${args.launcherPid} SIGKILL after ${launcherGraceMs}ms`);
      } else {
        notes.push(`launcher pid=${args.launcherPid} stopped`);
      }
    } catch (e: any) {
      args.warn(`[create-node] reap: stopping launcher pid=${args.launcherPid} failed: ${e?.message || e}`);
    }
  }

  // 2) 与 stop doorbell 同一套身份收据 —— 但只在归属门放行时。
  const owned = args.teardownGate ? args.teardownGate() : true;
  if (!owned) {
    // 没有本代身份证据时,`anet node stop` 会退回按别名清扫(按名字杀)。
    notes.push("teardown skipped: generation not proven owned (no identity marker)");
  } else {
    try {
      const stop = args.stopChild ?? (async (alias: string, childWorkDir: string) => {
        const { stopCopresenceChild } = await import("./stop-daemon.js");
        return stopCopresenceChild(alias, childWorkDir);
      });
      const r = await stop(args.alias, args.childWorkDir);
      if (r.ok) acted = true;
      const lastLine = String(r.detail ?? "").split("\n").filter(Boolean).slice(-1)[0] ?? "";
      notes.push(`anet node stop ${r.ok ? "ok" : "failed"}${lastLine ? `: ${lastLine}` : ""}`);
      if (!r.ok) args.warn(`[create-node] reap: anet node stop failed for '${args.alias}': ${r.detail}`);
    } catch (e: any) {
      notes.push(`anet node stop threw: ${e?.message || e}`);
      args.warn(`[create-node] reap: anet node stop threw for '${args.alias}': ${e?.message || e}`);
    }
  }

  // 3) 本代自带的残留证据。
  let residue = args.residueOf();
  if (residue.borrowed) {
    return {
      status: "handed_to_host",
      detail: notes.join("; ") + "; borrowed V1 host generation — stop authority stays with the host",
      residue: [],
      residueKind: args.residueKind,
    };
  }
  if (residue.alive.length > 0 && args.signal) {
    acted = true;
    for (const entry of residue.alive) args.signal(entry, "SIGTERM");
    for (let waited = 0; waited < residueGraceMs; waited += 50) {
      await sleep(50);
      residue = args.residueOf();
      if (residue.alive.length === 0) break;
    }
    if (residue.alive.length > 0) {
      for (const entry of residue.alive) args.signal(entry, "SIGKILL");
      for (let waited = 0; waited < 2_000; waited += 50) {
        await sleep(50);
        residue = args.residueOf();
        if (residue.alive.length === 0) break;
      }
    }
  }
  if (residue.alive.length > 0) {
    const ids = residue.alive.map((e) => e.id);
    args.warn(`[create-node] reap: generation still alive after stop: residue ${args.residueKind}=${ids.join(",")}`
      + (args.signal ? "" : " (no direct-kill authority; only `anet node stop` may reap it)"));
    return {
      status: "residue",
      detail: `${notes.join("; ")}; residue ${args.residueKind}=${ids.join(",")} (${residue.alive.map((e) => e.role).join(",")})`,
      residue: ids,
      residueKind: args.residueKind,
    };
  }
  if (acted) {
    args.log(`[create-node] reap: failed create cleaned up (${notes.join("; ") || "no live generation"})`);
    return { status: "reaped", detail: notes.join("; "), residue: [], residueKind: args.residueKind };
  }
  return { status: "no_live_generation", detail: notes.join("; "), residue: [], residueKind: args.residueKind };
}

/** OpenCode V2:残留证据是本代自己写的 launch-health / attach 记录(pid + 启动时刻)。 */
export async function reapFailedOpencodeCreate(args: {
  alias: string;
  childWorkDir: string;
  childDir: string;
  childConfigPath: string;
  launcherPid: number;
  /** 生产传 spawn 出来的 handle;测试可不传,退化成按 pid signal。 */
  launcher?: { kill?: (signal?: NodeJS.Signals | number) => boolean } | null;
  /** 测试注入;缺省 `anet node stop <alias>`(pinned bin + minimalEnv)。 */
  stopChild?: (alias: string, childWorkDir: string) => Promise<{ ok: boolean; detail: string }>;
  alive?: (pid: number) => boolean;
  residueOf?: (dir: string, configPath: string) => { borrowed: boolean; alive: Array<{ pid: number; role: string; ticks: string }> };
  readLive?: (pid: number) => { ticks: string } | undefined;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  /** 启动器 SIGTERM→SIGKILL 之间的观察窗。 */
  launcherGraceMs?: number;
  /** 记录里的 pid SIGTERM→SIGKILL 之间的观察窗。 */
  residueGraceMs?: number;
  log: (m: string) => void;
  warn: (m: string) => void;
}): Promise<FailedCreateReap> {
  const residueOf = args.residueOf ?? liveLaunchResidue;
  const readLive = args.readLive ?? ((pid: number) => readLiveProcess(pid));
  const kill = args.kill ?? ((pid: number, signal: NodeJS.Signals) => { process.kill(pid, signal); });
  const r = await reapFailedGeneration({
    alias: args.alias,
    childWorkDir: args.childWorkDir,
    launcherPid: args.launcherPid,
    launcher: args.launcher,
    stopChild: args.stopChild,
    alive: args.alive,
    sleep: args.sleep,
    launcherGraceMs: args.launcherGraceMs,
    residueGraceMs: args.residueGraceMs,
    residueKind: "pids",
    residueOf: () => {
      const record = residueOf(args.childDir, args.childConfigPath);
      return {
        borrowed: record.borrowed,
        alive: record.alive.map((p) => ({ id: String(p.pid), role: p.role, identity: p.ticks })),
      };
    },
    // 身份再核对:pid 还活着且启动时刻仍对得上才 signal(pid 复用的唯一防线)。
    signal: (entry, signal) => {
      const live = readLive(Number(entry.id));
      if (!live || live.ticks !== String(entry.identity)) return;
      try { kill(Number(entry.id), signal); } catch { /* gone */ }
    },
    log: args.log,
    warn: args.warn,
  });
  return { status: r.status, detail: r.detail, residue: r.residue.map(Number) };
}

/** Codex 共存:残留证据是 marker 认领的三个 tmux 会话;没有直接 kill 权,只报不杀。 */
export async function reapFailedCodexCreate(args: {
  alias: string;
  childWorkDir: string;
  /** `<workdir>/.anet/nodes/<childDirName>` 的目录名(#652 起可能与 alias 不同)。 */
  childDirName: string;
  /** Hub 铸的 canonical child node_id(`node_<request_id>`). */
  childNodeId: string;
  launcherPid: number;
  launcher?: { kill?: (signal?: NodeJS.Signals | number) => boolean } | null;
  stopChild?: (alias: string, childWorkDir: string) => Promise<{ ok: boolean; detail: string }>;
  /** 测试注入:归属门(缺省 = config 是我们的 + marker 在盘上)。 */
  teardownGate?: () => boolean;
  /** 测试注入:tmux 会话探针(只读)。 */
  probeSession?: (name: string) => boolean;
  alive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  launcherGraceMs?: number;
  log: (m: string) => void;
  warn: (m: string) => void;
}): Promise<FailedCreateCodexReap> {
  const workdirRoot = join(args.childWorkDir, ".anet", "nodes");
  const ownedNow = args.teardownGate
    ?? (() => copresenceTeardownFor(workdirRoot, args.childDirName, args.childNodeId));
  const r = await reapFailedGeneration({
    alias: args.alias,
    childWorkDir: args.childWorkDir,
    launcherPid: args.launcherPid,
    launcher: args.launcher,
    stopChild: args.stopChild,
    alive: args.alive,
    sleep: args.sleep,
    launcherGraceMs: args.launcherGraceMs,
    residueKind: "sessions",
    teardownGate: () => ownedNow(),
    residueOf: () => {
      const residue = copresenceSessionResidue(args.alias, ownedNow(), args.probeSession);
      return { borrowed: residue.borrowed, alive: residue.alive };
    },
    // 刻意不传 `signal`:tmux 会话只经 `anet node stop` 收,daemon 不自己 kill-session。
    log: args.log,
    warn: args.warn,
  });
  return { status: r.status, detail: r.detail, residue: r.residue, residueKind: "sessions" };
}

/* ────────────────────────────────────────────────────────────────────────────
 * #1545 PR1 —— 把「能不能起节点」变成一个**可以被问、且会回答**的值。
 *
 * 现状:上面那个解析器只有一种表达方式 —— 抛异常。守护进程启动时它抛,进程就退;
 * 但**没有任何命令能在不引发那次退出的前提下问出同一个判断**,于是 daemon 显示
 * 在线、`node create` 却必失败,而中间每一层都没有话说(#1545 的 B 路)。
 *
 * 🔴 这里**不重写解析逻辑,只把 throw 翻译成 return**。
 *    理由:判据只能有一个作者。如果探针自己再判一遍,两份判据就会各自漂移 ——
 *    到那时「探针说 ready、create 仍然失败」会比现在的沉默更难查,因为它看起来
 *    像已经检查过了。(这是对 problem statement 里「抽出不抛异常的核心」的一处
 *    收窄:包一层比拆开更小、且**逐字不变是构造性的**,不需要靠测试去证明。)
 *
 * 🔴 `code` 的第五个取值**沿用 `anet_bin_unknown`,不新造名字**。#1353 已经在
 *    `config-apply.ts` 的 `create_nodes_blocked_reason` 里定义了它(「拿不到类别时
 *    的兜底」),hub 的 zod enum(`server/src/tools.ts`)也已经收这个值。
 *    我一度想叫 `anet_bin_unclassified` —— 那是**造同义副本**:两个名字同一个含义,
 *    以后只会有一个被改到。
 *    它不是占位:`loadAndVerifyAnetBin` 里 **sha256 mismatch 那条抛的是裸 Error、
 *    没有挂 anetBinCode**(同文件其余 8 个 throw 点都走 `unsafePathHelp`),
 *    所以确实无类别可挂。把它硬塞进四类中任何一类都是编的。
 *
 * 🔴 这里**没有 unknown 态**。unknown 的含义是「daemon 根本没上报过这一格」,
 *    那是传输/显示层的状态(PR2/PR4),探针跑到了就一定有答案。 */
export type AnetBinReadiness =
  | { readonly state: "ready"; readonly abs: string }
  | {
      readonly state: "blocked";
      readonly code: AnetBinFailureCode | "anet_bin_unknown";
      /** 人读的整句,含解析器给出的 `Fix: …` 那半 —— 不另存一份副本,
       *  否则修法会有两处、而只有一处会被改。 */
      readonly detail: string;
    };

export function probeAnetBinReadiness(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): AnetBinReadiness {
  try {
    return { state: "ready", abs: loadAndVerifyAnetBin(env, platform) };
  } catch (error) {
    const code = (error as AnetBinError | null)?.anetBinCode;
    return {
      state: "blocked",
      code: code ?? "anet_bin_unknown",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
