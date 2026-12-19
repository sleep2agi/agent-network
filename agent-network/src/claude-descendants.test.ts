import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { CLAUDE_LAUNCH_ID, claudeDescendants } from "./claude-descendants.js";
import type { ProcStat } from "./copresence-identity.js";

const tag = randomUUID();
const marker = CLAUDE_LAUNCH_ID + "=" + tag;
function fixture() {
  const stats = new Map<number, ProcStat>();
  const env = new Map<number, string>();
  const owners = new Map<number, number>();
  function add(pid: number, ppid = 1, birth = 100 + pid, entry = marker) {
    stats.set(pid, { pgid: 99, ppid, starttime_jiffies: birth });
    owners.set(pid, 123);
    env.set(pid, "FIRST=1\0" + entry + "\0LAST=1\0");
  }
  add(1);
  add(2); // wrapper, not a signal target
  return {
    add, stats, env, owners,
    table: {
      listAllPids: () => Array.from(stats.keys()),
      readEnviron: (pid: number) => env.get(pid) ?? null,
      readStat: (pid: number) => stats.get(pid) ?? null,
      readOwnerUid: (pid: number) => owners.get(pid) ?? null,
    },
  };
}

test("Claude exit keeps only the exact detached launch and visits leaves first", () => {
  const { add, table, owners } = fixture();
  add(3);
  add(4, 3);
  add(5, 1, 90); // predates the wrapper
  add(6, 1, 106, marker + "extra");
  add(7, 1, 107, "OTHER=" + marker);
  add(8, 1, 108, CLAUDE_LAUNCH_ID + "=" + randomUUID());
  add(9);
  owners.set(9, 456);
  const { owned } = claudeDescendants(table, tag, 2, 123);
  expect(owned.map(x => x.pid)).toEqual([4, 3]);
});

test("a foreign supervisor, an inaccessible parent or a cycle blocks cleanup", () => {
  const { add, env, table } = fixture();
  add(3, 1, 103, "NOT_OURS=1");
  add(4, 3);
  add(5, 6);
  add(6, 5);
  add(7, 8);
  add(8);
  env.delete(8);
  add(9);
  const scope = claudeDescendants({ ...table, readEnviron(pid) {
    if (pid === 8) throw new Error("unreadable");
    return table.readEnviron(pid);
  } }, tag, 2, 123);
  expect(scope.owned.map(x => x.pid)).toEqual([9]);
});

test("a new PID generation or parent change during enumeration is never selected", () => {
  const { add, table } = fixture();
  add(3);
  add(4);
  const scope = claudeDescendants({ ...table, readEnviron(pid) {
    if (pid === 3) add(3, 1, 203);
    if (pid === 4) add(4, 3);
    return table.readEnviron(pid);
  } }, tag, 2, 123);
  expect(scope.owned).toEqual([]);
});

test("escalation revalidates the UID, birth, environment and current ancestry", () => {
  const { add, table, env, owners } = fixture();
  add(3); add(4); add(5); add(6, 5); add(7);
  const { owned, stillOwned } = claudeDescendants(table, tag, 2, 123);
  expect(owned.every(stillOwned)).toBe(true);
  owners.set(3, 789);
  add(4, 1, 204);
  env.delete(5);
  expect(owned.filter(stillOwned).map(x => x.pid)).toEqual([7]);
});

test("no cleanup without a fresh launch identifier and a known wrapper birth", () => {
  const { table } = fixture();
  for (const bad of ["", "node-alias", tag + "\0"]) {
    expect(() => claudeDescendants(table, bad, 2, 123)).toThrow();
  }
  expect(() => claudeDescendants(table, tag, 999, 123)).toThrow();
});
