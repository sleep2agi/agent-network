// #490 / ANet #6459. A detached Claude tool can start a new session (including
// via a transient subshell so it is already reparented to PID 1) and outlive
// its parent. Never use alias, command text or a process group as kill authority.
import { readFileSync } from "node:fs";
import type { ProcessEnumerator } from "./copresence-identity.js";

export const CLAUDE_LAUNCH_ID = "ANET_CLAUDE_LAUNCH_ID";
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Table = Pick<ProcessEnumerator, "listAllPids" | "readOwnerUid" | "readStat" | "readEnviron">;
type Identity = { pid: number; birth: string };

export type PersistedClaudeLaunch = {
  launchId: string;
  uid: number;
  wrapperBirthTicks: number;
  bootId: string;
};

export type ResolvedPersistedClaudeLaunch =
  | { kind: "ok"; launch: PersistedClaudeLaunch }
  | { kind: "stale_boot" }
  | { kind: "invalid"; reason: string };

export function readLinuxBootId(
  readFile: (path: string, enc: BufferEncoding) => string = (p, e) => readFileSync(p, e),
): string | null {
  try {
    const value = readFile("/proc/sys/kernel/random/boot_id", "utf-8").trim().toLowerCase();
    return UUID_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function resolvePersistedClaudeLaunch(
  record: unknown,
  expectedUid: number,
  currentBootId: string | null,
  expectedWrapperBirth?: string,
): ResolvedPersistedClaudeLaunch {
  if (!record || typeof record !== "object") {
    return { kind: "invalid", reason: "missing claudeLaunch record" };
  }
  const r = record as Record<string, unknown>;
  const launchId = typeof r.launchId === "string" ? r.launchId : "";
  const uid = typeof r.uid === "number" ? r.uid : -1;
  const wrapperBirthTicks = typeof r.wrapperBirthTicks === "number" ? r.wrapperBirthTicks : -1;
  const bootId = typeof r.bootId === "string" ? r.bootId.trim().toLowerCase() : "";
  if (!UUID_RE.test(launchId)) {
    return { kind: "invalid", reason: "invalid claudeLaunch.launchId" };
  }
  if (!Number.isSafeInteger(expectedUid) || expectedUid < 0 || !Number.isSafeInteger(uid) || uid !== expectedUid) {
    return { kind: "invalid", reason: `claudeLaunch uid mismatch (record=${String(r.uid)}, current=${expectedUid})` };
  }
  if (!Number.isSafeInteger(wrapperBirthTicks) || wrapperBirthTicks <= 0) {
    return { kind: "invalid", reason: "invalid claudeLaunch.wrapperBirthTicks" };
  }
  if (expectedWrapperBirth !== undefined && String(wrapperBirthTicks) !== expectedWrapperBirth) {
    return { kind: "invalid", reason: "claudeLaunch wrapperBirth mismatch" };
  }
  if (!currentBootId || !UUID_RE.test(currentBootId) || !UUID_RE.test(bootId)) {
    return { kind: "invalid", reason: "kernel boot_id unavailable or malformed" };
  }
  if (bootId !== currentBootId) {
    return { kind: "stale_boot" };
  }
  return { kind: "ok", launch: { launchId, uid, wrapperBirthTicks, bootId } };
}

export function claudeDescendantsWithFloor(
  table: Table,
  tag: string,
  floor: number,
  uid: number,
  excludePids: readonly number[] = [],
) {
  if (!UUID_RE.test(tag)
    || !Number.isSafeInteger(uid) || uid < 0
    || !Number.isSafeInteger(floor) || floor <= 0) {
    throw new Error("unverified Claude launch identity");
  }
  const excluded = new Set(excludePids.filter((p) => Number.isSafeInteger(p) && p >= 2));
  const marker = CLAUDE_LAUNCH_ID + "=" + tag;
  // A live unmarked parent (e.g. another process manager) is a boundary.
  // After Claude exits, a detached subtree must lead to init through only
  // this launch's processes. Unknown provenance never authorizes a signal.
  const identify = (pid: number) => {
    try {
      let current = pid;
      let birth = "";
      const seen = new Set<number>();
      while (current !== 1) {
        if (!Number.isSafeInteger(current) || current < 2 || excluded.has(current)
          || seen.has(current) || seen.size >= 128) return;
        seen.add(current);
        const stat = table.readStat(current);
        if (!stat || !Number.isSafeInteger(stat.starttime_jiffies) || stat.starttime_jiffies < floor) return;
        if (table.readOwnerUid(current) !== uid) return;
        if (!table.readEnviron(current)?.split("\0").includes(marker)) return;
        const again = table.readStat(current);
        if (!again || stat.starttime_jiffies !== again.starttime_jiffies || stat.ppid !== again.ppid) return;
        if (current === pid) birth = String(stat.starttime_jiffies);
        current = stat.ppid;
      }
      if (birth) return { pid, birth, depth: seen.size };
    } catch {
      // Gone, inaccessible or malformed. Never log process data.
    }
  };
  const owned = table.listAllPids().flatMap(pid => identify(pid) ?? []);
  // Signal leaves first, before reparenting can invalidate the proof. Recheck
  // the marker even on escalation: exec can retain both PID and start time.
  owned.sort((a, b) => b.depth - a.depth);
  return { owned, stillOwned: (p: Identity) => identify(p.pid)?.birth === p.birth };
}

export function claudeDescendants(table: Table, tag: string, wrapper: number, uid: number) {
  const floor = table.readStat(wrapper)?.starttime_jiffies;
  if (floor === undefined) throw new Error("unverified Claude launch identity");
  return claudeDescendantsWithFloor(table, tag, floor, uid, [wrapper]);
}
