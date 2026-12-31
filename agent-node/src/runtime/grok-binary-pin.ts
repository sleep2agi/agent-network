// #1615 —— grok CLI 会自我更新;更新到验证清单之外的版本后,**正在跑的节点表面正常,
// 下一次重启才起不来**,而 daemon 自动拉起 / anet daemon restart 这些自动化路径上没有
// 地方带 GROK_BINARY。
//
// 这里做的是「钉版」:节点启动并通过版本校验之后,把它**实际用的那个可执行文件的
// 绝对路径**和版本横幅写回自己的 config;之后再起时:
//   1. GROK_BINARY 环境变量(人显式指定)永远优先 —— 不改既有语义;
//   2. 否则用 config 里钉的绝对路径,前提是目标可执行且可信;
//   3. 否则先查 PATH，再查两个标准用户目录。
// 钉的路径照样要过验证清单(调用方原有的 assertGrok*Version 不动),所以 fail-closed 没放松:
// 钉住的是「同一台机上次能起的那个文件」,不是「任何文件」。
import { delimiter, isAbsolute, join, posix, win32 } from "node:path";
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { spawnSync } from "node:child_process";

export interface GrokBinaryPin {
  /** 上次启动实际用的绝对路径。 */
  grokBinary?: string;
  /** 上次启动看到的 `grok --version` 横幅,只用于显示/诊断。 */
  grokBinaryVersion?: string;
}

export type GrokBinarySource = "env" | "config" | "path" | "local-bin" | "grok-bin";
export interface GrokBinaryChoice {
  binary: string;
  source: GrokBinarySource;
  warning?: string;
}
type Verdict = "trusted" | "missing" | "not_executable" | "untrusted";
type GrokEnv = { GROK_BINARY?: string; PATH?: string; HOME?: string; USERPROFILE?: string };
export interface GrokResolutionInput {
  env: GrokEnv;
  config?: GrokBinaryPin | null;
  platform: NodeJS.Platform;
  resolveOnPath: (command: string, path: string) => string | null;
  inspect: (path: string) => Verdict;
}

// Pure selection policy. Only the caller supplies PATH, home and filesystem observations.
export function resolveGrokBinary(input: GrokResolutionInput): GrokBinaryChoice | { source: "missing"; binary: null; warning: string; blocked: boolean } {
  const { env, platform, inspect } = input;
  const explicit = env.GROK_BINARY?.trim();
  if (explicit) return {source:"env", binary:explicit};
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const home = (windows && env.USERPROFILE) || env.HOME;
  const issues: string[] = [];
  const found = (binary: string, source: GrokBinarySource): GrokBinaryChoice =>
    ({ binary, source, ...(issues.length ? {warning:issues.join("; ")} : {}) });
  const pin = typeof input.config?.grokBinary === "string" && input.config.grokBinary.trim();
  if (pin) {
    const verdict = path.isAbsolute(pin) ? inspect(pin) : "not an absolute path";
    if (verdict === "trusted") return found(pin,"config");
    issues.push("config grokBinary " + (verdict === "missing" ? "no longer exists" : verdict));
  }
  const onPath = input.resolveOnPath("grok", env.PATH ?? "");
  const candidates = home && path.isAbsolute(home)
    ? [".local",".grok"].map(dir => path.join(home,dir,"bin",windows ? "grok.exe" : "grok")) : [];
  // Putting a standard user bin on PATH must not bypass its trust check.
  const same = (a: string, b: string) => windows ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (onPath && (!candidates.some(c => same(c,path.normalize(onPath))) || inspect(onPath) === "trusted"))
    return found(onPath,"path");
  for (const [i,candidate] of candidates.entries()) {
    const source = i === 0 ? "local-bin" : "grok-bin";
    const verdict = inspect(candidate);
    if (verdict === "trusted") return found(candidate,source);
    if (verdict !== "missing") issues.push(source + " " + verdict);
  }
  issues.push("grok missing from PATH and trusted user bins");
  return {binary:null,source:"missing",blocked:!!onPath,warning:issues.join("; ")};
}

