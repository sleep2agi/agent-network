import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _resetManagedChildWriteFailuresForTest,
  ACTIVE_TURN_FILE,
  ANET_MANAGED_BOOT_ID_ENV,
  ANET_MANAGED_NODE_DIR_ENV,
  ANET_MANAGED_NODE_ID_ENV,
  clearActiveTurnMarker,
  countLiveOrphanManagedChildren,
  hasManagedChildWriteFailure,
  MANAGED_CHILDREN_FILE,
  markActiveTurnStarted,
  readActiveTurnMarkers,
  readHostBootId,
  readManagedChildIdentity,
  readManagedChildren,
  reclaimOrphanManagedChildren,
  registerManagedChild,
  scrubAnetManagedChildEnv,
  unregisterManagedChild,
} from "./managed-child-registry";
import { minimalEnv } from "./create-node-daemon";
import { buildTmuxInvocation, execTmux } from "../tmux";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code !== "ESRCH";
  }
}

function writeExecutableStub(dir: string, name: string): string {
  const binPath = join(dir, name);
  writeFileSync(
    binPath,
    `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`,
    { mode: 0o700 },
  );
  chmodSync(binPath, 0o700);
  return binPath;
}

/**
 * Spawn a helper parent process that starts a child stub (with realistic runtime
 * binary name, argv, and ANET_MANAGED_* env), registers it in `managed-children.json`
 * (or `active-turn.json`), and prints its PID so the test can `SIGKILL` the parent
 * and observe genuine OS reparenting to PID 1 / `systemd --user`.
 */
async function spawnSigkilledParentWithOrphan(opts: {
  nodeDir: string;
  nodeId: string;
  bootId: string;
  childBin: string;
  childArgs: string[];
  detached: boolean;
  registerKind?: "opencode-serve" | "codex-app-server" | "acp-turn-child";
  activeTurnRuntime?: string;
  extraToolChild?: boolean;
  secretEnv?: Record<string, string>;
}): Promise<{ parentPid: number; childPid: number; toolPid?: number }> {
  const registryMod = join(import.meta.dir, "managed-child-registry.ts");
  const script = `
    import { spawn } from "node:child_process";
    import { registerManagedChild, markActiveTurnStarted } from ${JSON.stringify(registryMod)};
    const env = {
      ...process.env,
      ${ANET_MANAGED_NODE_ID_ENV}: ${JSON.stringify(opts.nodeId)},
      ${ANET_MANAGED_BOOT_ID_ENV}: ${JSON.stringify(opts.bootId)},
      ${ANET_MANAGED_NODE_DIR_ENV}: ${JSON.stringify(opts.nodeDir)},
      ...${JSON.stringify(opts.secretEnv ?? {})},
    };
    const child = spawn(${JSON.stringify(opts.childBin)}, ${JSON.stringify(opts.childArgs)}, {
      detached: ${JSON.stringify(opts.detached)},
      env,
      stdio: "ignore",
    });
    child.unref();
    ${opts.registerKind ? `
      registerManagedChild(${JSON.stringify(opts.nodeDir)}, {
        kind: ${JSON.stringify(opts.registerKind)},
        pid: child.pid,
        detached: ${JSON.stringify(opts.detached)},
        ownerBootId: ${JSON.stringify(opts.bootId)},
        nodeId: ${JSON.stringify(opts.nodeId)},
      });
    ` : ""}
    ${opts.activeTurnRuntime ? `
      markActiveTurnStarted(${JSON.stringify(opts.nodeDir)}, {
        runtime: ${JSON.stringify(opts.activeTurnRuntime)},
        ownerBootId: ${JSON.stringify(opts.bootId)},
        nodeId: ${JSON.stringify(opts.nodeId)},
      });
    ` : ""}
    let toolPid = undefined;
    ${opts.extraToolChild ? `
      const tool = spawn("sleep", ["30"], { detached: false, env, stdio: "ignore" });
      tool.unref();
      toolPid = tool.pid;
    ` : ""}
    console.log(JSON.stringify({ parentPid: process.pid, childPid: child.pid, toolPid }));
    setInterval(() => {}, 1000);
  `;
  const parent = spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  parent.stdout?.on("data", (d) => { stdout += String(d); });
  parent.stderr?.on("data", (d) => { stderr += String(d); });

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && !stdout.includes("\n") && parent.exitCode === null) {
    await new Promise((r) => setTimeout(r, 40));
  }
  const line = stdout.trim().split("\n")[0];
  if (!line) {
    try { parent.kill("SIGKILL"); } catch {}
    throw new Error(`helper parent failed to report PIDs (exit=${parent.exitCode}): ${stderr}`);
  }
  const parsed = JSON.parse(line) as { parentPid: number; childPid: number; toolPid?: number };

  // SIGKILL the parent and wait until the parent is completely gone & child is reparented.
  parent.kill("SIGKILL");
  const deadDeadline = Date.now() + 5_000;
  while (Date.now() < deadDeadline && isAlive(parsed.parentPid)) {
    await new Promise((r) => setTimeout(r, 30));
  }
  // Brief settle for OS reparenting to init / systemd --user.
  await new Promise((r) => setTimeout(r, 80));
  return parsed;
}

