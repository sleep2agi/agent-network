import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  countLiveOrphanManagedChildren,
  readManagedChildren,
  reclaimOrphanManagedChildren,
  registerManagedChild,
  unregisterManagedChild,
} from "./managed-child-registry";
import { readProcessGroupIdentity } from "./opencode-copresence/process-group";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code !== "ESRCH";
  }
}

describe("managed-child-registry & SIGKILL orphan reclamation (P1 ③ / ④b)", () => {
  const dirs: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const ch of children.splice(0)) {
      if (ch.pid) {
        try { process.kill(-ch.pid, "SIGKILL"); } catch {}
        try { process.kill(ch.pid, "SIGKILL"); } catch {}
      }
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("real detached orphan child (opencode-serve shape) is recognized and terminated on next boot", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const dir = mkdtempSync(join(tmpdir(), "mc-detached-"));
    dirs.push(dir);

    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    children.push(orphan);
    expect(orphan.pid).toBeGreaterThan(1);
    const pid = orphan.pid!;

    const rec = registerManagedChild(dir, {
      kind: "opencode-serve",
      pid,
      detached: true,
      ownerBootId: "boot_killed_1",
    });
    expect(rec).not.toBeNull();
    expect(countLiveOrphanManagedChildren(dir, "boot_new_2")).toBe(1);
    expect(isAlive(pid)).toBe(true);

    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_new_2",
      graceMs: 1_000,
    });
    expect(res.reclaimed.map((r) => r.pid)).toEqual([pid]);
    expect(res.stillAlive).toEqual([]);
    expect(isAlive(pid)).toBe(false);
    expect(readManagedChildren(dir)).toEqual([]);
    expect(countLiveOrphanManagedChildren(dir, "boot_new_2")).toBe(0);
  });

  test("real non-detached orphan child (codex-app-server shape) is terminated by exact PID without harming caller pgrp", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const dir = mkdtempSync(join(tmpdir(), "mc-codex-"));
    dirs.push(dir);

    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: false,
      stdio: "ignore",
    });
    children.push(orphan);
    const pid = orphan.pid!;

    const rec = registerManagedChild(dir, {
      kind: "codex-app-server",
      pid,
      detached: false,
      ownerBootId: "boot_killed_codex_1",
    });
    expect(rec).not.toBeNull();

    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_new_codex_2",
      graceMs: 1_000,
    });
    expect(res.reclaimed.map((r) => r.pid)).toEqual([pid]);
    expect(res.stillAlive).toEqual([]);
    expect(isAlive(pid)).toBe(false);
  });

  test("reused PID with mismatched startTicks is never signaled", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const dir = mkdtempSync(join(tmpdir(), "mc-pid-reuse-"));
    dirs.push(dir);

    const selfId = readProcessGroupIdentity(process.pid);
    expect(selfId).toBeDefined();
    registerManagedChild(dir, {
      kind: "codex-app-server",
      pid: process.pid,
      detached: false,
      ownerBootId: "boot_old_reuse",
      identity: { pid: process.pid, pgrp: selfId!.pgrp, startTicks: "999999999999999" },
    });

    const signaled: number[] = [];
    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_cur",
      signalTarget: (t) => { signaled.push(t); },
    });
    expect(signaled).toEqual([]);
    expect(res.reclaimed).toEqual([]);
    expect(res.stillAlive).toEqual([]);
    expect(readManagedChildren(dir)).toEqual([]);
  });

  test("surviving unkillable orphan stays in registry and surfaces in stillAlive / countLiveOrphanManagedChildren", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const dir = mkdtempSync(join(tmpdir(), "mc-unkillable-"));
    dirs.push(dir);

    const stub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    children.push(stub);
    const pid = stub.pid!;

    registerManagedChild(dir, {
      kind: "opencode-serve",
      pid,
      detached: true,
      ownerBootId: "boot_old_unkillable",
    });

    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_new_check",
      graceMs: 80,
      signalTarget: () => { /* simulate EPERM / D-state unkillable orphan */ },
    });
    expect(res.reclaimed).toEqual([]);
    expect(res.stillAlive.map((r) => r.pid)).toEqual([pid]);
    expect(countLiveOrphanManagedChildren(dir, "boot_new_check")).toBe(1);

    // Once actually killed and unregistered, live count drops to 0.
    process.kill(-pid, "SIGKILL");
    unregisterManagedChild(dir, pid);
    expect(countLiveOrphanManagedChildren(dir, "boot_new_check")).toBe(0);
  });
});
