// #6305. A local allow-list is the only source of launch targets. Hub records
// can veto a start, never supply a command, a project directory or credentials.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { isHubStopped } from "./stopped-receipt";
import { assertExactOpencodeRuntimeBinding } from "./opencode-runtime-binding";
import { opencodeStartGenerationRefusal } from "./opencode-generation-create";
import { resolveOpencodeTrustedRuntimeBase } from "./opencode-safe-root";
import { spawnSyncTmux } from "./tmux";
import { tmuxListArgs } from "./tmux-format";

type Entry = { alias: string; node_id: string; workdir: string };
type Profile = {
  node_name: string; node_id: string; hub: string; network_id: string; token: string;
  role?: string; runtime: string; opencodeMode?: string; opencodeGeneration?: string;
  session?: string; opencodeSharedServerUrl?: string; opencodeSharedServerPasswordFile?: string;
  flags?: Record<string, unknown>;
};
type Registered = {
  node_id: string; alias: string; network_id: string; hostname: string; config_path: string;
  role?: string; lifecycle_state: string; runtime: string; lifecycle_daemon_node_id?: string;
  lifecycle_controllable: boolean; restart_readiness?: { path: string };
  opencode_generation?: string; opencode_mode?: string;
};
type Snapshot = { nodes: Registered[]; sessions: Record<string, number> };
type Deps = {
  argv: (alias: string) => string[];
  bridgeInstalled: () => boolean;
  print: (line: string) => void;
  birth: (pid: number) => string | null;
};
const nameOK = (v: unknown): v is string => typeof v === "string" && /^[\p{L}\p{N}_][\p{L}\p{N}_-]{0,127}$/u.test(v);
const idOK = (v: unknown): v is string => typeof v === "string" && /^[\w-]{1,128}$/.test(v);

function owned(path: string, dir = false, privateFile = false) {
  const st = lstatSync(path);
  if (st.uid !== process.getuid?.() || (st.mode & (privateFile ? 0o077 : 0o022))
    || !(dir ? st.isDirectory() : st.isFile())) throw Error("unsafe local file");
}

function nodeDir(home: string, cwd: string, alias: string) {
  const rel = relative(home, cwd);
  if (!nameOK(alias) || rel.startsWith("..") || isAbsolute(rel)) throw Error("unsafe directory");
  let path = home;
  for (const part of [...(rel ? rel.split("/") : []), ".anet", "nodes", alias]) {
    path = join(path, part);
    owned(path, true);
  }
  return path;
}

function config(dir: string): Profile {
  const file = join(dir, "config.json");
  owned(file, false, true);
  const p = JSON.parse(readFileSync(file, "utf8"));
  const u = new URL(p.hub);
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash
    || !idOK(p.node_id) || !idOK(p.network_id) || !p.token?.startsWith("ntok_")) throw Error("unbound profile");
  return p;
}

