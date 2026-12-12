// RFC-027 §2.4 — daemon-side stop/delete handler.
//
// Receives an SSE `{type:'stop_node', request_id}` doorbell from hub
// (sent by the stop_node / delete_node MCP tool dispatcher), pulls the
// envelope via get_stop_request, runs SIGTERM → grace → SIGKILL on
// the recorded PID, optionally backs up the child's workdir to
// `~/.anet/deleted/<ts>-<alias>/` with chmod 700, then acks via
// ack_stop_request.
//
// Key invariants (§2.4):
//   - We never fork/exec a binary in this path — only `process.kill`
//     a PID that we previously stored via `recordSpawnedChild` (RFC-026
//     §4.2 attack-surface seal). ONE exception (#596): a Codex TUI
//     co-presence child whose own identity marker is on disk is torn down
//     by the product's `anet node stop <alias>`, run with the SAME pinned,
//     hash-verified anet binary and minimalEnv() that create/start already
//     fork, fixed argv, no shell, cwd = the child's workdir. That command
//     only reaps processes carrying the node's ANET_NODE_MARKER; see
//     copresenceTeardownFor below for why pid signals cannot reach them.
//     OpenCode co-presence also uses that pinned CLI: its existing stop path
//     freezes process ownership, drains the bridge, then verifies tmux cleanup.
//   - backup_path naming = `<Date.now()>-<alias>` so the same alias can
//     be deleted-and-recreated without collision (scenario K).
//   - chmod 700 immediately after rename, even if source dir was looser
//     (secret/env_refs files mustn't leak via the trash dir; D7 nit).
//   - `noop_not_my_child` is informational — not an error. Daemon restart
//     before rebuildChildrenMapOnBoot lands is the common cause. Hub-side
//     sweeper / reconciliation picks up the row eventually.

import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { daemonCliLaunch } from "./daemon-cli-launch.js";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { childWorkDirFor, forgetChildWorkdir, otherNodeIn } from "./child-workdir.js";
import {
  GitWorktreeError,
  inspectGitWorktreeCleanliness,
  readWorktreeMetadataFromConfig,
  removeGitWorktreeSafely,
  type WorktreeMetadata,
} from "./git-worktree.js";
import { adoptedChild } from "./adopt-registry.js";
import { handleAdoptedLifecycle } from "./adopt-lifecycle.js";
import type { AdoptDaemonDeps } from "./adopt-daemon.js";
import { resolveChildDirName } from "./child-dir-name.js";

const execFileP = promisify(execFile);

// Module-level child map. Filled by recordSpawnedChild when create-node-
// daemon successfully spawns a child; consumed by handleStopDoorbell to
// know which PID to signal. PR1 keeps it in-process — PR1.1 will add
// pgrep-based boot recovery (rebuildChildrenMapOnBoot stub below).
export interface ChildEntry {
  pid: number;
  started_at: number;
  child_node_id: string;
  alias: string;
}
const childrenMap = new Map<string, ChildEntry>();

// #5943 — monotonic per-child lifecycle epoch. Incremented whenever a child
// generation is recorded (create/start) or superseded by a valid stop/delete/start
// doorbell. Lets an in-flight create_node +5s liveness check wake up and stand
// down immediately instead of misreading an intentional stop/delete/start as
// `runtime_capability_check_failed` (which would wipe the restarted PID from
// childrenMap and cause Hub to revoke the child's ntok_).
const childLifecycleEpochs = new Map<string, number>();
const childLifecycleWaiters = new Map<string, Set<() => void>>();

export function getChildLifecycleEpoch(child_node_id: string): number {
  return childLifecycleEpochs.get(child_node_id) ?? 0;
}

export function bumpChildLifecycleEpoch(child_node_id: string): number {
  const next = (childLifecycleEpochs.get(child_node_id) ?? 0) + 1;
  childLifecycleEpochs.set(child_node_id, next);
  const waiters = childLifecycleWaiters.get(child_node_id);
  if (waiters) {
    childLifecycleWaiters.delete(child_node_id);
    for (const wake of waiters) {
      try { wake(); } catch { /* best-effort */ }
    }
  }
  return next;
}

/** Wait up to `ms` milliseconds, or return early with `{ superseded: true }`
 *  as soon as `child_node_id`'s lifecycle epoch advances past `expectedEpoch`. */
export function waitForTimeoutOrLifecycleChange(
  child_node_id: string,
  expectedEpoch: number,
  ms: number,
): Promise<{ superseded: boolean }> {
  if (getChildLifecycleEpoch(child_node_id) !== expectedEpoch) {
    return Promise.resolve({ superseded: true });
  }
  return new Promise<{ superseded: boolean }>((resolve) => {
    let settled = false;
    let waiters = childLifecycleWaiters.get(child_node_id);
    if (!waiters) {
      waiters = new Set();
      childLifecycleWaiters.set(child_node_id, waiters);
    }
    const finish = (superseded: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waiters!.delete(onBump);
      if (waiters!.size === 0) childLifecycleWaiters.delete(child_node_id);
      resolve({ superseded });
    };
    const onBump = () => finish(true);
    waiters.add(onBump);
    const timer = setTimeout(() => finish(getChildLifecycleEpoch(child_node_id) !== expectedEpoch), ms);
  });
}

/** Called by create-node-daemon after a successful spawn. Idempotent
 *  — re-recording an existing child_node_id overwrites (e.g. on rename
 *  cycle). The hub-side state machine already prevents duplicate
 *  create dispatches for the same alias. Returns the child's new lifecycle epoch. */
export function recordSpawnedChild(child_node_id: string, alias: string, pid: number): number {
  childrenMap.set(child_node_id, { pid, started_at: Date.now(), child_node_id, alias });
  return bumpChildLifecycleEpoch(child_node_id);
}

/** #1293 — undo a `recordSpawnedChild` when the spawn turns out not to
 *  have produced a usable child (capability fail-fast tripped).
 *
 *  🔴 这个函数存在的唯一理由是让记录可以**提前**：子节点在 spawn 那一刻就对 hub 可见,
 *     而记录原本排在 5 秒能力检查之后 —— 中间那段窗口里,hub 认识它、daemon 不认,
 *     任何 stop/delete 都 ack `noop_not_my_child`,hub 侧不收敛(#1293 实测约 5s)。
 *     提前记录必须配一个移除,否则能力检查失败时会在 map 里留一条**死条目**,
 *     而 handleStopDoorbell 会照着它去 signal 一个已经不存在的 pid。
 *  返回是否真的删掉了一条 —— 调用方可以据此判断「我记过吗」,而不是假设。 */
export function forgetSpawnedChild(child_node_id: string, expectedPid?: number): boolean {
  if (expectedPid !== undefined) return forgetSpawnedChildIfPid(child_node_id, expectedPid);
  return childrenMap.delete(child_node_id);
}

/** #596 — drop the entry only if it still records `pid`. A co-presence
 *  launcher (`anet node start` for a codexCopresence child) brings up its
 *  tmux sessions and then EXITS by design; keeping its dead pid in the map
 *  would let a later stop signal whatever process reuses that number. The
 *  pid check keeps a newer generation's entry (start_node re-record) intact. */
export function forgetSpawnedChildIfPid(child_node_id: string, pid: number): boolean {
  const cur = childrenMap.get(child_node_id);
  if (!cur || cur.pid !== pid) return false;
  return childrenMap.delete(child_node_id);
}

/** Test-only helper — clears the map so test suites can isolate. NOT
 *  exposed via cli; daemon runtime never wants to drop its tracking
 *  state mid-flight. */
export function _resetChildrenMapForTest(): void {
  childrenMap.clear();
  childLifecycleEpochs.clear();
  for (const waiters of childLifecycleWaiters.values()) {
    for (const wake of waiters) {
      try { wake(); } catch { /* best-effort */ }
    }
  }
  childLifecycleWaiters.clear();
}

/** Read-only access for diagnostics. */
export function getChildrenSnapshot(): ChildEntry[] {
  return Array.from(childrenMap.values());
}

