// #3828. Read only kernel-owned metadata. Deliberately don't use ps argv,
// a process name, or a successful HTTP probe as executable provenance.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { ExeIdentity } from "./opencode-host-shared-generation.js";
import type { HostSharedObserveReason } from "./opencode-host-shared-observer.js";

function lsof(args: string[]): string {
  if (process.platform !== "darwin") throw new Error("unsupported platform");
  return execFileSync("/usr/sbin/lsof", ["-nP", "-a", ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    env: { LANG: "en_US.UTF-8" }, timeout: 1500, maxBuffer: 512 * 1024,
  });
}

// -F0 separates fields with NUL and ends each process/file record with LF.
// A filename (even with a newline) must not be able to inject another field.
function records(output: string): Map<string, string>[] {
  const rows = output.split("\0\n");
  if (rows.pop() !== "") return [];
  return rows.map(row => {
    const fields = new Map<string, string>();
    for (const field of row.split("\0")) {
      if (!field || fields.has(field[0])) return new Map<string, string>();
      fields.set(field[0], field.slice(1));
    }
    return fields;
  });
}

type Listener = { ok: true; inode: string; uid: number; pid: number }
  | { ok: false; reason: HostSharedObserveReason };

export function darwinListener(port: number, read = lsof): Listener {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: "url_not_supported" };
  try {
    // Query the entire port so an additional listener cannot go unnoticed.
    const rows = records(read(["-iTCP:" + port, "-sTCP:LISTEN", "-F0puftdn"]));
    if (!rows.length) return { ok: false, reason: "no_listener" };
    if (rows.length !== 2) return { ok: false, reason: "ambiguous_listener" };
    const [owner, socket] = rows;
    const pid = Number(owner.get("p")), uid = Number(owner.get("u"));
    const device = socket.get("d") ?? "";
    if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(uid) || uid < 0
      || !/^\d+$/.test(owner.get("u") ?? "") || !/^\d+$/.test(socket.get("f") ?? "")
      || socket.get("t") !== "IPv4" || socket.get("n") !== "127.0.0.1:" + port
      || !/^0x[0-9a-f]{1,16}$/i.test(device) || BigInt(device) === 0n) {
      return { ok: false, reason: "identity_mismatch" };
    }
    // Darwin supplies a socket device token, not a Linux inode. Only equality
    // is needed by the recheck/fingerprint. Don't propagate the raw token.
    const inode = createHash("sha256").update("darwin-socket:" + device).digest("hex");
    return { ok: true, pid, uid, inode };
  } catch {
    return { ok: false, reason: "socket_owner_not_found" };
  }
}

export function darwinExecutable(pid: number, read = lsof): ExeIdentity | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    // lsof on Darwin enumerates mapped regions in address order. Only the
    // first program text record is eligible. Never hunt through other mappings
    // for an acceptable library or stat an argv-supplied path.
    const [processRow, text] = records(read(["+c", "0", "-p", String(pid), "-d", "txt", "-F0pcftDins"]));
    const path = text?.get("n"), dev = text?.get("D"), ino = text?.get("i"), size = text?.get("s");
    if (processRow?.get("p") !== String(pid) || text?.get("f") !== "txt" || text.get("t") !== "REG"
      || !path?.startsWith("/") || processRow.get("c") !== basename(path)
      || !dev || !/^0x[0-9a-f]{1,16}$/i.test(dev) || !ino || !/^[1-9]\d*$/.test(ino)
      || !size || !/^[1-9]\d*$/.test(size)) return;
    return { path, dev: BigInt(dev).toString(), ino, size };
  } catch {
    // Do not attach stdout, filenames or process diagnostics to a refusal.
    return;
  }
}