function readList(dir: string, daemon: Profile): Entry[] {
  const path = join(dir, "recovery.json");
  owned(path, false, true);
  const raw = readFileSync(path, "utf8");
  const list = JSON.parse(raw);
  const binding = process.env.ANET_RECOVERY_BINDING;
  if (binding && (list.on_connect !== true || createHash("sha256")
    .update(JSON.stringify([daemon.node_id, daemon.network_id, daemon.hub, raw])).digest("hex") !== binding)) {
    throw Error("recovery authorization changed");
  }
  if (Object.keys(list).some(k => !["version", "daemon_node_id", "nodes", "on_connect"].includes(k))
    || ("on_connect" in list && typeof list.on_connect !== "boolean")
    || list.version !== 1 || list.daemon_node_id !== daemon.node_id || !Array.isArray(list.nodes)
    || list.nodes.length < 1 || list.nodes.length > 128) throw Error("bad list");
  const names = new Set([daemon.node_name]), ids = new Set([daemon.node_id]);
  for (const n of list.nodes) {
    if (!nameOK(n.alias) || !idOK(n.node_id) || names.has(n.alias) || ids.has(n.node_id)
      || typeof n.workdir !== "string" || /[\\#;\x00-\x1f]/.test(n.workdir)
      || n.workdir.split("/").some((p: string) => !p || p === ".." || p === ".")
      || Object.keys(n).some(k => !["alias", "node_id", "workdir"].includes(k))) throw Error("bad entry");
    names.add(n.alias); ids.add(n.node_id);
  }
  return list.nodes;
}

async function get(p: Profile, path: string) {
  const url = new URL(p.hub.replace(/\/+$/, "") + path);
  url.searchParams.set("network_id", p.network_id);
  const r = await fetch(url, { headers: { Authorization: "Bearer " + p.token }, redirect: "error", signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw Error("hub");
  const data = await r.json() as any;
  if (data?.ok !== true) throw Error("hub");
  return data;
}

async function snapshot(p: Profile, dir: string): Promise<Snapshot> {
  const [registry, sse] = await Promise.all([get(p, "/api/nodes?light=1"), get(p, "/api/stats/sse")]);
  if (!Array.isArray(registry.nodes) || sse.ok !== true || sse.scope !== "network" || sse.network_id !== p.network_id
    || !sse.sessions || typeof sse.sessions !== "object" || Array.isArray(sse.sessions)
    || Object.values(sse.sessions).some(n => !Number.isSafeInteger(n) || Number(n) < 1)
    || Object.values<number>(sse.sessions).reduce((a,b) => a+b, 0) !== sse.total) throw Error("unknown reachability");
  const nodes: Registered[] = registry.nodes.filter((n: Registered) => n.network_id === p.network_id);
  const self = nodes.find(n => n.node_id === p.node_id && n.alias === p.node_name);
  if (!self?.hostname || self.role !== "host_supervisor" || self.lifecycle_state !== "active"
    || self.config_path !== join(dir, "config.json")) throw Error("daemon mismatch");
  return { nodes: nodes.filter(n => n.hostname === self.hostname), sessions: sse.sessions };
}

function optionalFile(path: string) {
  try { owned(path); return readFileSync(path, "utf8"); }
  catch (e: any) { if (e.code === "ENOENT") return ""; throw e; }
}

// Compare again inside the normal node lifecycle lock. A new stop, another
// generation, or a profile change while the launcher was queued cancels it.
export function recoveryStamp(dir: string): string {
  const p = config(dir);
  const owner = optionalFile(join(dir, ".lifecycle-owner.json"));
  const data = owner && JSON.parse(owner);
  if (isHubStopped(dir, p.node_id) || !data || data.schema !== 1 || data.state !== "starting" || !data.generation) {
    throw Error("not previously running");
  }
  return createHash("sha256").update(dir).update(owner).update(optionalFile(join(dir, ".pid"))).update(readFileSync(join(dir, "config.json"))).digest("hex");
}

function recoveryEnv() {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["HOME","PATH","USER","LOGNAME","LANG","LC_CTYPE","TMPDIR","SHELL","ANET_TMUX_SOCKET","TMUX_TMPDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function hasSession(alias: string) {
  const result = spawnSyncTmux(tmuxListArgs(["-N", "list-sessions"], ["#{session_name}"]), {
    encoding: "utf8", timeout: 3000, env: { ...recoveryEnv(), LC_ALL: "C" },
  });
  if (result.status !== 0) {
    if (!result.error && /no server running|No such file or directory/.test(String(result.stderr))) return false;
    throw Error("tmux unavailable");
  }
  const names = String(result.stdout).split(/\r?\n/);
  return [alias, alias + "-桥"].some(n => names.includes(n));
}

function alive(pid: number, expected?: string, birth?: Deps["birth"]) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw Error("invalid pid");
  try { process.kill(pid, 0); } catch (e: any) { if (e.code === "ESRCH") return false; throw e; }
  const actual = expected && birth?.(pid);
  return !actual || actual === expected;
}

async function sharedServerAvailable(profile: Profile) {
  const url = profile.opencodeSharedServerUrl, file = profile.opencodeSharedServerPasswordFile;
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || !file || !isAbsolute(file)
    || !/^ses_[a-zA-Z0-9]+$/.test(profile.session || "")) return false;
  try {
    owned(file, false, true);
    // Reachability only. The bridge authenticates and validates the saved
    // session and its project. Never transmit the daemon's token here.
    const r = await fetch(url + "/api/info", { redirect: "error", signal: AbortSignal.timeout(1500) });
    await r.body?.cancel();
    return r.status === 401;
  } catch { return false; }
}

function sharedPreflight(p: Profile, dir: string, home: string) {
  if (opencodeStartGenerationRefusal(p, { copresence: true })) return { state: "policy" } as const;
  try { assertExactOpencodeRuntimeBinding(dir, home); }
  catch { return { state: "binding" } as const; }
  try {
    // Avoid the normal Linux root-only creation path during a read-only check.
    // Darwin's default accepts the OS's /var -> /private/var TMPDIR mapping.
    const explicit = process.env.ANET_OPENCODE_SAFE_BASE ??
      (process.platform === "linux" ? "/run/user/" + process.getuid!() : undefined);
    return { state: "ready", base: resolveOpencodeTrustedRuntimeBase(explicit).path } as const;
  } catch { return { state: "runtime_base" } as const; }
}

function launch(alias: string, cwd: string, stamp: string, runtimeBase: string | undefined, deps: Deps) {
  // tmux may already hold the environment of another node. Use a clean env,
  // no shell, no arbitrary CLI arguments, no profile tokens in argv.
  const env = recoveryEnv();
  const vars = Object.entries(env).map(([k,v]) => k + "=" + v);
  if (runtimeBase) vars.push("ANET_OPENCODE_SAFE_BASE=" + runtimeBase);
  const r = spawnSyncTmux(["-u", "new-session", "-d", "-s", runtimeBase ? alias + "-桥" : alias, "-c", cwd,
    "/usr/bin/env", "-i", ...vars, "ANET_RECOVERY_STAMP=" + stamp, ...deps.argv(alias)],
    { stdio: "ignore", env, timeout: 5000 });
  return r.status === 0;
}

function assess(n: Entry, home: string, daemon: Profile, hub: Snapshot, deps: Deps) {
  const cwd = join(home, n.workdir), dir = nodeDir(home, cwd, n.alias);
  const p = config(dir);
  const matches = hub.nodes.filter(r => r.alias === n.alias || r.node_id === n.node_id);
  const r = matches[0];
  const shared = p.runtime === "opencode-cli" && p.opencodeMode === "copresence" && p.opencodeGeneration === "v2"
    && r?.runtime === "opencode-sdk" && r.opencode_mode === "copresence" && r.opencode_generation === "v2";
  if (p.node_name !== n.alias || p.node_id !== n.node_id || p.hub !== daemon.hub || p.network_id !== daemon.network_id
    || matches.length !== 1 || r.alias !== n.alias || r.node_id !== n.node_id || r.config_path !== join(dir, "config.json")
    || p.role === "host_supervisor" || r.role === "host_supervisor" || r.lifecycle_state !== "active"
    || r.lifecycle_daemon_node_id || r.lifecycle_controllable !== false || r.restart_readiness?.path !== "manual"
    || ("sourceDelivery" in p) || !(shared || (p.runtime === "antigravity-acp" && r.runtime === "antigravity-sdk"))) {
    return { state: "mismatch" } as const;
  }
  const count = hub.sessions[p.network_id + ":" + n.alias] ?? 0;
  const owner = JSON.parse(optionalFile(join(dir, ".lifecycle-owner.json")) || "null");
  const stopped = isHubStopped(dir, p.node_id) || owner?.state === "stopped" || owner?.state === "stopping";
  if (stopped) return { state: count ? "conflict" : "stopped" } as const;
  if (count) return { state: count === 1 ? "connected" : "conflict" } as const;
  const pid = optionalFile(join(dir, ".pid")).trim();
  if ((pid && alive(Number(pid))) || hasSession(n.alias)
    || owner?.processes?.some((v: { pid: number; birth: string }) => alive(v.pid, v.birth, deps.birth))) {
    return { state: "connection_missing" } as const;
  }
  if (owner?.schema !== 1 || owner.state !== "starting" || !owner.generation || !owner.processes?.length) return { state: "unknown" } as const;
  const check = shared ? sharedPreflight(p, dir, home) : undefined;
  if (check && check.state !== "ready") return check;
  return { state: "missing", shared, runtimeBase: check?.base, profile: p, cwd, stamp: recoveryStamp(dir) } as const;
}

const messages = {
  connected: "有接收连接，保留现状",
  stopped: "已主动停止，跳过",
  missing: "未发现进程或接收连接，可补起",
  connection_missing: "有进程或终端，接收连接为零。请检查重连和节点版本，未重启",
  conflict: "连接与本机状态冲突，请检查重复登录或停止进度",
  mismatch: "身份、目录、托管状态或运行时不匹配，跳过",
  unknown: "本机配置、上次运行记录或 tmux 状态不可核实，跳过",
  dependency: "请先恢复 OpenCode V2 共享服务并核对原会话配置",
  binding: "无法核实原 OpenCode 运行时绑定，请检查原账户和项目目录",
  policy: "原节点未满足 OpenCode V2 启动策略，已跳过，不会更改授权",
  runtime_base: "请检查当前账号的 OpenCode 私有运行目录，须归本人所有且权限为 0700",
  no_bridge: "找不到已安装的 agent-node，请先核对 CLI 配套版本和路径",
  pending: "已发起启动，接收连接待确认。请稍后再次检查",
  changed: "检查期间状态发生变化，跳过",
  failed: "无法发起启动，请检查本机 tmux",
  busy: "Hub 仍记录任务执行中，请核对上次任务",
  unavailable: "无法确认 Hub 状态，跳过",
};

export async function runDaemonRecovery(args: string[], deps: Deps): Promise<number> {
  const [name, ...opts] = args;
  const apply = opts[0] === "--apply";
  if (apply) opts.shift();
  if (process.platform === "win32" || !nameOK(name) || (opts.length && (opts.length !== 2 || opts[0] !== "--only" || !nameOK(opts[1])))) {
    deps.print("Usage: anet daemon recover <name> [--apply] [--only <alias>] (macOS/Linux)");
    return 2;
  }
  let home: string, dir: string, daemon: Profile, entries: Entry[];
  try {
    home = realpathSync(homedir());
    dir = nodeDir(home, process.cwd(), name);
    daemon = config(dir);
    if (daemon.role !== "host_supervisor" || daemon.node_name !== name) throw Error("role");
    entries = readList(dir, daemon).filter(n => !opts.length || opts[1] === n.alias);
    if (!entries.length) throw Error("empty");
  } catch {
    deps.print("请在 daemon 的原项目目录核对 config.json 和 recovery.json、权限与所选节点。");
    return 1;
  }
  deps.print(apply ? "仅补起已确认缺失的节点" : "只读检查 · 确认后可加 --apply");
  let hub: Snapshot;
  try { hub = await snapshot(daemon, dir); }
  catch { deps.print("无法确认 Hub、网络或 daemon 身份，未启动节点。"); return 1; }
  let result = 0;
  for (const n of entries) {
    async function inspect(): Promise<keyof typeof messages> {
      const initial = assess(n, home, daemon, hub, deps);
      if (initial.state !== "missing") return initial.state;
      try {
        const data = await get(daemon, "/api/status?node_id=" + encodeURIComponent(n.node_id));
        const row = data.sessions?.[0];
        if (data.sessions?.length !== 1 || row?.node_id !== n.node_id || row.alias !== n.alias || row.network_id !== daemon.network_id) return "unavailable";
        if (!["idle", "offline", "error"].includes(row.status) || row.process_in_flight_count > 0) return "busy";
      } catch { return "unavailable"; }
      if (initial.shared && !await sharedServerAvailable(initial.profile)) return "dependency";
      if (!apply) return "missing";
      if (!deps.bridgeInstalled()) return "no_bridge";
      try { hub = await snapshot(daemon, dir); } catch { return "unavailable"; }
      const fresh = assess(n, home, daemon, hub, deps);
      if (fresh.state !== "missing") return fresh.state;
      const current = config(dir);
      if (current.role !== "host_supervisor" || current.node_name !== name || current.node_id !== daemon.node_id
        || current.hub !== daemon.hub || current.network_id !== daemon.network_id || current.token !== daemon.token
        || fresh.stamp !== initial.stamp || !readList(dir, current).some(row =>
        row.alias === n.alias && row.node_id === n.node_id && row.workdir === n.workdir)) return "changed";
      return launch(n.alias, fresh.cwd, fresh.stamp, fresh.runtimeBase, deps) ? "pending" : "failed";
    }
    const state = await inspect().catch(() => "unknown" as const);
    deps.print(n.alias + "  [" + state + "] " + messages[state]);
    if (state !== "connected" && state !== "stopped" && (apply || state !== "missing")) result = 1;
  }
  return result;
}
