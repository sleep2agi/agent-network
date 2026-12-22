// #5995 — agent-node 本机私有 IPC v1 服务端（方案 2 + ANet负责人 4 条必补硬要求）。
//
// 安全与协议边界（红线 a–f）：
//   a. 仅监听 Unix Domain Socket（macOS / Linux）；严禁监听任何 TCP / 127.0.0.1 / localhost HTTP。
//   b. Unix 侧使用短路径私有目录 `~/.anet/run`（强校验属主 = 当前 UID、模式 = 0700、整条路径无软链），
//      socket 文件 `~/.anet/run/<sha256(node_id).slice(0,16)>.sock`（< 55 字节，规避 macOS 104B sun_path 上限）。
//      原子创建顺序（必补②）：先 bind + chmod 0600 + lstat 核验 isSocket/非软链/0600，
//      确认 socket 已完全就绪后，最后原子写入（temp + 0600 + rename）`<node_dir>/local-ipc.json`。
//      旧 socket 清理（必补②）：仅当现有 `<node_dir>/local-ipc.json` 记录的 socket_dev + socket_ino + pid
//      与磁盘 socket 完全一致且旧 pid 已退出（且非软链、属主为当前 UID）时才 unlink；否则 fail-closed 拒绝。
//   c. 每次启动生成 32-byte 随机 token 写入 0600 `local-ipc.json`，首帧必须在 2,000ms 内完成 `auth`
//      并用 `crypto.timingSafeEqual` 校验；严禁在任何日志/错误/事件中输出 token 原文。
//   d. 多账号隔离：`local-ipc.json` 仅存只读发现元信息（含 node_id / network_id / hub_url_origin），
//      不含任何用户 token，供 Tauri 侧与 `sha256(server|token|network)` 授权指纹双重核验。
//   e. 严格命令白名单：仅 `auth` + `subscribe` / `interrupt` / `stop` / `status`，并强制入站 4KiB、
//      出站 16KiB、并发 4 连接、写队列背压 256KiB（发 `dropped` 事件）、控制滑窗限流（单连接 5/10s、全局 10/10s）。
//   f. 所有出站事件先全量脱敏、再截断 ≤ 4 KiB、再序列化出站（见 local-ipc-bus.ts）。
//
// Windows v1 策略与后续路线留痕（必补③）：
//   - v1 在 Windows（process.platform === "win32"）上 **fail-closed 禁用本机 IPC**：不创建任何 Named Pipe、
//     不写 `local-ipc.json`，桌面端静默回退现有 Hub 通道，零报错。
//   - 后续 Windows 落地预研路线（待与方案 1 预编译原生 `CreateNamedPipeW(PIPE_REJECT_REMOTE_CLIENTS |
//     FILE_FLAG_FIRST_PIPE_INSTANCE + CurrentUser SID DACL)` 对比择优）：
//       1. `agent-node` 生成不可预测高熵随机 Named Pipe 名并写入仅当前用户 SID ACL 可读的 `<node_dir>/local-ipc.json`；
//       2. Tauri Rust 侧在发送首帧 `auth` token 之前，先对连上的管道句柄调用 Win32 `GetNamedPipeServerProcessId`
//          核对服务端进程 Token 属主 SID 与当前用户完全一致，防止同机恶意抢注/劫持管道窃取 token。
//
// 远期 v2 扩展预留（本阶段不实现，按红线 g）：
//   - 若未来支持断网本机发消息回同步 Hub：节点用自身 `ntok_` 上报、按 `(node_id, client_turn_id)` 唯一幂等、
//     Hub 按服务端接收时间排序、发送者身份强制锁定节点授权 owner 并在多端历史标注「本机」。

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { renameOverExistingSync } from "../shared/windows-rename-retry";
import {
  resolveLocalIpcVisionFrame,
  type LocalVisionFrameMime,
} from "./local-attachment-path";
import type { LocalIpcEventFrame, LocalStreamBus } from "./local-ipc-bus";

export const LOCAL_IPC_PROTOCOL_VERSION = 1;
export const LOCAL_IPC_DISCOVERY_FILENAME = "local-ipc.json";
export const LOCAL_IPC_MAX_INBOUND_FRAME_BYTES = 4 * 1024;
export const LOCAL_IPC_MAX_OUTBOUND_FRAME_BYTES = 16 * 1024;
export const LOCAL_IPC_MAX_CLIENTS = 4;
export const LOCAL_IPC_AUTH_TIMEOUT_MS = 2_000;
export const LOCAL_IPC_CLIENT_WRITE_BUFFER_MAX_BYTES = 256 * 1024;
export const LOCAL_IPC_CONTROL_WINDOW_MS = 10_000;
export const LOCAL_IPC_CONTROL_MAX_PER_CLIENT = 5;
export const LOCAL_IPC_CONTROL_MAX_GLOBAL = 10;
export const UNIX_SOCKET_MAX_PATH_BYTES = 103;
const DISCOVERY_FILE_MAX_BYTES = 16 * 1024;