// Node's Windows mode bits do not describe NTFS permissions. Verify the owner
// and write ACEs without interpolating the candidate into a command string.
function windowsTrusted(file: string): boolean {
  const root = process.env.SystemRoot;
  if (!root || !/^[A-Za-z]:\\/.test(file) || !/\.exe$/i.test(file)) return false;
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.SecurityIdentifier]
    $trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')
    $item = Get-Item -LiteralPath $env:GROK_CHECK_FILE -Force
    while ($item -and $item.FullName -ne $item.PSDrive.Root) {
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
      $acl = Get-Acl -LiteralPath $item.FullName
      if ($acl.GetOwner($sid).Value -notin $trusted) { exit 1 }
      foreach ($ace in $acl.GetAccessRules($true,$true,$sid)) {
        if ($ace.AccessControlType -eq 'Allow' -and $ace.IdentityReference.Value -notin $trusted -and
            ($ace.FileSystemRights -band [Security.AccessControl.FileSystemRights]'Write, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership')) { exit 1 }
      }
      $item = if ($item.PSIsContainer) { $item.Parent } else { $item.Directory }
    }
    exit 0`;
  const check = spawnSync(win32.join(root,"System32","WindowsPowerShell","v1.0","powershell.exe"),
    ["-NoProfile","-NonInteractive","-Command",script], {timeout:3000,windowsHide:true,stdio:"ignore",
      env:{SystemRoot:root,GROK_CHECK_FILE:file}});
  return check.status === 0;
}

export function inspectGrokBinary(file: string): Verdict {
  try {
    if (!isAbsolute(file)) return "untrusted";
    if (process.platform === "win32")
      return lstatSync(file).isFile() && windowsTrusted(file) ? "trusted" : "untrusted";
    const canonical = realpathSync.native(file);
    const uid = process.getuid!();
    const safe = (s: Stats) => (s.uid === uid || s.uid === 0) && !(s.mode & 0o022);
    // Check every link's containing directory as well as the final target.
    // Reject directory symlinks rather than trusting a realpath through writable ancestors.
    for (let hop = 0; hop < 12; hop++) {
      for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
        const parent = lstatSync(dir);
        if (!parent.isDirectory() || !safe(parent)) return "untrusted";
        if (dir === "/") break;
      }
      const st = lstatSync(file);
      if (st.isSymbolicLink()) {
        if (st.uid !== uid && st.uid !== 0) return "untrusted";
        file = posix.resolve(posix.dirname(file),readlinkSync(file));
        continue;
      }
      if (file !== canonical || !st.isFile() || !safe(st)) return "untrusted";
      if (!(st.mode & 0o111)) return "not_executable";
      accessSync(file,constants.X_OK);
      return "trusted";
    }
    return "untrusted";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "untrusted";
  }
}

export function chooseGrokBinary(input: {
  env: GrokEnv;
  config: GrokBinaryPin | null | undefined;
  existsSync: (p: string) => boolean;
  inspect?: GrokResolutionInput["inspect"];
}): GrokBinaryChoice {
  const result = resolveGrokBinary({
    ...input, platform:process.platform,
    inspect: file => input.existsSync(file) ? (input.inspect ?? inspectGrokBinary)(file) : "missing",
    resolveOnPath: (_, value) => {
      for (const dir of value.split(delimiter)) {
        if (!dir) continue;
        const file = join(dir,process.platform === "win32" ? "grok.exe" : "grok");
        try {
          if (!statSync(file).isFile()) continue;
          accessSync(file,constants.X_OK);
          return file;
        } catch { /* keep searching */ }
      }
      return null;
    },
  });
  if (result.binary !== null) return result;
  if (result.blocked) throw new Error(result.warning);
  return { binary:"grok", source:"path", ...(input.config?.grokBinary || input.env.HOME || input.env.USERPROFILE ? {warning:result.warning} : {}) };
}

/** 启动通过校验后要写回的字段。裸名解析成绝对路径由调用方完成(它有 PATH 解析器)。 */
export function grokBinaryPinToRecord(resolvedAbsolute: string, versionLine: string): GrokBinaryPin | null {
  if (!isAbsolute(resolvedAbsolute)) return null;
  return { grokBinary: resolvedAbsolute, grokBinaryVersion: versionLine.trim() };
}

// ── #1615 恢复提示 ────────────────────────────────────────────────────────────
// 钉版只在「上次启动成功过」时有东西可钉。第一次撞上自更新(或 config 里没钉)时,
// 报错原来只说「Install the pinned Grok Build CLI」,而验证过的那个旧二进制**通常还在
// 本机**(grok 自更新把旧版留在 ~/.grok/downloads/,手工装的常在 ~/.grok/bin/grok-<ver>)。
// 这里只**找**并**逐个跑 --version 核对验证清单**,把能用的写进报错,给出一条可以直接
// 复制的恢复命令。不自动换用:fail-closed 语义不变,由人决定用哪一个。

export interface GrokRecoveryCandidate {
  path: string;
  version: string;
}

export function findVerifiedGrokCandidates(input: {
  home: string;
  /** 目录下的条目名;目录不存在时返回 []。 */
  listDir: (dir: string) => string[];
  isRegularFile: (p: string) => boolean;
  /** 跑 `<path> --version`,失败返回 undefined。 */
  probeVersion: (p: string) => string | undefined;
  isVerified: (versionLine: string) => boolean;
  /** 已经失败的那个(不再推荐它自己)。 */
  exclude?: string;
  /** 最多探测几个文件,防止目录里东西太多时启动报错变慢。 */
  maxProbes?: number;
}): GrokRecoveryCandidate[] {
  const dirs = [`${input.home}/.grok/downloads`, `${input.home}/.grok/bin`];
  const max = input.maxProbes ?? 12;
  const seen = new Set<string>();
  const out: GrokRecoveryCandidate[] = [];
  let probes = 0;
  for (const dir of dirs) {
    let names: string[] = [];
    try { names = input.listDir(dir); } catch { names = []; }
    for (const name of [...names].sort().reverse()) {
      if (!/^grok/.test(name) || name.endsWith(".tmp") || name.endsWith(".part")) continue;
      const p = `${dir}/${name}`;
      if (seen.has(p) || p === input.exclude) continue;
      seen.add(p);
      if (!input.isRegularFile(p)) continue;
      if (probes >= max) return out;
      probes++;
      const v = input.probeVersion(p);
      if (v && input.isVerified(v.trim())) out.push({ path: p, version: v.trim() });
    }
  }
  return out;
}

export function grokRecoveryHint(candidates: GrokRecoveryCandidate[], alias: string | undefined): string {
  const who = alias && alias.trim() ? alias.trim() : "<alias>";
  if (candidates.length === 0) {
    return "No verified grok build was found under ~/.grok/downloads or ~/.grok/bin; install a verified build and point GROK_BINARY at it.";
  }
  const first = candidates[0]!;
  const others = candidates.slice(1).map((c) => `${c.path} (${c.version})`);
  return `A verified build is still on this machine: ${first.path} (${first.version}). `
    + `Recover with: GROK_BINARY=${first.path} anet node start ${who}`
    + (others.length ? ` — other verified builds: ${others.join(", ")}` : "")
    + ". The node pins it on the next successful start, so later restarts need no variable.";
}