export interface StopDoorbellDeps {
  platform?: NodeJS.Platform;
  adoption?: AdoptDaemonDeps;
  callCommHub: (tool: string, args: Record<string, unknown>) => Promise<any>;
  log: (msg: string) => void;
  warn: (msg: string) => void;
  // Path roots. Defaulted from process.env.HOME in cli wiring; tests
  // can override to a temp dir.
  // #1474 finding-1 — daemon 的 cwd 基准(= process.cwd(),与 create-node-daemon 写
  // config 用的 deps.workDir 同源)。根从它派生,不硬编码 homedir()——daemon 从非 $HOME
  // 目录跑时,create 落 $CWD/.anet/nodes 而按 homedir 去删/搬会扑空、密钥原地残留。
  workDir?: string;
  workdirRoot?: string;       // 默认 <workDir>/.anet/nodes — child config 目录
  deletedRoot?: string;       // 默认 <workDir>/.anet/deleted — 回收站
  // Allow tests to inject a fake kill / sleep / rename / clock so we
  // can drive the state machine without burning real wall-clock or
  // spawning real subprocesses. Production wires these to node:process
  // / setTimeout / Date.now / node:fs.
  signalProcess?: (pid: number, signal: NodeJS.Signals | 0) => void;
  // #1474 finding-2 — 解析某 pid 的真实进程组 id(pgrp)。默认读 /proc/<pid>/stat;
  // 可注入以便测试。返回 null=解析不到(退回 pgid==pid 的旧假设)。
  readPgid?: (pid: number) => number | null;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;          // virtual clock for tests; defaults to Date.now
  renameDir?: (src: string, dst: string) => void;
  ensureDir?: (path: string, mode: number) => void;
  chmod?: (path: string, mode: number) => void;
  // #596 — run the product's co-presence teardown (`anet node stop <alias>`
  // in the child's workdir). Injectable for tests; default forks the pinned
  // anet binary (see the header exception).
  stopCopresenceNode?: (alias: string, childWorkDir: string) => Promise<CopresenceTeardownResult>;
  // Tests inject this so delete can prove it waits out a still-exiting
  // grandchild before rename. Production lists via pgrep + /proc cmdline.
  listMatchingChildPids?: (alias: string, configPaths: string[]) => Promise<number[]>;
}

export interface CopresenceTeardownResult { ok: boolean; detail: string }

export const DAEMON_CLI_STOP_TIMEOUT_MS = 120_000;

interface GetStopRequestResult {
  ok: boolean;
  error?: string;
  request_id?: string;
  child_node_id?: string;
  child_alias?: string;
  action?: "stop" | "delete";
  delete_config?: boolean;
  /** #6136 — opt-in clean worktree removal on delete_node. Default false (NEVER delete worktree). */
  remove_worktree?: boolean;
  grace_seconds?: number;
  force?: boolean;
}

async function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** kill-0 check — does PID still exist? Used to poll for reap. */
function isAlive(pid: number, signalProcess: (pid: number, signal: NodeJS.Signals | 0) => void): boolean {
  try {
    signalProcess(pid, 0);
    return true;
  } catch (e: any) {
    if (e?.code === "ESRCH") return false;
    throw e;
  }
}

/** Wait up to `timeoutMs` for the PID to die. Polls every 200ms.
 * `now` is injectable so tests can drive a virtual clock instead of
 * burning real wall-clock (PR1 SF-1 #345 review catch: the SIGKILL
 * escalation test was timing out at the default 5s bun-test budget
 * because the real Date.now was used; under the fake sleep the loop
 * could never advance).
 */
async function waitForExit(
  pid: number,
  timeoutMs: number,
  signalProcess: (pid: number, signal: NodeJS.Signals | 0) => void,
  sleep: (ms: number) => Promise<void>,
  now: () => number = Date.now,
): Promise<boolean> {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    if (!isAlive(pid, signalProcess)) return true;
    await sleep(200);
  }
  return !isAlive(pid, signalProcess);
}


/** 把子节点的配置目录搬进回收站。命中与未命中两条 delete 路径共用它，
 *  这样「移动失败怎么办」不会在两处各写一遍然后慢慢漂开。
 *
 *  立场沿用命中路径原有的选择：移动失败**不**让整个 delete 失败 —— 子进程
 *  此时已经不在了，hub 侧的行应当收敛（删行 + 撤 ntok），本地回收站泄漏
 *  通过 warn 暴露。调用方靠 backup_path 在与不在来区分「真搬走了」和
 *  「盘上本来就没有」。 */
function moveWorkdirToTrash(
  child_alias: string,
  workdirRoot: string,
  deletedRoot: string,
  deps: StopDoorbellDeps,
  ensureDir: (p: string, mode: number) => void,
  chmod: (p: string, mode: number) => void,
  renameDir: (src: string, dst: string) => void,
): string | null {
  try {
    ensureDir(deletedRoot, 0o700);
    try { chmod(deletedRoot, 0o700); } catch { /* best-effort */ }
    const src = join(workdirRoot, child_alias);
    const dst = join(deletedRoot, `${Date.now()}-${child_alias}`);
    try {
      renameDir(src, dst);
    } catch (renameErr: any) {
      if (renameErr?.code === "EXDEV" && !deps.renameDir) {
        // Cross-filesystem move (e.g. removing a worktree on another mount to daemon trash).
        cpSync(src, dst, { recursive: true });
        rmSync(src, { recursive: true, force: true });
      } else {
        throw renameErr;
      }
    }
    chmod(dst, 0o700);
    deps.log(`[stop-daemon] backed up child workdir → ${dst} (chmod 700)`);
    return dst;
  } catch (e: any) {
    deps.warn(`[stop-daemon] backup mv failed for ${child_alias}: ${e?.message || e}`);
    return null;
  }
}

/** #571 — 这个 daemon 自己建的子节点,`anet node start` 起的 agent-node 的 argv 里
 *  带 `--config <childWorkDir>/.anet/nodes/<alias>/config.json`(绝对路径,cwd 为
 *  realpath)。这里给出这条路径的两种拼法(原样 + realpath 过的 workdirRoot),供
 *  清扫做**身份**匹配 —— 只看 `--alias` 会命中同机其他工作目录/HOME/网络里同名的节点。
 *  alias 不是单段名(含 / 或 . / ..)时返回空集:宁可不清扫,也不拼出越界路径。 */
export function expectedChildConfigPaths(workdirRoot: string, alias: string): string[] {
  if (!alias || alias === "." || alias === ".." || /[\/\0]/.test(alias)) return [];
  const out = new Set<string>([join(workdirRoot, alias, "config.json")]);
  try { out.add(join(realpathSync(workdirRoot), alias, "config.json")); } catch { /* root gone — raw form only */ }
  return [...out];
}

/** #571 — map 未命中时,daemon 对这个 child 有没有**本地记录**:它自己写下的
 *  `<workdirRoot>/<alias>/config.json` 是普通文件,且(若写了 node_id)node_id 等于请求里的。
 *  没有 = 这不是本 daemon 建的节点(手工起的、别人建的、别的工作目录里的)。 */
function hasLocalChildRecord(workdirRoot: string, alias: string, child_node_id: string): boolean {
  const [cfgPath] = expectedChildConfigPaths(workdirRoot, alias);
  if (!cfgPath) return false;
  try {
    const st = lstatSync(cfgPath);
    if (!st.isFile()) return false;
  } catch { return false; }
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    if (typeof cfg?.node_id === "string" && cfg.node_id !== child_node_id) return false;
  } catch { /* 读不懂的 config 仍是本 daemon 布局里的那个目录 — 按有记录处理 */ }
  return true;
}

/** Whether a locally managed co-presence child needs the complete CLI stop.
 * OpenCode uses its matching local node_id + runtime/mode; the CLI owns the
 * process-generation and terminal cleanup. Codex retains the marker gate
 * below (a missing Codex marker must never become permission to kill by name).
 *
 * #596 — 这个 child 是不是一个**正在占着身份标记**的 Codex TUI 共存节点。
 *
 *  共存节点的 `anet node start` 只是启动器:它把 app-server / 桥 / TUI 起在三个 tmux
 *  会话里(`<alias>-appsrv` / `<alias>-桥` / `<alias>`),写下
 *  `<node>/copresence-identity.json`(ANET_NODE_MARKER),然后**自己退出**。tmux 服务器
 *  是自己 daemonize 的,那三段既不在启动器的进程组里、argv 里也没有 `--config <本 config>`
 *  —— 所以下面的进程组信号和身份清扫一个都碰不到,stop/delete 之后它们照跑(#596 实测)。
 *
 *  判据全部来自本 daemon 自己写的那份 config:普通文件、node_id 等于请求里的、
 *  `codexCopresence: true`,并且标记文件在。
 *  🔴 标记文件不在就**不**交给 `anet node stop`:那条命令在没有标记时会退回按 tmux 会话名
 *     清扫(legacy 路径)—— 那正是「只凭 alias 杀进程」。标记在启动器起任何会话**之前**就落盘
 *     (agent-network/bin/cli.ts「marker file is written now」),所以没有标记 = 没有本节点的会话。 */
