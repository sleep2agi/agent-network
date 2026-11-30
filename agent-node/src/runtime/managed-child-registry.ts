// Managed owned resident child registry & SIGKILL orphan reclamation (P1 ③ / ④b).
//
// Why this exists:
// - When `agent-node` is killed abruptly (`SIGKILL`), normal `shutdown()` never runs.
// - Owned resident children (`opencode serve` spawned with `detached: true` on Linux,
//   and owned `codex app-server`) survive as orphans reparented to PID 1 while still
//   holding revoked secrets in `/proc/<pid>/environ`.
// - If a replacement `agent-node` starts with a fresh `boot_id` without finding and
//   terminating the previous generation's orphan child, Hub would falsely flip
//   `revoked_pending_restart` -> `revoked_cleaned` while the secret still lives in RAM.
//
// Safety invariants:
// 1. ONLY owned resident children are ever registered (never shared/borrowed/external servers).
// 2. Identity is pinned by `(pid, pgrp, startTicks)` (via `readProcessGroupIdentity`):
//    a reused PID with different `startTicks` is NEVER signaled.
// 3. Detached process-group leaders (`detached && pgrp === pid`) are signaled by `-pgrp`;
//    non-detached children (e.g. owned `codex app-server`) are signaled by exact `pid` only,
//    never `-pgrp` (which could hit the launcher or sibling processes).
// 4. If any proven orphan remains alive after SIGTERM + SIGKILL escalation, it stays in
//    the registry and is returned in `stillAlive` so the node reports `has_live_orphan_child`
//    and refuses to claim `revoked_cleaned`.

import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson } from "./config-apply.js";
import { LAUNCH_HEALTH_FILE, readLiveProcess } from "./opencode-copresence/launcher-health.js";
import {
  sameLinuxProcessGroupIdentity,
  type LinuxProcessGroupIdentity,
} from "./opencode-copresence/process-group.js";
import { getProcessBootId } from "./vault-grants.js";

/**
 * Read `(pid, pgrp, startTicks)` for an owned managed child.
 * Unlike `readProcessGroupIdentity` (which rejects `pgrp <= 1` because its caller
 * always group-kills `-pgrp`), non-detached children inside containers routinely
 * inherit `pgrp === 1` while having `pid > 1`. We accept `pgrp >= 1` here and
 * strictly guard `-pgrp` signaling with `rec.detached && rec.pgrp === rec.pid && rec.pgrp > 1`.
 */
