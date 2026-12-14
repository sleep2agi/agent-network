// app#225 — 节点规则文件（AGENTS.md / CLAUDE.md）的远程读写。
//
// 这条链路的安全边界只有一条，而且全在这个文件里：
//
//   🔴 文件名由节点按自己的 RUNTIME 决定，目录固定是节点进程的工作目录。
//      hub 发来的请求里**没有**路径字段；就算有（旧 hub / 恶意 hub 塞一个
//      `path` / `file_name` 进来），这里也不读它 —— resolveRulesFilePath 的
//      输入只有 (workDir, runtime)，输出永远是 <workDir>/<CLAUDE.md|AGENTS.md>。
//
// 形状照抄 RFC-024 config-apply（cli.ts processConfigUpdate）：门铃 → 拉 →
// 做 → ack；任何失败都 ack failed 带原因，客户端立刻看到而不是等超时。

import { promises as fs } from "node:fs";
import path from "node:path";
import { installManagedSkill, isValidManagedSkillSlug, readSkill, skillView, uninstallManagedSkill } from "./node-skills";
import { listNodeFiles, readNodeFile } from "./node-files";

export const RULES_FILE_MAX_BYTES = 256 * 1024;

export type RulesFileName = "CLAUDE.md" | "AGENTS.md";

/** claude 节点读 CLAUDE.md，其余运行时（codex / grok / opencode / codex-app-server）读 AGENTS.md。 */
export function rulesFileNameForRuntime(runtime: string | null | undefined): RulesFileName {
  return runtime === "claude" ? "CLAUDE.md" : "AGENTS.md";
}

/**
 * 唯一的路径来源。输入里没有任何调用方可控的路径成分；结果再用 dirname
 * 反查一遍，防止将来有人给 workDir 传进带 `..` 的东西。
 */
export function resolveRulesFilePath(workDir: string, runtime: string | null | undefined): string {
  const base = path.resolve(workDir);
  const name = rulesFileNameForRuntime(runtime);
  const full = path.join(base, name);
  if (path.dirname(full) !== base || path.basename(full) !== name) {
    throw new Error(`rules file path escaped work dir: ${full}`);
  }
  return full;
}

export interface RulesFileReadResult {
  file_name: RulesFileName;
  exists: boolean;
  content: string;
}

export async function readRulesFile(workDir: string, runtime: string | null | undefined): Promise<RulesFileReadResult> {
  const file = resolveRulesFilePath(workDir, runtime);
  const file_name = rulesFileNameForRuntime(runtime);
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) throw new Error(`${file_name} is not a regular file`);
    if (st.size > RULES_FILE_MAX_BYTES) {
      throw new Error(`${file_name} is ${st.size} bytes, over the ${RULES_FILE_MAX_BYTES} byte limit`);
    }
    const content = await fs.readFile(file, "utf8");
    return { file_name, exists: true, content };
  } catch (err: any) {
    if (err?.code === "ENOENT") return { file_name, exists: false, content: "" };
    throw err;
  }
}

export interface RulesFileWriteResult {
  file_name: RulesFileName;
  bytes: number;
}

/** 临时文件 + rename，写一半掉电不会留下半个规则文件。 */
export async function writeRulesFile(
  workDir: string,
  runtime: string | null | undefined,
  content: unknown,
): Promise<RulesFileWriteResult> {
  if (typeof content !== "string") throw new Error("rules file content must be a string");
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > RULES_FILE_MAX_BYTES) {
    throw new Error(`content is ${bytes} bytes, over the ${RULES_FILE_MAX_BYTES} byte limit`);
  }
  const file = resolveRulesFilePath(workDir, runtime);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, content, "utf8");
  try {
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return { file_name: rulesFileNameForRuntime(runtime), bytes };
}

