// #3828. A Darwin process stamp is its UTC start second. It has coarser
// resolution than procfs ticks, so launcher admission also checks the owner,
// bridge config, parent relationship and TUI generation. Never log ps output.
import { execFileSync } from "node:child_process";
import type { HealthProbe, LiveProcess } from "./launcher-health";

type Snapshot = LiveProcess & { uid: number; command: string };
type Inspect = (pid: number) => Snapshot | undefined;

export function parseDarwinLaunchRow(text: string, pid: number): Snapshot | undefined {
  const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+([^\r\n]+)$/.exec(text.trim());
  if (!row || !Number.isSafeInteger(pid) || pid <= 1 || Number(row[1]) !== pid) return;
  const parent = Number(row[2]), uid = Number(row[3]), state = row[4][0];
  if (!Number.isSafeInteger(parent) || !Number.isSafeInteger(uid) || !/^[IRTSU]$/.test(state)) return;
  const start = Date.parse(row[5] + " GMT") / 1000;
  if (!Number.isSafeInteger(start) || start <= 0) return;
  return { pid, parent, uid, state, ticks: String(start), command: row[6] };
}

export function darwinLaunchSnapshot(pid: number): Snapshot | undefined {
  if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    return parseDarwinLaunchRow(execFileSync("/bin/ps", [
      "-ww", "-p", String(pid), "-o", "pid=,ppid=,uid=,state=,lstart=,command=",
    ], {
      encoding: "utf8", env: { LANG: "en_US.UTF-8", LC_TIME: "C", TZ: "UTC0" },
      stdio: ["ignore", "pipe", "ignore"], timeout: 1200, maxBuffer: 256 * 1024,
    }), pid);
  } catch { return; }
}

// Use a fresh snapshot for each health check. Test a known config path as a
// whole (it can contain spaces), never reconstruct arbitrary shell quoting.
export function darwinHealthProbe(configPath: string, inspect: Inspect = darwinLaunchSnapshot,
  owner = process.getuid?.()): HealthProbe {
  const commands = new Map<number, string>();
  return {
    process(pid) {
      const row = inspect(pid);
      if (!row || row.uid !== owner || row.pid !== pid) return;
      commands.set(pid, row.command);
      return { pid, parent: row.parent, state: row.state, ticks: row.ticks };
    },
    argv(pid) {
      const cmd = commands.get(pid) ?? "";
      const args = cmd.split(/\s+/);
      if (args.includes("-c") || args.some(a => a.startsWith("--session="))) return [];
      if (!args.includes("--config")) {
        // Shells and scripts can mention a session before exec. Only accept the
        // actual v2 attach tail, or the owned v1 attach form, never an arbitrary
        // occurrence of the flag (for example, in a working directory).
        const attach = / (?:--server|attach) http:\/\/127\.0\.0\.1:\d{1,5} --session (ses_[A-Za-z0-9]+)(?: --dir .+ --pure)?$/.exec(cmd);
        return attach && args.filter(a => a === "--session").length === 1 ? ["--session", attach[1]] : [];
      }
      if (!configPath || /[\r\n]/.test(configPath) || args.filter(a => a === "--config").length !== 1) return [];
      const marker = " --config " + configPath;
      const at = cmd.indexOf(marker);
      const rest = cmd.slice(at + marker.length);
      if (at < 1 || (rest && !rest.startsWith(" -"))) return [];
      return ["--config", configPath];
    },
  };
}