export type LocalIpcCommand = "auth" | "subscribe" | "interrupt" | "stop" | "status" | "vision_turn";
const POST_AUTH_ALLOWLIST = new Set<string>(["subscribe", "interrupt", "stop", "status", "vision_turn"]);
const ALLOWED_VISION_SOURCES = new Set<"screen" | "window" | "camera">(["screen", "window", "camera"]);
const SAFE_TASK_ID_RE = /^[\w.:-]{1,128}$/;

export type LocalIpcErrorCode =
  | "unauthenticated"
  | "auth_failed"
  | "auth_timeout"
  | "peer_uid_mismatch"
  | "unsupported_command"
  | "frame_too_large"
  | "invalid_json"
  | "too_many_clients"
  | "rate_limited"
  | "no_active_turn"
  | "not_supported"
  | "invalid_vision_frame"
  | "untrusted_local_path"
  | "size_exceeded"
  | "not_found"
  | "busy"
  | "internal_error";

export interface LocalIpcCapabilities {
  interrupt: boolean;
  stop: boolean;
  steer: boolean;
  /** #6012 — indicates this agent-node supports local controlled `.anet/local-attachments/` and `local_rel_path`. */
  localAttachments?: boolean;
  /** #6639 — indicates this agent-node supports zero-cloud Local IPC `vision_turn` reading `.anet/local-attachments/` keyframes. */
  localVision?: boolean;
}

export interface LocalIpcControlResult {
  ok: boolean;
  interrupted: boolean;
  code?: LocalIpcErrorCode;
  reason?: string | null;
  error?: string;
}

export interface LocalIpcVisionTurnRequest {
  text: string;
  taskId?: string;
  visionFrame: {
    absPath: string;
    relPath: string;
    mime: LocalVisionFrameMime;
    size: number;
    source?: "screen" | "window" | "camera";
    width?: number;
    height?: number;
  };
}

export interface LocalIpcVisionTurnResult {
  ok: boolean;
  accepted: boolean;
  task_id?: string;
  code?: LocalIpcErrorCode;
  error?: string;
}

export interface LocalIpcDiscoveryRecord {
  version: 1;
  node_id: string;
  network_id: string;
  hub_url_origin: string;
  transport: "unix";
  endpoint: string;
  token: string;
  pid: number;
  socket_dev: number;
  socket_ino: number;
  started_at: string;
}

export interface LocalIpcServerOptions {
  nodeId: string;
  networkId?: string | null;
  hubUrl?: string | null;
  runtime: string;
  nodeDir: string;
  home?: string;
  /** 仅测试/定制用；默认 `<home>/.anet/run`。 */
  runDir?: string;
  bus: LocalStreamBus;
  capabilities: () => LocalIpcCapabilities;
  onControl: (req: { mode: "interrupt" | "stop"; taskId?: string }) => Promise<LocalIpcControlResult>;
  /** #6639 — Project working directory confining `.anet/local-attachments/` for Local IPC `vision_turn`. */
  projectDir?: string;
  /** #6639 — Handler invoked after `vision_frame.local_rel_path` passes strict security + magic-bytes validation. */
  onVisionTurn?: (req: LocalIpcVisionTurnRequest) => Promise<LocalIpcVisionTurnResult>;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  /** 测试注入用。 */
  platform?: NodeJS.Platform;
  authTimeoutMs?: number;
  maxClients?: number;
  clientWriteBufferMaxBytes?: number;
  controlWindowMs?: number;
  controlMaxPerClient?: number;
  controlMaxGlobal?: number;
  isProcessAlive?: (pid: number) => boolean;
  getUid?: () => number;
  nowMs?: () => number;
}

export interface LocalIpcServerHandle {
  readonly enabled: boolean;
  readonly reason?: string;
  readonly endpoint?: string;
  readonly discoveryPath?: string;
  readonly pid?: number;
  readonly socketDev?: number;
  readonly socketIno?: number;
  stop(): Promise<void>;
}

/** 从 Hub URL 提取纯 origin（scheme + host + port），剥离路径/查询串/凭据。 */
export function extractHubUrlOrigin(rawUrl: string | null | undefined): string {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.origin;
  } catch {
    return "";
  }
}

export function localIpcSocketPath(nodeId: string, runDir: string): string {
  const shortHash = createHash("sha256").update(nodeId, "utf8").digest("hex").slice(0, 16);
  return path.join(runDir, `${shortHash}.sock`);
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err?.code === "ESRCH") return false;
    // EPERM 表示进程存在但属于其他用户 —— 按 fail-closed 视为存活
    return true;
  }
}

function defaultGetUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : -1;
}