function managedOpenCodeCopresence(workdirRoot: string, alias: string, child_node_id: string): boolean {
  const [path] = expectedChildConfigPaths(workdirRoot, alias);
  if (!path) return false;
  try {
    if (!lstatSync(path).isFile()) return false;
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    return cfg?.node_id === child_node_id && cfg?.runtime === "opencode-cli" && cfg?.opencodeMode === "copresence";
  } catch { return false; }
}

export function copresenceTeardownFor(workdirRoot: string, alias: string, child_node_id: string): boolean {
  if (managedOpenCodeCopresence(workdirRoot, alias, child_node_id)) return true;
  const [cfgPath] = expectedChildConfigPaths(workdirRoot, alias);
  if (!cfgPath) return false;
  try {
    if (!lstatSync(cfgPath).isFile()) return false;
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    if (cfg?.node_id !== child_node_id) return false;
    if (cfg?.codexCopresence !== true) return false;
  } catch { return false; }
  try { lstatSync(join(workdirRoot, alias, "copresence-identity.json")); }
  catch { return false; }
  return true;
}

function tailText(s: unknown, n = 600): string {
  const t = String(s ?? "").trim();
  return t.length > n ? `…${t.slice(-n)}` : t;
}

/** `anet node stop <alias>` with the pinned binary and the daemon's minimal env.
 *  Exported (#1625) so a failed create runs the *same* stop authority as the stop
 *  doorbell instead of inventing a second, weaker one. */
export async function stopCopresenceChild(alias: string, childWorkDir: string, onProgress?: (message: string) => void): Promise<CopresenceTeardownResult> {
  const { getAnetBinAbs, minimalEnv } = await import("./create-node-daemon.js");
  let bin: string;
  try { bin = getAnetBinAbs(); }
  catch (e: any) { return { ok: false, detail: `anet binary unavailable: ${e?.message || e}` }; }
  try {
    const launch = daemonCliLaunch(bin, ["node", "stop", alias]);
    const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
      const child = execFile(launch.command, launch.args, {
        cwd: childWorkDir, env: minimalEnv(), timeout: DAEMON_CLI_STOP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
        shell: false, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve({ stdout: String(stdout) });
      });
      // Bounded live diagnostics: buffering until exit hid every stop stage
      // from the daemon when the caller's observation deadline expired first.
      let remaining = 16_000;
      const progress = (chunk: Buffer | string) => {
        if (!onProgress || remaining <= 0) return;
        const text = String(chunk).slice(0, Math.min(remaining, 600)).trim();
        remaining -= Buffer.byteLength(String(chunk));
        if (text) onProgress(text);
      };
      child.stdout?.on("data", progress);
      child.stderr?.on("data", progress);
    });
    return { ok: true, detail: tailText(stdout) };
  } catch (e: any) {
    const rc = e?.code ?? e?.signal ?? "?";
    return { ok: false, detail: `anet node stop exit=${rc}: ${tailText(e?.stderr || e?.stdout || e?.message)}` };
  }
}

/** Runs the co-presence teardown when it applies. Returns null when it does
 *  not apply or succeeded; an error string when it applied and failed (caller
 *  must ack stop_failed and keep the node dir — the marker is the only handle
 *  on the still-running generation). */
async function teardownCopresenceIfAny(
  /** #652 — the node's directory name under workdirRoot (= the alias for pre-#652 nodes). */
  alias: string | undefined,
  child_node_id: string,
  workdirRoot: string,
  deps: StopDoorbellDeps,
): Promise<string | null> {
  if (!alias || !copresenceTeardownFor(workdirRoot, alias, child_node_id)) return null;
  // workdirRoot = <childWorkDir>/.anet/nodes —— `anet node stop` 按 cwd 解析 .anet/nodes。
  const childWorkDir = dirname(dirname(workdirRoot));
  deps.log(`[stop-daemon] co-presence child ${alias}: managed local config → pinned \`anet node stop ${alias}\` in ${childWorkDir}`);
  const run = deps.stopCopresenceNode ?? stopCopresenceChild;
  let r: CopresenceTeardownResult;
  try { r = await run(alias, childWorkDir); }
  catch (e: any) { r = { ok: false, detail: String(e?.message || e) }; }
  if (r.ok) {
    deps.log(`[stop-daemon] co-presence teardown OK alias=${alias}: ${r.detail.split("\n").slice(-1)[0] || ""}`);
    return null;
  }
  deps.warn(`[stop-daemon] co-presence teardown FAILED alias=${alias}: ${r.detail}`);
  return `copresence_teardown_failed: ${r.detail}`.slice(0, 1000);
}