export interface RulesFileRequest {
  request_id: string;
  /** read/write = 规则文件;skills_list/skill_read = 只读技能(node-skills.ts),content 是技能名;
   *  files_list/file_read = 只读项目文件夹(node-files.ts),content 是相对工作目录的路径;
   *  logs_tail = 只读本节点运行日志(node-logs.ts),content 是过滤参数 JSON(没有路径)。 */
  op: "read" | "write" | "skills_list" | "skill_read" | "skill_install" | "skill_uninstall" | "files_list" | "file_read" | "logs_tail"
    /** 2026-11-20 — agy 登录（handoff/agy-login-channel-design.md）。start 的 content 为空；
     *  submit 的 content 是 hub 转来的 {login_id, code}（授权码只进子进程 stdin，不写日志）。 */
    | "agy_login_start" | "agy_login_submit"
    /** #6135 (#6131 PR2) — Codex 单节点 Device Code 登录（start / read / cancel）。 */
    | "codex_login_start" | "codex_login_read" | "codex_login_cancel"
    /** #6175 — Grok 单节点 Device Code 登录（start / read / cancel，与 codex_login_* 协议镜像对齐）。 */
    | "grok_login_start" | "grok_login_read" | "grok_login_cancel"
    /** #6197 — 宿主机 Daemon 受控白名单隔离安装运行时 CLI（start / read）与立即刷新就绪自检。 */
    | "runtime_install_start" | "runtime_install_read" | "runtime_readiness_refresh";
  content?: string;
}

export interface ProcessRulesFileDeps {
  callCommHub: (method: string, params: Record<string, unknown>) => Promise<any>;
  runtime: string | null | undefined;
  workDir: string;
  log: (msg: string) => void;
  warn: (msg: string) => void;
  /** 技能根目录用;缺省取 os.homedir() / process.env.CODEX_HOME。 */
  home?: string;
  codexHome?: string;
  /** logs_tail 用:读本进程自己的日志并脱敏(agent-node 的 runtime/node-logs.ts,由 cli.ts 注入)。
   *  参数是 hub 转来的过滤 JSON;没有路径。缺省(例如 claude-code 通道进程)时 logs_tail 回 failed。 */
  logsTail?: (rawParams: string | undefined) => Promise<{ files: string[]; lines: unknown[]; matched: number }>;
  /** 可选脱敏回调（cli.ts 注入 persistenceRedactor），轮询失败写告警前先过它。 */
  redact?: (text: string) => string;
  /** agy 登录会话管理器（agy-login.ts 的 createAgyLoginManager()）；非 antigravity 节点不注入。 */
  agyLogin?: {
    start(): Promise<{ ok: true; session: { loginId: string; url: string; expiresAt: number } } | { ok: false; reason: string }>;
    submit(loginId: string, code: string): Promise<{ ok: true } | { ok: false; reason: string }>;
    cancel(loginId?: string): boolean;
  };
  /** agy 登录/切号成功后的回调：立即清旧账号会话、强制重探 agy models 并刷新上报快照。 */
  onAgyLoginSuccess?: () => void | Promise<void>;
  /** #6135 (#6131 PR2) — Codex 单节点 Device Code 登录管理器；仅 codex / codex-app-server 注入。 */
  codexLogin?: {
    start(): Promise<
      | { ok: true; view: { loginId: string | null; status: string; challenge?: { loginId: string; verificationUrl: string; userCode: string; expiresAt: number }; error?: string; account?: string | null } }
      | { ok: false; reason: string; view: { loginId: string | null; status: string; error?: string } }
    >;
    status(loginId?: string): { loginId: string | null; status: string; challenge?: { loginId: string; verificationUrl: string; userCode: string; expiresAt: number }; error?: string; account?: string | null };
    cancel(loginId?: string): boolean;
  };
  /** #6175 — Grok 单节点 Device Code 登录管理器；仅 grok-build-acp / grok-build-cli 注入。 */
  grokLogin?: {
    start(): Promise<
      | { ok: true; view: { loginId: string | null; status: string; challenge?: { loginId: string; verificationUrl: string; userCode: string; expiresAt: number }; error?: string; account?: string | null } }
      | { ok: false; reason: string; view: { loginId: string | null; status: string; error?: string } }
    >;
    status(loginId?: string): { loginId: string | null; status: string; challenge?: { loginId: string; verificationUrl: string; userCode: string; expiresAt: number }; error?: string; account?: string | null };
    cancel(loginId?: string): boolean;
  };
  /** #6197 — 宿主机 Daemon 白名单隔离安装器（仅 host_supervisor 注入）。 */
  runtimeInstaller?: {
    start(runtime: unknown, preferredRequestId?: string):
      | { ok: true; request_id: string; runtime: string; state: string; stage: string; version?: string; error_code?: string; error_message?: string }
      | { ok: false; request_id?: string; error_code: string; error_message: string };
    read(requestId: unknown):
      | { ok: true; request_id: string; runtime: string; state: string; stage: string; version?: string; error_code?: string; error_message?: string }
      | { ok: false; request_id?: string; error_code: string; error_message: string };
  };
  /** #6197 — 宿主机 Daemon 立即重跑 runtime_readiness 自检并上报心跳（仅 host_supervisor 注入）。 */
  onRuntimeReadinessRefresh?: () => Promise<Record<string, unknown> | undefined>;
}

