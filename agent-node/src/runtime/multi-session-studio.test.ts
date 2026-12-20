import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PendingReplyQueue } from "../reply-reliability";
import {
  __resetActiveAcpTurnForTest,
  cancelActiveAcpTurn,
  clearActiveAcpTurn,
  getActiveAcpTurn,
  getActiveAcpTurns,
  setActiveAcpTurn,
} from "./acp-runner/active-turn";
import { acpFileCapabilities, acpPermissionDecision } from "./acp-runner/permission-policy";
import { ProtectedRedeliveries } from "./codex-app-server/queue-claim";
import {
  ActiveSlotLedger,
  buildReadOnlyChildEnv,
  cleanupOwnedStudioWorktree,
  createSideThreadEphemeralRunner,
  defaultVerifierPrompt,
  drainStudioDispatches,
  extractTaskScopeLocks,
  formatStudioNotStartedFailureText,
  hasScopeOrBranchConflict,
  MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
  MultiSessionStudio,
  parseVerifierJsonReply,
  READ_ONLY_ACP_PERMISSIONS,
  renderActiveSlotLedger,
  resolveMultiSessionConfig,
  StudioQueueClaimRegistry,
  toWireQueueReceipt,
  verifyWorktreeHandoffManifest,
  type StartGrantBinding,
  type StudioQueueReceipt,
  type VerifierEvidence,
} from "./multi-session-studio";
import {
  SideThreadService,
  type SideThreadRuntimeAdapter,
  type SideThreadTerminalEvent,
} from "./side-thread/domain";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  });
}

const VALID_VERIFIER_EVIDENCE: VerifierEvidence = {
  diffChecked: true,
  testsRun: ["bun test packages/beta"],
  acceptanceChecked: ["verified diff & acceptance checklist"],
};

const tempRoots: string[] = [];

function makeTempRoot(): string {
  const base = process.platform === "win32" ? tmpdir() : "/tmp";
  const dir = realpathSync(mkdtempSync(join(base, "anet-studio-6507-")));
  tempRoots.push(dir);
  return dir;
}