export async function handleStopDoorbell(
  event: { request_id: string },
  deps: StopDoorbellDeps,
): Promise<void> {
  const { request_id } = event;
  const signalProcess = deps.signalProcess ?? ((pid, sig) => { process.kill(pid, sig); });
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const renameDir = deps.renameDir ?? ((src, dst) => renameSync(src, dst));
  const ensureDir = deps.ensureDir ?? ((p, mode) => { mkdirSync(p, { recursive: true, mode }); });
  const chmod = deps.chmod ?? ((p, mode) => chmodSync(p, mode));
  const daemonWorkDir = deps.workDir ?? process.cwd();

  let req: GetStopRequestResult;
  try {
    deps.log(`[stop-daemon] request=${request_id} fetching owned stop request`);
    req = await deps.callCommHub("get_stop_request", { request_id });
  } catch (e: any) {
    deps.warn(`[stop-daemon] get_stop_request failed: ${e?.message || e}`);
    return; // hub will retry via sweeper
  }
  if (!req?.ok || !req.child_node_id || !req.action) {
    deps.warn(`[stop-daemon] get_stop_request returned error: ${req?.error || "unknown"}`);
    return;
  }
  const { child_node_id, child_alias, action, delete_config = true, remove_worktree = false, grace_seconds = 10 } = req;
  if (deps.adoption && child_alias && await handleAdoptedLifecycle({ request_id, child_node_id, child_alias, action }, deps.adoption)) return;
  // 建的时候带了工作目录的子节点,config 在 <workdir>/.anet/nodes 下;回收站也放在同一棵树里
  // (同一文件系统,rename 不会 EXDEV)。没登记 = 老布局 = daemon cwd,与改动前逐字相同。
  const childWorkDir = child_alias ? childWorkDirFor(daemonWorkDir, child_alias) : daemonWorkDir;
  // Adoption is record-only in #626. Until #627 delegates stop, fail closed;
  // an adopted process must never enter the created-child pgid/sweep machinery.
  if (child_alias && adoptedChild(daemonWorkDir, child_alias)) {
    await deps.callCommHub("ack_stop_request", { request_id: event.request_id,
      status: "stop_failed", error: "adopted_lifecycle_not_available" });
    return;
  }
  const workdirRoot = deps.workdirRoot ?? join(childWorkDir, ".anet", "nodes");
  // #652 — the alias may be Chinese; its directory under .anet/nodes/ is ASCII
  // (nodeDirNameFor). Paths use the directory, process identity keeps the alias
  // (`--alias <alias>` + `--config <dir>/config.json`). Pre-#652 nodes resolve to the alias itself.
  const dirOf = (alias: string): string => resolveChildDirName(workdirRoot, alias) ?? alias;
  const childDirName = child_alias ? dirOf(child_alias) : undefined;
  const effectivePlatform = deps.platform ?? process.platform;

  // #6136 — delete_node NEVER removes a git worktree by default. Only when the
  // caller explicitly requests `remove_worktree: true` AND the child config
  // records worktree metadata do we run a strict pre-flight cleanliness check
  // BEFORE stopping the child or touching config/disk. Dirty worktrees are
  // refused immediately (`git_worktree_dirty`) so user code is never lost.
  let worktreeToRemove: WorktreeMetadata | null = null;
  if (action === "delete" && remove_worktree === true && childDirName) {
    const meta = readWorktreeMetadataFromConfig(join(workdirRoot, childDirName, "config.json"));
    if (meta) {
      if (otherNodeIn(childWorkDir, childDirName)) {
        const err = `git_worktree_in_use: refusing to remove worktree ${childWorkDir} while another node resides in it`;
        deps.warn(`[stop-daemon] ${err}`);
        await deps.callCommHub("ack_stop_request", {
          request_id, status: "stop_failed", error: err.slice(0, 1000),
        }).catch((e: any) => { deps.warn(`[stop-daemon] ack failed: ${e?.message || e}`); });
        return;
      }
      const check = await inspectGitWorktreeCleanliness(meta.worktree_source_repo, childWorkDir, effectivePlatform);
      if (!check.registered) {
        const err = `git_worktree_not_registered: ${check.reason || `${childWorkDir} is not a registered worktree of ${meta.worktree_source_repo}`}`;
        deps.warn(`[stop-daemon] ${err}`);
        await deps.callCommHub("ack_stop_request", {
          request_id, status: "stop_failed", error: err.slice(0, 1000),
        }).catch((e: any) => { deps.warn(`[stop-daemon] ack failed: ${e?.message || e}`); });
        return;
      }
      if (!check.clean) {
        const preview = check.dirtyEntries.slice(0, 5).join(", ");
        const err = `git_worktree_dirty: refusing to remove worktree with uncommitted/untracked changes (${check.dirtyEntries.length} item(s): ${preview || check.reason || "dirty"})`;
        deps.warn(`[stop-daemon] ${err}`);
        await deps.callCommHub("ack_stop_request", {
          request_id, status: "stop_failed", error: err.slice(0, 1000),
        }).catch((e: any) => { deps.warn(`[stop-daemon] ack failed: ${e?.message || e}`); });
        return;
      }
      worktreeToRemove = meta;
    }
  }

  // When removing a worktree, move deleted config into daemonWorkDir/.anet/deleted
  // (OUTSIDE the worktree being removed) so `.anet/deleted` doesn't remain inside it.
  const deletedRoot = deps.deletedRoot ?? join(worktreeToRemove ? daemonWorkDir : childWorkDir, ".anet", "deleted");

  const finalizeWorktreeRemoval = async (): Promise<{ removed: boolean; error?: string }> => {
    if (!worktreeToRemove) return { removed: false };
    try {
      await removeGitWorktreeSafely(worktreeToRemove.worktree_source_repo, childWorkDir, effectivePlatform);
      deps.log(`[stop-daemon] removed clean git worktree: ${childWorkDir} (source=${worktreeToRemove.worktree_source_repo})`);
      return { removed: true };
    } catch (e: any) {
      const msg = e instanceof GitWorktreeError ? e.message : `git_worktree_remove_failed: ${e?.message || e}`;
      deps.warn(`[stop-daemon] git worktree removal failed/refused: ${msg}`);
      return { removed: false, error: msg.slice(0, 1000) };
    }
  };
  const forgetIfDeleted = (backup: string | null) => {
    if (!backup || !child_alias) return;
    try { forgetChildWorkdir(daemonWorkDir, child_alias); }
    catch (e: any) { deps.warn(`[stop-daemon] child workdir registry cleanup failed: ${e?.message || e}`); }
  };

  const entry = childrenMap.get(child_node_id);
  if ((deps.platform ?? process.platform) === "win32") {
    // CLI owns the persisted generation identities, including after a daemon
    // restart. Never enter pgrep, /proc, tmux or POSIX signal fallback here.
    let local: any;
    try {
      const cfg = childDirName && join(workdirRoot, childDirName, "config.json");
      if (!cfg || !lstatSync(cfg).isFile() || lstatSync(cfg).isSymbolicLink()) throw Error("missing local config");
      local = JSON.parse(readFileSync(cfg, "utf8"));
      if (local.node_id !== child_node_id || local.runtime !== "claude-agent-sdk") throw Error("local node identity/runtime mismatch");
      // #5943 — supersede any in-flight create_node +5s liveness check before stopping.
      bumpChildLifecycleEpoch(child_node_id);
      deps.log(`[stop-daemon] request=${request_id} Windows SDK local identity verified; delegating to CLI (budget=${DAEMON_CLI_STOP_TIMEOUT_MS}ms)`);
      const run = deps.stopCopresenceNode ?? ((alias: string, cwd: string) => stopCopresenceChild(alias, cwd,
        message => deps.log(`[stop-daemon] request=${request_id} CLI: ${message}`)));
      const stopped = await run(childDirName!, dirname(dirname(workdirRoot)));
      if (!stopped.ok) throw Error(stopped.detail);
    } catch (e: any) {
      const error = `windows_sdk_stop_failed: ${tailText(e?.message || e)}`;
      deps.warn(`[stop-daemon] request=${request_id} ${error}`);
      await deps.callCommHub("ack_stop_request", { request_id, status: "stop_failed", error })
        .catch((e: any) => deps.warn(`[stop-daemon] request=${request_id} failed acknowledgment: ${tailText(e?.message || e)}`));
      return;
    }
    const backup = action === "delete" && delete_config && childDirName
      ? moveWorkdirToTrash(childDirName, workdirRoot, deletedRoot, deps, ensureDir, chmod, renameDir) : null;
    forgetIfDeleted(backup);
    if (entry) forgetSpawnedChildIfPid(child_node_id, entry.pid);
    const wtRes = await finalizeWorktreeRemoval();
    if (wtRes.error) {
      await deps.callCommHub("ack_stop_request", {
        request_id, status: "stop_failed", exit_signal: "taskkill", error: wtRes.error,
        ...(backup ? { backup_path: backup } : {}),
      }).catch((e: any) => deps.warn(`[stop-daemon] request=${request_id} failed acknowledgment: ${tailText(e?.message || e)}`));
      return;
    }
    await deps.callCommHub("ack_stop_request", {
      request_id, status: "stopped", exit_signal: "taskkill",
      ...(backup ? { backup_path: backup } : {}),
      ...(wtRes.removed ? { worktree_removed: true } : {}),
    })
      .then(() => deps.log(`[stop-daemon] request=${request_id} Windows SDK stop ack accepted`))
      .catch((e: any) => deps.warn(`[stop-daemon] request=${request_id} failed acknowledgment: ${tailText(e?.message || e)}`));
    return;
  }
  if (!entry) {
    // #1286 (delete) + #1448 finding-3 (stop): no map entry, for BOTH actions.
    //
    // entry 缺失不是罕见事：成功 stop 会删 map 条目、子节点自己崩了 rebuild 的
    // pgrep 也找不到 → stop-then-delete 或 crash-then-stop 时 miss 是必然的。
    //
    // #1286 把 delete 从「ack noop_not_my_child、留 hub 卡 deleting」修成了
    // 「sweep + (delete 才)搬 workdir + ack stopped」收敛。但当时只改了 delete,
    // 对称的 stop 路径仍走老的 noop 分支 → hub 卡 stopping(finding-3 的症状)。
    //
    // 这里两个 action 统一收敛:map 只提供过 entry.pid(命中路径的 pgid 信号用),
    // child_alias 来自 hub 请求、清扫(#571 起为 sweepOrphansForChild,alias+--config 身份)按 alias(pgrep+/proc token
    // 精确)找进程——所以「daemon 重启但子节点还在跑」这种情况 sweep 会把它 SIGTERM
    // 掉,ack stopped 才是诚实的;子节点已崩则 sweep 无命中、ack stopped 同样诚实。
    // 🔴 workdir 只在 action==='delete' 时搬(stop 保留 config);stop 的 delete_config
    //    本就是 false,这里再叠一层 action 显式门,防任何 stop 请求误带 delete_config。
    deps.log(`[stop-daemon] ${action} without map entry (expected after stop / crash): ${child_node_id}`);
    // #571 —— 🔴 此前这里对**任何** child 都按 alias 全机 pgrep + SIGTERM,不看工作目录 /
    // HOME / 网络。hub 把一个手工起的节点(没有任何 daemon 链接)的 stop 路由过来时,这台
    // 机器上所有 `--alias <同名>` 的 agent-node 都会被杀。现在分两层:
    //   ① stop 且本地没有这个 child 的记录(不在 map、盘上也没有它的 config)⇒ 拒绝,
    //      ack stop_failed 把原因带回 hub,**不发任何信号**。
    //   ② 其余情况的清扫只认身份:argv 里 `--alias` 与 `--config` 都必须是本 daemon 给这个
    //      child 写的那份 config(sweepOrphansForChild)。
    // delete 在「map 无 + 盘上无 config」时仍收敛(#1286:配置已不在 = delete 的终态已成立),
    // 但同样只做身份清扫。
    if (action === "stop" && !(childDirName && hasLocalChildRecord(workdirRoot, childDirName, child_node_id))) {
      const why = `not_my_child: daemon has no local record of ${child_alias || "(no alias)"} (${child_node_id}) — ` +
        `no children-map entry and no config at ${childDirName ? join(workdirRoot, childDirName, "config.json") : workdirRoot}; ` +
        `refusing to signal processes by alias. If this node was started by hand, stop it on its machine with \`anet node stop <alias>\`.`;
      deps.warn(`[stop-daemon] ${why}`);
      await deps.callCommHub("ack_stop_request", { request_id, status: "stop_failed", error: why.slice(0, 1000) })
        .catch((e: any) => { deps.warn(`[stop-daemon] ack failed: ${e?.message || e}`); });
      return;
    }
    // #5943 — supersede any in-flight create_node +5s liveness check before teardown.
    bumpChildLifecycleEpoch(child_node_id);
    // #596 — a co-presence child's starter has exited by design, so landing here
    // with a live TUI/app-server/bridge is the NORMAL case for it. Tear it down
    // by identity before the sweep / the trash move (the marker lives in the dir).
    const cpErrMiss = await teardownCopresenceIfAny(childDirName, child_node_id, workdirRoot, deps);
    if (cpErrMiss) {
      await deps.callCommHub("ack_stop_request", { request_id, status: "stop_failed", error: cpErrMiss })
        .catch((e: any) => { deps.warn(`[stop-daemon] ack failed: ${e?.message || e}`); });
      return;
    }
    if (child_alias && action === "delete" && delete_config && childDirName) {
      // Same race as the hit path: a grandchild still inside its exit hook
      // recreates the directory if we rename first. Wait it out, then move.
      await quiesceMatchingChildren(child_alias, expectedChildConfigPaths(workdirRoot, childDirName), signalProcess, deps, sleep, now, `${action} without map entry`);
    } else if (child_alias) {
      await sweepOrphansForChild(child_alias, expectedChildConfigPaths(workdirRoot, childDirName!), signalProcess, deps, `${action} without map entry`);
    }
    const backup = (action === "delete" && delete_config && childDirName)
      ? moveWorkdirToTrash(childDirName, workdirRoot, deletedRoot, deps, ensureDir, chmod, renameDir)
      : null;
    forgetIfDeleted(backup);
    if (backup && childDirName) {
      await quiesceMatchingChildren(child_alias || "", expectedChildConfigPaths(workdirRoot, childDirName), signalProcess, deps, sleep, now, "delete after backup mv");
      dropResurrectedWorkdir(workdirRoot, childDirName, deps);
    }
    const wtResMiss = await finalizeWorktreeRemoval();
    if (wtResMiss.error) {
      await deps.callCommHub("ack_stop_request", {
        request_id, status: "stop_failed", error: wtResMiss.error, ...(backup ? { backup_path: backup } : {}),
      }).catch((e: any) => {
        deps.warn(`[stop-daemon] ack failed: ${e?.message || e}`);
      });
      return;
    }
    // Ack `stopped` either way: the child is not running (swept) and — for
    // delete — its config is not in place, which IS each action's end state,
    // so the hub must converge (stop→stopped / delete→row gone + ntok revoked).
    // Acking noop_not_my_child would leave lifecycle_state stuck at
    // 'stopping'/'deleting' — the reported symptom. `backup_path` present vs
    // absent distinguishes "moved it" from "nothing was on disk"; a failed
    // move is surfaced by warn, matching the hit path's stance.
    await deps.callCommHub("ack_stop_request", {
      request_id, status: "stopped",
      ...(backup ? { backup_path: backup } : {}),
      ...(wtResMiss.removed ? { worktree_removed: true } : {}),
    }).catch((e: any) => {
      deps.warn(`[stop-daemon] ack failed: ${e?.message || e}`);
    });
    return;
  }

  // #571 — 身份清扫要用的 config 路径;delete 会在清扫前把目录搬走,所以先算好。
  const entryDirName = childDirName ?? dirOf(entry.alias);
  const childConfigPaths = expectedChildConfigPaths(workdirRoot, entryDirName);

  // SIGTERM → grace → SIGKILL
  //
  // PR1.2 e2e BLOCKER catch (#348 docker run-3 2026-06-30): the
  // recorded `entry.pid` is the `anet node start` wrapper, which
  // create-node-daemon.ts spawns with `detached: true` (setsid →
  // wrapper becomes its own session leader, pgid == pid). The wrapper
  // then spawns an `agent-node --alias <name>` grandchild as a regular
  // child of the wrapper. When we SIGTERM only the wrapper PID, the
  // grandchild gets reparented to PID 1 and continues running — pgrep
  // still finds it, so the child is "stopped" in the hub's eyes but
  // still draining vendor calls / mutating /work. The 24 unit tests
  // all mock signalProcess and treat the single PID as authoritative,
  // so this couldn't surface in single-unit coverage.
  //
  // Fix: send signals to the negative-PID (process group) instead of
  // the bare PID. POSIX kill(-pgid, sig) delivers to every process in
  // the pgid, which is exactly what we want — the wrapper + every
  // descendant (grandchild agent-node, any helper processes the
  // wrapper itself spawned). Fall back to bare-PID on EPERM /
  // platforms where negative-PID isn't supported. The kill-0 liveness
  // check stays bare-PID since the wrapper PID's existence is the
  // authoritative "is the chain still up" signal.
  // #1474 finding-2 — 解析 pid 的真实 pgid,**不**假设 pgid==pid。
  // live 路径记的是 `anet node start` wrapper(detached→session leader,pgid==pid),
  // 但 boot rebuild 用 pgrep 记的是 `agent-node --alias` 孙子(它继承 wrapper 的
  // pgid,孙子.pid≠pgid)。对孙子 `kill(-孙子pid)` 命中一个不存在的进程组 → ESRCH →
  // 下面被静默吞 → wrapper 未收信号、可重生 child → daemon 重启后 stop/delete 不可靠。
  // 读 /proc/<pid>/stat 的 pgrp 字段拿真 pgid:wrapper 和孙子同组,解析哪个 pid 都得
  // 同一组、都能一网打尽。解析不到就退回旧假设(pgid==pid)。
  const resolvePgid = (pid: number): number => {
    const read = deps.readPgid ?? defaultReadProcPgid;
    const pgid = read(pid);
    return (pgid && pgid > 0) ? pgid : pid;
  };
  const sendGroupSignal = (pid: number, sig: NodeJS.Signals | 0) => {
    const pgid = resolvePgid(pid);
    try {
      signalProcess(-pgid, sig);
    } catch (e: any) {
      if (e?.code === "ESRCH") return;     // group gone — caller will see via isAlive
      if (e?.code === "EPERM" || e?.code === "EINVAL") {
        // No process group leader / negative-PID unsupported. Fall
        // back to single-PID signal — better than silently failing.
        try { signalProcess(pid, sig); } catch (e2: any) {
          if (e2?.code !== "ESRCH") throw e2;
        }
        return;
      }
      throw e;
    }
  };
  // #5943 — supersede any in-flight create_node +5s liveness check BEFORE signaling
  // the process group so an intentional stop/delete within 5s can never race into
  // `runtime_capability_check_failed`.
  bumpChildLifecycleEpoch(child_node_id);
  let exit_signal: string = "UNKNOWN";
  const fullOpenCodeStop = managedOpenCodeCopresence(workdirRoot, entryDirName, child_node_id);
  try {
    if (fullOpenCodeStop) {
      // The map can still hold the PRE-model-restart launcher. Do not sweep
      // its current bridge first: that discards the parent/child identities
      // before CLI can freeze and drain them. Full CLI stop owns all teardown.
      const why = await teardownCopresenceIfAny(entryDirName, child_node_id, workdirRoot, deps);
      if (why) {
        await deps.callCommHub("ack_stop_request", { request_id, status: "stop_failed", error: why }).catch(() => {});
        return;
      }
    } else if (isAlive(entry.pid, signalProcess)) {
      sendGroupSignal(entry.pid, "SIGTERM");
      exit_signal = "SIGTERM";
      deps.log(`[stop-daemon] sent SIGTERM to pgid=${resolvePgid(entry.pid)} (from recorded pid=${entry.pid}) alias=${entry.alias} grace=${grace_seconds}s (covers wrapper + agent-node grandchild)`);
      const reaped = await waitForExit(entry.pid, grace_seconds * 1000, signalProcess, sleep, now);
      if (!reaped) {
        sendGroupSignal(entry.pid, "SIGKILL");
        exit_signal = "SIGKILL";
        deps.warn(`[stop-daemon] grace exceeded, sent SIGKILL to pgid=${entry.pid} alias=${entry.alias}`);
        await waitForExit(entry.pid, 5_000, signalProcess, sleep, now);
      }
    } else {
      exit_signal = "ALREADY_DEAD";
      deps.log(`[stop-daemon] pid=${entry.pid} alias=${entry.alias} already dead before SIGTERM`);
      // Defense-in-depth: the wrapper may have died (crash / external
      // kill) while the detached grandchild kept running. Sweep any
      // stray agent-node process matching this alias and SIGTERM it.
      await sweepOrphansForChild(entry.alias, childConfigPaths, signalProcess, deps, "wrapper was already dead");
    }
  } catch (e: any) {
    if (e?.code === "ESRCH") {
      exit_signal = "ALREADY_DEAD";
    } else {
      deps.warn(`[stop-daemon] signal flow threw: ${e?.message || e}`);
      await deps.callCommHub("ack_stop_request", {
        request_id, status: "stop_failed",
        exit_signal,
        error: `signal failed: ${(e?.message || e).toString().slice(0, 500)}`,
      }).catch(() => {});
      return;
    }
  }

  // #596 — the recorded pid is the co-presence launcher; its process group
  // never contained the tmux sessions. Signal first (a launcher still mid-start
  // stops creating sessions), then reap the generation by its identity marker.
  const cpErrHit = fullOpenCodeStop ? null : await teardownCopresenceIfAny(entryDirName, child_node_id, workdirRoot, deps);
  if (cpErrHit) {
    await deps.callCommHub("ack_stop_request", {
      request_id, status: "stop_failed", exit_signal, error: cpErrHit,
    }).catch((e: any) => { deps.warn(`[stop-daemon] ack failed: ${e?.message || e}`); });
    return;
  }

  // §2.4 / §4.4 — for delete branch with delete_config=true, move the
  // child's workdir into the trash. chmod 700 on both the parent
  // (~/.anet/deleted) and the moved dir so secrets don't leak.
  // Shared with the no-map-entry delete branch above so the two paths cannot
  // drift on "what happens when the move fails".
  //
  // qa-rfc027 A.5: the recorded pid is the `anet node start` wrapper. The
  // supervised agent-node grandchild can still be inside its exit hook after
  // the wrapper is gone. That hook mkdirSync's `<node>/logs`
  // (process-survival-log's `exit` listener). Rename-then-exit recreates
  // `<nodes>/<alias>` next to the backup. Wait until no matching grandchild
  // remains, then move.
  if (action === "delete" && delete_config && child_alias && childDirName) {
    await quiesceMatchingChildren(entry.alias, childConfigPaths, signalProcess, deps, sleep, now, "delete before backup mv");
  }
  const backup_path: string | null = (action === "delete" && delete_config && childDirName)
    ? moveWorkdirToTrash(childDirName, workdirRoot, deletedRoot, deps, ensureDir, chmod, renameDir)
    : null;
  forgetIfDeleted(backup_path);

  // PR1.2 e2e defense-in-depth: even after pgid signaling, sweep any
  // residual agent-node process matching this alias. Catches the case
  // where a grandchild might have called its own setsid() and escaped
  // the wrapper's pgid (current agent-node doesn't, but the supervisor
  // path could change in the future and this assertion would still
  // hold). Verifies via /proc/<pid>/cmdline argv-adjacency to avoid
  // PR1.1's alias-substring footgun.
  // #1286 埋点 —— 复现时 daemon 日志**每次都停在** `backed up child workdir`,
  // 之后 48 秒零输出。备份到 ack 之间只有三步,但三步在源码上都有保护,静态读不出
  // 是哪一步。这三行把那段变成可读的:下次复现直接看日志停在哪一行,就定位到哪一步。
  // 🔴 它们不改变任何行为,唯一作用是让下一次复现能给出答案而不是又一次「停住了」。
  deps.log(`[stop-daemon] entering residual sweep alias=${entry.alias}`);
  await sweepOrphansForChild(entry.alias, childConfigPaths, signalProcess, deps, "post-pgid-signal residual sweep");
  deps.log(`[stop-daemon] residual sweep returned alias=${entry.alias}`);
  // A grandchild that slipped the pre-move wait (exit hook vs pgrep) recreates
  // the directory with logs only — no config.json. Reap it, then drop that
  // residue. A directory that already has config.json is a newer create; leave it.
  if (backup_path && childDirName) {
    await quiesceMatchingChildren(entry.alias, childConfigPaths, signalProcess, deps, sleep, now, "delete after backup mv");
    dropResurrectedWorkdir(workdirRoot, childDirName, deps);
  }

  forgetSpawnedChildIfPid(child_node_id, entry.pid);
  const wtResHit = await finalizeWorktreeRemoval();
  if (wtResHit.error) {
    await deps.callCommHub("ack_stop_request", {
      request_id, status: "stop_failed", exit_signal, error: wtResHit.error,
      ...(backup_path ? { backup_path } : {}),
    }).catch((e: any) => {
      deps.warn(`[stop-daemon] ack failed: ${e?.message || e}`);
    });
    return;
  }
  deps.log(`[stop-daemon] dropped from children map child_node_id=${child_node_id}, sending ack action=${action}`);

  await deps.callCommHub("ack_stop_request", {
    request_id, status: "stopped", exit_signal,
    ...(backup_path ? { backup_path } : {}),
    ...(wtResHit.removed ? { worktree_removed: true } : {}),
  }).then(() => {
    deps.log(`[stop-daemon] ack accepted request_id=${request_id} action=${action}`);
  }).catch((e: any) => {
    deps.warn(`[stop-daemon] ack failed: ${e?.message || e}`);
  });
}