export function readManagedChildIdentity(pid: number): LinuxProcessGroupIdentity | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close < 0) return undefined;
      const fields = stat.slice(close + 2).trim().split(/\s+/);
      const pgrp = Number(fields[2]);
      const startTicks = fields[19];
      if (!Number.isSafeInteger(pgrp) || pgrp < 1 || !/^\d+$/.test(startTicks ?? "")) return undefined;
      return { pid, pgrp, startTicks };
    } catch {
      return undefined;
    }
  }
  if (process.platform === "darwin") {
    try {
      const raw = execFileSync("ps", ["-o", "pgid=,lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"],
      });
      const line = raw.split("\n").map((l) => l.trim()).filter(Boolean)[0];
      if (!line) return undefined;
      const m = /^(\d+)\s+(.+)$/.exec(line);
      if (!m) return undefined;
      const pgrp = Number(m[1]);
      const startTicks = m[2].trim();
      if (!Number.isSafeInteger(pgrp) || pgrp < 1 || startTicks.length === 0) return undefined;
      return { pid, pgrp, startTicks };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export const MANAGED_CHILDREN_FILE = "managed-children.json";

export type ManagedChildKind = "opencode-serve" | "codex-app-server";

export interface ManagedChildRecord {
  kind: ManagedChildKind;
  pid: number;
  pgrp: number;
  startTicks: string;
  detached: boolean;
  ownerBootId: string;
  ownerPid: number;
  recordedAt: number;
}

interface ManagedChildrenFile {
  schema: 1;
  children: ManagedChildRecord[];
}

function isValidRecord(r: unknown): r is ManagedChildRecord {
  if (!r || typeof r !== "object" || Array.isArray(r)) return false;
  const o = r as Record<string, unknown>;
  return (o.kind === "opencode-serve" || o.kind === "codex-app-server")
    && typeof o.pid === "number" && Number.isSafeInteger(o.pid) && o.pid > 1
    && typeof o.pgrp === "number" && Number.isSafeInteger(o.pgrp) && o.pgrp >= 1
    && typeof o.startTicks === "string" && o.startTicks.length > 0 && o.startTicks.length <= 64
    && typeof o.detached === "boolean"
    && typeof o.ownerBootId === "string" && o.ownerBootId.length > 0 && o.ownerBootId.length <= 128
    && typeof o.ownerPid === "number" && Number.isSafeInteger(o.ownerPid) && o.ownerPid > 0
    && typeof o.recordedAt === "number" && Number.isFinite(o.recordedAt);
}

function readPrivateJsonFile(path: string): unknown | undefined {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > 65536) return undefined;
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) return undefined;
  if ((st.mode & 0o022) !== 0) return undefined;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  } catch {
    return undefined;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino) {
      return undefined;
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function readManagedChildren(nodeDir: string): ManagedChildRecord[] {
  const parsed = readPrivateJsonFile(join(nodeDir, MANAGED_CHILDREN_FILE));
  if (!parsed || typeof parsed !== "object" || (parsed as any).schema !== 1 || !Array.isArray((parsed as any).children)) {
    return [];
  }
  return (parsed as any).children.filter(isValidRecord);
}

function writeManagedChildren(nodeDir: string, records: ManagedChildRecord[]): void {
  const path = join(nodeDir, MANAGED_CHILDREN_FILE);
  if (records.length === 0) {
    if (existsSync(path)) {
      try { rmSync(path, { force: true }); } catch { /* best-effort */ }
    }
    return;
  }
  const payload: ManagedChildrenFile = { schema: 1, children: records.slice(0, 32) };
  try {
    atomicWriteJson(path, payload);
  } catch {
    /* best-effort persistence */
  }
}

export function registerManagedChild(
  nodeDir: string,
  input: {
    kind: ManagedChildKind;
    pid: number;
    detached: boolean;
    ownerBootId?: string;
    identity?: LinuxProcessGroupIdentity;
  },
): ManagedChildRecord | null {
  if (!nodeDir || !Number.isSafeInteger(input.pid) || input.pid <= 1) return null;
  const identity = input.identity ?? readManagedChildIdentity(input.pid);
  if (!identity) return null;
  const record: ManagedChildRecord = {
    kind: input.kind,
    pid: identity.pid,
    pgrp: identity.pgrp,
    startTicks: identity.startTicks,
    detached: input.detached,
    ownerBootId: input.ownerBootId ?? getProcessBootId(),
    ownerPid: process.pid,
    recordedAt: Date.now(),
  };
  const existing = readManagedChildren(nodeDir).filter(
    (r) => !(r.pid === record.pid && r.startTicks === record.startTicks),
  );
  existing.push(record);
  writeManagedChildren(nodeDir, existing);
  return record;
}

export function unregisterManagedChild(
  nodeDir: string,
  pid: number,
  startTicks?: string,
): void {
  if (!nodeDir || !Number.isSafeInteger(pid) || pid <= 1) return;
  const existing = readManagedChildren(nodeDir);
  if (existing.length === 0) return;
  const remaining = existing.filter((r) => {
    if (r.pid !== pid) return true;
    if (startTicks !== undefined && r.startTicks !== startTicks) return true;
    return false;
  });
  if (remaining.length !== existing.length) {
    writeManagedChildren(nodeDir, remaining);
  }
}

function readLegacyOpencodeLaunchHealthOrphan(
  nodeDir: string,
  knownKeys: ReadonlySet<string>,
): ManagedChildRecord | null {
  if (process.platform !== "linux") return null;
  const raw = readPrivateJsonFile(join(nodeDir, LAUNCH_HEALTH_FILE)) as any;
  if (!raw || raw.version !== 1 || raw.serveOwnership === "shared") return null;
  const bridgePid = Number(raw.bridge?.pid);
  const bridgeTicks = String(raw.bridge?.ticks ?? "");
  const servePid = Number(raw.serve?.pid);
  const serveTicks = String(raw.serve?.ticks ?? "");
  if (!Number.isSafeInteger(bridgePid) || bridgePid <= 1 || !bridgeTicks) return null;
  if (!Number.isSafeInteger(servePid) || servePid <= 1 || !serveTicks) return null;
  if (bridgePid === process.pid) return null;
  // Only treat as orphan if the owning bridge is dead while its owned serve still lives.
  const liveBridge = readLiveProcess(bridgePid);
  if (liveBridge && liveBridge.ticks === bridgeTicks) return null;
  const serveId = readManagedChildIdentity(servePid);
  if (!serveId || serveId.startTicks !== serveTicks) return null;
  const key = `${serveId.pid}:${serveId.startTicks}`;
  if (knownKeys.has(key)) return null;
  return {
    kind: "opencode-serve",
    pid: serveId.pid,
    pgrp: serveId.pgrp,
    startTicks: serveId.startTicks,
    detached: serveId.pgrp === serveId.pid,
    ownerBootId: `legacy_bridge_${bridgePid}_${bridgeTicks}`,
    ownerPid: bridgePid,
    recordedAt: Number(raw.writtenAt) || Date.now(),
  };
}

export interface ReclaimOrphanManagedChildrenOptions {
  currentBootId?: string;
  graceMs?: number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  /** Test seams */
  readIdentity?: (pid: number) => LinuxProcessGroupIdentity | undefined;
  signalTarget?: (targetPidOrNegPgrp: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface ReclaimOrphanManagedChildrenResult {
  reclaimed: ManagedChildRecord[];
  stillAlive: ManagedChildRecord[];
}

function defaultSignal(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch (e: any) {
    if (e?.code === "ESRCH") return;
    throw e;
  }
}

async function waitUntilIdentityGone(
  expected: LinuxProcessGroupIdentity,
  budgetMs: number,
  readIdentity: (pid: number) => LinuxProcessGroupIdentity | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (!sameLinuxProcessGroupIdentity(expected, readIdentity(expected.pid))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(50, Math.max(10, deadline - Date.now())));
  }
}

/**
 * Inspect `managed-children.json` (plus legacy Linux `opencode-launch-health.json`)
 * on node startup and actively terminate any surviving orphan resident child from
 * a previous `boot_id` (e.g. after `SIGKILL` of the prior `agent-node`).
 */
export async function reclaimOrphanManagedChildren(
  nodeDir: string,
  opts: ReclaimOrphanManagedChildrenOptions = {},
): Promise<ReclaimOrphanManagedChildrenResult> {
  if (!nodeDir) return { reclaimed: [], stillAlive: [] };
  const currentBootId = opts.currentBootId ?? getProcessBootId();
  const graceMs = Math.max(50, opts.graceMs ?? 1_500);
  const readId = opts.readIdentity ?? readManagedChildIdentity;
  const sendSignal = opts.signalTarget ?? defaultSignal;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const records = readManagedChildren(nodeDir);
  const knownKeys = new Set(records.map((r) => `${r.pid}:${r.startTicks}`));
  const legacyOrphan = readLegacyOpencodeLaunchHealthOrphan(nodeDir, knownKeys);
  const candidates = legacyOrphan ? [...records, legacyOrphan] : records;

  const reclaimed: ManagedChildRecord[] = [];
  const stillAlive: ManagedChildRecord[] = [];
  const kept: ManagedChildRecord[] = [];

  for (const rec of candidates) {
    if (rec.ownerBootId === currentBootId) {
      kept.push(rec);
      continue;
    }
    const expected: LinuxProcessGroupIdentity = {
      pid: rec.pid,
      pgrp: rec.pgrp,
      startTicks: rec.startTicks,
    };
    if (!sameLinuxProcessGroupIdentity(expected, readId(rec.pid))) {
      // Already dead or PID was reused by a different process -> prune safely.
      continue;
    }

    const target = rec.detached && rec.pgrp === rec.pid && rec.pgrp > 1 ? -rec.pgrp : rec.pid;
    let signalFailed = false;
    try {
      sendSignal(target, "SIGTERM");
    } catch (e: any) {
      signalFailed = true;
      opts.warn?.(`[managed-children] failed to SIGTERM orphan ${rec.kind} pid=${rec.pid}: ${e?.code || e?.message || e}`);
    }

    let gone = await waitUntilIdentityGone(expected, graceMs, readId, sleep);
    if (!gone && !signalFailed) {
      try {
        if (sameLinuxProcessGroupIdentity(expected, readId(rec.pid))) {
          sendSignal(target, "SIGKILL");
        }
      } catch (e: any) {
        opts.warn?.(`[managed-children] failed to SIGKILL orphan ${rec.kind} pid=${rec.pid}: ${e?.code || e?.message || e}`);
      }
      gone = await waitUntilIdentityGone(expected, graceMs, readId, sleep);
    }

    if (gone) {
      reclaimed.push(rec);
      opts.log?.(`[managed-children] reclaimed orphan ${rec.kind} pid=${rec.pid} from previous boot`);
    } else {
      stillAlive.push(rec);
      kept.push(rec);
      opts.warn?.(`[managed-children] orphan ${rec.kind} pid=${rec.pid} still alive after termination attempt; blocking revoked_cleaned convergence`);
    }
  }

  // Re-read before persisting so any entry registered concurrently under `currentBootId`
  // during async SIGTERM/SIGKILL waits is never clobbered.
  const latest = readManagedChildren(nodeDir);
  const stillAliveKeys = new Set(stillAlive.map((r) => `${r.pid}:${r.startTicks}`));
  const mergedKept: ManagedChildRecord[] = [...stillAlive];
  for (const r of latest) {
    if (r.ownerBootId === currentBootId) {
      const k = `${r.pid}:${r.startTicks}`;
      if (!stillAliveKeys.has(k)) mergedKept.push(r);
    }
  }
  writeManagedChildren(nodeDir, mergedKept);
  return { reclaimed, stillAlive };
}

/** Live check (zero signaling) of whether any prior-boot orphan managed child is still alive. */
export function countLiveOrphanManagedChildren(
  nodeDir: string,
  currentBootId: string = getProcessBootId(),
  readIdentity: (pid: number) => LinuxProcessGroupIdentity | undefined = readManagedChildIdentity,
): number {
  if (!nodeDir) return 0;
  let live = 0;
  for (const rec of readManagedChildren(nodeDir)) {
    if (rec.ownerBootId === currentBootId) continue;
    const expected: LinuxProcessGroupIdentity = {
      pid: rec.pid,
      pgrp: rec.pgrp,
      startTicks: rec.startTicks,
    };
    if (sameLinuxProcessGroupIdentity(expected, readIdentity(rec.pid))) {
      live += 1;
    }
  }
  return live;
}