/** 一次门铃最多处理这么多条，防止 hub 侧异常堆积把节点拖进死循环。 */
export const RULES_FILE_MAX_PER_DOORBELL = 8;

/**
 * 门铃处理器：拉 pending 请求直到空，每条 ack done / failed。
 * 返回处理条数（测试用）。
 */
const activeDrains = new WeakMap<ProcessRulesFileDeps["callCommHub"], Promise<number>>();
const pollResetters = new WeakMap<ProcessRulesFileDeps["callCommHub"], Set<() => void>>();

/** Doorbells, reconnects and polling share one drain per authenticated client. */
export function processRulesFileRequests(deps: ProcessRulesFileDeps): Promise<number> {
  const active = activeDrains.get(deps.callCommHub);
  if (active) return active;
  const drain = drainRulesFileRequests(deps)
    .then((handled) => {
      const resetters = pollResetters.get(deps.callCommHub);
      if (resetters) {
        for (const reset of [...resetters]) reset();
      }
      return handled;
    })
    .finally(() => activeDrains.delete(deps.callCommHub));
  activeDrains.set(deps.callCommHub, drain);
  return drain;
}

export const RULES_FILE_POLL_MS = 15_000;
export const RULES_FILE_POLL_MAX_BACKOFF_MS = 5 * 60_000;