/** PR1.2 e2e helper — find any running agent-node process whose argv
 * has `--alias <alias>` (token-exact, NOT substring) AND whose binary
 * is `agent-node` or `cli.js`, and send SIGTERM. Used as a safety net
 * in handleStopDoorbell on two paths:
 *   1. wrapper-already-dead branch (grandchild may have been
 *      reparented to PID 1 by the wrapper's prior death)
 *   2. post-pgid-signal residual sweep (catches any future setsid'd
 *      grandchild that escaped the pgid)
 * Excludes self-pid + the daemon's own pid (the daemon itself is
 * `agent-node --alias <daemon-alias>` so we mustn't reach it). The
 * call site already passes the CHILD's alias, not the daemon's, but
 * we double-check by excluding self-pid as an extra belt — if anyone
 * ever calls this with the daemon's own alias by mistake, the
 * self-pid guard keeps it harmless.
 */
async function listMatchingChildPids(
  alias: string,
  configPaths: string[],
  deps: StopDoorbellDeps,
): Promise<number[]> {
  if (configPaths.length === 0) return [];
  if (deps.listMatchingChildPids) return deps.listMatchingChildPids(alias, configPaths);
  try {
    const { execSync } = await import("node:child_process") as any as { execSync: (cmd: string, opts: any) => string };
    const fs = await import("node:fs");
    let out: string;
    try {
      // #1286 —— 🔴 这个 execSync 原来既没有 timeout 也没有 maxBuffer,而它坐在
      // 「备份完 workdir」到「发 ack_stop_request」这条路径的正中间。两个后果:
      //   · 无 timeout:pgrep 卡住 ⇒ 整个 doorbell 永不到达 ack ⇒ hub 行永远停在
      //     lifecycle_state=deleting,用户侧表现为「删不掉」,而 daemon 日志最后一行
      //     就停在 `backed up child workdir`,不报任何错。
      //   · 无 maxBuffer:默认 1MB。`pgrep -af` 打印**完整命令行**,agent-node 的命令行
      //     很长;进程多的机器上会 ENOBUFS 抛出 —— 那条路径是被 catch 住的(会 return,
      //     ack 照发),所以它不是挂死的成因,但会让清扫**静默失效**。
      // 🔴 我没有证据说这就是 #1286 的成因 —— 见本 PR 说明。这是独立成立的硬化:
      //    daemon 关键路径上不该有无上限的同步子进程调用。
      out = execSync(`pgrep -af 'agent-node' || true`, { encoding: "utf8", timeout: 10_000, maxBuffer: 32 * 1024 * 1024 });
    } catch {
      return [];
    }
    const candidates = out.split(/\r?\n/)
      .map(l => parseInt(l.trim().split(/\s+/)[0] || "0", 10))
      .filter(p => Number.isFinite(p) && p > 0 && p !== process.pid);
    const matched: number[] = [];
    for (const p of candidates) {
      let cmdline: string | null = null;
      try { cmdline = fs.readFileSync(`/proc/${p}/cmdline`, "utf8"); } catch { continue; }
      if (!cmdlineMatchesChild(cmdline, alias, configPaths)) continue;
      matched.push(p);
    }
    return matched;
  } catch (e: any) {
    deps.warn(`[stop-daemon] orphan sweep skipped: ${e?.message || e}`);
    return [];
  }
}

