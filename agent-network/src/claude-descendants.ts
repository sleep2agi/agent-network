// #490. A detached Claude tool can start a new session and outlive its
// parent. Never use alias, command text or a process group as kill authority.
import type { ProcessEnumerator } from "./copresence-identity.js";

export const CLAUDE_LAUNCH_ID = "ANET_CLAUDE_LAUNCH_ID";
type Table = Pick<ProcessEnumerator, "listAllPids" | "readOwnerUid" | "readStat" | "readEnviron">;
type Identity = { pid: number; birth: string };

export function claudeDescendants(table: Table, tag: string, wrapper: number, uid: number) {
  const floor = table.readStat(wrapper)?.starttime_jiffies;
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(tag)
    || !Number.isSafeInteger(uid) || uid < 0
    || floor === undefined || !Number.isSafeInteger(floor) || floor <= 0) {
    throw new Error("unverified Claude launch identity");
  }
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
        if (!Number.isSafeInteger(current) || current < 2 || current === wrapper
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
