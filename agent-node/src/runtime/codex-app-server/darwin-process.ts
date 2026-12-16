// #6381. macOS has no /proc/<pid>/environ. Only inspect a PID pinned
// by the node registry or a listener on the exact port we just started.
// Do not request process environments or surface command lines in logs.
import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { ManagedChildRecord, VerifyManagedChildResult } from "../managed-child-registry";

type Read = (file: string, args: string[]) => string;
const read: Read = (file, args) => execFileSync(file, args, {
  encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1200,
  maxBuffer: 512 * 1024, env: { LC_ALL: "C", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
});

function processInfo(pid: number, run: Read) {
  const row = run("/bin/ps", ["-ww", "-p", String(pid), "-o", "ppid=,uid=,command="]).trim();
  const fields = /^(\d+)\s+(\d+)\s+(.+)$/.exec(row);
  if (!fields || Number(fields[2]) !== process.getuid?.()) return;
  const command = fields[3];
  const end = /\s--listen ws:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(command);
  if (!end || +end[1] < 1 || +end[1] > 65535) return;
  const binary = command.split(" app-server ")[0];
  if (binary === command) return;
  const native = /^(?:\/.*\/)?codex(?:-(?:aarch64|x86_64)-apple-darwin)?$/.test(binary);
  const wrapper = /^(?:\/.*\/)?(?:node|bun) (?:\/.*\/)?codex(?:\.js)?$/.test(binary);
  if (!native && !wrapper) return;
  return { parent: Number(fields[1]), port: Number(end[1]), wrapper };
}

/** npm's codex.js spawns a second process. It is the one holding the lock. */
export function darwinCodexListener(pid: number, port: number, run: Read = read): number | undefined {
  try {
    const lines = run("/usr/sbin/lsof", ["-nP", "-a", `-iTCP@127.0.0.1:${port}`, "-sTCP:LISTEN", "-Fp"]);
    const ids = [...lines.matchAll(/^p(\d+)$/gm)];
    if (ids.length !== 1) return;
    const listener = Number(ids[0][1]);
    if (!Number.isSafeInteger(listener) || listener <= 1 || listener === pid) return;
    const child = processInfo(listener, run);
    if (child && !child.wrapper && child.parent === pid && child.port === port) return listener;
  } catch { /* unavailable or already gone */ }
}

function hasPrivateFile(pid: number, nodeDir: string, run: Read) {
  const home = join(realpathSync(nodeDir), "codex-home");
  if (!lstatSync(home).isDirectory()) return false;
  const open = run("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-Fpcn"]).split("\n");
  const ownFile = open.some(line => line.startsWith("n" + home + "/")
    && /^(?:thread-writer-locks\/[a-zA-Z0-9_-]+\.lock|(?:state|logs)_\d+\.sqlite(?:-wal|-shm)?)$/.test(line.slice(home.length + 2)));
  return open.includes("p" + pid) && open.some(line => /^ccodex(?:-|$)/.test(line)) && ownFile;
}

// npm forwards TERM. Codex can close its DB and then stall, so attest the
// live native child before TERM. This evidence is per-cleanup only and
// must never survive a restart or transfer to another record.
const stopping = new WeakMap<ManagedChildRecord, { nodeDir: string; port: number; until: number }>();
function noteVerifiedListener(rec: ManagedChildRecord, nodeDir: string, port: number): void {
  stopping.set(rec, { nodeDir, port, until: performance.now() + 10_000 });
}

export function noteDarwinCodexShutdown(
  rec: ManagedChildRecord, nodeDir: string, parent: number, port: number, run: Read = read,
): void {
  try {
    if (darwinCodexListener(parent, port, run) === rec.pid && hasPrivateFile(rec.pid, nodeDir, run)) {
      noteVerifiedListener(rec, nodeDir, port);
    }
  } catch { /* exit will still require fresh proof */ }
}

/** Called only after the parent died and the recorded PID identity matched.
 * The listener must have the dedicated node's own writer lock or Codex DB
 * open. A global/shared home, a symlink or a process name is insufficient. */
export function verifyDarwinCodexOrphan(
  rec: ManagedChildRecord, nodeDir: string, nodeId: string | undefined, hostBootId: string | undefined,
  run: Read = read, records: readonly ManagedChildRecord[] = [],
): VerifyManagedChildResult {
  if (rec.kind !== "codex-app-server" || rec.detached || !rec.ownerStartTicks
    || !hostBootId || rec.hostBootId !== hostBootId || (nodeId && rec.nodeId !== nodeId)) {
    return { ok: false, reason: "darwin_unverified_owner" };
  }
  try {
    const info = processInfo(rec.pid, run);
    if (!info || info.parent !== 1) return { ok: false, reason: "darwin_not_orphan_codex" };
    const pid = info.wrapper ? darwinCodexListener(rec.pid, info.port, run) : rec.pid;
    if (!pid) return { ok: false, reason: "darwin_unverified_listener" };
    const proof = stopping.get(rec);
    if (proof) stopping.delete(rec);
    if (!info.wrapper && proof?.nodeDir === nodeDir && proof.port === info.port && proof.until > performance.now()) return { ok: true };
    if (hasPrivateFile(pid, nodeDir, run)) {
      // A crashed agent can leave both the orphaned npm wrapper and its
      // native child. TERM to the wrapper can close the child's files.
      // The child still needs its own PID/start, owner and PPID checks.
      if (info.wrapper) {
        const child = records.find(r => r.pid === pid && r.kind === rec.kind && !r.detached
          && r.ownerPid === rec.ownerPid && r.ownerBootId === rec.ownerBootId
          && r.ownerStartTicks === rec.ownerStartTicks && r.nodeId === rec.nodeId && r.hostBootId === hostBootId);
        if (child) noteVerifiedListener(child, nodeDir, info.port);
      }
      return { ok: true };
    }
  } catch { /* no process data, no signal */ }
  return { ok: false, reason: "darwin_unverified_codex_home" };
}