async function signalMatchingChildren(
  alias: string,
  configPaths: string[],
  signalProcess: (pid: number, sig: NodeJS.Signals | 0) => void,
  deps: StopDoorbellDeps,
  sig: NodeJS.Signals,
  reason: string,
): Promise<number> {
  const pids = await listMatchingChildPids(alias, configPaths, deps);
  for (const p of pids) {
    deps.warn(`[stop-daemon] sweeping orphan pid=${p} alias=${alias} (${reason})`);
    try { signalProcess(p, sig); } catch { /* may already be dead */ }
  }
  return pids.length;
}

/** SIGTERM matching grandchildren, then SIGKILL, until none remain or the
 *  budget is spent. Delete must call this before rename: the grandchild's
 *  exit hook recreates the node directory if the rename wins the race. */
async function quiesceMatchingChildren(
  alias: string,
  configPaths: string[],
  signalProcess: (pid: number, sig: NodeJS.Signals | 0) => void,
  deps: StopDoorbellDeps,
  sleep: (ms: number) => Promise<void>,
  now: () => number,
  reason: string,
  timeoutMs = 5_000,
): Promise<void> {
  if (configPaths.length === 0) {
    deps.warn(`[stop-daemon] orphan sweep skipped (${reason}): no child config path to match for alias=${alias}`);
    return;
  }
  const deadline = now() + timeoutMs;
  let sig: NodeJS.Signals = "SIGTERM";
  while (true) {
    const n = await signalMatchingChildren(alias, configPaths, signalProcess, deps, sig, reason);
    if (n === 0) return;
    if (now() >= deadline) {
      deps.warn(`[stop-daemon] child still alive after ${timeoutMs}ms alias=${alias} (${reason})`);
      return;
    }
    await sleep(200);
    sig = "SIGKILL";
  }
}