function initFixtureRepo(root: string): {
  repoDir: string;
  wtParentDir: string;
  handoffDir: string;
  roSnapDir: string;
  fakeHome: string;
} {
  const fakeHome = join(root, "home");
  const repoDir = join(fakeHome, "project-repo");
  const wtParentDir = join(fakeHome, "studio-worktrees");
  const handoffDir = join(fakeHome, "studio-handoffs");
  const roSnapDir = join(fakeHome, "studio-ro-snaps");
  mkdirSync(join(repoDir, "packages", "alpha"), { recursive: true });
  mkdirSync(join(repoDir, "packages", "beta"), { recursive: true });
  mkdirSync(wtParentDir, { recursive: true });
  mkdirSync(handoffDir, { recursive: true });
  mkdirSync(roSnapDir, { recursive: true });

  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Studio Test"]);
  git(repoDir, ["config", "user.email", "studio@test.local"]);
  writeFileSync(join(repoDir, "packages", "alpha", "index.ts"), "export const alpha = 1;\n", "utf8");
  writeFileSync(join(repoDir, "packages", "beta", "index.ts"), "export const beta = 1;\n", "utf8");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial fixture"]);

  return { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  __resetActiveAcpTurnForTest();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("#6507 flags.experimentalMultiSession contract", () => {
  test("defaults strictly to disabled with maxWriteWorkers=2, enableVerifierGate=false, maxLedgerBytes=2048", () => {
    for (const raw of [
      undefined,
      null,
      {},
      { experimentalMultiSession: false },
      { experimentalMultiSession: null },
      { experimentalMultiSession: { enabled: false, maxWriteWorkers: 4, enableVerifierGate: true } },
    ]) {
      expect(resolveMultiSessionConfig(raw)).toEqual({
        enabled: false,
        maxWriteWorkers: 2,
        enableVerifierGate: false,
        maxLedgerBytes: 2048,
      });
    }
  });

  test("parses both boolean and object shapes while hard-capping maxLedgerBytes at 2048", () => {
    expect(
      resolveMultiSessionConfig({
        experimentalMultiSession: true,
        maxWriteWorkers: 3,
        enableVerifierGate: true,
        maxLedgerBytes: 4096,
      }),
    ).toEqual({
      enabled: true,
      maxWriteWorkers: 3,
      enableVerifierGate: true,
      maxLedgerBytes: 2048,
    });

    expect(
      resolveMultiSessionConfig({
        experimentalMultiSession: {
          enabled: true,
          maxWriteWorkers: 2,
          enableVerifierGate: true,
          maxLedgerBytes: 1024,
        },
      }),
    ).toEqual({
      enabled: true,
      maxWriteWorkers: 2,
      enableVerifierGate: true,
      maxLedgerBytes: 1024,
    });
  });
});

describe("#6507 P0-1: Start-Grant & Atomic Slot Reservation Binding", () => {
  test("atomically reserves slot before awaiting Hub start grant so C cannot steal B's slot (exact A -> B -> C order, B checked once)", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const aStarted = createDeferred<void>();
    const releaseA = createDeferred<void>();
    const bGrantEntered = createDeferred<void>();
    const releaseBGrant = createDeferred<void>();

    const startOrder: string[] = [];
    const grantChecks = new Map<string, number>();
    const observedBindings: StartGrantBinding[] = [];

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-1-node",
      nodeId: "n_p01",
      networkId: () => "net_p01",
      processGeneration: "gen-p01-alpha",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
      shouldStartQueued: async (binding) => {
        grantChecks.set(binding.taskId, (grantChecks.get(binding.taskId) ?? 0) + 1);
        observedBindings.push(binding);
        if (binding.taskId === "B") {
          bGrantEntered.resolve();
          await releaseBGrant.promise;
        }
        return true;
      },
      runPrimaryWorker: async (input) => {
        startOrder.push(input.taskId);
        if (input.taskId === "A") {
          aStarted.resolve();
          await releaseA.promise;
        }
        return { replyText: `done:${input.taskId}`, sessionId: `s-${input.taskId}` };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const pA = studio.dispatch({ taskId: "A", inboxId: "ibx-a", from: "peer-1", text: "task A", scopes: ["packages/alpha"] });
    await aStarted.promise;

    const pB = studio.dispatch({
      taskId: "B",
      inboxId: "ibx-b",
      from: "peer-2",
      text: "task B",
      scopes: ["packages/alpha"],
      onQueueReceipt: () => {},
    });

    // Release A -> B dequeues and enters async start-grant check while holding reserved Slot 1!
    releaseA.resolve();
    await pA;
    await bGrantEntered.promise;

    // C arrives WHILE B is awaiting start grant -> C MUST queue behind B's reserved slot, NEVER steal Slot 1!
    const pC = studio.dispatch({
      taskId: "C",
      inboxId: "ibx-c",
      from: "peer-3",
      text: "task C",
      scopes: ["packages/alpha"],
      onQueueReceipt: () => {},
    });

    releaseBGrant.resolve();
    const [bOut, cOut] = await Promise.all([pB, pC]);

    expect(bOut.failed).toBe(false);
    expect(cOut.failed).toBe(false);
    expect(startOrder).toEqual(["A", "B", "C"]);
    expect(grantChecks.get("B")).toBe(1);
    expect(observedBindings[0]).toMatchObject({
      networkId: "net_p01",
      nodeId: "n_p01",
      taskId: "B",
      inboxId: "ibx-b",
      processGeneration: "gen-p01-alpha",
      requiresStartGrant: true,
    });
    expect(observedBindings[0].ticket).toMatch(/^[\da-f-]{36}$/i);

    await studio.close();
  });

  test("timeout during grant check + defer settles cleanly (no hang); callback exception fails closed (defer, never true)", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const aStarted = createDeferred<void>();
    const releaseA = createDeferred<void>();
    const grantEntered = createDeferred<void>();
    const releaseGrant = createDeferred<void>();
    const receipts: StudioQueueReceipt[] = [];
    let shouldThrowFirst = true;
    let bExecuted = false;

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-1-defer",
      nodeId: "n_p01d",
      networkId: () => "net_p01d",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
      shouldStartQueued: async () => {
        grantEntered.resolve();
        await releaseGrant.promise;
        if (shouldThrowFirst) {
          shouldThrowFirst = false;
          throw new Error("simulated hub RPC throw");
        }
        return "defer";
      },
      runPrimaryWorker: async (input) => {
        if (input.taskId === "A") {
          aStarted.resolve();
          await releaseA.promise;
        }
        if (input.taskId === "B") bExecuted = true;
        return { replyText: `ok:${input.taskId}` };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const pA = studio.dispatch({ taskId: "A", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await aStarted.promise;

    const pB = studio.dispatch({
      taskId: "B",
      inboxId: "ibx-b",
      from: "peer-2",
      text: "wait",
      scopes: ["packages/alpha"],
      queueBudgetMs: 40,
      onQueueReceipt: (r) => {
        receipts.push(r);
      },
    });

    releaseA.resolve();
    await pA;
    await grantEntered.promise;

    // Wait past B's 40ms hard deadline while B is mid-grant check, then let callback throw!
    await new Promise((r) => setTimeout(r, 60));
    releaseGrant.resolve();

    const bOut = await pB;
    expect(bExecuted).toBe(false); // thrown callback MUST NOT allow start!
    expect(bOut.failed).toBe(true);
    expect(bOut.preStartFailure).toBe(true);
    expect(receipts.some((r) => r.phase === "not_started" && r.reason === "timeout")).toBe(true);

    await studio.close();
  });

  test("close() during grant check when Hub already granted start NEVER re-enqueues and NEVER emits not_started", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const aStarted = createDeferred<void>();
    const releaseA = createDeferred<void>();
    const grantEntered = createDeferred<void>();
    const releaseGrant = createDeferred<void>();
    const receipts: StudioQueueReceipt[] = [];
    let bExecuted = false;

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-1-close",
      nodeId: "n_p01c",
      networkId: () => "net_p01c",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
      shouldStartQueued: async () => {
        grantEntered.resolve();
        await releaseGrant.promise;
        return true; // Hub ALREADY granted start (phase_no=4)!
      },
      runPrimaryWorker: async (input) => {
        if (input.taskId === "A") {
          aStarted.resolve();
          await releaseA.promise;
        }
        if (input.taskId === "B") bExecuted = true;
        return { replyText: `ok:${input.taskId}` };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const pA = studio.dispatch({ taskId: "A", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await aStarted.promise;

    const pB = studio.dispatch({
      taskId: "B",
      inboxId: "ibx-b",
      from: "peer-2",
      text: "wait",
      scopes: ["packages/alpha"],
      onQueueReceipt: (r) => {
        receipts.push(r);
      },
    });

    releaseA.resolve();
    await pA;
    await grantEntered.promise;

    // Close studio WHILE grant RPC is in flight, then Hub returns `start: true`!
    await studio.close();
    releaseGrant.resolve();

    const bOut = await pB;
    expect(bExecuted).toBe(false);
    expect(bOut.failed).toBe(true);
    expect(bOut.grantedBeforeCancel).toBe(true);
    expect(bOut.replyText).not.toContain("仍未开始");
    expect(receipts.some((r) => r.phase === "not_started")).toBe(false);
    expect(studio.getWaitingCount()).toBe(0);
  });

  test("StudioQueueClaimRegistry fails closed when binding is overwritten, released, or mismatched", async () => {
    const reg = new StudioQueueClaimRegistry();
    const okFetch = (async () => new Response(JSON.stringify({ ok: true, start: true }), { status: 200 })) as typeof fetch;
    const conn = { url: "http://hub.local", token: "ntok_test", fetchImpl: okFetch };

    const b1: StartGrantBinding = {
      networkId: "net_1",
      nodeId: "n_1",
      taskId: "t_same",
      inboxId: "ibx_1",
      ticket: "11111111-1111-1111-1111-111111111111",
      processGeneration: "gen_1",
      from: "peer",
      requiresStartGrant: true,
    };
    const b2: StartGrantBinding = {
      ...b1,
      ticket: "22222222-2222-2222-2222-222222222222",
    };

    const receipt1 = { version: 1 as const, ticket: b1.ticket, phase: "waiting" as const, elapsed_ms: 0, budget_ms: 60_000, waiting_ahead: 0 };
    expect(await reg.publish(conn, b1, receipt1, true)).toBe(200);

    // Overwrite same delivery with new ticket -> old ticket MUST fail closed (`false`, NEVER `true`!)
    expect(await reg.publish(conn, b2, { ...receipt1, ticket: b2.ticket }, true)).toBe(200);
    expect(await reg.beforeStart(conn, b1)).toBe(false);
    expect(await reg.beforeStart(conn, { ...b2, processGeneration: "wrong_gen" })).toBe(false);
    expect(await reg.beforeStart(conn, { ...b2, networkId: "wrong_net" })).toBe(false);
    expect(await reg.beforeStart(conn, b2)).toBe(true);

    // Release inbox -> released binding MUST fail closed (`false`, NEVER `true`!)
    reg.releaseInbox(b2.inboxId);
    expect(await reg.beforeStart(conn, b2)).toBe(false);
  });
});

describe("#6507 P0-2: Verified Owner Identity & Real Active-Turn Steer Verification", () => {
  test("non-owner authenticated Dashboard user NEVER enters owner_priority and obeys Slot 2 scope lock + Verifier Gate", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const slot2Started = createDeferred<void>();
    const releaseSlot2 = createDeferred<void>();
    const slot1Started = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();
    let steerCalled = false;
    const verifiedTasks: string[] = [];

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-2-node",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: true, maxLedgerBytes: 2048 },
      steerActivePrimary: async () => {
        steerCalled = true;
        return { steered: true, confirmedAtMs: Date.now(), replyText: "should not steer" };
      },
      runPrimaryWorker: async (input) => {
        input.onPrimaryTurnBound?.({ sessionId: `sess-p1-${input.taskId}` });
        if (input.taskId === "T-slot1-alpha") {
          slot1Started.resolve();
          await releaseSlot1.promise;
        }
        return { replyText: `p1:${input.taskId}`, sessionId: `sess-p1-${input.taskId}` };
      },
      runEphemeralWorker: async (input) => {
        if (input.taskId === "T-slot2-beta") {
          slot2Started.resolve();
          await releaseSlot2.promise;
        }
        return { replyText: `p2:${input.taskId}`, sessionId: `sess-p2-${input.taskId}` };
      },
      runVerifier: async (input) => {
        verifiedTasks.push(input.taskId);
        return {
          passed: true,
          issues: [],
          summary: "verified",
          sessionId: `sess-ver-${input.taskId}`,
          evidence: VALID_VERIFIER_EVIDENCE,
        };
      },
    });

    const p1 = studio.dispatch({ taskId: "T-slot1-alpha", from: "peer-1", text: "alpha", scopes: ["packages/alpha"] });
    await slot1Started.promise;
    const p2 = studio.dispatch({ taskId: "T-slot2-beta", from: "peer-2", text: "beta", scopes: ["packages/beta"] });
    await slot2Started.promise;

    // Non-owner Dashboard user (`auth_origin: "user"`, `sender_is_node_owner: false`) targeting `packages/beta`
    // MUST NOT steer Slot 1 and MUST wait for Slot 2's `packages/beta` lock + pass Verifier Gate!
    const nonOwnerPromise = studio.dispatch({
      taskId: "T-non-owner-beta",
      from: "coworker",
      text: "edit beta from dashboard",
      scopes: ["packages/beta"],
      hubSupportsSenderIsNodeOwner: true,
      message: {
        type: "task",
        from_session: "coworker",
        meta: {
          source: "dashboard-chat",
          auth_origin: "user",
          sender_is_node_owner: false,
          client_request_id: "dreq_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
      },
    });

    // Release Slot 1 while Slot 2 STILL holds `packages/beta` -> non-owner MUST remain queued (cannot bypass Slot 2 lock!).
    releaseSlot1.resolve();
    await p1;
    await new Promise((r) => setTimeout(r, 25));
    expect(studio.getWaitingCount()).toBe(1);
    expect(steerCalled).toBe(false);

    // Even a verified owner when Slot 1 is idle (no active steer-bindable turn!) MUST NOT bypass Slot 2's `packages/beta` lock!
    const ownerIdleBeta = studio.dispatch({
      taskId: "T-owner-idle-beta",
      from: "admin",
      text: "owner edit beta when slot 1 idle",
      scopes: ["packages/beta"],
      authenticatedNodeOwner: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(studio.getWaitingCount()).toBe(2);

    releaseSlot2.resolve();
    const [, nonOwnerOut, ownerOut] = await Promise.all([p2, nonOwnerPromise, ownerIdleBeta]);
    expect(steerCalled).toBe(false);
    expect(nonOwnerOut.lane).toBe("parallel_write");
    expect(nonOwnerOut.steered).toBeUndefined();
    expect(nonOwnerOut.queued).toBe(true);
    expect(nonOwnerOut.verification?.passed).toBe(true);
    expect(ownerOut.queued).toBe(true);
    expect(ownerOut.verification?.passed).toBe(true);
    expect(verifiedTasks).toContain("T-non-owner-beta");
    expect(verifiedTasks).toContain("T-owner-idle-beta");

    await studio.close();
  });

  test("verified owner steer records real runtime confirmation latency (never fake 0ms)", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const slot1Bound = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-2-steer",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      steerActivePrimary: async (input) => {
        expect(input.activePrimaryTaskId).toBe("T1-running");
        expect(input.activePrimarySessionId).toBe("sess-primary-live");
        await new Promise((r) => setTimeout(r, 25));
        return {
          steered: true,
          confirmedAtMs: Date.now(),
          replyText: `real-steer:${input.taskId}`,
        };
      },
      runPrimaryWorker: async (input) => {
        input.onPrimaryTurnBound?.({ sessionId: "sess-primary-live" });
        slot1Bound.resolve();
        await releaseSlot1.promise;
        return { replyText: "t1 done", sessionId: "sess-primary-live" };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const p1 = studio.dispatch({ taskId: "T1-running", from: "admin", text: "main", scopes: ["packages/alpha"] });
    await slot1Bound.promise;

    const steerOut = await studio.dispatch({
      taskId: "F1-verified-owner",
      from: "admin",
      text: "follow up",
      hubSupportsSenderIsNodeOwner: true,
      message: {
        type: "task",
        from_session: "admin",
        meta: {
          source: "dashboard-chat",
          auth_origin: "user",
          sender_is_node_owner: true,
          client_request_id: "dreq_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        },
      },
    });

    expect(steerOut.lane).toBe("owner_priority");
    expect(steerOut.steered).toBe(true);
    expect(steerOut.steerConfirmMs).toBeGreaterThanOrEqual(20);

    releaseSlot1.resolve();
    await p1;
    await studio.close();
  });
});

describe("#6507 P0-3: Per-Delivery ACP Isolation, 90s Consult Real Exit Wait & Graceful Drain", () => {
  test("active-turn registry keeps concurrent Slot 1 (A) and Slot 2 (B) isolated so B exiting never blinds A", () => {
    const cancelled: string[] = [];
    const turnA = {
      client: { notify: (_m: string, p?: any) => cancelled.push(String(p?.sessionId)) },
      sessionId: "sess-A",
      runtime: "acp",
      taskId: "task-A",
      deliveryId: "del-A",
      slot: 1,
    };
    const turnB = {
      client: { notify: (_m: string, p?: any) => cancelled.push(String(p?.sessionId)) },
      sessionId: "sess-B",
      runtime: "acp",
      taskId: "task-B",
      deliveryId: "del-B",
      slot: 2,
    };

    setActiveAcpTurn(turnA);
    setActiveAcpTurn(turnB);
    expect(getActiveAcpTurns().length).toBe(2);
    expect(getActiveAcpTurn({ taskId: "task-A" })).toBe(turnA);
    expect(getActiveAcpTurn({ deliveryId: "del-B" })).toBe(turnB);

    // Targeted cancel of B must NOT cancel A!
    expect(cancelActiveAcpTurn({ deliveryId: "del-B" })).toEqual({ ok: true, interrupted: true });
    expect(cancelled).toEqual(["sess-B"]);

    // Clearing B must leave A still active and cancellable!
    clearActiveAcpTurn(turnB);
    expect(getActiveAcpTurn()).toBe(turnA);
    expect(cancelActiveAcpTurn()).toEqual({ ok: true, interrupted: true });
    expect(cancelled).toEqual(["sess-B", "sess-A"]);

    clearActiveAcpTurn(turnA);
    expect(getActiveAcpTurn()).toBeNull();
  });

  test("readonly consult timeout triggers AbortSignal AND waits for underlying runner exit before releasing", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    let abortObserved = false;
    let underlyingExited = false;

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-3-consult",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      readOnlyConsultTimeoutMs: 40,
      consultCancelGraceMs: 2_000,
      runPrimaryWorker: async () => ({ replyText: "unused" }),
      runEphemeralWorker: async () => ({ replyText: "unused" }),
      runReadOnlyConsult: async (input) => {
        await new Promise<void>((resolve) => {
          input.signal.addEventListener(
            "abort",
            () => {
              abortObserved = true;
              // Simulate child ACP process taking 35ms to flush & exit after SIGTERM!
              setTimeout(() => {
                underlyingExited = true;
                resolve();
              }, 35);
            },
            { once: true },
          );
        });
        throw new Error("aborted_after_exit");
      },
    });

    const out = await studio.dispatch({
      taskId: "Q-timeout",
      from: "peer-1",
      text: "[只读咨询] hang forever",
    });

    expect(out.failed).toBe(true);
    expect(out.replyText).toContain("90 秒");
    expect(abortObserved).toBe(true);
    expect(underlyingExited).toBe(true); // MUST have waited for actual exit before returning!

    await studio.close();
  });

  test("drainStudioDispatches stops accepting new dispatches and uses Promise.allSettled so one rejection never cuts short draining", async () => {
    const pending = new Set<Promise<unknown>>();
    let accepting = true;
    let secondSettled = false;

    const p1 = new Promise<void>((_, reject) => {
      setTimeout(() => reject(new Error("slot1 failed early")), 10);
    });
    const p2 = new Promise<void>((resolve) => {
      setTimeout(() => {
        secondSettled = true;
        resolve();
      }, 60);
    });
    pending.add(p1);
    pending.add(p2);

    const res = await drainStudioDispatches({
      stopAccepting: () => {
        accepting = false;
      },
      getPending: () => pending,
      hardCapMs: 2_000,
    });

    expect(accepting).toBe(false);
    expect(secondSettled).toBe(true);
    expect(res.drained).toBe(true);
    expect(res.settledCount).toBe(2);
    expect(res.rejectedCount).toBe(1);
  });
});

describe("#6507 P0-4: Durable Slot-2 Deliverable & Attachment Handoff Before Owned-Only Cleanup", () => {
  test("persists commits, uncommitted diff, untracked files & live-worktree attachments BEFORE cleanup without pruning unrelated worktrees", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    // Create an UNRELATED sibling worktree whose directory is manually deleted (stale admin entry).
    // Cleanup MUST NOT run repo-wide `git worktree prune` and wipe this unrelated entry!
    const unrelatedWtPath = join(fakeHome, "unrelated-wt");
    git(repoDir, ["worktree", "add", "-b", "unrelated/keep-me", unrelatedWtPath, "HEAD"]);
    rmSync(unrelatedWtPath, { recursive: true, force: true });

    const holdSlot1 = createDeferred<void>();
    const slot1Started = createDeferred<void>();
    let worktreeExistedDuringAttachmentHandoff = false;
    let observedSlot2Worktree = "";

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-4-node",
      processGeneration: "gen444",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      handoffWorktreeDeliverables: async (input) => {
        worktreeExistedDuringAttachmentHandoff = existsSync(join(input.worktree.worktreePath, "report.txt"));
        return { ok: true, replyText: `${input.replyText} [staged-attachment:ok]` };
      },
      runPrimaryWorker: async () => {
        slot1Started.resolve();
        await holdSlot1.promise;
        return { replyText: "slot1 done" };
      },
      runEphemeralWorker: async (input) => {
        observedSlot2Worktree = input.workDir;
        // 1) Real commit on Slot 2 branch
        writeFileSync(join(input.workDir, "packages", "beta", "index.ts"), "export const beta = 201;\n", "utf8");
        git(input.workDir, ["add", "packages/beta/index.ts"]);
        git(input.workDir, ["commit", "-m", "slot2 committed change"]);
        // 2) Uncommitted tracked edit
        writeFileSync(join(input.workDir, "packages", "beta", "index.ts"), "export const beta = 202;\n", "utf8");
        // 3) Untracked deliverable / attachment file
        writeFileSync(join(input.workDir, "report.txt"), "slot2 deliverable report\n", "utf8");
        return { replyText: "slot2 finished with report.txt" };
      },
    });

    const p1 = studio.dispatch({ taskId: "S1", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await slot1Started.promise;

    const p2Out = await studio.dispatch({
      taskId: "S2-deliverables",
      from: "peer-2",
      text: "build beta",
      scopes: ["packages/beta"],
    });

    expect(p2Out.failed).toBe(false);
    expect(p2Out.workerSlot).toBe(2);
    expect(worktreeExistedDuringAttachmentHandoff).toBe(true);
    expect(p2Out.replyText).toContain("[staged-attachment:ok]");
    expect(observedSlot2Worktree).toContain("-ggen444-");
    // Owned worktree & branch cleaned up AFTER handoff!
    expect(existsSync(observedSlot2Worktree)).toBe(false);
    expect(git(repoDir, ["branch", "--list", "anet/*"]).trim()).toBe("");

    // Durable manifest & all 3 artifact classes are 100% readable and SHA-256 verified AFTER cleanup!
    expect(p2Out.handoffManifestPath).toBeTruthy();
    const verified = verifyWorktreeHandoffManifest(p2Out.handoffManifestPath!);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.manifest.commitsAhead.length).toBe(1);
      expect(verified.manifest.bundleFile).toBeDefined();
      expect(verified.manifest.patchFile).toBeDefined();
      expect(readFileSync(verified.manifest.patchFile!.storedPath, "utf8")).toContain("beta = 202");
      expect(verified.manifest.untrackedFiles.map((f) => f.relativePath)).toEqual(["report.txt"]);
      expect(readFileSync(verified.manifest.untrackedFiles[0].storedPath, "utf8")).toBe("slot2 deliverable report\n");
    }

    // Unrelated stale worktree metadata was NOT pruned by repo-wide `git worktree prune`!
    const wtListAfter = git(repoDir, ["worktree", "list", "--porcelain"]);
    expect(wtListAfter).toContain("unrelated/keep-me");

    // Ownership guard refuses cleaning a worktree owned by a different generation!
    const wrongGen = await cleanupOwnedStudioWorktree(
      {
        sourceRepo: repoDir,
        worktreePath: observedSlot2Worktree,
        branch: "unrelated/keep-me",
        baseBranch: "HEAD",
        baseCommit: "HEAD",
        ownerGeneration: "other-gen",
        slot: 2,
        taskId: "S2",
      },
      { expectedGeneration: "gen444" },
    );
    expect(wrongGen.ok).toBe(false);
    expect(wrongGen.errors[0]).toContain("ownership_mismatch");

    holdSlot1.resolve();
    await p1;
    await studio.close();
  });

  test("preserves Slot 2 worktree and raises onCleanupAlert when attachment handoff fails", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const holdSlot1 = createDeferred<void>();
    const slot1Started = createDeferred<void>();
    const alerts: Array<{ phase: string; detail: string }> = [];

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-4-fail",
      processGeneration: "gen555",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      handoffWorktreeDeliverables: async () => ({ ok: false, error: "upload_relay_503" }),
      onCleanupAlert: (a) => alerts.push({ phase: a.phase, detail: a.detail }),
      runPrimaryWorker: async () => {
        slot1Started.resolve();
        await holdSlot1.promise;
        return { replyText: "slot1 done" };
      },
      runEphemeralWorker: async (input) => {
        writeFileSync(join(input.workDir, "precious.txt"), "do not lose me", "utf8");
        return { replyText: "done with precious.txt" };
      },
    });

    const p1 = studio.dispatch({ taskId: "S1", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await slot1Started.promise;

    const p2Out = await studio.dispatch({ taskId: "S2", from: "peer-2", text: "beta", scopes: ["packages/beta"] });
    expect(p2Out.failed).toBe(true);
    expect(p2Out.preservedWorktreePath).toBeTruthy();
    expect(existsSync(join(p2Out.preservedWorktreePath!, "precious.txt"))).toBe(true);
    expect(alerts.some((a) => a.phase === "handoff" && a.detail.includes("upload_relay_503"))).toBe(true);

    holdSlot1.resolve();
    await p1;
    await studio.close();
  });
});

