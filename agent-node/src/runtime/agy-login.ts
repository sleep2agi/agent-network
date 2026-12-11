// agy「登录入口」的 daemon 侧实现（设计稿：handoff/agy-login-channel-design.md）。
//
// 安全边界（全部在这个文件里）：
//   · 只允许 spawn 白名单固定命令：`agy login --no-browser`（优先，新版 agy 官方非交互登录子命令）
//     并在旧版 agy 不支持时自动回退 `agy acp --login` —— binary 与 argv 都写死，请求体里没有
//     任何命令/路径字段；
//   · 授权码只写进子进程 stdin，不写日志、不进返回值；
//   · 单并发：同一节点同时只保留一个登录会话；新的 start 会先取消旧的；
//   · 生命周期：URL 10s 内拿不到 → no_url；5 分钟没 submit → expired；
//     daemon 退出/取消 → 杀掉子进程并彻底清理。
//
// 真机事实（agy 1.5.13 / 1.5.29 实测）：
//   stdout 先打印提示与 Google OAuth URL（`https://accounts.google.com/...` 后跟换行），
//   再提示粘贴授权码（或完整回调 URL）并回车；读一行 stdin，成功 exit 0，取消/空输入 exit 1。

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";

export interface AgyLoginSession {
  loginId: string;
  url: string;
  /** epoch ms */
  expiresAt: number;
}

export type AgyLoginFailure = "no_url" | "expired" | "cancelled" | "timeout" | "invalid_code" | "unknown";

export interface AgyLoginManagerDeps {
  /** 默认 `agy`（PATH 或 AGY_BIN）。测试注假 CLI。 */
  binary?: string;
  /** 测试注入的 spawn（签名与 node:child_process.spawn 一致的最小面）。 */
  spawnImpl?: typeof spawn;
  now?: () => number;
  urlTimeoutMs?: number;
  submitTimeoutMs?: number;
  ttlMs?: number;
  /** 测试注入随机 id，便于断言。 */
  nextId?: () => string;
}

interface Live {
  id: string;
  child: ChildProcessWithoutNullStreams;
  startedAt: number;
  expiresAt: number;
  url: string;
  exited: boolean;
  exitCode: number | null;
  stderr: string;
}