/** Exit-hook residue after a successful backup mv: `<node>/logs` and nothing
 *  else. A directory that already holds config.json is a newer create. */
function dropResurrectedWorkdir(workdirRoot: string, childDirName: string, deps: StopDoorbellDeps): void {
  if (!childDirName || childDirName === "." || childDirName === ".." || /[\/\0]/.test(childDirName)) return;
  const src = join(workdirRoot, childDirName);
  let st;
  try { st = lstatSync(src); }
  catch (e: any) {
    if (e?.code === "ENOENT") return;
    deps.warn(`[stop-daemon] resurrected workdir stat failed for ${src}: ${e?.message || e}`);
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    deps.warn(`[stop-daemon] refusing to remove non-directory at ${src} after backup mv`);
    return;
  }
  if (existsSync(join(src, "config.json"))) {
    deps.warn(`[stop-daemon] recreated workdir ${src} has config.json; leaving it`);
    return;
  }
  try {
    rmSync(src, { recursive: true, force: true });
    deps.warn(`[stop-daemon] removed workdir recreated after backup mv: ${src}`);
  } catch (e: any) {
    deps.warn(`[stop-daemon] failed to remove recreated workdir ${src}: ${e?.message || e}`);
  }
}

async function sweepOrphansForChild(
  alias: string,
  configPaths: string[],
  signalProcess: (pid: number, sig: NodeJS.Signals | 0) => void,
  deps: StopDoorbellDeps,
  reason: string,
): Promise<void> {
  // #571 — 没有可认的 config 路径就不清扫:只凭 alias 会杀到别的工作目录里的同名节点。
  if (configPaths.length === 0) {
    deps.warn(`[stop-daemon] orphan sweep skipped (${reason}): no child config path to match for alias=${alias}`);
    return;
  }
  await signalMatchingChildren(alias, configPaths, signalProcess, deps, "SIGTERM", reason);
}

// ─── RFC-027 PR1.1 — rebuildChildrenMapOnBoot ─────────────────────────
//
// On daemon process restart the in-memory childrenMap is empty. Without
// rebuild, every stop/delete dispatch for a still-running child no-ops
// with `noop_not_my_child` (same failure shape as PR1's BLOCKER-1) →
// hub never finalizes → user sees stop hang. The fix:
//
// 1. Pull this daemon's owned child aliases from hub via list_my_children
//    (PR1.1 MCP tool — returns {child_node_id, alias, lifecycle_state}
//    tuples scoped by the daemon's bound token + network).
// 2. For each alias, run `pgrep` to find the running process. Hardening
//    per 通信龙 proactive notes:
//      a. alias substring collisions ("bot" matching "bot2") — pgrep
//         pattern uses an explicit boundary (`--alias <alias>` followed
//         by EOL or whitespace), and we re-check via /proc/<pid>/cmdline
//         token-exact equality before trusting the match.
//      b. self-match / other daemon's children — intersect pgrep result
//         with the hub-supplied alias set; pgrep is the noisy candidate
//         source, hub is the authority.
//      c. defunct / zombie pids — /proc/<pid>/stat State=Z gets skipped.
//      d. hub-says-active but no matching pid → log a warn (operator
//         signal) but don't try to nudge hub state from here. P3 may add
//         a "report dead child" tool; PR1.1 just surfaces.
//      e. (#579) identity, not alias: argv must also carry `--config <the
//         config this daemon wrote for the child>` (same rule as the
//         #2403 stop sweeps). A same-alias node from another workdir/HOME
//         is ignored with a warn, never adopted.

interface MyChild { child_node_id: string; alias: string; lifecycle_state: string; managed?: string; }

export interface RebuildDeps {
  platform?: NodeJS.Platform;
  callCommHub: (tool: string, args: Record<string, unknown>) => Promise<any>;
  log: (msg: string) => void;
  warn: (msg: string) => void;
  // Injectable for tests: returns candidate pids matching the pgrep
  // pattern for an alias.
  pgrepAlias?: (alias: string) => Promise<number[]>;
  // Injectable for tests: returns the /proc/<pid>/cmdline buffer (or
  // null if the pid disappeared mid-read).
  readProcCmdline?: (pid: number) => string | null;
  // Injectable for tests: returns the /proc/<pid>/stat State char
  // (e.g. "R", "S", "Z"). Null if pid gone.
  readProcStatState?: (pid: number) => string | null;
  // #579 — daemon 的工作目录(默认 process.cwd()),用来定位它给每个 child 写的
  // config(childWorkDirFor → <childWorkDir>/.anet/nodes/<alias>/config.json),
  // 与 handleStopDoorbell 同一套推导。
  workDir?: string;
  // 测试用:固定 child config 根目录(同 StopDoorbellDeps.workdirRoot)。
  workdirRoot?: string;
}

/** Default pgrep wrapper. Pattern explicitly boundary-anchored so
 *  alias "bot" doesn't match "bot2" / "bot-test". */