describe("#6507 P0-5: True Read-Only Credential-Free Snapshot, Strict Verifier Evidence & Per-Field Ledger Redaction", () => {
  test("buildReadOnlyChildEnv strips all business secrets/tokens and READ_ONLY_ACP_PERMISSIONS denies writes", () => {
    const syntheticSecret = "SYNTH_SECRET_MARKER_998877";
    const env = buildReadOnlyChildEnv(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/test",
        S2AGI_GITHUB_PAT: "ghp_secret1234567890",
        AUTH_TOKEN: "ntok_secret1234567890",
        COMMHUB_TOKEN: "ntok_commhub123456",
        AWS_SECRET_ACCESS_KEY: "aws_secret",
        CUSTOM_BIZ_SECRET: syntheticSecret,
        LANG: `en_US_${syntheticSecret}`,
      },
      [syntheticSecret],
    );

    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.HOME).toBe("/home/test");
    expect(env.ANET_STUDIO_READONLY).toBe("1");
    expect(env.S2AGI_GITHUB_PAT).toBeUndefined();
    expect(env.AUTH_TOKEN).toBeUndefined();
    expect(env.COMMHUB_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.CUSTOM_BIZ_SECRET).toBeUndefined();
    expect(env.LANG).toBeUndefined(); // value contained knownSecret!

    expect(acpFileCapabilities(READ_ONLY_ACP_PERMISSIONS)).toEqual({
      readTextFile: true,
      writeTextFile: false,
    });
    const decision = acpPermissionDecision(READ_ONLY_ACP_PERMISSIONS, "edit", [
      { kind: "allow_once", optionId: "allow" },
      { kind: "reject_once", optionId: "deny" },
    ]);
    expect(decision).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
  });

  test("readonly consult runs on non-git isolated snapshot and STILL catches rogue writes while Slot 1 is busy", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const slot1Started = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();
    let consultSawDotGit = true;

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-5-ro",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      knownSecrets: ["SYNTH_TOP_SECRET_ABC"],
      runPrimaryWorker: async () => {
        slot1Started.resolve();
        await releaseSlot1.promise;
        return { replyText: "slot1 done" };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
      runReadOnlyConsult: async (input) => {
        consultSawDotGit = existsSync(join(input.workDir, ".git"));
        expect(input.readOnlyPermissions).toEqual(READ_ONLY_ACP_PERMISSIONS);
        expect(input.readOnlyEnv.S2AGI_GITHUB_PAT).toBeUndefined();
        // Forcefully chmod & mutate snapshot to prove integrity check runs even while Slot 1 is active!
        if (process.platform !== "win32") chmodSync(input.workDir, 0o700);
        writeFileSync(join(input.workDir, "rogue-consult.txt"), "illegal write", "utf8");
        return { replyText: "should be rejected" };
      },
    });

    const p1 = studio.dispatch({ taskId: "S1-busy", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await slot1Started.promise;

    const qOut = await studio.dispatch({
      taskId: "Q-rogue-while-busy",
      from: "peer-2",
      text: "[只读咨询] inspect while busy",
    });

    expect(consultSawDotGit).toBe(false);
    expect(qOut.failed).toBe(true);
    expect(qOut.replyText).toContain("只读快照写操作越界");

    releaseSlot1.resolve();
    await p1;
    await studio.close();
  });

  test("parseVerifierJsonReply and Verifier Gate fail closed on missing evidence, shared sessionId, or malformed output", async () => {
    expect(parseVerifierJsonReply('{"passed": true, "issues": [], "summary": "ok"}').passed).toBe(false);
    expect(
      parseVerifierJsonReply('{"passed": true, "issues": [], "summary": "ok", "evidence": {"diff_checked": true, "tests_run": [], "acceptance_checked": []}}').passed,
    ).toBe(false);
    expect(parseVerifierJsonReply("looks fine to me").passed).toBe(false);
    expect(
      parseVerifierJsonReply(
        '```json\n{"passed": true, "issues": [], "summary": "verified", "evidence": {"diff_checked": true, "tests_run": ["bun test"], "acceptance_checked": []}}\n```',
      ).passed,
    ).toBe(true);

    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-5-ver",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: true, maxLedgerBytes: 2048 },
      runPrimaryWorker: async () => ({ replyText: "draft", sessionId: "same-session-id" }),
      runEphemeralWorker: async () => ({ replyText: "unused" }),
      runVerifier: async (input) => {
        expect(existsSync(join(input.workDir, ".git"))).toBe(false);
        expect(input.readOnlyPermissions).toEqual(READ_ONLY_ACP_PERMISSIONS);
        // Illegally reuses worker's sessionId!
        return {
          passed: true,
          issues: [],
          summary: "shared session attempt",
          sessionId: "same-session-id",
          evidence: VALID_VERIFIER_EVIDENCE,
        };
      },
    });

    const out = await studio.dispatch({ taskId: "V-shared", from: "peer-1", text: "work", scopes: ["packages/alpha"] });
    expect(out.failed).toBe(true);
    expect(out.verification?.passed).toBe(false);
    expect(out.verification?.unresolvedIssues[0]).toContain("verifier_shared_worker_session");
    await studio.close();
  });

  test("whiteboard redacts synthetic secrets from scope/branch/summary AND never truncates redlines under tight maxBytes", () => {
    const markerA = "SYNTH_SCOPE_SECRET_001";
    const markerB = "SYNTH_BRANCH_SECRET_002";
    const markerC = "ntok_summary_secret_003456";
    const ledger = new ActiveSlotLedger(MULTI_SESSION_HARD_MAX_LEDGER_BYTES, [markerA, markerB, markerC]);

    for (let slot = 1; slot <= 4; slot++) {
      ledger.upsert({
        slot,
        lane: "parallel_write",
        taskId: `task-${slot}-${markerA}`,
        from: "peer",
        summary: `${"长摘要测试🔥".repeat(80)} token=${markerC}`,
        scopes: [`packages/${markerA}/deep/sub-${slot}`],
        branch: `feat/${markerB}/slot-${slot}`,
        workDir: `/tmp/wt-${slot}`,
        ephemeralWorktree: slot > 1,
        subphase: "running",
        startedAt: Date.now(),
      });
    }

    for (const cap of [2048, 512, 256]) {
      const view = renderActiveSlotLedger({
        slots: ledger.list(),
        targetSlot: 2,
        role: "verifier",
        assignedScopes: [`packages/${markerA}/mine`],
        assignedBranch: `feat/${markerB}/mine`,
        maxBytes: cap,
        knownSecrets: [markerA, markerB, markerC],
      });
      expect(view.byteLength).toBeLessThanOrEqual(cap);
      expect(view.text).not.toContain(markerA);
      expect(view.text).not.toContain(markerB);
      expect(view.text).not.toContain(markerC);
      expect(view.text).toContain("redlines:");
      expect(view.text).toContain("STRICT_READ_ONLY");
    }

    const prompt = defaultVerifierPrompt({
      taskId: "t1",
      slot: 1,
      round: 1,
      workDir: "/tmp/ro",
      readOnlyPermissions: READ_ONLY_ACP_PERMISSIONS,
      readOnlyEnv: {},
      taskPrompt: `fix bug with ${markerA}`,
      workerReply: `reply leaked ${markerC}`,
      ledger: renderActiveSlotLedger({ slots: [], role: "verifier", knownSecrets: [markerA, markerC] }),
      evidence: {
        isGitRepo: true,
        fingerprint: "abc",
        statusPorcelain: "M a.ts",
        diffStat: "a.ts | 1 +",
        diffPatchExcerpt: `+const k = "${markerB}";`,
        baselineToArtifactDiff: `+const k = "${markerB}";`,
        changedFiles: ["a.ts"],
      },
      knownSecrets: [markerA, markerB, markerC],
    });
    expect(prompt).not.toContain(markerA);
    expect(prompt).not.toContain(markerB);
    expect(prompt).not.toContain(markerC);
  });
});