// 必须看到 URL 后的空白/边界符才算完整，防止长 OAuth URL 跨 pipe chunk 被截断（丢 state/code_challenge）。
const URL_COMPLETE_RE = /(https:\/\/accounts\.google\.com\/[^\s"'<>]+)(?=[\s"'<>])/;

// 固定白名单：优先使用新版 `agy login --no-browser`，若旧版 agy 不支持而快速退出，自动回退 `agy acp --login`。
const LOGIN_ARGV_CANDIDATES: readonly (readonly string[])[] = [
  ["login", "--no-browser"],
  ["acp", "--login"],
];

export function createAgyLoginManager(deps: AgyLoginManagerDeps = {}) {
  const binary = deps.binary ?? process.env.AGY_BIN ?? "agy";
  const spawnImpl = deps.spawnImpl ?? spawn;
  const now = deps.now ?? (() => Date.now());
  const urlTimeoutMs = deps.urlTimeoutMs ?? 10_000;
  const submitTimeoutMs = deps.submitTimeoutMs ?? 30_000;
  const ttlMs = deps.ttlMs ?? 5 * 60_000;
  const nextId = deps.nextId ?? (() => randomUUID());

  let live: Live | null = null;

  const kill = (l: Live) => {
    try { if (!l.exited) l.child.kill("SIGTERM"); } catch { /* already gone */ }
  };

  const cleanup = (l: Live) => {
    // stdin 关掉，防止子进程在 EOF 上挂着；退出码由 exited 标记接管。
    try { l.child.stdin.end(); } catch { /* ignore */ }
    kill(l);
    if (live?.id === l.id) live = null;
  };

  return {
    /** 当前是否有未完成的登录会话（测试/诊断用）。 */
    current(): AgyLoginSession | null {
      if (!live) return null;
      if (now() > live.expiresAt) { cleanup(live); return null; }
      return { loginId: live.id, url: live.url, expiresAt: live.expiresAt };
    },

    /** 兼容 `agy login --no-browser` 与 `agy acp --login`：等 URL 出现（总预算 ≤10s），进程保持存活等 submit。 */
    async start(): Promise<{ ok: true; session: AgyLoginSession } | { ok: false; reason: AgyLoginFailure }> {
      if (live) cleanup(live);
      const id = nextId();
      const startedAt = now();
      const deadline = startedAt + urlTimeoutMs;

      for (let i = 0; i < LOGIN_ARGV_CANDIDATES.length; i++) {
        const argv = LOGIN_ARGV_CANDIDATES[i]!;
        const remainingMs = deadline - now();
        if (remainingMs <= 0) return { ok: false, reason: "no_url" };

        let child: ChildProcessWithoutNullStreams;
        try {
          child = spawnImpl(binary, [...argv], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }) as ChildProcessWithoutNullStreams;
        } catch {
          return { ok: false, reason: "unknown" };
        }
        const entry: Live = {
          id, child, startedAt, expiresAt: now() + ttlMs,
          url: "", exited: false, exitCode: null, stderr: "",
        };
        live = entry;
        child.on("exit", code => { entry.exited = true; entry.exitCode = code; });
        child.on("error", () => { entry.exited = true; entry.exitCode = -1; });
        child.stderr.on("data", (buf: Buffer) => { entry.stderr = (entry.stderr + buf.toString("utf8")).slice(-4000); });

        const outcome = await new Promise<
          { kind: "url"; url: string } | { kind: "exited" } | { kind: "timeout" }
        >(resolve => {
          let settled = false;
          let stdoutBuf = "";
          const done = (v: { kind: "url"; url: string } | { kind: "exited" } | { kind: "timeout" }) => {
            if (!settled) { settled = true; resolve(v); }
          };
          const timer = setTimeout(() => done({ kind: "timeout" }), remainingMs);
          child.stdout.on("data", (buf: Buffer) => {
            stdoutBuf = (stdoutBuf + buf.toString("utf8")).slice(-16_384);
            const m = stdoutBuf.match(URL_COMPLETE_RE);
            if (m) { clearTimeout(timer); done({ kind: "url", url: m[1]! }); }
          });
          child.on("exit", () => { clearTimeout(timer); done({ kind: "exited" }); });
          child.on("error", () => { clearTimeout(timer); done({ kind: "exited" }); });
        });

        if (outcome.kind === "url") {
          if (live?.id !== entry.id) { cleanup(entry); return { ok: false, reason: "cancelled" }; }
          entry.url = outcome.url;
          return { ok: true, session: { loginId: entry.id, url: outcome.url, expiresAt: entry.expiresAt } };
        }

        const wasPreempted = live?.id !== entry.id;
        cleanup(entry);
        if (wasPreempted) return { ok: false, reason: "cancelled" };
        // 仅在子进程未打印 URL 就提前退出（如旧版 agy 不支持 `login --no-browser`）时尝试下一个白名单命令；
        // 超时挂起直接返回 no_url，避免叠加等待时间。
        if (outcome.kind === "timeout") return { ok: false, reason: "no_url" };
      }

      return { ok: false, reason: "no_url" };
    },

    /** 把授权码写进 stdin，等退出（≤30s）。退出码 0 = 成功。 */
    async submit(loginId: string, code: string): Promise<{ ok: true } | { ok: false; reason: AgyLoginFailure }> {
      if (!live || live.id !== loginId) return { ok: false, reason: "expired" };
      if (now() > live.expiresAt) { cleanup(live); return { ok: false, reason: "expired" }; }
      const entry = live;
      if (entry.exited) { cleanup(entry); return { ok: false, reason: entry.exitCode === 0 ? "unknown" : "invalid_code" }; }
      try {
        entry.child.stdin.write(`${code.trim()}\n`);
      } catch {
        cleanup(entry); return { ok: false, reason: "unknown" };
      }
      const code_ = await new Promise<number | null>(resolve => {
        if (entry.exited) { resolve(entry.exitCode); return; }
        const timer = setTimeout(() => { entry.exited || kill(entry); resolve(null); }, submitTimeoutMs);
        entry.child.on("exit", c => { clearTimeout(timer); resolve(c); });
      });
      cleanup(entry);
      if (code_ === null) return { ok: false, reason: "timeout" };
      if (code_ === 0) return { ok: true };
      return { ok: false, reason: entry.stderr ? (entry.stderr.match(/invalid|expired|cancel/i) ? "invalid_code" : "unknown") : "invalid_code" };
    },

    cancel(loginId?: string): boolean {
      if (!live) return false;
      if (loginId && live.id !== loginId) return false;
      cleanup(live);
      return true;
    },
  };
}

export type AgyLoginManager = ReturnType<typeof createAgyLoginManager>;