async function defaultPgrepAlias(alias: string): Promise<number[]> {
  const safe = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = `agent-node.*--alias ${safe}($|[[:space:]])`;
  try {
    const { stdout } = await execFileP("pgrep", ["-f", pattern], { timeout: 5000 });
    return stdout.split(/\s+/).filter(Boolean).map(s => parseInt(s, 10)).filter(n => Number.isFinite(n));
  } catch (e: any) {
    // pgrep exits 1 when no match — treat as empty result, not error.
    if (e?.code === 1) return [];
    throw e;
  }
}

function defaultReadProcCmdline(pid: number): string | null {
  try {
    // /proc/<pid>/cmdline is NUL-separated; we want the raw bytes
    // and will split on NUL to get individual argv tokens.
    return readFileSync(`/proc/${pid}/cmdline`, "utf-8");
  } catch { return null; }
}

function defaultReadProcStatState(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    // /proc/<pid>/stat format: "PID (comm) STATE ...". comm may
    // contain spaces+parens so we slice after the closing paren.
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const tail = stat.slice(close + 1).trim().split(/\s+/);
    return tail[0] || null;
  } catch { return null; }
}

/** #1474 finding-2 — /proc/<pid>/stat 的 pgrp(进程组 id)。格式
 *  "PID (comm) STATE PPID PGRP SESSION ..."；comm 可含空格/括号,从末尾 ) 后切,
 *  切片索引 0=STATE、1=PPID、2=PGRP。 */
function defaultReadProcPgid(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const tail = stat.slice(close + 1).trim().split(/\s+/);
    const pgrp = parseInt(tail[2] || "", 10);
    return Number.isFinite(pgrp) && pgrp > 0 ? pgrp : null;
  } catch { return null; }
}

/** Check that a /proc/<pid>/cmdline argv contains BOTH `agent-node`
 *  AND `--alias <alias>` as adjacent tokens. Defends against
 *  alias substring collisions (pgrep matches the pattern but the
 *  actual argv has alias as a suffix of another token). */
function cmdlineMatchesAlias(cmdline: string | null, alias: string): boolean {
  if (!cmdline) return false;
  const argv = cmdline.split("\0").filter(Boolean);
  const aliasIdx = argv.findIndex((tok, i) => tok === "--alias" && argv[i + 1] === alias);
  if (aliasIdx < 0) return false;
  // Belt: ensure agent-node is in argv (process name or path).
  return argv.some(t => t === "agent-node" || t.endsWith("/agent-node") || t.endsWith("/cli.js"));
}

/** #571 — 身份匹配:cmdlineMatchesAlias **且** argv 里 `--config <path>` 是给定路径之一。
 *  同一 alias 在别的工作目录 / HOME 下的 agent-node,`--config` 指向别处,不会命中。 */
function cmdlineMatchesChild(cmdline: string | null, alias: string, configPaths: string[]): boolean {
  if (!cmdlineMatchesAlias(cmdline, alias)) return false;
  const argv = (cmdline as string).split("\0").filter(Boolean);
  return argv.some((tok, i) => tok === "--config" && configPaths.includes(argv[i + 1] ?? ""));
}

export interface RebuildResult {
  total_children_from_hub: number;
  recovered: number;        // children whose pid was found and registered
  missing: string[];        // hub-active alias with no matching live pid (warn-only)
  ambiguous: string[];      // alias with >1 candidate pid after cmdline verify (skipped)
  zombies: string[];        // alias whose pid was in defunct state (skipped)
}

export async function rebuildChildrenMapOnBoot(deps: RebuildDeps): Promise<RebuildResult> {
  const result: RebuildResult = { total_children_from_hub: 0, recovered: 0, missing: [], ambiguous: [], zombies: [] };
  const pgrepAlias = deps.pgrepAlias ?? defaultPgrepAlias;
  const readCmdline = deps.readProcCmdline ?? defaultReadProcCmdline;
  const readState = deps.readProcStatState ?? defaultReadProcStatState;

  let children: MyChild[];
  try {
    const r = await deps.callCommHub("list_my_children", {});
    if (!r?.ok || !Array.isArray(r.children)) {
      deps.warn(`[rebuild] list_my_children failed: ${r?.error || "unknown"}`);
      return result;
    }
    children = r.children;
  } catch (e: any) {
    deps.warn(`[rebuild] list_my_children threw: ${e?.message || e}`);
    return result;
  }
  result.total_children_from_hub = children.length;
  if ((deps.platform ?? process.platform) === "win32") {
    // Stop uses the CLI's on-disk lifecycle receipt, not an alias process scan.
    deps.log(`[rebuild] Windows uses persisted CLI lifecycle identities for ${children.length} children`);
    return result;
  }

  const selfPid = process.pid;
  const daemonWorkDir = deps.workDir ?? process.cwd();

  for (const c of children) {
    if (!c.alias || !c.child_node_id) continue;
    if (c.managed === "adopted" || adoptedChild(daemonWorkDir, c.alias)) continue;
    // #579 — 与 #2403 的清扫同一条身份规则:只认 argv 里 `--alias <alias>` **且**
    // `--config <本 daemon 给这个 child 写的 config>` 的进程。只看 alias 时,自己的 child
    // 已死而同机另一个工作目录 / HOME 里有同名节点在跑,重启后会把那个外人收进
    // childrenMap,之后的 stop 走命中路径向它的进程组发信号。
    // #652 — the config lives in the child's directory, which is ASCII (not the alias) for
    // nodes created with a non-legacy name; pre-#652 nodes resolve to the alias itself.
    const rebuildRoot = deps.workdirRoot ?? join(childWorkDirFor(daemonWorkDir, c.alias), ".anet", "nodes");
    const configPaths = expectedChildConfigPaths(rebuildRoot, resolveChildDirName(rebuildRoot, c.alias) ?? c.alias);
    if (configPaths.length === 0) {
      result.missing.push(c.alias);
      deps.warn(`[rebuild] alias=${c.alias} skipped: no child config path to match (alias is not a single path segment)`);
      continue;
    }
    let pids: number[];
    try {
      pids = await pgrepAlias(c.alias);
    } catch (e: any) {
      deps.warn(`[rebuild] pgrep failed for alias=${c.alias}: ${e?.message || e}`);
      continue;
    }

    // Filter out self + non-matching cmdline + defunct zombies.
    const verified: number[] = [];
    for (const pid of pids) {
      if (pid === selfPid) continue;
      const state = readState(pid);
      if (state === "Z") {
        result.zombies.push(c.alias);
        continue;
      }
      const cmd = readCmdline(pid);
      if (!cmdlineMatchesAlias(cmd, c.alias)) continue;
      if (!cmdlineMatchesChild(cmd, c.alias, configPaths)) {
        // 不打印对方的 argv / 路径:那是别人的节点。
        deps.warn(`[rebuild] ignoring pid=${pid} alias=${c.alias}: --config is not the config this daemon wrote for the child (same-alias node from another workdir/HOME)`);
        continue;
      }
      verified.push(pid);
    }

    if (verified.length === 0) {
      // Hub says this alias is active but no live process found.
      // Warn-only per PR1.1 scope; nudging hub state is a follow-up.
      result.missing.push(c.alias);
      deps.warn(`[rebuild] hub-active alias=${c.alias} has no matching pid (crashed without cleanup?)`);
      continue;
    }
    if (verified.length > 1) {
      // Multiple matching pids — refuse to guess, log + skip. Operator
      // intervention required.
      result.ambiguous.push(c.alias);
      deps.warn(`[rebuild] alias=${c.alias} matched ${verified.length} pids ${verified.join(",")} after cmdline filter — skipping`);
      continue;
    }
    recordSpawnedChild(c.child_node_id, c.alias, verified[0]);
    result.recovered++;
    deps.log(`[rebuild] recovered alias=${c.alias} → pid=${verified[0]}`);
  }

  deps.log(`[rebuild] done: total=${result.total_children_from_hub} recovered=${result.recovered} missing=${result.missing.length} ambiguous=${result.ambiguous.length} zombies=${result.zombies.length}`);
  return result;
}

// Exported for unit tests so they can exercise cmdlineMatchesAlias
// without spawning real processes.
export const _internals = { cmdlineMatchesAlias, cmdlineMatchesChild };