describe("#6507 P0-6: Terminal Reply Exemption, Reply Mutex/Per-Item Update & Protected Redelivery Filtering", () => {
  test("terminalReply is exempt from 8/2 ordinary peer cap while refused ordinary request marks notAccepted=true", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const slot1Started = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-6-node",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
      runPrimaryWorker: async (input) => {
        if (input.taskId === "T-hold") {
          slot1Started.resolve();
          await releaseSlot1.promise;
        }
        return { replyText: `ok:${input.taskId}` };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const pHold = studio.dispatch({ taskId: "T-hold", from: "owner", text: "hold", scopes: ["packages/alpha"] });
    await slot1Started.promise;

    // Fill all 8 ordinary peer slots (2 each from 4 peers).
    const ordinaryPromises = [];
    for (let i = 0; i < 8; i++) {
      ordinaryPromises.push(
        studio.dispatch({
          taskId: `ord-${i}`,
          from: `peer-${i % 4}`,
          text: `ord ${i}`,
          scopes: ["packages/alpha"],
        }),
      );
    }

    // 9th ordinary task MUST be refused (`queue_full`) with `notAccepted: true`!
    const refusedOrd = await studio.dispatch({
      taskId: "ord-overflow",
      from: "peer-new",
      text: "overflow",
      scopes: ["packages/alpha"],
    });
    expect(refusedOrd.failed).toBe(true);
    expect(refusedOrd.notAccepted).toBe(true);
    expect(refusedOrd.preStartFailure).toBe(true);
    expect(refusedOrd.replyText).toContain("普通协作队列已满");

    // A terminal peer reply from an already-at-limit sender (`peer-0`) MUST STILL BE ACCEPTED!
    const terminalReplyPromise = studio.dispatch({
      taskId: "peer-reply-1",
      from: "peer-0",
      text: "subtask reply result",
      terminalReply: true,
      scopes: ["packages/alpha"],
    });
    expect(studio.getWaitingCount()).toBe(9);

    releaseSlot1.resolve();
    const [, termOut] = await Promise.all([pHold, terminalReplyPromise, ...ordinaryPromises]);
    expect(termOut.failed).toBe(false);
    expect(termOut.notAccepted).toBeUndefined();
    expect(termOut.replyText).toBe("ok:peer-reply-1");

    await studio.close();
  });

  test("PendingReplyQueue withDeliveryLock + atomic per-item drain eliminates T1 double-send and preserves concurrent T2 persist", async () => {
    const root = makeTempRoot();
    const qPath = join(root, "pending-replies.json");
    const queue = new PendingReplyQueue(qPath);

    // Scenario A: Real-time send (withDeliveryLock) for T1 overlaps with drain() -> T1 sent ONCE!
    const t1Entered = createDeferred<void>();
    const releaseT1 = createDeferred<void>();
    let t1SendCount = 0;

    const realTimeSend = queue.withDeliveryLock({ to: "alice", taskId: "T1", text: "reply-1" }, async () => {
      queue.persist({ to: "alice", taskId: "T1", text: "reply-1", failed: false, queuedAt: 1000 });
      t1Entered.resolve();
      t1SendCount++;
      await releaseT1.promise;
      queue.clear("alice", "T1");
    });

    await t1Entered.promise;
    const overlapDrain = await queue.drain(async (entry) => {
      if (entry.taskId === "T1") t1SendCount++;
    });
    releaseT1.resolve();
    await realTimeSend;

    expect(t1SendCount).toBe(1);
    expect(overlapDrain.delivered).toBe(0);
    expect(queue.load()).toEqual([]);

    // Scenario B: T2 is persisted while drain() is mid-await sending T1 -> T2 MUST survive on disk!
    queue.persist({ to: "alice", taskId: "T1", text: "retry-1", failed: false, queuedAt: 2000 });
    const drainT1Started = createDeferred<void>();
    const releaseDrainT1 = createDeferred<void>();

    const draining = queue.drain(async (entry) => {
      if (entry.taskId === "T1") {
        drainT1Started.resolve();
        await releaseDrainT1.promise;
      }
    });

    await drainT1Started.promise;
    queue.persist({ to: "bob", taskId: "T2", text: "new-reply-2", failed: false, queuedAt: 2005 });
    releaseDrainT1.resolve();
    const drainStats = await draining;

    expect(drainStats.delivered).toBe(1);
    const remaining = queue.load();
    expect(remaining.map((r) => r.taskId)).toEqual(["T2"]);
    expect(remaining[0].text).toBe("new-reply-2");
  });

  test("ProtectedRedeliveries prevents 5-read spin loop and expands inbox page limit (wired in cli.ts for ACP multi-session)", () => {
    const held = new ProtectedRedeliveries();
    const now = 1_000_000;
    const rows = [
      { id: "ibx-guarded-1", type: "task", queue_guarded: true },
      { id: "ibx-normal-2", type: "task" },
    ];

    // First read sees the protected row and holds it; subsequent 4 reads MUST filter it out!
    let seenGuardedCount = 0;
    for (let poll = 0; poll < 5; poll++) {
      const ready = held.ready(rows, now + poll * 100);
      for (const r of ready) {
        if (r.id === "ibx-guarded-1") {
          seenGuardedCount++;
          held.hold(r.id, now + poll * 100);
        }
      }
    }
    expect(seenGuardedCount).toBe(1);
    expect(held.limit(now + 500)).toBe(21);

    // Static check confirming cli.ts applies `heldCodexRows.limit()` and `heldCodexRows.ready(pending)` for ACP multi-session too!
    const cliSource = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    const getInboxSlice = cliSource.slice(cliSource.indexOf("const heldCodexRows"), cliSource.indexOf("const ackMessage"));
    expect(getInboxSlice).toContain("const limit = heldCodexRows.limit();");
    expect(getInboxSlice).toContain("heldCodexRows.ready(pending)");
  });
});

