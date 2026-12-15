// One local, explicitly opted-in recovery pass per connected stream. No
// command, path, option or credential is accepted from the SSE event.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

type RecoveryContext = {
  alias: string; daemonId: string; networkId: string; hub: string;
  workDir: string; nodeDir: string;
  anetBin: () => string; minimalEnv: () => NodeJS.ProcessEnv;
  log: (line: string) => void; warn: (line: string) => void;
};

let inFlight = false;
let reconnect: RecoveryContext | undefined;

export async function recoverOnConnect(ctx: RecoveryContext): Promise<void> {
  if (process.platform === "win32" || !ctx.daemonId || !ctx.networkId
    || !/^[\p{L}\p{N}_][\p{L}\p{N}_-]{0,127}$/u.test(ctx.alias)
    || ctx.nodeDir !== join(ctx.workDir, ".anet", "nodes", ctx.alias)) return;

  const path = join(ctx.nodeDir, "recovery.json");
  let optedIn = false;
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077) || st.size > 131072) {
      ctx.warn("[daemon-recover] expected a private local recovery.json, skipping");
      return;
    }
    const raw = readFileSync(path, "utf8"), list = JSON.parse(raw);
    if (list?.on_connect !== true) return;
    if (list.version !== 1 || list.daemon_node_id !== ctx.daemonId) {
      ctx.warn("[daemon-recover] local recovery list does not match this daemon");
      return;
    }
    optedIn = true;
    if (inFlight) {
      // A new SSE stream may arrive before the old Hub request times out.
      // Preserve the latest signal only. No timer or background retry loop.
      reconnect = ctx;
      return;
    }
    // The CLI verifies the running daemon identity and exact list again
    // immediately before each launch. No token or file contents in argv.
    const stamp = createHash("sha256")
      .update(JSON.stringify([ctx.daemonId, ctx.networkId, ctx.hub, raw])).digest("hex");
    const env = ctx.minimalEnv();
    env.ANET_RECOVERY_BINDING = stamp;
    // Keep the local tmux socket and OpenCode's private runtime base.
    // These are launcher settings, never values supplied in the Hub event.
    for (const k of ["ANET_TMUX_SOCKET", "TMUX_TMPDIR", "ANET_OPENCODE_SAFE_BASE"]) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    if (process.platform === "darwin" && process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
    const bin = ctx.anetBin();
    inFlight = true;
    let retry = false;
    try {
      retry = await new Promise<boolean>((done) => {
        execFile(bin, ["daemon", "recover", ctx.alias, "--apply"], {
          cwd: ctx.workDir, env, timeout: 90_000, maxBuffer: 128 * 1024, encoding: "utf8",
        }, (error, stdout) => {
          // Never forward raw child output or exceptions containing argv.
          const states = (stdout || "").split(/\r?\n/).flatMap(line => {
            const row = /^([\p{L}\p{N}_-]{1,128})  \[([a-z_]{1,32})\]/u.exec(line);
            return row ? [row[1] + "=" + row[2]] : [];
          });
          if (states.length) ctx.log("[daemon-recover] " + states.join(" "));
          if (error || !states.length) ctx.warn("[daemon-recover] verify in the daemon project with anet daemon recover " + ctx.alias);
          done(!states.length || states.some(s => s.endsWith("=unavailable")));
        });
      });
    } finally {
      inFlight = false;
      const next = reconnect;
      reconnect = undefined;
      if (retry && next) await recoverOnConnect(next);
    }
  } catch (e: any) {
    if (optedIn || e?.code !== "ENOENT") ctx.warn("[daemon-recover] check local recovery.json permissions and CLI pin");
  }
}