/** 强校验从 anchor 到 target 的每一层目录均不含符号链接。 */
function assertNoSymlinksUnder(anchor: string, target: string): void {
  const resolvedAnchor = path.resolve(anchor);
  const resolvedTarget = path.resolve(target);
  const rel = path.relative(resolvedAnchor, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`local IPC path ${resolvedTarget} escapes anchor ${resolvedAnchor}`);
  }
  const anchorSt = lstatSync(resolvedAnchor);
  if (anchorSt.isSymbolicLink() || !anchorSt.isDirectory()) {
    throw new Error(`local IPC anchor is not a real directory: ${resolvedAnchor}`);
  }
  if (!rel) return;
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = resolvedAnchor;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st: Stats;
    try {
      st = lstatSync(cur);
    } catch (err: any) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`refusing symlink along local IPC path: ${cur}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`expected directory along local IPC path: ${cur}`);
    }
  }
}

/** 校验并确保短路径私有运行目录（如 `~/.anet/run`）：归属当前 UID、0700、整条路径无软链。 */
function ensurePrivateRunDir(home: string, runDir: string, currentUid: number): void {
  const resolvedHome = path.resolve(home);
  const resolvedRun = path.resolve(runDir);

  // 若 runDir 位于 home 下，从 realpath(home) 逐级校验 `.anet` / `run` 无软链；
  // 若测试显式传外部 runDir，则校验其父目录及自身无软链。
  const relToHome = path.relative(resolvedHome, resolvedRun);
  const underHome = relToHome !== "" && !relToHome.startsWith("..") && !path.isAbsolute(relToHome);
  if (underHome) {
    const homeSt = lstatSync(resolvedHome);
    if (homeSt.isSymbolicLink() || !homeSt.isDirectory()) {
      throw new Error("local IPC home directory must be a real directory (no symlink)");
    }
    assertNoSymlinksUnder(resolvedHome, resolvedRun);
    const parts = relToHome.split(path.sep).filter(Boolean);
    let cur = resolvedHome;
    for (let i = 0; i < parts.length; i++) {
      cur = path.join(cur, parts[i]!);
      let exists = true;
      try {
        const st = lstatSync(cur);
        if (st.isSymbolicLink()) throw new Error(`refusing symlink along local IPC path: ${cur}`);
        if (!st.isDirectory()) throw new Error(`expected directory along local IPC path: ${cur}`);
      } catch (err: any) {
        if (err?.code === "ENOENT") exists = false;
        else throw err;
      }
      if (!exists) {
        const isLeaf = i === parts.length - 1;
        mkdirSync(cur, { mode: 0o700 });
        if (isLeaf) chmodSync(cur, 0o700);
      }
    }
  } else {
    const parent = path.dirname(resolvedRun);
    const parentSt = lstatSync(parent);
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
      throw new Error("local IPC runDir parent must be a real directory");
    }
    let exists = true;
    try {
      const st = lstatSync(resolvedRun);
      if (st.isSymbolicLink()) throw new Error(`refusing symlink runDir: ${resolvedRun}`);
      if (!st.isDirectory()) throw new Error(`local IPC runDir is not a directory: ${resolvedRun}`);
    } catch (err: any) {
      if (err?.code === "ENOENT") exists = false;
      else throw err;
    }
    if (!exists) {
      mkdirSync(resolvedRun, { mode: 0o700 });
      chmodSync(resolvedRun, 0o700);
    }
  }

  const st = lstatSync(resolvedRun);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`local IPC runDir must be a real directory: ${resolvedRun}`);
  }
  if (currentUid >= 0 && st.uid !== currentUid) {
    throw new Error(`local IPC runDir owner mismatch (expected uid=${currentUid}, got uid=${st.uid})`);
  }
  const mode = st.mode & 0o777;
  if (mode !== 0o700) {
    throw new Error(`local IPC runDir must have mode 0700 (got 0${mode.toString(8)})`);
  }
  // 二次核实 realpath 未发生软链漂移
  const realRun = realpathSync(resolvedRun);
  if (underHome) {
    const realHome = realpathSync(resolvedHome);
    const realRel = path.relative(realHome, realRun);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new Error("local IPC runDir escaped home via symlink");
    }
  }
}

function readExistingDiscoveryRecord(discoveryPath: string): Partial<LocalIpcDiscoveryRecord> | null {
  try {
    const st = lstatSync(discoveryPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > DISCOVERY_FILE_MAX_BYTES) return null;
    const raw = readFileSync(discoveryPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Partial<LocalIpcDiscoveryRecord>) : null;
  } catch {
    return null;
  }
}

/**
 * 必补②：安全清理旧 socket。
 * 仅当 socket 存在且为真实 socket（非软链、属主为当前 UID）、且 `<node_dir>/local-ipc.json`
 * 中的 `socket_dev + socket_ino + pid + endpoint + node_id` 全部匹配且旧 `pid` 已退出时，才允许 unlink。
 */
function reclaimStaleSocketIfVerified(opts: {
  socketPath: string;
  discoveryPath: string;
  nodeId: string;
  currentUid: number;
  isProcessAlive: (pid: number) => boolean;
  log?: (msg: string) => void;
}): void {
  let st: Stats;
  try {
    st = lstatSync(opts.socketPath);
  } catch (err: any) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`refusing to touch symlink at local IPC socket path: ${opts.socketPath}`);
  }
  if (!st.isSocket()) {
    throw new Error(`refusing to touch non-socket entry at local IPC socket path: ${opts.socketPath}`);
  }
  if (opts.currentUid >= 0 && st.uid !== opts.currentUid) {
    throw new Error(`refusing to touch foreign-owned local IPC socket (uid=${st.uid})`);
  }

  const prev = readExistingDiscoveryRecord(opts.discoveryPath);
  if (
    !prev ||
    prev.node_id !== opts.nodeId ||
    prev.endpoint !== opts.socketPath ||
    prev.socket_dev !== st.dev ||
    prev.socket_ino !== st.ino ||
    typeof prev.pid !== "number" ||
    !Number.isInteger(prev.pid) ||
    prev.pid <= 0
  ) {
    throw new Error(
      `refusing to unlink unrecognized local IPC socket (dev/ino/pid mismatch with ${LOCAL_IPC_DISCOVERY_FILENAME})`,
    );
  }
  if (opts.isProcessAlive(prev.pid)) {
    throw new Error(`refusing to unlink active local IPC socket owned by live pid=${prev.pid}`);
  }

  // 删除前再次核实 dev+ino 未被替换
  const recheck = lstatSync(opts.socketPath);
  if (recheck.isSymbolicLink() || !recheck.isSocket() || recheck.dev !== st.dev || recheck.ino !== st.ino) {
    throw new Error("local IPC socket changed concurrently before stale cleanup");
  }
  unlinkSync(opts.socketPath);
  opts.log?.(`[local-ipc] reclaimed stale socket from exited pid=${prev.pid}`);
}

/** 原子写入 0600 发现文件（同目录 temp + O_NOFOLLOW + chmod 0600 + rename）。 */
function writeDiscoveryFileAtomic(nodeDir: string, discoveryPath: string, record: LocalIpcDiscoveryRecord): void {
  const dirSt = lstatSync(nodeDir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new Error(`local IPC nodeDir must be a real directory: ${nodeDir}`);
  }
  try {
    const existingSt = lstatSync(discoveryPath);
    if (existingSt.isSymbolicLink() || !existingSt.isFile()) {
      throw new Error(`refusing to overwrite non-regular discovery path: ${discoveryPath}`);
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }
  const tmpName = `.${LOCAL_IPC_DISCOVERY_FILENAME}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const tmpPath = path.join(nodeDir, tmpName);
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, payload, null, "utf8");
  } catch (err) {
    try { closeSync(fd); } catch {}
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
  closeSync(fd);
  try {
    chmodSync(tmpPath, 0o600);
    renameOverExistingSync(tmpPath, discoveryPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function timingSafeEqualsUtf8(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

interface ConnectedClient {
  socket: Socket;
  authenticated: boolean;
  subscribed: boolean;
  authTimer: ReturnType<typeof setTimeout> | null;
  inboundBuf: Buffer;
  droppedEvents: number;
  controlTimestamps: number[];
  commandChain: Promise<void>;
  closed: boolean;
}

class SlidingWindowLimiter {
  private readonly timestamps: number[] = [];
  constructor(
    private readonly windowMs: number,
    private readonly maxCount: number,
    private readonly nowMs: () => number,
  ) {}

  tryConsume(bucket: number[] = this.timestamps): boolean {
    const now = this.nowMs();
    const cutoff = now - this.windowMs;
    while (bucket.length > 0 && bucket[0]! <= cutoff) bucket.shift();
    if (bucket.length >= this.maxCount) return false;
    bucket.push(now);
    return true;
  }
}

function encodeBoundedFrame(frame: Record<string, unknown>, maxBytes: number): Buffer {
  const line = `${JSON.stringify(frame)}\n`;
  const buf = Buffer.from(line, "utf8");
  if (buf.length <= maxBytes) return buf;
  // 极端兜底：强制收缩 data 保证永不超 16 KiB 出站上限
  const fallback = {
    type: frame.type ?? "event",
    ...(frame.id !== undefined ? { id: frame.id } : {}),
    ...(frame.seq !== undefined ? { seq: frame.seq } : {}),
    ...(frame.ts !== undefined ? { ts: frame.ts } : {}),
    ...(frame.task_id !== undefined ? { task_id: frame.task_id } : {}),
    ...(frame.kind !== undefined ? { kind: frame.kind } : {}),
    ...(frame.ok !== undefined ? { ok: frame.ok } : {}),
    ...(frame.code !== undefined ? { code: frame.code } : {}),
    truncated: true,
    data: { summary: "[frame truncated to 16KiB limit]" },
  };
  return Buffer.from(`${JSON.stringify(fallback)}\n`, "utf8");
}

/**
 * 启动 agent-node 本机私有 IPC v1 服务端。
 * - Windows：v1 按红线 fail-closed 返回 disabled 句柄，不建管道、不写发现文件。
 * - macOS / Linux：严格先 bind + chmod 0600 + lstat 核验，就绪后最后原子写 `local-ipc.json`。
 */
export async function startLocalIpcServer(opts: LocalIpcServerOptions): Promise<LocalIpcServerHandle> {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    opts.log?.("[local-ipc] disabled on Windows in v1 (fail-closed; desktop falls back to Hub)");
    return {
      enabled: false,
      reason: "windows_v1_fail_closed",
      async stop() {},
    };
  }
  if (!opts.nodeId || !opts.nodeId.trim()) {
    return {
      enabled: false,
      reason: "missing_node_id",
      async stop() {},
    };
  }

  const nodeId = opts.nodeId.trim();
  const home = path.resolve(opts.home || os.homedir());
  const runDir = path.resolve(opts.runDir || path.join(home, ".anet", "run"));
  const nodeDir = path.resolve(opts.nodeDir);
  const discoveryPath = path.join(nodeDir, LOCAL_IPC_DISCOVERY_FILENAME);
  const socketPath = localIpcSocketPath(nodeId, runDir);
  if (Buffer.byteLength(socketPath, "utf8") > UNIX_SOCKET_MAX_PATH_BYTES) {
    throw new Error(`local IPC socket path exceeds ${UNIX_SOCKET_MAX_PATH_BYTES} bytes (${Buffer.byteLength(socketPath, "utf8")}B)`);
  }

  const currentUid = (opts.getUid ?? defaultGetUid)();
  const isProcessAlive = opts.isProcessAlive ?? defaultIsProcessAlive;
  const nowMs = opts.nowMs ?? (() => Date.now());
  const authTimeoutMs = opts.authTimeoutMs ?? LOCAL_IPC_AUTH_TIMEOUT_MS;
  const maxClients = opts.maxClients ?? LOCAL_IPC_MAX_CLIENTS;
  const writeBufferMax = opts.clientWriteBufferMaxBytes ?? LOCAL_IPC_CLIENT_WRITE_BUFFER_MAX_BYTES;
  const controlWindowMs = opts.controlWindowMs ?? LOCAL_IPC_CONTROL_WINDOW_MS;
  const controlMaxPerClient = opts.controlMaxPerClient ?? LOCAL_IPC_CONTROL_MAX_PER_CLIENT;
  const controlMaxGlobal = opts.controlMaxGlobal ?? LOCAL_IPC_CONTROL_MAX_GLOBAL;

  // 1. 强校验短路径运行目录（归属当前 UID、0700、整条路径无软链）
  ensurePrivateRunDir(home, runDir, currentUid);

  // 2. 必补②：安全清理旧 socket（仅 dev+ino+pid 匹配且旧进程已退出时才 unlink）
  reclaimStaleSocketIfVerified({
    socketPath,
    discoveryPath,
    nodeId,
    currentUid,
    isProcessAlive,
    log: opts.log,
  });

  // 3. 每启动 32-byte 随机 token，先注册进脱敏器确保绝不泄露到任何事件/日志
  const token = randomBytes(32).toString("hex");
  opts.bus.addKnownSecret(token);

  const clients = new Set<ConnectedClient>();
  const globalControlLimiter = new SlidingWindowLimiter(controlWindowMs, controlMaxGlobal, nowMs);
  const perClientControlLimiter = new SlidingWindowLimiter(controlWindowMs, controlMaxPerClient, nowMs);
  let stopped = false;

  const sanitizeErrorText = (raw: string): string => {
    const redacted = opts.bus.redactText(raw, 512);
    return redacted.split(token).join("[REDACTED]");
  };

  const writeFrame = (socket: Socket, frame: Record<string, unknown>): boolean => {
    if (socket.destroyed || !socket.writable) return false;
    try {
      return socket.write(encodeBoundedFrame(frame, LOCAL_IPC_MAX_OUTBOUND_FRAME_BYTES));
    } catch {
      return false;
    }
  };

  let unsubscribeBus: (() => void) | null = null;
  const detachBusSubscription = (): void => {
    if (unsubscribeBus) {
      const fn = unsubscribeBus;
      unsubscribeBus = null;
      fn();
    }
  };
  const syncBusSubscription = (): void => {
    let hasSubscribedClient = false;
    for (const c of clients) {
      if (!c.closed && c.authenticated && c.subscribed) {
        hasSubscribedClient = true;
        break;
      }
    }
    if (hasSubscribedClient && !unsubscribeBus) {
      unsubscribeBus = opts.bus.subscribe((frame) => {
        for (const client of clients) {
          deliverEventToClient(client, frame);
        }
      });
    } else if (!hasSubscribedClient && unsubscribeBus) {
      detachBusSubscription();
    }
  };

  const closeClient = (client: ConnectedClient): void => {
    if (client.closed) return;
    client.closed = true;
    if (client.authTimer) {
      clearTimeout(client.authTimer);
      client.authTimer = null;
    }
    clients.delete(client);
    syncBusSubscription();
    try {
      if (!client.socket.destroyed) client.socket.destroy();
    } catch {}
  };

  const rejectAndClose = (client: ConnectedClient, code: LocalIpcErrorCode, error: string, id?: unknown): void => {
    const payload: Record<string, unknown> = {
      ...(id !== undefined ? { id } : {}),
      ok: false,
      code,
      error: sanitizeErrorText(error),
    };
    writeFrame(client.socket, payload);
    try {
      client.socket.end();
    } catch {}
    closeClient(client);
  };

  const flushDroppedIfNeeded = (client: ConnectedClient): void => {
    if (client.closed || !client.authenticated || !client.subscribed || client.droppedEvents <= 0) return;
    if (client.socket.writableLength >= writeBufferMax) return;
    const count = client.droppedEvents;
    client.droppedEvents = 0;
    const snap = opts.bus.snapshot();
    writeFrame(client.socket, {
      type: "event",
      seq: snap.last_seq,
      ts: new Date(nowMs()).toISOString(),
      task_id: snap.active_task_id,
      kind: "dropped",
      data: { count },
    });
  };

  const deliverEventToClient = (client: ConnectedClient, frame: LocalIpcEventFrame): void => {
    if (client.closed || !client.authenticated || !client.subscribed) return;
    // 写队列超过 256 KiB 背压上限时丢弃中间过程帧，保留终态 turn_state / task_completed 并在恢复可写时补发 dropped 计数
    if (frame.kind !== "turn_state" && frame.kind !== "task_completed" && client.socket.writableLength >= writeBufferMax) {
      client.droppedEvents += 1;
      return;
    }
    flushDroppedIfNeeded(client);
    writeFrame(client.socket, frame as unknown as Record<string, unknown>);
  };

  const handleParsedFrame = async (client: ConnectedClient, rawObj: unknown): Promise<void> => {
    if (client.closed) return;
    if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
      writeFrame(client.socket, { ok: false, code: "invalid_json", error: "frame must be a JSON object" });
      if (!client.authenticated) closeClient(client);
      return;
    }
    const req = rawObj as Record<string, unknown>;
    const id = typeof req.id === "string" || typeof req.id === "number" ? req.id : undefined;
    const cmd = typeof req.cmd === "string" ? req.cmd : "";

    if (!client.authenticated) {
      if (cmd !== "auth") {
        rejectAndClose(client, "unauthenticated", "first frame must be auth", id);
        return;
      }
      const version = req.version;
      const reqNodeId = typeof req.node_id === "string" ? req.node_id : "";
      const reqToken = typeof req.token === "string" ? req.token : "";
      if (
        version !== LOCAL_IPC_PROTOCOL_VERSION ||
        reqNodeId !== nodeId ||
        !reqToken ||
        !timingSafeEqualsUtf8(reqToken, token)
      ) {
        rejectAndClose(client, "auth_failed", "authentication failed", id);
        return;
      }
      if (client.authTimer) {
        clearTimeout(client.authTimer);
        client.authTimer = null;
      }
      client.authenticated = true;
      const caps = opts.capabilities();
      writeFrame(client.socket, {
        ...(id !== undefined ? { id } : {}),
        ok: true,
        version: LOCAL_IPC_PROTOCOL_VERSION,
        node_id: nodeId,
        runtime: opts.runtime,
        capabilities: {
          ...caps,
          localAttachments: caps.localAttachments ?? true,
          localVision: caps.localVision ?? Boolean(opts.projectDir && opts.onVisionTurn),
        },
      });
      return;
    }

    if (!POST_AUTH_ALLOWLIST.has(cmd)) {
      writeFrame(client.socket, {
        ...(id !== undefined ? { id } : {}),
        ok: false,
        code: "unsupported_command",
        error: "unsupported command",
      });
      return;
    }

    if (cmd === "status") {
      writeFrame(client.socket, {
        ...(id !== undefined ? { id } : {}),
        ok: true,
        ...opts.bus.snapshot(),
      });
      return;
    }

    if (cmd === "subscribe") {
      const rawAfter = req.after_seq;
      const afterSeq = typeof rawAfter === "number" && Number.isFinite(rawAfter) && rawAfter >= 0
        ? Math.floor(rawAfter)
        : 0;
      const replay = opts.bus.replayAfter(afterSeq);
      client.subscribed = true;
      syncBusSubscription();
      writeFrame(client.socket, {
        ...(id !== undefined ? { id } : {}),
        ok: true,
        subscribed: true,
        replay_from_seq: replay.replayFromSeq,
        latest_seq: replay.latestSeq,
      });
      for (const ev of replay.events) {
        deliverEventToClient(client, ev);
      }
      return;
    }

    if (cmd === "interrupt" || cmd === "stop") {
      if (
        !perClientControlLimiter.tryConsume(client.controlTimestamps) ||
        !globalControlLimiter.tryConsume()
      ) {
        writeFrame(client.socket, {
          ...(id !== undefined ? { id } : {}),
          ok: false,
          code: "rate_limited",
          interrupted: false,
          error: "control command rate limit exceeded",
        });
        return;
      }
      const taskId = typeof req.task_id === "string" && req.task_id.trim() ? req.task_id.trim() : undefined;
      try {
        const res = await opts.onControl({ mode: cmd, taskId });
        if (client.closed) return;
        writeFrame(client.socket, {
          ...(id !== undefined ? { id } : {}),
          ok: res.ok,
          interrupted: res.interrupted,
          ...(res.code ? { code: res.code } : {}),
          ...(res.reason !== undefined ? { reason: res.reason } : {}),
          ...(res.error ? { error: sanitizeErrorText(res.error) } : {}),
        });
      } catch (err: any) {
        if (client.closed) return;
        writeFrame(client.socket, {
          ...(id !== undefined ? { id } : {}),
          ok: false,
          code: "internal_error",
          interrupted: false,
          error: sanitizeErrorText(String(err?.message || err)),
        });
      }
      return;
    }

    if (cmd === "vision_turn") {
      if (
        !perClientControlLimiter.tryConsume(client.controlTimestamps) ||
        !globalControlLimiter.tryConsume()
      ) {
        writeFrame(client.socket, {
          ...(id !== undefined ? { id } : {}),
          ok: false,
          accepted: false,
          code: "rate_limited",
          error: "vision_turn rate limit exceeded",
        });
        return;
      }
      if (!opts.projectDir || !opts.onVisionTurn) {
        writeFrame(client.socket, {
          ...(id !== undefined ? { id } : {}),
          ok: false,
          accepted: false,
          code: "not_supported",
          error: "local vision_turn is not enabled on this node",
        });
        return;
      }
      const text = typeof req.text === "string" ? req.text.trim() : "";
      if (!text || text.length > 2000) {
        writeFrame(client.socket, {
          ...(id !== undefined ? { id } : {}),
          ok: false,
          accepted: false,
          code: "invalid_vision_frame",
          error: "vision_turn requires non-empty text (<= 2000 chars)",
        });
        return;
      }
      let taskId: string | undefined;
      if (req.task_id !== undefined && req.task_id !== null && req.task_id !== "") {
        if (typeof req.task_id !== "string" || !SAFE_TASK_ID_RE.test(req.task_id.trim())) {
          writeFrame(client.socket, {
            ...(id !== undefined ? { id } : {}),
            ok: false,
            accepted: false,
            code: "invalid_vision_frame",
            error: "invalid task_id format",
          });
          return;
        }
        taskId = req.task_id.trim();
      }
      const rawVf = req.vision_frame;
      if (!rawVf || typeof rawVf !== "object" || Array.isArray(rawVf)) {
        writeFrame(client.socket, {
          ...(id !== undefined ? { id } : {}),
          ok: false,
          accepted: false,
          code: "invalid_vision_frame",
          error: "vision_frame object is required",
        });
        return;
      }
      const vf = rawVf as Record<string, unknown>;
      let source: "screen" | "window" | "camera" | undefined;
      if (vf.source !== undefined && vf.source !== null) {
        if (typeof vf.source !== "string" || !ALLOWED_VISION_SOURCES.has(vf.source as "screen" | "window" | "camera")) {
          writeFrame(client.socket, {
            ...(id !== undefined ? { id } : {}),
            ok: false,
            accepted: false,
            code: "invalid_vision_frame",
            error: "invalid vision_frame.source",
          });
          return;
        }
        source = vf.source as "screen" | "window" | "camera";
      }
      let width: number | undefined;
      if (vf.width !== undefined && vf.width !== null) {
        if (typeof vf.width !== "number" || !Number.isInteger(vf.width) || vf.width <= 0 || vf.width > 16384) {
          writeFrame(client.socket, {
            ...(id !== undefined ? { id } : {}),
            ok: false,
            accepted: false,
            code: "invalid_vision_frame",
            error: "invalid vision_frame.width",
          });
          return;
        }
        width = vf.width;
      }
      let height: number | undefined;
      if (vf.height !== undefined && vf.height !== null) {
        if (typeof vf.height !== "number" || !Number.isInteger(vf.height) || vf.height <= 0 || vf.height > 16384) {
          writeFrame(client.socket, {
            ...(id !== undefined ? { id } : {}),
            ok: false,
            accepted: false,
            code: "invalid_vision_frame",
            error: "invalid vision_frame.height",
          });
          return;
        }
        height = vf.height;
      }

      const resolved = resolveLocalIpcVisionFrame({
        projectDir: opts.projectDir,
        localRelPath: vf.local_rel_path,
        expectedNodeId: nodeId,
        declaredMime: vf.mime,
      });
      if (!resolved.ok) {
        writeFrame(client.socket, {
          ...(id !== undefined ? { id } : {}),
          ok: false,
          accepted: false,
          code: resolved.code,
          error: sanitizeErrorText(resolved.reason),
        });
        return;
      }

      try {
        const res = await opts.onVisionTurn({
          text,
          taskId,
          visionFrame: {
            absPath: resolved.absPath,
            relPath: resolved.relPath,
            mime: resolved.mime,
            size: resolved.size,
            ...(source ? { source } : {}),
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
          },
        });
        if (client.closed) return;
        writeFrame(client.socket, {
          ...(id !== undefined ? { id } : {}),
          ok: res.ok,
          accepted: res.accepted,
          ...(res.task_id ? { task_id: res.task_id } : {}),
          ...(res.code ? { code: res.code } : {}),
          ...(res.error ? { error: sanitizeErrorText(res.error) } : {}),
        });
      } catch (err: any) {
        if (client.closed) return;
        writeFrame(client.socket, {
          ...(id !== undefined ? { id } : {}),
          ok: false,
          accepted: false,
          code: "internal_error",
          error: sanitizeErrorText(String(err?.message || err)),
        });
      }
    }
  };

  const server: Server = createServer((socket) => {
    if (stopped) {
      socket.destroy();
      return;
    }
    if (clients.size >= maxClients) {
      writeFrame(socket, {
        ok: false,
        code: "too_many_clients",
        error: "maximum concurrent local IPC clients reached",
      });
      try { socket.end(); } catch {}
      socket.destroy();
      return;
    }

    const client: ConnectedClient = {
      socket,
      authenticated: false,
      subscribed: false,
      authTimer: null,
      inboundBuf: Buffer.alloc(0),
      droppedEvents: 0,
      controlTimestamps: [],
      commandChain: Promise.resolve(),
      closed: false,
    };
    clients.add(client);

    client.authTimer = setTimeout(() => {
      if (!client.authenticated && !client.closed) {
        rejectAndClose(client, "auth_timeout", "authentication timed out");
      }
    }, authTimeoutMs);
    (client.authTimer as any).unref?.();

    socket.on("drain", () => {
      flushDroppedIfNeeded(client);
    });
    socket.on("close", () => closeClient(client));
    socket.on("error", () => closeClient(client));

    socket.on("data", (chunk: Buffer) => {
      if (client.closed) return;
      client.inboundBuf = client.inboundBuf.length > 0 ? Buffer.concat([client.inboundBuf, chunk]) : chunk;

      while (!client.closed) {
        const nlIdx = client.inboundBuf.indexOf(0x0a);
        if (nlIdx < 0) {
          if (client.inboundBuf.length > LOCAL_IPC_MAX_INBOUND_FRAME_BYTES) {
            rejectAndClose(client, "frame_too_large", `frame exceeds ${LOCAL_IPC_MAX_INBOUND_FRAME_BYTES} bytes`);
          }
          break;
        }
        const rawLine = client.inboundBuf.subarray(0, nlIdx);
        client.inboundBuf = client.inboundBuf.subarray(nlIdx + 1);
        if (rawLine.length > LOCAL_IPC_MAX_INBOUND_FRAME_BYTES) {
          rejectAndClose(client, "frame_too_large", `frame exceeds ${LOCAL_IPC_MAX_INBOUND_FRAME_BYTES} bytes`);
          break;
        }
        const trimmed = rawLine.toString("utf8").trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          writeFrame(socket, { ok: false, code: "invalid_json", error: "malformed JSON frame" });
          if (!client.authenticated) closeClient(client);
          continue;
        }
        const frameToHandle = parsed;
        client.commandChain = client.commandChain
          .then(() => handleParsedFrame(client, frameToHandle))
          .catch(() => {});
      }
    });
  });

  // 4. 必补②：严格先 bind + chmod 0600 + lstat 核验，最后才原子写 local-ipc.json
  await new Promise<void>((resolveListen, rejectListen) => {
    const onErr = (err: Error) => {
      server.off("listening", onListen);
      rejectListen(err);
    };
    const onListen = () => {
      server.off("error", onErr);
      resolveListen();
    };
    server.once("error", onErr);
    server.once("listening", onListen);
    server.listen(socketPath);
  });

  let socketDev = 0;
  let socketIno = 0;
  const pid = process.pid;

  try {
    chmodSync(socketPath, 0o600);
    const st = lstatSync(socketPath);
    if (st.isSymbolicLink() || !st.isSocket()) {
      throw new Error("local IPC endpoint is not a real Unix socket");
    }
    if (currentUid >= 0 && st.uid !== currentUid) {
      throw new Error(`local IPC socket owner mismatch (uid=${st.uid})`);
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`local IPC socket must be owner-only 0600 (got 0${(st.mode & 0o777).toString(8)})`);
    }
    socketDev = st.dev;
    socketIno = st.ino;

    const record: LocalIpcDiscoveryRecord = {
      version: LOCAL_IPC_PROTOCOL_VERSION,
      node_id: nodeId,
      network_id: (opts.networkId ?? "").trim(),
      hub_url_origin: extractHubUrlOrigin(opts.hubUrl),
      transport: "unix",
      endpoint: socketPath,
      token,
      pid,
      socket_dev: socketDev,
      socket_ino: socketIno,
      started_at: new Date(nowMs()).toISOString(),
    };
    writeDiscoveryFileAtomic(nodeDir, discoveryPath, record);
  } catch (err) {
    detachBusSubscription();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      const st = lstatSync(socketPath);
      if (!st.isSymbolicLink() && st.isSocket() && (socketIno === 0 || (st.dev === socketDev && st.ino === socketIno))) {
        unlinkSync(socketPath);
      }
    } catch {}
    throw err;
  }

  server.on("error", (err) => {
    if (!stopped) opts.warn?.(`[local-ipc] server error: ${sanitizeErrorText(String(err?.message || err))}`);
  });

  opts.log?.(`[local-ipc] listening on unix socket (${path.basename(socketPath)})`);

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    detachBusSubscription();
    for (const client of [...clients]) closeClient(client);
    stopPromise = new Promise<void>((resolve) => {
      server.close(() => resolve());
    }).finally(() => {
      // 仅删除属于本次启动（dev+ino 匹配、非软链）的 discovery 与 socket
      try {
        const dst = lstatSync(discoveryPath);
        if (!dst.isSymbolicLink() && dst.isFile()) {
          const prev = readExistingDiscoveryRecord(discoveryPath);
          if (!prev || (prev.pid === pid && prev.socket_ino === socketIno)) {
            unlinkSync(discoveryPath);
          }
        }
      } catch {}
      try {
        const sst = lstatSync(socketPath);
        if (!sst.isSymbolicLink() && sst.isSocket() && sst.dev === socketDev && sst.ino === socketIno) {
          unlinkSync(socketPath);
        }
      } catch {}
    });
    return stopPromise;
  };

  return {
    enabled: true,
    endpoint: socketPath,
    discoveryPath,
    pid,
    socketDev,
    socketIno,
    stop,
  };
}