describe("managed-child-registry & SIGKILL orphan reclamation (P1 ③ / ④b / per-turn)", () => {
  const dirs: string[] = [];
  const rawPids: number[] = [];
  const children: ChildProcess[] = [];

  afterEach(() => {
    _resetManagedChildWriteFailuresForTest();
    for (const ch of children.splice(0)) {
      if (ch.pid) {
        try { process.kill(-ch.pid, "SIGKILL"); } catch {}
        try { process.kill(ch.pid, "SIGKILL"); } catch {}
      }
    }
    for (const pid of rawPids.splice(0)) {
      try { process.kill(-pid, "SIGKILL"); } catch {}
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    for (const d of dirs.splice(0)) {
      try { chmodSync(d, 0o700); } catch {}
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeNodeDir(prefix: string, nodeId: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ node_id: nodeId, network_id: "net_mc_test" }), { mode: 0o600 });
    dirs.push(dir);
    return dir;
  }

  test("real SIGKILL detached opencode-serve orphan (reparented to init/subreaper) is verified and reclaimed", async () => {
    if (process.platform !== "linux") return;
    const nodeId = "node_mc_oc_1";
    const dir = makeNodeDir("mc-detached-", nodeId);
    const binDir = mkdtempSync(join(tmpdir(), "mc-bin-"));
    dirs.push(binDir);
    const fakeOc = writeExecutableStub(binDir, "opencode.exe");

    const { childPid } = await spawnSigkilledParentWithOrphan({
      nodeDir: dir,
      nodeId,
      bootId: "boot_killed_oc_1",
      childBin: fakeOc,
      childArgs: ["serve", "--hostname", "127.0.0.1", "--port", "41111"],
      detached: true,
      registerKind: "opencode-serve",
      secretEnv: { ZZ_REVOKED_KEY: "secret-still-in-orphan" },
    });
    rawPids.push(childPid);

    expect(isAlive(childPid)).toBe(true);
    expect(readFileSync(`/proc/${childPid}/environ`, "latin1")).toContain("ZZ_REVOKED_KEY=secret-still-in-orphan");
    expect(countLiveOrphanManagedChildren(dir, "boot_new_oc_2")).toBe(1);

    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_new_oc_2",
      nodeId,
      graceMs: 1_000,
    });
    expect(res.reclaimed.map((r) => r.pid)).toEqual([childPid]);
    expect(res.stillAlive).toEqual([]);
    expect(isAlive(childPid)).toBe(false);
    expect(readManagedChildren(dir)).toEqual([]);
    expect(countLiveOrphanManagedChildren(dir, "boot_new_oc_2")).toBe(0);
  });

  test("real SIGKILL non-detached codex-app-server orphan is verified and reclaimed by exact PID", async () => {
    if (process.platform !== "linux") return;
    const nodeId = "node_mc_codex_1";
    const dir = makeNodeDir("mc-codex-", nodeId);
    const binDir = mkdtempSync(join(tmpdir(), "mc-bin-"));
    dirs.push(binDir);
    const fakeCodex = writeExecutableStub(binDir, "codex");

    const { childPid } = await spawnSigkilledParentWithOrphan({
      nodeDir: dir,
      nodeId,
      bootId: "boot_killed_codex_1",
      childBin: fakeCodex,
      childArgs: ["app-server", "--listen", "ws://127.0.0.1:24123"],
      detached: false,
      registerKind: "codex-app-server",
    });
    rawPids.push(childPid);

    expect(isAlive(childPid)).toBe(true);
    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_new_codex_2",
      nodeId,
      graceMs: 1_000,
    });
    expect(res.reclaimed.map((r) => r.pid)).toEqual([childPid]);
    expect(res.stillAlive).toEqual([]);
    expect(isAlive(childPid)).toBe(false);
  });

  test("Repro IA: second copy of node NEVER kills a running owner's server (same-process & cross-process live owner)", async () => {
    if (process.platform !== "linux") return;
    const nodeId = "node_mc_ia_1";
    const dir = makeNodeDir("mc-ia-", nodeId);
    const binDir = mkdtempSync(join(tmpdir(), "mc-bin-"));
    dirs.push(binDir);
    const fakeOc = writeExecutableStub(binDir, "opencode");

    const liveServe = spawn(fakeOc, ["serve"], {
      detached: true,
      env: {
        ...process.env,
        [ANET_MANAGED_NODE_ID_ENV]: nodeId,
        [ANET_MANAGED_BOOT_ID_ENV]: "boot_live_owner",
      },
      stdio: "ignore",
    });
    children.push(liveServe);
    const pid = liveServe.pid!;

    registerManagedChild(dir, {
      kind: "opencode-serve",
      pid,
      detached: true,
      ownerBootId: "boot_live_owner",
      nodeId,
    });

    const warnings: string[] = [];
    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_second_copy",
      nodeId,
      graceMs: 300,
      warn: (m) => warnings.push(m),
    });
    expect(res.reclaimed).toEqual([]);
    expect(res.stillAlive.map((r) => r.pid)).toEqual([pid]);
    expect(isAlive(pid)).toBe(true);
    expect(warnings.some((w) => w.includes("owner") && w.includes("still alive"))).toBe(true);
    expect(countLiveOrphanManagedChildren(dir, "boot_second_copy")).toBe(1);
  });

  test("Repro IC: reused PID with mismatched startTicks is never signaled and pruned cleanly", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const nodeId = "node_mc_ic_1";
    const dir = makeNodeDir("mc-pid-reuse-", nodeId);

    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: false,
      stdio: "ignore",
    });
    children.push(bystander);
    const pid = bystander.pid!;
    const realId = readManagedChildIdentity(pid);
    expect(realId).toBeDefined();
    registerManagedChild(dir, {
      kind: "codex-app-server",
      pid,
      detached: false,
      ownerBootId: "boot_old_reuse",
      ownerPid: 4194303,
      nodeId,
      identity: { pid, pgrp: realId!.pgrp, startTicks: "999999999999999" },
    });

    const signaled: number[] = [];
    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_cur",
      nodeId,
      signalTarget: (t) => { signaled.push(t); },
    });
    expect(signaled).toEqual([]);
    expect(res.reclaimed).toEqual([]);
    expect(res.stillAlive).toEqual([]);
    expect(readManagedChildren(dir)).toEqual([]);
  });

  test("Repro ID: forged/unrelated process (sleep 30) listed as codex-app-server is NEVER killed and surfaces fail-closed", async () => {
    if (process.platform !== "linux") return;
    const nodeId = "node_mc_id_1";
    const dir = makeNodeDir("mc-id-", nodeId);

    const sleeper = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    children.push(sleeper);
    const id = readManagedChildIdentity(sleeper.pid!)!;
    expect(id).toBeDefined();

    // Case 1: forged entry without hostBootId
    writeFileSync(
      join(dir, MANAGED_CHILDREN_FILE),
      JSON.stringify({
        schema: 1,
        children: [{
          kind: "codex-app-server",
          pid: id.pid,
          pgrp: id.pgrp,
          startTicks: id.startTicks,
          detached: false,
          ownerBootId: "old",
          ownerPid: 4194303,
          recordedAt: 1,
        }],
      }),
      { mode: 0o600 },
    );

    const warnings: string[] = [];
    const r1 = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "new",
      nodeId,
      graceMs: 300,
      warn: (m) => warnings.push(m),
    });
    expect(r1.reclaimed).toEqual([]);
    expect(r1.stillAlive.map((r) => r.pid)).toEqual([id.pid]);
    expect(isAlive(id.pid)).toBe(true);

    // Case 2: forged entry WITH valid current hostBootId (still fails ppid/exe/environ checks!)
    writeFileSync(
      join(dir, MANAGED_CHILDREN_FILE),
      JSON.stringify({
        schema: 1,
        children: [{
          kind: "codex-app-server",
          pid: id.pid,
          pgrp: id.pgrp,
          startTicks: id.startTicks,
          detached: false,
          ownerBootId: "old",
          ownerPid: 4194303,
          hostBootId: readHostBootId(),
          nodeId,
          recordedAt: 1,
        }],
      }),
      { mode: 0o600 },
    );

    const r2 = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "new",
      nodeId,
      graceMs: 300,
      warn: (m) => warnings.push(m),
    });
    expect(r2.reclaimed).toEqual([]);
    expect(r2.stillAlive.map((r) => r.pid)).toEqual([id.pid]);
    expect(isAlive(id.pid)).toBe(true);
    expect(countLiveOrphanManagedChildren(dir, "new")).toBe(1);
  });

  test("host kernel reboot (hostBootId mismatch) safely discards prior records without signaling", async () => {
    const nodeId = "node_mc_reboot_1";
    const dir = makeNodeDir("mc-reboot-", nodeId);

    registerManagedChild(dir, {
      kind: "opencode-serve",
      pid: 4242,
      detached: true,
      ownerBootId: "boot_before_reboot",
      ownerPid: 4194303,
      hostBootId: "kernel-boot-aaa",
      nodeId,
      identity: { pid: 4242, pgrp: 4242, startTicks: "12345" },
    });

    const signaled: number[] = [];
    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_after_reboot",
      currentHostBootId: "kernel-boot-bbb",
      nodeId,
      readIdentity: (p) => (p === 4242 ? { pid: 4242, pgrp: 4242, startTicks: "12345" } : undefined),
      signalTarget: (t) => { signaled.push(t); },
      verifyProcess: () => ({ ok: true }),
    });
    expect(signaled).toEqual([]);
    expect(res.reclaimed).toEqual([]);
    expect(res.stillAlive).toEqual([]);
    expect(readManagedChildren(dir)).toEqual([]);
    expect(countLiveOrphanManagedChildren(dir, "boot_after_reboot", undefined, "kernel-boot-bbb")).toBe(0);
  });

  test("container child with pgrp === 1 is registered and signaled by exact PID (never -1)", async () => {
    const nodeId = "node_mc_pgrp1";
    const dir = makeNodeDir("mc-pgrp1-", nodeId);

    const rec = registerManagedChild(dir, {
      kind: "codex-app-server",
      pid: 4242,
      detached: false,
      ownerBootId: "boot_docker_1",
      ownerPid: 4194303,
      nodeId,
      identity: { pid: 4242, pgrp: 1, startTicks: "123456" },
    });
    expect(rec).not.toBeNull();
    expect(rec!.pgrp).toBe(1);

    let alive = true;
    const signaled: Array<{ target: number; sig: string }> = [];
    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_docker_2",
      nodeId,
      graceMs: 50,
      readIdentity: (p) => (alive && p === 4242 ? { pid: 4242, pgrp: 1, startTicks: "123456" } : undefined),
      verifyProcess: () => ({ ok: true }),
      signalTarget: (target, sig) => {
        signaled.push({ target, sig });
        if (target === 4242) alive = false;
      },
      sleep: async () => {},
    });
    expect(signaled).toEqual([{ target: 4242, sig: "SIGTERM" }]);
    expect(res.reclaimed.map((r) => r.pid)).toEqual([4242]);
    expect(res.stillAlive).toEqual([]);
  });

  test("registry write failure is NOT silently swallowed and flips fail-closed orphan tracking", () => {
    if (process.platform !== "linux" || process.getuid?.() === 0) return;
    const nodeId = "node_mc_ro_1";
    const dir = makeNodeDir("mc-ro-", nodeId);
    chmodSync(dir, 0o500); // read-only directory -> atomicWriteJson fails with EACCES

    const warnings: string[] = [];
    const rec = registerManagedChild(dir, {
      kind: "opencode-serve",
      pid: process.pid,
      detached: true,
      ownerBootId: "boot_ro_1",
      nodeId,
      warn: (m) => warnings.push(m),
    });
    expect(rec).toBeNull();
    expect(warnings.some((w) => w.includes("failed to persist"))).toBe(true);
    expect(hasManagedChildWriteFailure(dir)).toBe(true);
    expect(countLiveOrphanManagedChildren(dir, "boot_ro_1")).toBeGreaterThanOrEqual(1);
  });

  test("P1 ③: antigravity-acp mid-turn SIGKILL orphan (`agy acp`) is reclaimed cleanly on next boot", async () => {
    if (process.platform !== "linux") return;
    const nodeId = "node_mc_agy_1";
    const dir = makeNodeDir("mc-agy-", nodeId);
    const binDir = mkdtempSync(join(tmpdir(), "mc-bin-"));
    dirs.push(binDir);
    const fakeAgy = writeExecutableStub(binDir, "agy");

    const { childPid } = await spawnSigkilledParentWithOrphan({
      nodeDir: dir,
      nodeId,
      bootId: "boot_killed_agy_1",
      childBin: fakeAgy,
      childArgs: ["acp"],
      detached: false,
      registerKind: "acp-turn-child",
      activeTurnRuntime: "antigravity",
      secretEnv: { ZZ_AGY_SECRET: "revoked-agy-secret-val" },
    });
    rawPids.push(childPid);

    expect(isAlive(childPid)).toBe(true);
    expect(readFileSync(`/proc/${childPid}/environ`, "latin1")).toContain("ZZ_AGY_SECRET=revoked-agy-secret-val");
    expect(existsSync(join(dir, ACTIVE_TURN_FILE))).toBe(true);
    expect(countLiveOrphanManagedChildren(dir, "boot_new_agy_2")).toBeGreaterThanOrEqual(1);

    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_new_agy_2",
      nodeId,
      graceMs: 1_000,
    });
    expect(res.reclaimed.map((r) => r.pid)).toContain(childPid);
    expect(res.stillAlive).toEqual([]);
    expect(res.unresolvedActiveTurns).toBe(0);
    expect(isAlive(childPid)).toBe(false);
    expect(readActiveTurnMarkers(dir)).toEqual([]);
    expect(countLiveOrphanManagedChildren(dir, "boot_new_agy_2")).toBe(0);
  });

  test("P1 ③: claude-agent-sdk mid-turn SIGKILL reclaims verified claude binary and blocks convergence for unverified tool grandchild", async () => {
    if (process.platform !== "linux") return;
    const nodeId = "node_mc_claude_1";
    const dir = makeNodeDir("mc-claude-", nodeId);
    const binDir = mkdtempSync(join(tmpdir(), "mc-bin-"));
    dirs.push(binDir);
    const fakeClaude = writeExecutableStub(binDir, "claude");

    // Simulate claude-agent-sdk: NO direct managed-children.json entry (SDK spawns claude internally),
    // ONLY active-turn.json + inherited ANET_MANAGED_NODE_ID / ANET_MANAGED_BOOT_ID + an extra bash tool `sleep 30`.
    const { childPid, toolPid } = await spawnSigkilledParentWithOrphan({
      nodeDir: dir,
      nodeId,
      bootId: "boot_killed_claude_1",
      childBin: fakeClaude,
      childArgs: ["--output-format", "stream-json", "--input-format", "stream-json"],
      detached: false,
      activeTurnRuntime: "claude",
      extraToolChild: true,
      secretEnv: { ZZ_CLAUDE_SECRET: "revoked-claude-secret-val" },
    });
    rawPids.push(childPid);
    if (toolPid) rawPids.push(toolPid);

    expect(isAlive(childPid)).toBe(true);
    expect(toolPid).toBeGreaterThan(1);
    expect(isAlive(toolPid!)).toBe(true);

    const warnings: string[] = [];
    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_new_claude_2",
      nodeId,
      graceMs: 1_000,
      warn: (m) => warnings.push(m),
    });
    // 1. Verified `claude --output-format stream-json` IS reclaimed!
    expect(res.reclaimed.map((r) => r.pid)).toEqual([childPid]);
    expect(isAlive(childPid)).toBe(false);
    // 2. Unverified tool grandchild (`sleep 30`) is NOT falsely killed, AND blocks Hub convergence!
    expect(isAlive(toolPid!)).toBe(true);
    expect(res.unresolvedActiveTurns).toBe(1);
    expect(warnings.some((w) => w.includes("unverified descendant"))).toBe(true);
    expect(countLiveOrphanManagedChildren(dir, "boot_new_claude_2")).toBeGreaterThanOrEqual(1);

    // 3. Running a new turn under boot_new_claude_2 does NOT clobber boot_killed_claude_1's unresolved marker.
    markActiveTurnStarted(dir, { runtime: "claude", ownerBootId: "boot_new_claude_2", nodeId });
    clearActiveTurnMarker(dir, "boot_new_claude_2");
    expect(readActiveTurnMarkers(dir).some((t) => t.ownerBootId === "boot_killed_claude_1")).toBe(true);

    // 4. Once the tool grandchild naturally exits, live count drops to 0 and stale marker self-heals!
    process.kill(toolPid!, "SIGKILL");
    const exitDeadline = Date.now() + 3_000;
    while (Date.now() < exitDeadline && isAlive(toolPid!)) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(countLiveOrphanManagedChildren(dir, "boot_new_claude_2")).toBe(0);
    expect(readActiveTurnMarkers(dir)).toEqual([]);
  });

  test("surviving unkillable orphan stays in registry and surfaces in stillAlive / countLiveOrphanManagedChildren", async () => {
    if (process.platform !== "linux") return;
    const nodeId = "node_mc_unkillable";
    const dir = makeNodeDir("mc-unkillable-", nodeId);
    const binDir = mkdtempSync(join(tmpdir(), "mc-bin-"));
    dirs.push(binDir);
    const fakeOc = writeExecutableStub(binDir, "opencode");

    const { childPid } = await spawnSigkilledParentWithOrphan({
      nodeDir: dir,
      nodeId,
      bootId: "boot_old_unkillable",
      childBin: fakeOc,
      childArgs: ["serve"],
      detached: true,
      registerKind: "opencode-serve",
    });
    rawPids.push(childPid);

    const res = await reclaimOrphanManagedChildren(dir, {
      currentBootId: "boot_new_check",
      nodeId,
      graceMs: 80,
      signalTarget: () => { /* simulate EPERM / D-state unkillable orphan */ },
    });
    expect(res.reclaimed).toEqual([]);
    expect(res.stillAlive.map((r) => r.pid)).toEqual([childPid]);
    expect(countLiveOrphanManagedChildren(dir, "boot_new_check")).toBe(1);

    process.kill(-childPid, "SIGKILL");
    unregisterManagedChild(dir, childPid);
    expect(countLiveOrphanManagedChildren(dir, "boot_new_check")).toBe(0);
  });

  test("Item 2: inner nodes launched via tmux and setsid from outer node survive outer mid-turn SIGKILL + restart, and outer converges cleanly", async () => {
    if (process.platform !== "linux") return;
    const outerNodeId = "node_outer_nested_test";
    const outerBootId = "boot_outer_nested_1";
    const outerDir = makeNodeDir("mc-outer-nested-", outerNodeId);
    const binDir = mkdtempSync(join(tmpdir(), "mc-nested-bin-"));
    const tmuxTmpDir = mkdtempSync(join(tmpdir(), "mc-nested-tmux-"));
    chmodSync(tmuxTmpDir, 0o700);
    dirs.push(binDir, tmuxTmpDir);
    const fakeClaude = writeExecutableStub(binDir, "claude");

    // 1. Start outer node mid-turn (SIGKILLed parent with surviving owned `claude` child carrying outer ANET_MANAGED_*).
    const { childPid: outerClaudePid } = await spawnSigkilledParentWithOrphan({
      nodeDir: outerDir,
      nodeId: outerNodeId,
      bootId: outerBootId,
      childBin: fakeClaude,
      childArgs: ["--output-format", "stream-json", "--input-format", "stream-json"],
      detached: false,
      activeTurnRuntime: "claude",
    });
    rawPids.push(outerClaudePid);
    expect(isAlive(outerClaudePid)).toBe(true);

    // Simulated polluted outer environment containing outer's ANET_MANAGED_* markers.
    const outerPollutedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      [ANET_MANAGED_NODE_ID_ENV]: outerNodeId,
      [ANET_MANAGED_BOOT_ID_ENV]: outerBootId,
      [ANET_MANAGED_NODE_DIR_ENV]: outerDir,
    };

    // Daemon child `minimalEnv` MUST never forward ANET_MANAGED_* from parentEnv or extra.
    const daemonChildEnv = minimalEnv(
      {
        [ANET_MANAGED_NODE_ID_ENV]: outerNodeId,
        [ANET_MANAGED_BOOT_ID_ENV]: outerBootId,
        [ANET_MANAGED_NODE_DIR_ENV]: outerDir,
      },
      "linux",
      outerPollutedEnv,
    );
    expect(daemonChildEnv[ANET_MANAGED_NODE_ID_ENV]).toBeUndefined();
    expect(daemonChildEnv[ANET_MANAGED_BOOT_ID_ENV]).toBeUndefined();
    expect(daemonChildEnv[ANET_MANAGED_NODE_DIR_ENV]).toBeUndefined();

    // Helper script simulating an inner agent-node spawning its own owned `claude` runtime child
    // (scrubbing any inherited ANET_MANAGED_* at boot and passing only its own markers to its child).
    const writeInnerNodeScript = (scriptPath: string, pidOutPath: string, innerNodeId: string, innerBootId: string, innerDir: string) => {
      writeFileSync(
        scriptPath,
        `
        const { spawn } = require("node:child_process");
        const { writeFileSync } = require("node:fs");
        const child = spawn(${JSON.stringify(fakeClaude)}, ["--output-format", "stream-json", "--input-format", "stream-json"], {
          stdio: "ignore",
          env: {
            ...process.env,
            ${ANET_MANAGED_NODE_ID_ENV}: ${JSON.stringify(innerNodeId)},
            ${ANET_MANAGED_BOOT_ID_ENV}: ${JSON.stringify(innerBootId)},
            ${ANET_MANAGED_NODE_DIR_ENV}: ${JSON.stringify(innerDir)},
          },
        });
        writeFileSync(${JSON.stringify(pidOutPath)}, JSON.stringify({ nodePid: process.pid, claudePid: child.pid }));
        setInterval(() => {}, 1000);
        `,
        { mode: 0o700 },
      );
    };

    const innerTmuxDir = makeNodeDir("mc-inner-tmux-", "node_inner_tmux");
    const innerSetsidDir = makeNodeDir("mc-inner-setsid-", "node_inner_setsid");
    const innerTmuxScript = join(innerTmuxDir, "inner-tmux.cjs");
    const innerTmuxOut = join(innerTmuxDir, "pids.json");
    writeInnerNodeScript(innerTmuxScript, innerTmuxOut, "node_inner_tmux", "boot_inner_tmux_1", innerTmuxDir);

    const innerSetsidScript = join(innerSetsidDir, "inner-setsid.cjs");
    const innerSetsidOut = join(innerSetsidDir, "pids.json");
    writeInnerNodeScript(innerSetsidScript, innerSetsidOut, "node_inner_setsid", "boot_inner_setsid_1", innerSetsidDir);

    const tmuxSess = `mc_nested_${process.pid}_${Date.now()}`;
    const tmuxEnv: NodeJS.ProcessEnv = { ...outerPollutedEnv, TMUX_TMPDIR: tmuxTmpDir };
    const tmuxAvailable = (() => {
      try {
        execTmux(["-V"], { stdio: "pipe" });
        return true;
      } catch {
        return false;
      }
    })();
    const setsidAvailable = spawnSync("setsid", ["--version"], { stdio: "ignore" }).error == null;

    // 2a-pre: Even in minimal containers without the `tmux` binary, verify `buildTmuxInvocation`
    // strips all 3 `ANET_MANAGED_*` keys before spawning a tmux server/session.
    const tmuxInv = buildTmuxInvocation(
      ["new-session", "-d", "-s", tmuxSess, `${process.execPath} ${innerTmuxScript}`],
      tmuxEnv,
    );
    expect(tmuxInv.env?.[ANET_MANAGED_NODE_ID_ENV]).toBeUndefined();
    expect(tmuxInv.env?.[ANET_MANAGED_BOOT_ID_ENV]).toBeUndefined();
    expect(tmuxInv.env?.[ANET_MANAGED_NODE_DIR_ENV]).toBeUndefined();

    let innerTmuxPids: { nodePid: number; claudePid: number } | null = null;
    let innerSetsidPids: { nodePid: number; claudePid: number } | null = null;

    try {
      // 2a. When `tmux` is installed on the host, launch inner node 1 via real isolated `tmux`
      // through `execTmux` (strips outer ANET_MANAGED_* before starting tmux server).
      if (tmuxAvailable) {
        execTmux(
          ["new-session", "-d", "-s", tmuxSess, `${process.execPath} ${innerTmuxScript}`],
          { env: tmuxEnv, stdio: "pipe" },
        );
      }

      // 2b. Launch inner node 2 via real `setsid` (or direct detached setsid() syscall fallback)
      // through launcher env scrubbing.
      const scrubbedSetsidEnv: NodeJS.ProcessEnv = { ...outerPollutedEnv };
      scrubAnetManagedChildEnv(scrubbedSetsidEnv);
      const setsidLauncher = setsidAvailable
        ? spawn("setsid", [process.execPath, innerSetsidScript], {
            env: scrubbedSetsidEnv,
            detached: true,
            stdio: "ignore",
          })
        : spawn(process.execPath, [innerSetsidScript], {
            env: scrubbedSetsidEnv,
            detached: true,
            stdio: "ignore",
          });
      setsidLauncher.unref();

      const waitForFile = async (p: string) => {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          if (existsSync(p)) {
            const txt = readFileSync(p, "utf8").trim();
            if (txt) return JSON.parse(txt) as { nodePid: number; claudePid: number };
          }
          await new Promise((r) => setTimeout(r, 30));
        }
        throw new Error(`timed out waiting for ${p}`);
      };

      if (tmuxAvailable) {
        innerTmuxPids = await waitForFile(innerTmuxOut);
        rawPids.push(innerTmuxPids.nodePid, innerTmuxPids.claudePid);
        expect(isAlive(innerTmuxPids.nodePid)).toBe(true);
        expect(isAlive(innerTmuxPids.claudePid)).toBe(true);
      }
      innerSetsidPids = await waitForFile(innerSetsidOut);
      rawPids.push(innerSetsidPids.nodePid, innerSetsidPids.claudePid);
      expect(isAlive(innerSetsidPids.nodePid)).toBe(true);
      expect(isAlive(innerSetsidPids.claudePid)).toBe(true);

      // Verify neither inner node nor its runtime child carries outer's ANET_MANAGED_BOOT_ID in /proc/<pid>/environ.
      const innerCheckPids = [
        ...(innerTmuxPids ? [innerTmuxPids.nodePid, innerTmuxPids.claudePid] : []),
        innerSetsidPids.nodePid,
        innerSetsidPids.claudePid,
      ];
      for (const pid of innerCheckPids) {
        const envRaw = readFileSync(`/proc/${pid}/environ`, "utf8");
        expect(envRaw.includes(outerBootId)).toBe(false);
        expect(envRaw.includes(`${ANET_MANAGED_NODE_ID_ENV}=${outerNodeId}`)).toBe(false);
      }

      // 3. Restart outer node and run orphan reclamation!
      const warnings: string[] = [];
      const res = await reclaimOrphanManagedChildren(outerDir, {
        currentBootId: "boot_outer_nested_2",
        nodeId: outerNodeId,
        graceMs: 1_000,
        warn: (m) => warnings.push(m),
      });

      // Outer's own mid-turn `claude` child WAS reclaimed!
      expect(res.reclaimed.map((r) => r.pid)).toEqual([outerClaudePid]);
      expect(isAlive(outerClaudePid)).toBe(false);

      // Inner nodes (tmux when installed + setsid) and their `claude` children MUST remain alive!
      if (innerTmuxPids) {
        expect(isAlive(innerTmuxPids.nodePid)).toBe(true);
        expect(isAlive(innerTmuxPids.claudePid)).toBe(true);
      }
      expect(isAlive(innerSetsidPids.nodePid)).toBe(true);
      expect(isAlive(innerSetsidPids.claudePid)).toBe(true);

      // Outer node MUST converge cleanly (zero stillAlive, zero unresolved active turns)!
      expect(res.stillAlive).toEqual([]);
      expect(res.unresolvedActiveTurns).toBe(0);
      expect(countLiveOrphanManagedChildren(outerDir, "boot_outer_nested_2")).toBe(0);
      expect(readActiveTurnMarkers(outerDir)).toEqual([]);
    } finally {
      if (tmuxAvailable) {
        try {
          execTmux(["kill-session", "-t", `=${tmuxSess}`], { env: { PATH: process.env.PATH, TMUX_TMPDIR: tmuxTmpDir }, stdio: "pipe" });
        } catch { /* session already exited */ }
      }
    }
  }, 15_000);
});
