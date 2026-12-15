// #6305. A local allow-list is the only source of launch targets. Hub records
// can veto a start, never supply a command, a project directory or credentials.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { isHubStopped } from "./stopped-receipt";
import { spawnSyncTmux } from "./tmux";
import { tmuxListArgs } from "./tmux-format";

type Entry = { alias: string; node_id: string; workdir: string };
type Profile = {
  node_name: string; node_id: string; hub: string; network_id: string; token: string;
  role?: string; runtime: string; opencodeMode?: string; opencodeGeneration?: string;
  session?: string; opencodeSharedServerUrl?: string; opencodeSharedServerPasswordFile?: string;
};
type Registered = {
  node_id: string; alias: string; network_id: string; hostname: string; config_path: string;
  role?: string; lifecycle_state: string; runtime: string; lifecycle_daemon_node_id?: string;
  lifecycle_controllable: boolean; restart_readiness?: { path: string };
  opencode_generation?: string; opencode_mode?: string;
};
type Snapshot = { nodes: Registered[]; sessions: Record<string, number> };
type Deps = {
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
  const list = JSON.parse(readFileSync(path, "utf8"));
  if (list.version !== 1 || list.daemon_node_id !== daemon.node_id || !Array.isArray(list.nodes)
    || list.nodes.length < 1 || list.nodes.length > 128) throw Error("bad list");
  const names = new Set([daemon.node_name]), ids = new Set([daemon.node_id]);
  for (const n of list.nodes) {
    if (!nameOK(n.alias) || !idOK(n.node_id) || names.has(n.alias) || ids.has(n.node_id)
      || typeof n.workdir !== "string" || /[\\\x00-\x1f]/.test(n.workdir)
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

function hasSession(alias: string) {
  const result = spawnSyncTmux(tmuxListArgs(["-N", "list-sessions"], ["#{session_name}"]), {
    encoding: "utf8", timeout: 3000, env: { ...process.env, LC_ALL: "C" },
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
    const r = await fetch(url + "/global/health", { redirect: "error", signal: AbortSignal.timeout(1500) });
    await r.body?.cancel();
    return r.ok || r.status === 401;
  } catch { return false; }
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
  return { state: "missing", shared, profile: p } as const;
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
  busy: "Hub 仍记录任务执行中，请核对上次任务",
  unavailable: "无法确认 Hub 状态，跳过",
};

export async function runDaemonRecovery(args: string[], deps: Deps): Promise<number> {
  const [name, ...opts] = args;
  if (process.platform === "win32" || !nameOK(name) || (opts.length && (opts.length !== 2 || opts[0] !== "--only" || !nameOK(opts[1])))) {
    deps.print("Usage: anet daemon recover <name> [--only <alias>] (macOS/Linux)");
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
  deps.print("只读检查 · 不会启停节点");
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
      return "missing";
    }
    const state = await inspect().catch(() => "unknown" as const);
    deps.print(n.alias + "  [" + state + "] " + messages[state]);
    if (state !== "connected" && state !== "stopped" && state !== "missing") result = 1;
  }
  return result;
}