export interface RulesFilePollingOptions {
  intervalMs?: number;
  maxBackoffMs?: number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

const POLL_ERROR_SCRUB_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:ntok|utok|atok|stok)_[A-Za-z0-9_-]{3,}\b/g, "[REDACTED]"],
  [/\bghp_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "[REDACTED]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{16,}\b/g, "[REDACTED]"],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g, "[REDACTED]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED]"],
  [/(\b(?:proxy-)?authorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;'"}\]]+/gi, "$1[REDACTED]"],
  [/(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{4,}/gi, "$1[REDACTED]"],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^@\s/]+@/gi, "$1[REDACTED]@"],
  [/(\b[A-Za-z0-9_]*(?:token|secret|password|passwd|api_?key|auth)\s*[:=]\s*["']?)[^\s,;'"}\]]+/gi, "$1[REDACTED]"],
  [/([?&](?:token|access_token|api_key|apikey|key|secret|password|auth)=)[^&\s]+/gi, "$1[REDACTED]"],
  [/(^|[\s(:='"\[])(\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*)/g, "$1[REDACTED_PATH]"],
  [/\b[A-Za-z]:\\(?:[^\s\\/:*?"<>|]+\\)*[^\s\\/:*?"<>|]*/g, "[REDACTED_PATH]"],
];

/** Self-contained redacted single-line summary for rules-file poll failures (parity-safe: zero extra imports). */
export function formatRulesFilePollError(
  err: unknown,
  redact?: (text: string) => string,
  maxLen = 160,
): string {
  let headline: string;
  if (err instanceof Error) {
    const name = err.name && err.name !== "Error" ? err.name : "Error";
    headline = err.message ? `${name}: ${err.message}` : name;
  } else if (typeof err === "string") {
    headline = err;
  } else if (err && typeof err === "object" && typeof (err as any).message === "string") {
    headline = String((err as any).message);
  } else {
    headline = String(err);
  }

  const codes: string[] = [];
  const seen = new Set<unknown>();
  const queue: Array<{ node: unknown; depth: number }> = [{ node: err, depth: 0 }];
  while (queue.length > 0) {
    const { node, depth } = queue.shift()!;
    if (!node || typeof node !== "object" || depth > 5 || seen.has(node)) continue;
    seen.add(node);
    const rec = node as Record<string, unknown>;
    if (typeof rec.code === "string" && rec.code.trim()) {
      const c = rec.code.trim().toUpperCase();
      if (!headline.toUpperCase().includes(c) && !codes.includes(c)) codes.push(c);
    } else if (typeof rec.code === "number" && Number.isFinite(rec.code)) {
      const c = String(rec.code);
      if (!headline.includes(c) && !codes.includes(c)) codes.push(c);
    }
    if (rec.cause !== undefined) queue.push({ node: rec.cause, depth: depth + 1 });
    if (Array.isArray(rec.errors)) {
      for (const inner of rec.errors.slice(0, 4)) queue.push({ node: inner, depth: depth + 1 });
    }
  }

  let text = codes.length > 0 ? `${headline} (${codes.slice(0, 2).join(", ")})` : headline;
  if (redact) {
    try {
      text = redact(text);
    } catch {
      // Never let a custom redactor break poll warning emission.
    }
  }
  for (const [pattern, replacement] of POLL_ERROR_SCRUB_PATTERNS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, replacement);
  }
  text = text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!text) return "unknown error";
  const cap = Math.max(32, maxLen);
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}

function formatPollInterval(ms: number): string {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

export function startRulesFilePolling(
  deps: ProcessRulesFileDeps,
  intervalOrOptions: number | RulesFilePollingOptions = RULES_FILE_POLL_MS,
): () => void {
  const opts: RulesFilePollingOptions =
    typeof intervalOrOptions === "number" ? { intervalMs: intervalOrOptions } : intervalOrOptions;
  const baseMs = Math.max(1, opts.intervalMs ?? RULES_FILE_POLL_MS);
  const maxBackoffMs = Math.max(baseMs, opts.maxBackoffMs ?? RULES_FILE_POLL_MAX_BACKOFF_MS);
  const setTimeoutFn = opts.setTimeout ?? setTimeout;
  const clearTimeoutFn = opts.clearTimeout ?? clearTimeout;

  let stopped = false;
  let inFlight = false;
  let consecutiveFailures = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  };

  const schedule = (delayMs: number) => {
    clearTimer();
    if (stopped) return;
    timer = setTimeoutFn(() => {
      timer = null;
      void runTick();
    }, delayMs);
    (timer as any)?.unref?.();
  };

  const onDrainSuccess = () => {
    if (stopped || consecutiveFailures === 0) return;
    const prevStreak = consecutiveFailures;
    consecutiveFailures = 0;
    deps.log(
      `[rules-file] poll recovered after ${prevStreak} failure(s); interval reset to ${formatPollInterval(baseMs)}`,
    );
    if (!inFlight) {
      schedule(baseMs);
    }
  };

  let resetters = pollResetters.get(deps.callCommHub);
  if (!resetters) {
    resetters = new Set();
    pollResetters.set(deps.callCommHub, resetters);
  }
  resetters.add(onDrainSuccess);

  const runTick = async () => {
    if (stopped) return;
    inFlight = true;
    try {
      await processRulesFileRequests(deps);
      inFlight = false;
      if (stopped) return;
      consecutiveFailures = 0;
      schedule(baseMs);
    } catch (err) {
      inFlight = false;
      if (stopped) return;
      consecutiveFailures += 1;
      const nextDelayMs = Math.min(maxBackoffMs, baseMs * Math.pow(2, consecutiveFailures));
      const summary = formatRulesFilePollError(err, deps.redact);
      deps.warn(
        `[rules-file] poll_failed (streak=${consecutiveFailures}, next=${formatPollInterval(nextDelayMs)}): ${summary}`,
      );
      schedule(nextDelayMs);
    }
  };

  schedule(baseMs);

  return () => {
    stopped = true;
    clearTimer();
    const set = pollResetters.get(deps.callCommHub);
    if (set) {
      set.delete(onDrainSuccess);
      if (set.size === 0) pollResetters.delete(deps.callCommHub);
    }
  };
}

async function drainRulesFileRequests(deps: ProcessRulesFileDeps): Promise<number> {
  let handled = 0;
  for (let i = 0; i < RULES_FILE_MAX_PER_DOORBELL; i++) {
    const pull = await deps.callCommHub("get_rules_file_request", {});
    const req = pull?.request as RulesFileRequest | null | undefined;
    if (!req || typeof req.request_id !== "string") return handled;
    handled += 1;
    let failedSkillSlug: string | null = null;
    try {
      if (req.op === "read") {
        const r = await readRulesFile(deps.workDir, deps.runtime);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: r.file_name,
          exists: r.exists,
          content: r.content,
        });
        deps.log(`[rules-file] read ${r.file_name} exists=${r.exists} bytes=${Buffer.byteLength(r.content, "utf8")} (${req.request_id})`);
      } else if (req.op === "write") {
        const r = await writeRulesFile(deps.workDir, deps.runtime, req.content);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: r.file_name,
          exists: true,
        });
        deps.log(`[rules-file] wrote ${r.file_name} bytes=${r.bytes} (${req.request_id})`);
      } else if (req.op === "skills_list") {
        const view = await skillView(deps.runtime, { workDir: deps.workDir, home: deps.home, codexHome: deps.codexHome ?? process.env.CODEX_HOME });
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "skills",
          exists: view.skills.length > 0,
          content: JSON.stringify(view),
        });
        deps.log(`[skills] listed ${view.skills.length} skill(s) (${req.request_id})`);
      } else if (req.op === "skill_read") {
        const r = await readSkill(deps.runtime, { workDir: deps.workDir, home: deps.home, codexHome: deps.codexHome ?? process.env.CODEX_HOME }, req.content);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: r.name,
          exists: true,
          content: JSON.stringify(r),
        });
        deps.log(`[skills] read ${r.path_rel} bytes=${Buffer.byteLength(r.content, "utf8")} (${req.request_id})`);
      } else if (req.op === "skill_install") {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(String(req.content || "")) as Record<string, unknown>;
        } catch {
          throw new Error("skill_install payload must be valid JSON");
        }
        if (isValidManagedSkillSlug(parsed.slug)) failedSkillSlug = parsed.slug;
        const r = await installManagedSkill(
          {
            skill_id: typeof parsed.skill_id === "string" ? parsed.skill_id : "",
            slug: String(parsed.slug ?? ""),
            version: typeof parsed.version === "string" ? parsed.version : undefined,
            content: typeof parsed.content === "string" ? parsed.content : (parsed.content as any),
            content_hash: typeof parsed.content_hash === "string"
              ? parsed.content_hash
              : typeof parsed.sha256 === "string"
                ? parsed.sha256
                : undefined,
            // 门铃按节点安装一律强制 origin="install"（忽略 payload 里任何 origin 字段），
            // 防止下次全网同步清理 team_sync 时误删管理员手动安装的技能；
            // 只有 team-skills-sync 主动拉取路径才写 origin="team_sync"。
            origin: "install",
          },
          { workDir: deps.workDir, home: deps.home, codexHome: deps.codexHome ?? process.env.CODEX_HOME },
          {
            runtime: deps.runtime,
            requireContentHash: true,
            failOnRuntimeConflict: true,
            say: { log: deps.log, warn: deps.warn },
          },
        );
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: r.slug,
          exists: true,
          content: JSON.stringify(r),
        });
        deps.log(
          `[skills] installed ${r.slug}@${r.version} action=${r.action} scope=${r.runtime_skill_scope} linked=${r.linked_dirs.join(",") || "none"} (${req.request_id})`,
        );
      } else if (req.op === "skill_uninstall") {
        const raw = typeof req.content === "string" ? req.content.trim() : "";
        let slug: unknown = raw;
        if (raw.startsWith("{")) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            throw new Error("skill_uninstall payload must be valid JSON or slug");
          }
          slug = parsed.slug;
        }
        if (isValidManagedSkillSlug(slug)) failedSkillSlug = slug;
        const r = await uninstallManagedSkill(
          slug,
          { workDir: deps.workDir, home: deps.home, codexHome: deps.codexHome ?? process.env.CODEX_HOME },
          { runtime: deps.runtime },
        );
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: r.slug,
          exists: false,
          content: JSON.stringify(r),
        });
        deps.log(`[skills] uninstalled ${r.slug} removed=${r.removed} unlinked=${r.unlinked_dirs.join(",") || "none"} (${req.request_id})`);
      } else if (req.op === "files_list") {
        // 根目录与 resolveRulesFilePath 相同(deps.workDir);边界全在 node-files.ts。
        const r = await listNodeFiles(deps.workDir, req.content);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "files",
          exists: true,
          content: JSON.stringify(r),
        });
        deps.log(`[files] listed ${r.path || "."} entries=${r.entries.length}/${r.total} (${req.request_id})`);
      } else if (req.op === "file_read") {
        const r = await readNodeFile(deps.workDir, req.content);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: r.name,
          exists: true,
          content: JSON.stringify(r),
        });
        deps.log(`[files] read ${r.path} kind=${r.kind} (${req.request_id})`);
      } else if (req.op === "agy_login_start") {
        if (!deps.agyLogin) throw new Error("this node does not serve agy login (runtime is not antigravity)");
        const r = await deps.agyLogin.start();
        if (!r.ok) throw new Error(`agy login start failed: ${r.reason}`);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "agy-login",
          exists: true,
          content: JSON.stringify({ url: r.session.url, login_id: r.session.loginId, expires_at: r.session.expiresAt }),
        });
        // 不打印 URL。URL 里含 state/挑战参数，只留在 hub 的结果里给发起者。
        deps.log(`[agy-login] start ok (${req.request_id})`);
      } else if (req.op === "agy_login_submit") {
        if (!deps.agyLogin) throw new Error("this node does not serve agy login (runtime is not antigravity)");
        const parsed = JSON.parse(String(req.content || "{}"));
        const r = await deps.agyLogin.submit(String(parsed.login_id || ""), String(parsed.code || ""));
        if (!r.ok) throw new Error(`agy login submit failed: ${r.reason}`);
        // 先 ack done 让 Hub 立刻确认登录成功并清除授权码，避免慢速探测/重报触发 60s 规则请求超时；
        // 随后以 best-effort 后台异步刷新会话与 agy_login_state 快照。
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "agy-login",
          exists: true,
          content: JSON.stringify({ ok: true }),
        });
        deps.log(`[agy-login] submit ok (${req.request_id})`);
        if (deps.onAgyLoginSuccess) {
          void Promise.resolve()
            .then(() => deps.onAgyLoginSuccess?.())
            .catch((refreshErr: any) => {
              deps.warn(`[agy-login] post-login refresh failed: ${String(refreshErr?.message || refreshErr).slice(0, 200)}`);
            });
        }
      } else if (req.op === "codex_login_start") {
        if (!deps.codexLogin) throw new Error("this node does not serve codex login (runtime is not codex)");
        const r = await deps.codexLogin.start();
        if (!r.ok) throw new Error(`codex login start failed: ${r.reason}`);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "codex-login",
          exists: true,
          content: JSON.stringify(r.view),
        });
        // 不打印 userCode。一次性设备码只通过 Hub 返回给发起者。
        deps.log(`[codex-login] start ok (${req.request_id})`);
      } else if (req.op === "codex_login_read") {
        if (!deps.codexLogin) throw new Error("this node does not serve codex login (runtime is not codex)");
        let loginId: string | undefined;
        try {
          const parsed = JSON.parse(String(req.content || "{}"));
          if (typeof parsed?.login_id === "string" && parsed.login_id.trim()) loginId = parsed.login_id.trim();
        } catch { /* empty/invalid content reads current active state */ }
        const view = deps.codexLogin.status(loginId);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "codex-login",
          exists: true,
          content: JSON.stringify(view),
        });
        deps.log(`[codex-login] read status=${view.status} (${req.request_id})`);
      } else if (req.op === "codex_login_cancel") {
        if (!deps.codexLogin) throw new Error("this node does not serve codex login (runtime is not codex)");
        let loginId: string | undefined;
        try {
          const parsed = JSON.parse(String(req.content || "{}"));
          if (typeof parsed?.login_id === "string" && parsed.login_id.trim()) loginId = parsed.login_id.trim();
        } catch { /* empty/invalid content cancels current active login */ }
        const cancelled = deps.codexLogin.cancel(loginId);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "codex-login",
          exists: true,
          content: JSON.stringify({ cancelled }),
        });
        deps.log(`[codex-login] cancel=${cancelled} (${req.request_id})`);
      } else if (req.op === "grok_login_start") {
        if (!deps.grokLogin) throw new Error("this node does not serve grok login (runtime is not grok)");
        const r = await deps.grokLogin.start();
        if (!r.ok) throw new Error(`grok login start failed: ${r.reason}`);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "grok-login",
          exists: true,
          content: JSON.stringify(r.view),
        });
        // 不打印 userCode / verificationUrl。一次性设备码只通过 Hub 返回给发起者。
        deps.log(`[grok-login] start ok (${req.request_id})`);
      } else if (req.op === "grok_login_read") {
        if (!deps.grokLogin) throw new Error("this node does not serve grok login (runtime is not grok)");
        let loginId: string | undefined;
        try {
          const parsed = JSON.parse(String(req.content || "{}"));
          if (typeof parsed?.login_id === "string" && parsed.login_id.trim()) loginId = parsed.login_id.trim();
        } catch { /* empty/invalid content reads current active state */ }
        const view = deps.grokLogin.status(loginId);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "grok-login",
          exists: true,
          content: JSON.stringify(view),
        });
        deps.log(`[grok-login] read status=${view.status} (${req.request_id})`);
      } else if (req.op === "grok_login_cancel") {
        if (!deps.grokLogin) throw new Error("this node does not serve grok login (runtime is not grok)");
        let loginId: string | undefined;
        try {
          const parsed = JSON.parse(String(req.content || "{}"));
          if (typeof parsed?.login_id === "string" && parsed.login_id.trim()) loginId = parsed.login_id.trim();
        } catch { /* empty/invalid content cancels current active login */ }
        const cancelled = deps.grokLogin.cancel(loginId);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "grok-login",
          exists: true,
          content: JSON.stringify({ cancelled }),
        });
        deps.log(`[grok-login] cancel=${cancelled} (${req.request_id})`);
      } else if (req.op === "runtime_install_start") {
        if (!deps.runtimeInstaller) throw new Error("this node does not support runtime install (not a host_supervisor daemon)");
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(String(req.content || "{}")) as Record<string, unknown>;
        } catch {
          throw new Error("runtime_install_start payload must be valid JSON");
        }
        const preferredId = typeof parsed?.request_id === "string" && parsed.request_id.trim()
          ? parsed.request_id.trim()
          : req.request_id;
        const r = deps.runtimeInstaller.start(parsed?.runtime, preferredId);
        if (!r.ok) throw new Error(`${r.error_code}: ${r.error_message}`);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "runtime-install",
          exists: true,
          content: JSON.stringify(r),
        });
        deps.log(`[runtime-install] start runtime=${r.runtime} state=${r.state} job=${r.request_id} (${req.request_id})`);
      } else if (req.op === "runtime_install_read") {
        if (!deps.runtimeInstaller) throw new Error("this node does not support runtime install (not a host_supervisor daemon)");
        const raw = typeof req.content === "string" ? req.content.trim() : "";
        let targetId: unknown = "";
        if (raw.startsWith("{")) {
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            targetId = parsed?.request_id;
          } catch {
            throw new Error("runtime_install_read payload must be valid JSON");
          }
        } else if (raw) {
          targetId = raw;
        }
        const r = deps.runtimeInstaller.read(targetId);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "runtime-install",
          exists: r.ok,
          content: JSON.stringify(r),
        });
        deps.log(`[runtime-install] read ok=${r.ok} state=${r.ok ? r.state : r.error_code} (${req.request_id})`);
      } else if (req.op === "runtime_readiness_refresh") {
        if (!deps.onRuntimeReadinessRefresh) {
          throw new Error("this node does not support runtime readiness refresh (not a host_supervisor daemon)");
        }
        const readiness = await deps.onRuntimeReadinessRefresh();
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "runtime-readiness",
          exists: true,
          content: JSON.stringify({ ok: true, runtime_readiness: readiness ?? {} }),
        });
        deps.log(`[runtime-readiness] refreshed via doorbell (${req.request_id})`);
      } else if (req.op === "logs_tail") {
        if (!deps.logsTail) throw new Error("this process does not serve its run log");
        const r = await deps.logsTail(req.content);
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "done",
          file_name: "logs",
          exists: r.files.length > 0,
          content: JSON.stringify(r),
        });
        // 不记过滤词本身:grep 可能是用户粘进来的一段敏感文本。
        deps.log(`[logs] tail lines=${r.lines.length}/${r.matched} files=${r.files.length} (${req.request_id})`);
      } else {
        throw new Error(`unknown op ${String((req as any).op)}`);
      }
    } catch (err: any) {
      const msg = String(err?.message || err).slice(0, 500);
      deps.warn(`[rules-file] ${req.op} failed (${req.request_id}): ${msg}`);
      try {
        await deps.callCommHub("ack_rules_file_request", {
          request_id: req.request_id,
          status: "failed",
          file_name: req.op === "logs_tail"
            ? "logs"
            : req.op === "codex_login_start" || req.op === "codex_login_read" || req.op === "codex_login_cancel"
              ? "codex-login"
              : req.op === "grok_login_start" || req.op === "grok_login_read" || req.op === "grok_login_cancel"
                ? "grok-login"
              : req.op === "runtime_install_start" || req.op === "runtime_install_read"
                ? "runtime-install"
              : req.op === "runtime_readiness_refresh"
                ? "runtime-readiness"
              : req.op === "skill_install" || req.op === "skill_uninstall"
              ? (failedSkillSlug ?? "skills")
              : req.op === "skills_list" || req.op === "skill_read"
                ? "skills"
                : req.op === "files_list" || req.op === "file_read"
                  ? "files"
                  : rulesFileNameForRuntime(deps.runtime),
          error: msg,
        });
      } catch (ackErr: any) {
        deps.warn(`[rules-file] ack failed for ${req.request_id}: ${ackErr?.message || ackErr}`);
      }
    }
  }
  return handled;
}