describe("#6507 P1: Pre-Start Failure & not_started Receipt Compatibility with Unmodified Hub task-queue-receipt.ts", () => {
  // Mirror the EXACT unmodified Hub validator & eligibility check from `server/src/task-queue-receipt.ts` (H 33-61, 302-320).
  const hubFields = new Set([
    "version",
    "ticket",
    "inbox_id",
    "phase",
    "elapsed_ms",
    "budget_ms",
    "waiting_ahead",
    "reason",
    "guarded",
  ]);
  function hubValidReceipt(x: Record<string, any>): boolean {
    const phases = ["waiting", "delayed", "attention", "not_started"];
    if (!x || x.version !== 1 || !phases.includes(x.phase) || Object.keys(x).some((k) => !hubFields.has(k))) return false;
    if (x.guarded !== undefined && x.guarded !== true) return false;
    if (
      typeof x.ticket !== "string" ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(x.ticket) ||
      typeof x.inbox_id !== "string" ||
      !x.inbox_id ||
      !Number.isSafeInteger(x.budget_ms) ||
      !x.budget_ms ||
      !Number.isSafeInteger(x.elapsed_ms) ||
      x.elapsed_ms < 0
    ) {
      return false;
    }
    if (x.phase === "not_started") {
      return (
        x.waiting_ahead === undefined &&
        (x.reason === "queue_full" ||
          x.reason === "sender_limit" ||
          ((x.reason === undefined || x.reason === "timeout") && x.elapsed_ms + 1000 >= x.budget_ms))
      );
    }
    return !("reason" in x) && typeof x.waiting_ahead === "number" && x.elapsed_ms < x.budget_ms;
  }

  function hubEligibleQueueTask(t: { task_id: string; status: string; result?: string }): boolean {
    if (["created", "delivered", "acked", "running"].includes(t.status)) return !t.result;
    if (t.status !== "failed" || !t.result?.endsWith("仍未开始")) return false;
    const start = "codex-app-server 错误: 任务 " + t.task_id + " ";
    return (
      t.result.includes(start + "在队列中等待 ") ||
      t.result.endsWith(start + "未进入队列（普通协作队列已满），仍未开始") ||
      t.result.endsWith(start + "未进入队列（同一发送人已有两条等待请求），仍未开始")
    );
  }

  test("handles BOTH receipt-first and failure-first arrival orders for queue_full, sender_limit, timeout, AND early close()", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const slot1Started = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();
    const receiptsByTask = new Map<string, StudioQueueReceipt[]>();
    const recordReceipt = (taskId: string) => (r: StudioQueueReceipt) => {
      const list = receiptsByTask.get(taskId) ?? [];
      list.push(r);
      receiptsByTask.set(taskId, list);
    };

    const studio = new MultiSessionStudio({
      nodeAlias: "p1-compat",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
      runPrimaryWorker: async () => {
        slot1Started.resolve();
        await releaseSlot1.promise;
        return { replyText: "slot1 done" };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const pHold = studio.dispatch({ taskId: "P1-hold", from: "owner", text: "hold", scopes: ["packages/alpha"] });
    await slot1Started.promise;

    // 1) Timeout case
    const pTimeout = studio.dispatch({
      taskId: "P1-timeout",
      inboxId: "ibx-t",
      from: "peer-t",
      text: "will timeout",
      scopes: ["packages/alpha"],
      queueBudgetMs: 30,
      onQueueReceipt: recordReceipt("P1-timeout"),
    });
    const timeoutOut = await pTimeout;

    // 2) Early close() case (long 30m budget, closed after ~10ms!)
    const pEarlyClose = studio.dispatch({
      taskId: "P1-early-close",
      inboxId: "ibx-c",
      from: "peer-c",
      text: "will close early",
      scopes: ["packages/alpha"],
      queueBudgetMs: 30 * 60_000,
      onQueueReceipt: recordReceipt("P1-early-close"),
    });

    // 3) Sender limit refusal case
    const pS1 = studio.dispatch({ taskId: "P1-s1", inboxId: "ibx-s1", from: "peer-s", text: "s1", scopes: ["packages/alpha"] });
    const pS2 = studio.dispatch({ taskId: "P1-s2", inboxId: "ibx-s2", from: "peer-s", text: "s2", scopes: ["packages/alpha"] });
    const senderLimitOut = await studio.dispatch({
      taskId: "P1-sender-limit",
      inboxId: "ibx-sl",
      from: "peer-s",
      text: "s3 refused",
      scopes: ["packages/alpha"],
      onQueueReceipt: recordReceipt("P1-sender-limit"),
    });

    await studio.close();
    const [earlyCloseOut] = await Promise.all([pEarlyClose, pS1, pS2]);
    releaseSlot1.resolve();
    await pHold;

    const cases = [
      { taskId: "P1-timeout", inboxId: "ibx-t", outcome: timeoutOut, expectedReason: "timeout" },
      { taskId: "P1-early-close", inboxId: "ibx-c", outcome: earlyCloseOut, expectedReason: "queue_full" },
      { taskId: "P1-sender-limit", inboxId: "ibx-sl", outcome: senderLimitOut, expectedReason: "sender_limit" },
    ];

    for (const c of cases) {
      const last = receiptsByTask.get(c.taskId)?.at(-1);
      expect(last).toBeDefined();
      expect(last!.phase).toBe("not_started");
      expect(last!.reason).toBe(c.expectedReason);

      const wirePayload = { ...toWireQueueReceipt(last!), inbox_id: c.inboxId, guarded: true as const };
      expect(hubValidReceipt(wirePayload)).toBe(true);

      const hubResultText = `[p1-compat] ${c.outcome.replyText}`;
      // Order 1 (receipt-first): task is active -> receipt writes phase_no=3 -> failure arrives -> attachTaskQueues checks eligibleQueueTask!
      expect(hubEligibleQueueTask({ task_id: c.taskId, status: "running" })).toBe(true);
      expect(hubEligibleQueueTask({ task_id: c.taskId, status: "failed", result: hubResultText })).toBe(true);

      // Order 2 (failure-first): failure reply arrives FIRST -> late not_started receipt arrives SECOND -> writeReceipt checks eligibleQueueTask + valid!
      expect(hubEligibleQueueTask({ task_id: c.taskId, status: "failed", result: hubResultText })).toBe(true);
      expect(hubValidReceipt(wirePayload)).toBe(true);
    }

    // Also verify direct helper for queue_full matches Hub eligibility!
    expect(
      hubEligibleQueueTask({
        task_id: "P1-qf",
        status: "failed",
        result: `[p1-compat] ${formatStudioNotStartedFailureText("P1-qf", "queue_full", 1_800_000)}`,
      }),
    ).toBe(true);
  });
});

describe("#6507 SideThreadService short-session adapter & 8-way concurrent benchmark", () => {
  test("createSideThreadEphemeralRunner creates, runs, archives, and purges short sessions", async () => {
    const listeners = new Set<(ev: SideThreadTerminalEvent) => void>();
    const purgedIds: string[] = [];
    const adapter: SideThreadRuntimeAdapter = {
      capability: () => ({
        supported: true,
        runtime: "codex-app-server",
        runtimeVersion: "0.1.0",
        topology: "owned",
        evidenceRevision: "r1",
        mode: "native-exact-fork",
        exactBoundary: { through: true, before: true },
      }),
      fork: async ({ sideThreadId }) => ({ derivedThreadId: `derived-${sideThreadId}` }),
      start: async ({ sideThreadId, attemptId, derivedThreadId, prompt }) => {
        const turnId = `turn-${attemptId}`;
        setTimeout(() => {
          for (const cb of listeners) {
            cb({
              sideThreadId,
              attemptId,
              threadId: derivedThreadId,
              turnId,
              status: "completed",
              text: `short-reply:${prompt.slice(0, 24)}`,
              identityBound: true,
            });
          }
        }, 0);
        return { turnId };
      },
      cancel: async () => {},
      archive: async () => {},
      delete: async ({ sideThreadId }) => {
        purgedIds.push(sideThreadId);
      },
      subscribe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };

    const service = new SideThreadService({ adapter });
    const runShort = createSideThreadEphemeralRunner({
      service,
      nodeId: "n_test",
      sourceThreadId: "thr_main",
      anchorTurnId: "turn_0",
    });

    const out = await runShort("verify beta diff");
    expect(out.text).toBe("short-reply:verify beta diff");
    expect(purgedIds).toEqual([out.sideThreadId]);
    expect(service.get(out.sideThreadId)?.state).toBe("purged");
    await service.close();
  });

  test("replays 8-way workload with verified owner steer, read-only snapshot consult, Slot 2 worktree + durable handoff + Verifier catch+repair, <2KB ledger, and 0 residue", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const slot1Started = createDeferred<void>();
    const releaseSlot1Main = createDeferred<void>();

    const executionCounts = new Map<string, number>();
    const bumpExec = (id: string) => executionCounts.set(id, (executionCounts.get(id) ?? 0) + 1);

    const steeredIntoSlot1: string[] = [];
    const grantedClaims: string[] = [];
    let p1WorktreeObservedDuringRun = "";
    let p1CompletedWhileT1StillRunning = false;
    let q1CompletedWhileBothSlotsBusy = false;
    let t1StillRunning = false;

    const allowedHubReceiptFields = new Set([
      "version",
      "ticket",
      "inbox_id",
      "phase",
      "elapsed_ms",
      "budget_ms",
      "waiting_ahead",
      "reason",
      "guarded",
    ]);
    const queueClaims = new StudioQueueClaimRegistry();
    const fakeHubFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (target.endsWith("/queue")) {
        const hasUnknownKey = Object.keys(body).some((k) => !allowedHubReceiptFields.has(k));
        return new Response(JSON.stringify({ ok: !hasUnknownKey }), { status: hasUnknownKey ? 400 : 200 });
      }
      if (target.endsWith("/queue/claim")) {
        grantedClaims.push(target);
        return new Response(JSON.stringify({ start: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const studio = new MultiSessionStudio({
      nodeAlias: "pigeon2-exp",
      nodeId: "n_exp",
      networkId: () => "net_bench",
      processGeneration: "gen-bench",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: resolveMultiSessionConfig({
        experimentalMultiSession: {
          enabled: true,
          maxWriteWorkers: 2,
          enableVerifierGate: true,
          maxLedgerBytes: 2048,
        },
      }),
      shouldStartQueued: (binding) =>
        binding.requiresStartGrant
          ? queueClaims.beforeStart(
              { url: "http://hub.local", token: "ntok_test", fetchImpl: fakeHubFetch },
              binding,
            )
          : Promise.resolve(true),
      steerActivePrimary: async (input) => {
        bumpExec(input.taskId);
        steeredIntoSlot1.push(input.taskId);
        await new Promise((r) => setTimeout(r, 5));
        return {
          steered: true,
          confirmedAtMs: Date.now(),
          replyText: `steered-ack:${input.taskId}`,
          sessionId: "sess-primary-1",
        };
      },
      runPrimaryWorker: async (input) => {
        bumpExec(input.taskId);
        input.onPrimaryTurnBound?.({ sessionId: "sess-primary-1" });
        if (input.taskId === "T1-main-alpha") {
          t1StillRunning = true;
          writeFileSync(
            join(input.workDir, "packages", "alpha", "index.ts"),
            "export const alpha = 100;\n",
            "utf8",
          );
          slot1Started.resolve();
          await releaseSlot1Main.promise;
          t1StillRunning = false;
          return { replyText: "T1 alpha mainline feature complete", sessionId: "sess-primary-1" };
        }
        if (input.taskId === "P2-peer-alpha-same-lock") {
          const prev = readFileSync(join(input.workDir, "packages", "alpha", "index.ts"), "utf8");
          expect(prev).toContain("alpha = 100");
          writeFileSync(join(input.workDir, "packages", "alpha", "index.ts"), `${prev}export const alphaFollowUp = true;\n`, "utf8");
          return { replyText: "P2 alpha queued follow-up complete", sessionId: "sess-primary-1" };
        }
        return { replyText: `primary:${input.taskId}`, sessionId: "sess-primary-1" };
      },
      runEphemeralWorker: async (input) => {
        p1WorktreeObservedDuringRun = input.workDir;
        const targetFile = join(input.workDir, "packages", "beta", "index.ts");
        if (input.repairRound === 0) {
          bumpExec(input.taskId);
          writeFileSync(targetFile, "export const beta = 200;\n", "utf8");
          return { replyText: "P1 draft v1", sessionId: `sess-ephemeral-${input.taskId}-r0` };
        }
        writeFileSync(targetFile, "export const beta = 200;\nexport const betaValidated = true;\n", "utf8");
        return { replyText: "P1 draft v2 (repaired)", sessionId: `sess-ephemeral-${input.taskId}-r1` };
      },
      runVerifier: async (input) => {
        const verifierSessionId = `sess-verifier-${input.taskId}-r${input.round}`;
        if (input.taskId === "P1-peer-beta-parallel") {
          const betaSrc = readFileSync(join(input.workDir, "packages", "beta", "index.ts"), "utf8");
          if (!betaSrc.includes("export const betaValidated = true;")) {
            return {
              passed: false,
              issues: ["missing export `betaValidated = true` in packages/beta/index.ts"],
              summary: "acceptance check failed",
              sessionId: verifierSessionId,
            };
          }
        }
        return {
          passed: true,
          issues: [],
          summary: "all diff & acceptance checks green",
          sessionId: verifierSessionId,
          evidence: VALID_VERIFIER_EVIDENCE,
        };
      },
      runReadOnlyConsult: async (input) => {
        bumpExec(input.taskId);
        const activeCount = studio.getActiveSlots().length;
        if (activeCount === 2) q1CompletedWhileBothSlotsBusy = true;
        return { replyText: `consult-ok:active_slots=${activeCount}`, sessionId: "sess-readonly-q1" };
      },
    });

    const t1Promise = studio.dispatch({
      taskId: "T1-main-alpha",
      from: "owner",
      text: "Long refactor on packages/alpha",
      scopes: ["packages/alpha"],
    });
    await slot1Started.promise;

    const slot2Entered = createDeferred<void>();
    const origEphemeral = studio["opts"].runEphemeralWorker;
    studio["opts"].runEphemeralWorker = async (input) => {
      slot2Entered.resolve();
      await new Promise((r) => setTimeout(r, 25));
      return origEphemeral(input);
    };

    const p1Promise = studio
      .dispatch({
        taskId: "P1-peer-beta-parallel",
        inboxId: "ibx-p1",
        from: "peer-dev-1",
        text: "Implement beta feature [scope: packages/beta]",
      })
      .then((res) => {
        if (t1StillRunning) p1CompletedWhileT1StillRunning = true;
        return res;
      });
    await slot2Entered.promise;

    const p2Promise = studio.dispatch({
      taskId: "P2-peer-alpha-same-lock",
      inboxId: "ibx-p2",
      from: "peer-dev-2",
      text: "Follow-up patch on packages/alpha",
      scopes: ["packages/alpha"],
      onQueueReceipt: async (receipt) => {
        await queueClaims.publish(
          { url: "http://hub.local", token: "ntok_test", fetchImpl: fakeHubFetch },
          {
            networkId: "net_bench",
            nodeId: "n_exp",
            taskId: "P2-peer-alpha-same-lock",
            inboxId: "ibx-p2",
            ticket: receipt.ticket,
            processGeneration: studio.processGeneration,
            from: "peer-dev-2",
            requiresStartGrant: true,
          },
          toWireQueueReceipt(receipt),
          true,
        );
      },
    });

    const ownerFollowUpPromises = [1, 2, 3, 4].map((n) =>
      studio.dispatch({
        taskId: `F${n}-owner-followup`,
        from: "admin",
        text: `Owner steer #${n}`,
        hubSupportsSenderIsNodeOwner: true,
        message: {
          type: "task",
          from_session: "admin",
          meta: {
            source: "dashboard-chat",
            auth_origin: "user",
            sender_is_node_owner: true,
            client_request_id: `dreq_${String(n).padStart(32, "0")}`,
          },
        },
      }),
    );

    const q1Promise = studio.dispatch({
      taskId: "Q1-readonly-consult",
      from: "peer-pm",
      text: "[只读咨询] 当前活跃工位与模块锁状态是什么？",
    });

    const [fResults, q1Out, p1Out] = await Promise.all([
      Promise.all(ownerFollowUpPromises),
      q1Promise,
      p1Promise,
    ]);

    expect(p1CompletedWhileT1StillRunning).toBe(true);
    expect(q1CompletedWhileBothSlotsBusy).toBe(true);
    expect(steeredIntoSlot1.length).toBe(4);
    for (const fOut of fResults) {
      expect(fOut.lane).toBe("owner_priority");
      expect(fOut.steered).toBe(true);
      expect(fOut.steerConfirmMs).toBeGreaterThanOrEqual(0);
    }
    expect(q1Out.failed).toBe(false);
    expect(p1Out.failed).toBe(false);
    expect(p1Out.verification?.rounds).toBe(2);
    expect(p1Out.handoffManifestPath).toBeTruthy();
    expect(verifyWorktreeHandoffManifest(p1Out.handoffManifestPath!).ok).toBe(true);
    expect(existsSync(p1WorktreeObservedDuringRun)).toBe(false);

    releaseSlot1Main.resolve();
    const [t1Out, p2Out] = await Promise.all([t1Promise, p2Promise]);
    expect(t1Out.failed).toBe(false);
    expect(p2Out.failed).toBe(false);
    expect(grantedClaims.length).toBe(1);
    expect(studio.getMaxObservedLedgerBytes()).toBeLessThan(2048);
    expect(readdirSync(wtParentDir)).toEqual([]);
    expect(git(repoDir, ["branch", "--list", "anet/*"]).trim()).toBe("");
    await studio.close();
  });
});
