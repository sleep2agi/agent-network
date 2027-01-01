import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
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
  captureWorktreeEvidence,
  cleanupOwnedStudioWorktree,
  createAcpPrimarySteerHandler,
  createReadOnlyInspectionSnapshot,
  createSideThreadEphemeralRunner,
  defaultVerifierPrompt,
  drainStudioDispatches,
  extractTaskScopeLocks,
  formatStudioNotStartedFailureText,
  hasScopeOrBranchConflict,
  isSensitiveSnapshotFile,
  MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
  MultiSessionStudio,
  parseVerifierJsonReply,
  persistWorktreeDeliverables,
  READ_ONLY_ACP_PERMISSIONS,
  relocateWorktreeLocalAttachments,
  renderActiveSlotLedger,
  resolveMultiSessionConfig,
  StudioQueueClaimRegistry,
  toWireQueueReceipt,
  verifyWorktreeHandoffManifest,
  type StartGrantBinding,
  type StudioQueueReceipt,
  type VerifierEvidence,
} from "./multi-session-studio";
import { runAgyAcpTurn } from "./antigravity-acp/runtime";
import { runGrokAcpTurn } from "./grok-build-acp/runtime";
import { recordLocalReplyAttachmentsIndex } from "./local-reply-index";
import { AcpTurnCancelledError, UserStoppedTurn } from "./user-stopped-turn";
import { runInboxTurnByReplyPolicy } from "../peer-reply-inbox";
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

function initFixtureRepo(root: string, seedRepo?: string): {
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

  if (seedRepo) {
    cpSync(seedRepo, repoDir, { recursive: true });
    return { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome };
  }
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
    // P0-1 Round-3: Because a guarded claim may have reached Hub before throwing/deferring,
    // Studio reconciles once and fails closed terminally (NEVER blindly emitting not_started!).
    expect(bOut.grantedBeforeCancel).toBe(true);
    expect(bOut.notAccepted).toBe(true);
    expect(receipts.some((r) => r.phase === "not_started")).toBe(false);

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

describe("parallel handoff after importing a project", () => {
  function fixture() {
    const root = makeTempRoot();
    const { repoDir: project, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const sourceRepo = join(fakeHome, "empty");
    mkdirSync(sourceRepo);
    git(sourceRepo, ["init", "-b", "main"]);
    git(sourceRepo, ["config", "user.name", "Studio Test"]);
    git(sourceRepo, ["config", "user.email", "studio@test.local"]);
    git(sourceRepo, ["commit", "--allow-empty", "-m", "empty workspace"]);
    const baseCommit = git(sourceRepo, ["rev-parse", "HEAD"]).trim();
    // This file belongs to the imported project, not the task.
    writeFileSync(join(project, "fixture.env"), "SYNTHETIC=public-fixture");
    git(project, ["add", "-f", "fixture.env"]);
    git(project, ["commit", "-m", "initial project settings"]);
    return { project, wtParentDir, handoffDir, roSnapDir, fakeHome, sourceRepo, baseCommit };
  }

  for (const mode of ["reset", "checkout-ff", "sensitive", "ambiguous", "changed-fetch", "prior-work"] as const) {
    test(`import: ${mode}`, async () => {
      const { project, sourceRepo, baseCommit, wtParentDir, handoffDir } = fixture();
      const dir = join(wtParentDir, "worker");
      const branch = "anet/s3-import";
      git(sourceRepo, ["worktree", "add", "-b", branch, dir, baseCommit]);
      if (mode === "prior-work") git(dir, ["commit", "--allow-empty", "-m", "local work before import"]);
      git(dir, ["fetch", "--depth=3", project, "main"]);
      if (mode === "checkout-ff") {
        git(dir, ["checkout", "-B", branch, "FETCH_HEAD"]);
        git(project, ["commit", "--allow-empty", "-m", "upstream"]);
        git(dir, ["fetch", "--depth=3", project, "main"]);
        git(dir, ["merge", "--ff-only", git(dir, ["rev-parse", "FETCH_HEAD"]).trim()]);
      } else {
        git(dir, ["reset", "--hard", mode === "ambiguous" ? git(dir, ["rev-parse", "FETCH_HEAD"]).trim() : "FETCH_HEAD"]);
      }
      const projectBase = git(dir, ["rev-parse", "HEAD"]).trim();
      if (mode === "sensitive") {
        writeFileSync(join(dir, "fixture.env"), "SYNTHETIC=changed");
        git(dir, ["commit", "-am", "modified sensitive path"]);
        git(dir, ["restore", "--source", projectBase, "fixture.env"]);
      }
      writeFileSync(join(dir, "report.md"), "review me");
      git(dir, ["add", "report.md"]);
      git(dir, ["commit", "-am", "deliver report"]);
      const head = git(dir, ["rev-parse", "HEAD"]).trim();
      if (mode === "changed-fetch") {
        git(project, ["commit", "--allow-empty", "-m", "later update"]);
        git(dir, ["fetch", project, "main"]);
      }
      const request = { slot: 3, taskId: "T-import", ownerGeneration: "gen-import" };
      const result = await persistWorktreeDeliverables({
        ...request, handoffDir,
        worktree: { ...request, sourceRepo, baseBranch: "main", baseCommit, branch, worktreePath: dir },
      });
      if (mode !== "reset" && mode !== "checkout-ff") {
        expect(result.ok).toBe(false);
        expect(result.error).toBe(mode === "sensitive" ? "handoff_sensitive_path" : "handoff_base_unverified");
        expect(existsSync(join(handoffDir, "commits.bundle"))).toBe(false);
        expect(existsSync(join(dir, "report.md"))).toBe(true);
        return;
      }
      expect(result.ok).toBe(true);
      expect(result.manifest?.baseCommit).toBe(projectBase);
      expect(result.manifest?.initialBaseCommit).toBe(baseCommit);
      expect(result.manifest?.commitsAhead).toEqual([head]);
      expect(verifyWorktreeHandoffManifest(result.manifestPath!).ok).toBe(true);
      git(sourceRepo, ["worktree", "remove", dir]);
      git(sourceRepo, ["branch", "-D", branch]);
      expect(git(sourceRepo, ["rev-parse", "refs/anet/handoff-bases/" + projectBase]).trim()).toBe(projectBase);
      // A different clone containing the project, but no slot history, can restore it.
      git(project, ["fetch", result.manifest!.bundleFile!.storedPath, "HEAD"]);
      expect(git(project, ["show", "FETCH_HEAD:report.md"])).toBe("review me");
    });
  }

  test("verifier and persistence share the imported start, the third slot keeps a refused delivery", async () => {
    const f = fixture();
    const hold = createDeferred<void>(), primary = createDeferred<void>(), secondary = createDeferred<void>();
    const inspected: string[][] = [];
    const studio = new MultiSessionStudio({
      nodeAlias: "studio-import", sourceDir: f.sourceRepo, worktreeParentDir: f.wtParentDir,
      handoffBaseDir: f.handoffDir, readOnlySnapshotParentDir: f.roSnapDir,
      workdirEnv: { home: f.fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 3, enableVerifierGate: true, maxLedgerBytes: 2048 },
      runPrimaryWorker: async () => {
        primary.resolve();
        await hold.promise;
        return { replyText: "ok", sessionId: "worker-main" };
      },
      runEphemeralWorker: async ({ workDir, slot, taskId }) => {
        if (slot === 2) {
          secondary.resolve();
          await hold.promise;
        } else {
          git(workDir, ["fetch", f.project, "main"]);
          git(workDir, ["reset", "--hard", "FETCH_HEAD"]);
          if (taskId === "refuse") {
            writeFileSync(join(workDir, "fixture.env"), "SYNTHETIC=changed");
            git(workDir, ["commit", "-am", "changed settings"]);
            git(workDir, ["revert", "--no-edit", "HEAD"]);
          }
          writeFileSync(join(workDir, "work.txt"), "result");
          git(workDir, ["add", "work.txt"]);
          git(workDir, ["commit", "-m", "result"]);
        }
        return { replyText: "ok", sessionId: "worker-" + taskId };
      },
      runVerifier: async input => {
        if (input.taskId === "import") inspected.push(input.evidence.changedFiles);
        return { passed: true, issues: [], summary: "checked", sessionId: "verifier-" + input.taskId,
          evidence: { ...VALID_VERIFIER_EVIDENCE, testsPassed: true, changedFilesVerified: input.evidence.changedFiles } };
      },
    });
    const run = (taskId: string) => studio.dispatch({ taskId, from: "peer-" + taskId, text: "review", scopes: [taskId] });
    const first = run("a");
    await primary.promise;
    const second = run("b");
    await secondary.promise;
    try {
      const ok = await run("import");
      expect(ok.failed).toBe(false);
      expect(inspected).toEqual([["work.txt"]]);
      const refused = await run("refuse");
      expect(refused.failed).toBe(true);
      expect(refused.replyText).toContain("副会话 3");
      expect(refused.replyText).not.toMatch(/fixture.env|handoff_|worktree/);
      expect(refused.cleanupAlert).toContain("handoff_sensitive_path");
      expect(existsSync(join(refused.preservedWorktreePath!, "work.txt"))).toBe(true);
    } finally {
      hold.resolve();
      await Promise.all([first, second]);
      await studio.close();
    }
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
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.config",
        APPDATA: "/host/appdata",
        S2AGI_GITHUB_PAT: "ghp_secret1234567890",
        AUTH_TOKEN: "ntok_secret1234567890",
        COMMHUB_TOKEN: "ntok_commhub123456",
        AWS_SECRET_ACCESS_KEY: "aws_secret",
        CUSTOM_BIZ_SECRET: syntheticSecret,
        LANG: `en_US_${syntheticSecret}`,
      },
      [syntheticSecret],
      { isolatedHomeDir: "/tmp/isolated-ro-home" },
    );

    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.HOME).toBe("/tmp/isolated-ro-home");
    expect(env.XDG_CONFIG_HOME).toBe("/tmp/isolated-ro-home");
    expect(env.APPDATA).toBeUndefined();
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
    expect(timeoutOut.replyText).toStartWith("接收节点排队超时，本次未执行");
    expect(timeoutOut.replyText).toContain("自动重排");
    expect(timeoutOut.replyText).toEndWith("在队列中等待 1 秒仍未开始");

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
          evidence: {
            ...VALID_VERIFIER_EVIDENCE,
            testsPassed: true,
            changedFilesVerified: input.evidence.changedFiles,
          },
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

    const [f1Out, q1Out, p1Out] = await Promise.all([
      ownerFollowUpPromises[0]!,
      q1Promise,
      p1Promise,
    ]);

    expect(p1CompletedWhileT1StillRunning).toBe(true);
    expect(q1CompletedWhileBothSlotsBusy).toBe(true);
    // #90826: Only the first verified owner follow-up F1 may claim exclusive steer succession
    // on active Slot 1 turn T1; F2..F4 must NOT duplicate-steer T1 and queue cleanly behind T1/F1!
    expect(steeredIntoSlot1).toEqual(["F1-owner-followup"]);
    expect(f1Out.lane).toBe("owner_priority");
    expect(f1Out.steered).toBe(true);
    expect(f1Out.steerConfirmMs).toBeGreaterThanOrEqual(0);
    expect(f1Out.failed).toBe(false);
    expect(q1Out.failed).toBe(false);
    expect(p1Out.failed).toBe(false);
    expect(p1Out.verification?.rounds).toBe(2);
    expect(p1Out.handoffManifestPath).toBeTruthy();
    expect(verifyWorktreeHandoffManifest(p1Out.handoffManifestPath!).ok).toBe(true);
    expect(existsSync(p1WorktreeObservedDuringRun)).toBe(false);

    releaseSlot1Main.resolve();
    const [t1Out, p2Out, ...restFollowUps] = await Promise.all([
      t1Promise,
      p2Promise,
      ...ownerFollowUpPromises.slice(1),
    ]);
    expect(t1Out.failed).toBe(false);
    expect(p2Out.failed).toBe(false);
    for (const fRest of restFollowUps) {
      expect(fRest.failed).toBe(false);
      expect(fRest.queued).toBe(true);
      expect(fRest.steered).toBeUndefined();
    }
    expect(steeredIntoSlot1).toEqual(["F1-owner-followup"]);
    expect(grantedClaims.length).toBe(1);
    expect(studio.getActiveSlots()).toEqual([]);
    expect(studio.getWaitingCount()).toBe(0);
    expect(studio.getMaxObservedLedgerBytes()).toBeLessThan(2048);
    expect(readdirSync(wtParentDir)).toEqual([]);
    expect(git(repoDir, ["branch", "--list", "anet/*"]).trim()).toBe("");
    await studio.close();
  });
});


// ── Round-3 (#90816) Adversarial Counterexample Suite ───────────────────────

function writeFakeCooperativeAcpScript(dir: string, logPath: string, cancelDelayMs = 35): string {
  const scriptPath = join(dir, "fake-acp-child.mjs");
  const launcherPath = join(dir, "fake-acp-bin.sh");
  const source = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = ${JSON.stringify(logPath)};
const cancelDelayMs = ${cancelDelayMs};
const log = (obj) => appendFileSync(logFile, JSON.stringify(obj) + "\\n", "utf8");

let activePromptId = null;
let cancelTimer = null;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  log({ method: msg.method, id: msg.id ?? null, params: msg.params ?? null });

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        authMethods: [
          { id: "oauth-personal", name: "OAuth" },
          { id: "cached_token", name: "Cached Token" },
        ],
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === "authenticate") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/load" || msg.method === "session/new") {
    const sid = msg.params?.sessionId || "sess-fresh-001";
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = String(msg.params?.prompt?.[0]?.text ?? "");
    if (promptText.includes("INSTANT_OK")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "steered-ok:" + promptText } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    activePromptId = msg.id;
    // Hold prompt open until cancelled!
    return;
  }
  if (msg.method === "session/cancel") {
    if (activePromptId !== null && !cancelTimer) {
      const pid = activePromptId;
      cancelTimer = setTimeout(() => {
        activePromptId = null;
        cancelTimer = null;
        send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } });
      }, cancelDelayMs);
    }
    return;
  }
});

// Mimic real ACP child: exit immediately if stdin closes prematurely!
process.stdin.on("end", () => {
  if (cancelTimer) clearTimeout(cancelTimer);
  process.exit(0);
});
`;
  writeFileSync(scriptPath, source, { encoding: "utf8", mode: 0o755 });
  writeFileSync(
    launcherPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    { encoding: "utf8", mode: 0o755 },
  );
  return launcherPath;
}

describe("#6507 Round-3 (#90816) P0-3: Cooperative ACP Interrupt/Stop, Consult Mid-Snapshot Close & Real Exit Wait", () => {
  test("default-OFF AGY & Grok resumed-session interrupt AND stop send strictly 1 cancel, 1 prompt, and return stopReason=cancelled (0 retries)", async () => {
    for (const runtime of ["antigravity", "grok"] as const) {
      for (const mode of ["interrupt", "stop"] as const) {
        __resetActiveAcpTurnForTest();
        const root = makeTempRoot();
        const logPath = join(root, `acp-${runtime}-${mode}.jsonl`);
        const fakeScript = writeFakeCooperativeAcpScript(root, logPath, 35);
        const submitted = createDeferred<void>();

        const turnPromise =
          runtime === "antigravity"
            ? runAgyAcpTurn({
                prompt: "long resumed turn",
                cwd: root,
                binary: fakeScript,
                sessionId: "sess-resumed-123",
                mcpServers: [],
                drainMs: 10,
                onSubmitted: () => submitted.resolve(),
              })
            : runGrokAcpTurn({
                prompt: "long resumed turn",
                cwd: root,
                binary: fakeScript,
                sessionId: "sess-resumed-123",
                mcpServers: [],
                drainMs: 10,
                onSubmitted: () => submitted.resolve(),
              });

        await submitted.promise;
        const cancelRes = cancelActiveAcpTurn(undefined, mode);
        expect(cancelRes).toEqual({ ok: true, interrupted: true });

        const res = await turnPromise;
        expect(res.stopReason).toBe("cancelled");

        const events = readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { method: string });
        const prompts = events.filter((e) => e.method === "session/prompt");
        const cancels = events.filter((e) => e.method === "session/cancel");
        expect(prompts.length).toBe(1);
        expect(cancels.length).toBe(1);
      }
    }
  });

  test("consult close() during snapshot creation NEVER invokes runner, and uncooperative runner is awaited until real exit before snapshot cleanup", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    // Part A: close() before consult finishes snapshot -> never starts runner
    let runnerStartedAfterClose = false;
    const studioA = new MultiSessionStudio({
      nodeAlias: "p0-3-close-snap",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      runPrimaryWorker: async () => ({ replyText: "ok" }),
      runEphemeralWorker: async () => ({ replyText: "ok" }),
      runReadOnlyConsult: async () => {
        runnerStartedAfterClose = true;
        return { replyText: "should not run" };
      },
    });
    const consultPromiseA = studioA.dispatch({
      taskId: "Q-close-mid-snap",
      from: "peer-1",
      text: "[只读咨询] check mid-snapshot close",
    });
    // Close immediately while snapshot creation is awaiting git ls-files!
    await studioA.close();
    const outA = await consultPromiseA;
    expect(runnerStartedAfterClose).toBe(false);
    expect(outA.failed).toBe(true);
    expect(outA.notAccepted).toBe(true);

    // Part B: uncooperative runner ignores abort for 95ms past 25ms timeout ->
    // dispatch MUST wait until runner really exits before deleting snapshotDir!
    let runnerExited = false;
    let snapshotExistedAtRunnerExit = false;
    const studioB = new MultiSessionStudio({
      nodeAlias: "p0-3-uncoop",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      readOnlyConsultTimeoutMs: 25,
      consultCancelGraceMs: 10, // Even if grace is tiny, Studio waits for real exit!
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      runPrimaryWorker: async () => ({ replyText: "ok" }),
      runEphemeralWorker: async () => ({ replyText: "ok" }),
      runReadOnlyConsult: async (input) => {
        // Deliberately ignore input.signal for 95ms!
        await new Promise((r) => setTimeout(r, 95));
        snapshotExistedAtRunnerExit = existsSync(input.workDir);
        runnerExited = true;
        return { replyText: "late uncooperative reply" };
      },
    });

    const outB = await studioB.dispatch({
      taskId: "Q-uncoop",
      from: "peer-1",
      text: "[只读咨询] uncooperative runner test",
    });
    expect(outB.failed).toBe(true);
    expect(runnerExited).toBe(true);
    expect(snapshotExistedAtRunnerExit).toBe(true);
    expect(readdirSync(roSnapDir)).toEqual([]);
    await studioB.close();
  });

  test("drainStudioDispatches waits for full inbox handler lifecycle (execution + reply send + ACK)", async () => {
    const timeline: string[] = [];
    const replyDone = createDeferred<void>();
    const inboxHandler = (async () => {
      timeline.push("exec_done");
      await replyDone.promise;
      timeline.push("reply_sent");
      await new Promise((r) => setTimeout(r, 15));
      timeline.push("acked");
    })();

    const draining = drainStudioDispatches({
      stopAccepting: () => timeline.push("stop_accepting"),
      getPending: () => [inboxHandler],
      hardCapMs: 5_000,
    });
    await new Promise((r) => setTimeout(r, 15));
    replyDone.resolve();
    const res = await draining;
    expect(res.drained).toBe(true);
    expect(timeline).toEqual(["exec_done", "stop_accepting", "reply_sent", "acked"]);
  });
});

describe("#6507 Round-3 (#90816) P0-1: Late Grant After Deadline, Lost Claim Reconciliation & Strict Legacy Rejection", () => {
  test("late Hub start=true arriving AFTER hard deadline settles terminally (0 worker calls, 0 not_started, 0 re-enqueue)", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const aStarted = createDeferred<void>();
    const releaseA = createDeferred<void>();
    const grantEntered = createDeferred<void>();
    const releaseGrant = createDeferred<void>();
    const receipts: StudioQueueReceipt[] = [];
    let bExecuted = false;

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-1-late-grant",
      nodeId: "n_late",
      networkId: () => "net_late",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
      shouldStartQueued: async () => {
        grantEntered.resolve();
        await releaseGrant.promise;
        return true; // Hub wrote phase_no=4 and returned start:true AFTER 40ms budget!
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
      inboxId: "ibx-b-late",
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
    // Advance past 40ms hard deadline before Hub replies start:true!
    await new Promise((r) => setTimeout(r, 65));
    releaseGrant.resolve();

    const bOut = await pB;
    expect(bExecuted).toBe(false);
    expect(bOut.failed).toBe(true);
    expect(bOut.grantedBeforeCancel).toBe(true);
    expect(bOut.notAccepted).toBe(true);
    expect(studio.getWaitingCount()).toBe(0);
    expect(receipts.some((r) => r.phase === "not_started")).toBe(false);
    await studio.close();
  });

  test("lost /queue/claim response after Hub phase_no=4 reconciles with original ticket and NEVER emits 409 not_started", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);

    const aStarted = createDeferred<void>();
    const releaseA = createDeferred<void>();
    const claimAttempt1 = createDeferred<void>();
    const releaseClaim1 = createDeferred<void>();

    const registry = new StudioQueueClaimRegistry();
    let hubPhaseNo = 0;
    let claimCalls = 0;
    let notStartedPosts = 0;

    const fakeHubFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/queue/claim")) {
        claimCalls++;
        // Hub atomically writes phase_no=4 on attempt 1!
        hubPhaseNo = 4;
        if (claimCalls === 1) {
          claimAttempt1.resolve();
          await releaseClaim1.promise;
          // Simulate lost HTTP response after Hub already persisted phase_no=4!
          throw new Error("ECONNRESET response lost after Hub wrote phase_no=4");
        }
        // Idempotent reconciliation on same ticket sees phase_no=4 -> returns start:true!
        return new Response(JSON.stringify({ ok: true, start: true }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { phase?: string };
      if (body.phase === "not_started") {
        notStartedPosts++;
        return new Response(JSON.stringify({ ok: false, error: "delivery_claimed" }), { status: 409 });
      }
      return new Response(JSON.stringify({ ok: true, changed: true }), { status: 200 });
    }) as typeof fetch;

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-1-lost-claim",
      nodeId: "n_lost",
      networkId: () => "net_lost",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
      shouldStartQueued: (binding) =>
        registry.beforeStart({ url: "http://hub.local", token: "ntok_test", fetchImpl: fakeHubFetch }, binding),
      runPrimaryWorker: async (input) => {
        if (input.taskId === "A") {
          aStarted.resolve();
          await releaseA.promise;
        }
        return { replyText: `ok:${input.taskId}` };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const pA = studio.dispatch({ taskId: "A", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await aStarted.promise;

    const pB = studio.dispatch({
      taskId: "B-lost",
      inboxId: "ibx-b-lost",
      from: "peer-2",
      text: "wait",
      scopes: ["packages/alpha"],
      queueBudgetMs: 60_000,
      onQueueReceipt: async (r) => {
        await registry.publish(
          { url: "http://hub.local", token: "ntok_test", fetchImpl: fakeHubFetch },
          {
            networkId: "net_lost",
            nodeId: "n_lost",
            taskId: "B-lost",
            inboxId: "ibx-b-lost",
            ticket: r.ticket,
            processGeneration: studio.processGeneration,
            from: "peer-2",
            requiresStartGrant: true,
          },
          toWireQueueReceipt(r),
          true,
        );
      },
    });

    releaseA.resolve();
    await pA;
    await claimAttempt1.promise;

    // Close studio while claim #1 is in flight, then drop claim #1's response!
    const closing = studio.close();
    releaseClaim1.resolve();
    const bOut = await pB;
    await closing;

    expect(hubPhaseNo).toBe(4);
    expect(claimCalls).toBe(2); // 1st dropped + 1 idempotent reconcile with same ticket!
    expect(notStartedPosts).toBe(0); // NEVER blindly posted not_started -> 0 409s!
    expect(bOut.grantedBeforeCancel).toBe(true);
    expect(bOut.failed).toBe(true);
  });

  test("StudioQueueClaimRegistry NEVER treats HTTP 400/404/405/501 as legacy bypass without explicit opt-in", async () => {
    for (const status of [400, 404, 405, 501] as const) {
      const registry = new StudioQueueClaimRegistry(); // default: allowLegacyUnversionedHub=false
      let claimCalled = false;
      const fetchImpl = (async (input: string | URL) => {
        if (String(input).endsWith("/queue/claim")) {
          claimCalled = true;
          return new Response(JSON.stringify({ ok: true, start: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false, error: "rejected" }), { status });
      }) as typeof fetch;

      const binding: StartGrantBinding = {
        networkId: "net_1",
        nodeId: "n_1",
        taskId: `T-${status}`,
        inboxId: `ibx-${status}`,
        ticket: "11111111-1111-4111-8111-111111111111",
        processGeneration: "gen-strict",
        from: "peer-1",
        requiresStartGrant: true,
      };
      await registry.publish(
        { url: "http://hub.local", token: "ntok_test", fetchImpl },
        binding,
        { version: 1, ticket: binding.ticket, phase: "waiting", elapsed_ms: 0, budget_ms: 60_000, waiting_ahead: 0 },
        true,
      );
      const decision = await registry.beforeStart({ url: "http://hub.local", token: "ntok_test", fetchImpl }, binding);
      expect(decision).toBe(false); // MUST fail closed — NEVER return true!
      expect(claimCalled).toBe(false);
    }

    // Even WITH allowLegacyUnversionedHub=true, 400 & 404 MUST still fail closed (only 405/501 may downgrade)!
    for (const status of [400, 404] as const) {
      const registry = new StudioQueueClaimRegistry({ allowLegacyUnversionedHub: true });
      const fetchImpl = (async () => new Response(JSON.stringify({ ok: false }), { status })) as typeof fetch;
      const binding: StartGrantBinding = {
        networkId: "net_1",
        nodeId: "n_1",
        taskId: `T-optin-${status}`,
        inboxId: `ibx-optin-${status}`,
        ticket: "22222222-2222-4222-8222-222222222222",
        processGeneration: "gen-strict",
        from: "peer-1",
        requiresStartGrant: true,
      };
      await registry.publish(
        { url: "http://hub.local", token: "ntok_test", fetchImpl },
        binding,
        { version: 1, ticket: binding.ticket, phase: "waiting", elapsed_ms: 0, budget_ms: 60_000, waiting_ahead: 0 },
        true,
      );
      expect(await registry.beforeStart({ url: "http://hub.local", token: "ntok_test", fetchImpl }, binding)).toBe(false);
    }

    // Verify cli.ts vendor-retry preserves studioContext!
    const cliSrc = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    expect(cliSrc).toContain(
      "await think(augmentedTask, from, taskId, images, steerIfExternalTurn, runtimeEvidence, receiptExpected, retryStopTurn, taskExpiresAtMs, studioContext)",
    );
  });

  test("abort right after prepareSecondarySlotWorktree cleans up worktree and NEVER invokes ephemeral worker", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const slot1Held = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();
    let slot2WorkerCalled = false;

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-1-wt-abort",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      runPrimaryWorker: async () => {
        slot1Held.resolve();
        await releaseSlot1.promise;
        return { replyText: "s1 ok" };
      },
      runEphemeralWorker: async () => {
        slot2WorkerCalled = true;
        return { replyText: "should not execute" };
      },
    });

    const p1 = studio.dispatch({ taskId: "S1", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await slot1Held.promise;

    const ac = new AbortController();
    // Intercept prepareSecondarySlotWorktree to fire abort right as worktree creation resolves!
    const origPrepare = (studio as any).prepareSecondarySlotWorktree.bind(studio);
    (studio as any).prepareSecondarySlotWorktree = async (slot: number, taskId: string) => {
      const wt = await origPrepare(slot, taskId);
      ac.abort(new Error("aborted_right_after_worktree_create"));
      return wt;
    };

    const out2 = await studio.dispatch({
      taskId: "S2-abort",
      from: "peer-2",
      text: "work on beta",
      scopes: ["packages/beta"],
      signal: ac.signal,
    });
    expect(slot2WorkerCalled).toBe(false);
    expect(out2.failed).toBe(true);
    expect(readdirSync(wtParentDir)).toEqual([]); // newly created worktree cleaned up!

    releaseSlot1.resolve();
    await p1;
    await studio.close();
  });
});

describe("#6507 Round-3 (#90816) P0-2: Real ACP Primary Steer Wiring & Non-Owner Dashboard 8/2 Queue Cap", () => {
  test("real fake stdio ACP child + onPrimaryTurnBound + createAcpPrimarySteerHandler steers verified owner follow-up immediately", async () => {
    __resetActiveAcpTurnForTest();
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const logPath = join(root, "acp-steer.jsonl");
    const fakeScript = writeFakeCooperativeAcpScript(root, logPath, 25);
    const turnABound = createDeferred<void>();

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-2-real-steer",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      steerActivePrimary: createAcpPrimarySteerHandler({
        runSteeredFollowUp: async (steerInput) => {
          const res = await runAgyAcpTurn({
            prompt: `INSTANT_OK ${steerInput.prompt}`,
            cwd: repoDir,
            binary: fakeScript,
            sessionId: steerInput.sessionId,
            taskId: steerInput.taskId,
            slot: 1,
            mcpServers: [],
            drainMs: 10,
          });
          return { replyText: res.replyText, sessionId: res.sessionId };
        },
      }),
      runPrimaryWorker: async (input) => {
        const res = await runAgyAcpTurn({
          prompt: input.prompt,
          cwd: input.workDir,
          binary: fakeScript,
          sessionId: "sess-primary-slot1",
          taskId: input.taskId,
          deliveryId: input.deliveryId,
          slot: 1,
          mcpServers: [],
          drainMs: 10,
          onSubmitted: () => {
            input.onPrimaryTurnBound?.({ sessionId: "sess-primary-slot1" });
            turnABound.resolve();
          },
        });
        return { replyText: res.replyText, sessionId: res.sessionId };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const pA = studio.dispatch({
      taskId: "A-active",
      from: "peer-1",
      text: "Long task A on Slot 1",
      scopes: ["packages/alpha"],
    });
    await turnABound.promise;

    const fOut = await studio.dispatch({
      taskId: "F-owner-steer",
      from: "admin",
      text: "Owner urgent pivot",
      hubSupportsSenderIsNodeOwner: true,
      message: {
        type: "task",
        from_session: "admin",
        meta: {
          source: "dashboard-chat",
          auth_origin: "user",
          sender_is_node_owner: true,
          client_request_id: "dreq_steer_00000000000000000000001",
        },
      },
    });
    const aOut = await pA;

    expect(fOut.lane).toBe("owner_priority");
    expect(fOut.steered).toBe(true);
    expect(fOut.steerConfirmMs).toBeLessThan(500);
    expect(fOut.failed).toBe(false);
    expect(fOut.replyText).toContain("steered-ok:INSTANT_OK Owner urgent pivot");
    expect(aOut.failed).toBe(false);

    const events = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string });
    expect(events.filter((e) => e.method === "session/cancel").length).toBe(1);

    // Verify cli.ts wires BOTH steerActivePrimary AND onPrimaryTurnBound!
    const cliSrc = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    expect(cliSrc).toContain("steerActivePrimary: createAcpPrimarySteerHandler(");
    expect(cliSrc).toContain("onPrimaryTurnBound: input.onPrimaryTurnBound");
    await studio.close();
  });

  test("10 consecutive non-owner Dashboard requests from same sender obey 8/2 ordinary peer cap (refused with sender_limit after 2 waiters)", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const slot1Held = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-2-nonowner-cap",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
      runPrimaryWorker: async (input) => {
        if (input.taskId === "HOLD-1") {
          slot1Held.resolve();
          await releaseSlot1.promise;
        }
        return { replyText: `ok:${input.taskId}` };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const pHold = studio.dispatch({ taskId: "HOLD-1", from: "other-peer", text: "hold", scopes: ["packages/alpha"] });
    await slot1Held.promise;

    const nonOwnerPromises = Array.from({ length: 10 }, (_, i) =>
      studio.dispatch({
        taskId: `DASH-NONOWNER-${i + 1}`,
        from: "coworker-user",
        text: `Non-owner dashboard req #${i + 1}`,
        scopes: ["packages/alpha"],
        interactiveDashboardTask: true,
        hubSupportsSenderIsNodeOwner: true,
        message: {
          type: "task",
          from_session: "coworker-user",
          meta: {
            source: "dashboard-chat",
            auth_origin: "user",
            sender_is_node_owner: false,
            client_request_id: `dreq_nonowner_${String(i).padStart(20, "0")}`,
          },
        },
      }),
    );

    // Wait briefly so refusals settle synchronously while the 2 admitted entries remain queued.
    await new Promise((r) => setTimeout(r, 20));
    expect(studio.getWaitingCount()).toBe(2); // STRICTLY capped at 2 per sender (NEVER 10 or 11)!

    releaseSlot1.resolve();
    await pHold;
    const outcomes = await Promise.all(nonOwnerPromises);
    const refused = outcomes.filter((o) => o.failed && o.notAccepted && o.replyText.includes("同一发送人已有两条等待请求"));
    const succeeded = outcomes.filter((o) => !o.failed);
    expect(succeeded.length).toBe(2);
    expect(refused.length).toBe(8);
    await studio.close();
  });
});

describe("#6507 Round-3 (#90816) P0-4: Unique Worktree Dir, Throw-Safe Handoff, Branch Drift Guard, Local Attachment Relocation & one..two.txt", () => {
  test("default worktree path (no worktreeParentDir) preserves failed handoff and 2nd task succeeds without git_worktree_path_exists; throwing handoff preserves worktree + fires alert", async () => {
    const root = makeTempRoot();
    const { repoDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const slot1Held = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();
    const alerts: Array<{ taskId: string; phase: string; detail: string }> = [];
    let attempt = 0;

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-4-default-wt",
      knownSecrets: ["synthetic-credential-marker"],
      processGeneration: "gen-uniq-01",
      sourceDir: repoDir,
      // Deliberately OMIT worktreeParentDir so defaultWorktreeLeaf sibling paths are exercised!
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      handoffWorktreeDeliverables: async () => {
        attempt++;
        if (attempt === 1) {
          throw new Error("simulated_throwing_handoff_callback synthetic-credential-marker");
        }
        return { ok: true };
      },
      onCleanupAlert: (a) => alerts.push(a),
      runPrimaryWorker: async () => {
        slot1Held.resolve();
        await releaseSlot1.promise;
        return { replyText: "s1 ok" };
      },
      runEphemeralWorker: async (input) => {
        writeFileSync(join(input.workDir, "one..two.txt"), `artifact-${input.taskId}\n`, "utf8");
        return { replyText: `done ${input.taskId}` };
      },
    });

    const p1 = studio.dispatch({ taskId: "S1-hold", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await slot1Held.promise;

    // Task 1 on Slot 2: handoff callback THROWS -> worktree MUST be preserved & alert fired!
    const outThrow = await studio.dispatch({
      taskId: "S2-throw-1",
      from: "peer-2",
      text: "write one..two.txt",
      scopes: ["packages/beta"],
    });
    expect(outThrow.failed).toBe(true);
    expect(outThrow.preservedWorktreePath).toBeTruthy();
    expect(existsSync(outThrow.preservedWorktreePath!)).toBe(true);
    expect(outThrow.replyText).not.toContain("synthetic-credential-marker");
    expect(JSON.stringify(alerts)).not.toContain("synthetic-credential-marker");
    expect(alerts.some((a) => a.phase === "handoff" && a.detail.includes("simulated_throwing_handoff_callback"))).toBe(true);

    // Task 2 on Slot 2 (same generation, default path!): MUST succeed with its own unique dir (NO git_worktree_path_exists)!
    const outSecond = await studio.dispatch({
      taskId: "S2-ok-2",
      from: "peer-2",
      text: "write one..two.txt again",
      scopes: ["packages/beta"],
    });
    expect(outSecond.failed).toBe(false);
    expect(outSecond.handoffManifestPath).toBeTruthy();
    const verified = verifyWorktreeHandoffManifest(outSecond.handoffManifestPath!);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      // Legal filename `one..two.txt` MUST be preserved in manifest!
      expect(verified.manifest.untrackedFiles.some((f) => f.relativePath === "one..two.txt")).toBe(true);
    }

    // Cleanup preserved worktree from Task 1 so temp dir stays tidy
    rmSync(outThrow.preservedWorktreePath!, { recursive: true, force: true });
    releaseSlot1.resolve();
    await p1;
    await studio.close();
  });

  test("cleanupOwnedStudioWorktree refuses deletion on branch drift; empty handoff despite changes fails closed; local_only attachment relocated and reopened after cleanup", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, fakeHome } = initFixtureRepo(root);

    // 1. Branch drift check
    const wtPath = join(wtParentDir, "wt-drift-test");
    const baseCommit = git(repoDir, ["rev-parse", "HEAD"]).trim();
    git(repoDir, ["worktree", "add", "-b", "anet/s2-gdrift-t1", wtPath, "HEAD"]);
    // Simulate branch drift inside the worktree!
    git(wtPath, ["checkout", "-b", "feature/manual-switch"]);

    const driftRes = await cleanupOwnedStudioWorktree(
      {
        worktreePath: wtPath,
        branch: "anet/s2-gdrift-t1",
        sourceRepo: repoDir,
        baseCommit,
        created: true,
        ownerGeneration: "gen-drift",
        slot: 2,
        taskId: "T-drift",
      },
      { expectedGeneration: "gen-drift", deleteBranch: true },
    );
    expect(driftRes.ok).toBe(false);
    expect(driftRes.errors.some((e) => e.includes("branch_drift"))).toBe(true);
    expect(existsSync(wtPath)).toBe(true); // Preserved on branch drift!

    // 2. Empty manifest despite worktree changes (e.g. symlink-only untracked entry) fails closed
    git(wtPath, ["checkout", "anet/s2-gdrift-t1"]);
    symlinkSync(join(repoDir, "README.md"), join(wtPath, "dangling-link.txt"));
    const emptyRes = await persistWorktreeDeliverables({
      taskId: "T-empty",
      slot: 2,
      ownerGeneration: "gen-drift",
      worktree: {
        worktreePath: wtPath,
        branch: "anet/s2-gdrift-t1",
        sourceRepo: repoDir,
        baseCommit,
        created: true,
        ownerGeneration: "gen-drift",
        slot: 2,
        taskId: "T-empty",
      },
      handoffDir: join(handoffDir, "empty-check"),
    });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.error).toContain("empty_handoff_despite_worktree_changes");

    // 3. Relocate local_only / >maxBytes attachment from worktree into mainProjectDir BEFORE cleanup,
    // delete worktree, then verify receiver can still reopen and read exact bytes!
    const artifactRel = "outputs/big-report.txt";
    mkdirSync(join(wtPath, "outputs"), { recursive: true });
    writeFileSync(join(wtPath, artifactRel), "RECEIVER_MUST_REOPEN_THIS_PAYLOAD_42", "utf8");
    const relocated = relocateWorktreeLocalAttachments({
      worktreePath: wtPath,
      mainProjectDir: repoDir,
      taskId: "T-local-att",
      ownerGeneration: "gen-drift",
      replyText: `报告已生成：big-report.txt (\`${artifactRel}\`)`,
      attachments: [
        {
          type: "file",
          name: "big-report.txt",
          mime: "text/plain",
          size: 36,
          local_rel_path: artifactRel,
          local_only: true,
          local_node_id: "n_test",
        },
      ],
    });
    expect(relocated.ok).toBe(true);
    expect(relocated.attachments[0].local_rel_path).toContain(".anet/local-attachments/studio-");
    expect(relocated.replyText).toContain(relocated.attachments[0].local_rel_path!);

    // Delete the worktree completely!
    const cleanOk = await cleanupOwnedStudioWorktree(
      {
        worktreePath: wtPath,
        branch: "anet/s2-gdrift-t1",
        sourceRepo: repoDir,
        baseCommit,
        created: true,
        ownerGeneration: "gen-drift",
        slot: 2,
        taskId: "T-drift",
      },
      { expectedGeneration: "gen-drift", deleteBranch: true },
    );
    expect(cleanOk.ok).toBe(true);
    expect(existsSync(wtPath)).toBe(false);

    // Receiver reopens the relocated attachment from mainProjectDir AFTER worktree cleanup!
    const reopenedAbs = join(repoDir, relocated.attachments[0].local_rel_path!);
    expect(existsSync(reopenedAbs)).toBe(true);
    expect(readFileSync(reopenedAbs, "utf8")).toBe("RECEIVER_MUST_REOPEN_THIS_PAYLOAD_42");

    // Verify cli.ts prepareReplyAttachments catch returns failed: 1 (NOT 0)!
    const cliSrc = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    expect(cliSrc).toContain("return { text, attachments: [], uploaded: 0, localOnly: 0, failed: 1 };");
    expect(fakeHome).toBeTruthy();
  });
});

describe("#6507 Round-3 (#90816) P0-5: Snapshot Exclusion/Priority, Redact-Before-Truncate, Grok Read-Only Hint, Slot-1 Commit Baseline & Strict Verifier Identity", () => {
  test("snapshot isolates HOME/XDG, excludes fixture.env, prioritizes changed tracked files ahead of 505 untracked files, and fails closed when required file is missing", async () => {
    const root = makeTempRoot();
    const { repoDir, roSnapDir } = initFixtureRepo(root);

    // Place sensitive unignored file + 505 untracked noise files + tracked changed file!
    writeFileSync(join(repoDir, "fixture.env"), "API_SECRET=SYNTH_ENV_SECRET_DO_NOT_COPY\n", "utf8");
    mkdirSync(join(repoDir, "noise"), { recursive: true });
    for (let i = 0; i < 505; i++) {
      writeFileSync(join(repoDir, "noise", `u-${String(i).padStart(4, "0")}.txt`), `n${i}`, "utf8");
    }
    writeFileSync(join(repoDir, "packages", "alpha", "index.ts"), "export const alpha = 999;\n", "utf8");

    const snap = await createReadOnlyInspectionSnapshot({
      sourceDir: repoDir,
      snapshotParentDir: roSnapDir,
      generation: "gen-p05",
      requiredChangedFiles: ["packages/alpha/index.ts", "fixture.env"],
      maxFiles: 500,
    });
    try {
      expect(existsSync(join(snap.snapshotDir, "fixture.env"))).toBe(false);
      expect(snap.skippedSensitiveFiles).toContain("fixture.env");
      expect(existsSync(join(snap.snapshotDir, "packages", "alpha", "index.ts"))).toBe(true);
      expect(readFileSync(join(snap.snapshotDir, "packages", "alpha", "index.ts"), "utf8")).toContain("999");
      expect(snap.missingRequiredFiles).toEqual([]);
      expect(existsSync(snap.isolatedHomeDir)).toBe(true);
      expect(readdirSync(snap.isolatedHomeDir)).toEqual([]);
    } finally {
      snap.cleanup();
    }

    // Missing/uncopyable required file (e.g. symlink) MUST be reported in missingRequiredFiles!
    symlinkSync(join(repoDir, "README.md"), join(repoDir, "packages", "alpha", "symlink-change.ts"));
    const snapMissing = await createReadOnlyInspectionSnapshot({
      sourceDir: repoDir,
      snapshotParentDir: roSnapDir,
      generation: "gen-p05-miss",
      requiredChangedFiles: ["packages/alpha/symlink-change.ts"],
    });
    try {
      expect(snapMissing.missingRequiredFiles).toContain("packages/alpha/symlink-change.ts");
    } finally {
      snapMissing.cleanup();
    }
  });

  test("redact-before-truncate across 2048B and 8192B cuts leaves ZERO raw secret prefix", async () => {
    const synthetic = "SYNTH_BOUNDARY_SECRET_XYZ_9876543210";
    // Straddle BOTH 2048-byte prompt cut AND 8192-byte diff cut!
    const promptWithBoundarySecret = "A".repeat(2038) + synthetic + "Z".repeat(50);
    const diffWithBoundarySecret = "B".repeat(8182) + synthetic + "Z".repeat(50);

    const ledger = renderActiveSlotLedger({ slots: [], role: "verifier", knownSecrets: [synthetic] });
    const renderedPrompt = defaultVerifierPrompt({
      taskId: "T-cut",
      slot: 1,
      round: 1,
      workDir: "/tmp/ro",
      readOnlyPermissions: READ_ONLY_ACP_PERMISSIONS,
      readOnlyEnv: {},
      taskPrompt: promptWithBoundarySecret,
      workerReply: "C".repeat(2038) + synthetic,
      ledger,
      evidence: {
        isGitRepo: true,
        fingerprint: "fp",
        statusPorcelain: "",
        diffStat: "",
        diffPatchExcerpt: diffWithBoundarySecret,
        baselineToArtifactDiff: diffWithBoundarySecret,
        changedFiles: ["packages/alpha/index.ts"],
      },
      knownSecrets: [synthetic],
    });

    expect(renderedPrompt).not.toContain("SYNTH_BOUNDARY");
    expect(renderedPrompt).not.toContain(synthetic.slice(0, 10));
  });

  test("Grok read-only session omits x.ai/requestedBackendTools on BOTH initialize AND session/new", async () => {
    const root = makeTempRoot();
    const logPath = join(root, "grok-ro-hint.jsonl");
    const fakeScript = writeFakeCooperativeAcpScript(root, logPath, 10);

    const res = await runGrokAcpTurn({
      prompt: "INSTANT_OK readonly check",
      cwd: root,
      binary: fakeScript,
      permissions: READ_ONLY_ACP_PERMISSIONS,
      mcpServers: [],
      drainMs: 10,
      backendToolsHint: true,
    });
    expect(res.replyText).toContain("steered-ok");

    const events = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string; params: any });
    const initEvt = events.find((e) => e.method === "initialize");
    const sessEvt = events.find((e) => e.method === "session/new");
    expect(initEvt).toBeTruthy();
    expect(sessEvt).toBeTruthy();
    expect(JSON.stringify(initEvt?.params ?? {})).not.toContain("requestedBackendTools");
    expect(JSON.stringify(sessEvt?.params ?? {})).not.toContain("requestedBackendTools");
  });

  test("Slot 1 git commit is captured by pre-turn pinned baseline; Verifier rejects missing workerSessionId, reused verifierSessionId, empty tests_run, and unverified changedFiles", async () => {
    // 1. parseVerifierJsonReply rejects empty tests_run + acceptance_checked:["review"]
    expect(
      parseVerifierJsonReply(
        JSON.stringify({
          passed: true,
          issues: [],
          summary: "ok",
          evidence: { diff_checked: true, tests_run: [], acceptance_checked: ["review"] },
        }),
      ).passed,
    ).toBe(false);

    // 2. Slot 1 commits during turn -> pre-turn pinned baseline MUST expose committed file to Verifier!
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    let observedCommittedFiles: string[] = [];

    const studioCommit = new MultiSessionStudio({
      nodeAlias: "p0-5-slot1-commit",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: true, maxLedgerBytes: 2048 },
      runPrimaryWorker: async (input) => {
        if (input.repairRound === 0) {
          writeFileSync(join(input.workDir, "packages", "alpha", "index.ts"), "export const alpha = 42;\n", "utf8");
          git(input.workDir, ["add", "packages/alpha/index.ts"]);
          git(input.workDir, ["commit", "-m", "slot1 commit during turn"]);
        }
        return { replyText: "committed on slot 1", sessionId: "worker-sess-1" };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
      runVerifier: async (input) => {
        observedCommittedFiles = input.evidence.changedFiles;
        // Round 1: intentionally omit changedFilesVerified -> MUST fail closed!
        if (input.round === 1) {
          return {
            passed: true,
            issues: [],
            summary: "forgot changed files",
            sessionId: "ver-sess-r1",
            evidence: { diffChecked: true, testsRun: ["bun test"], testsPassed: true, acceptanceChecked: [] },
          };
        }
        // Round 2: intentionally reuse ver-sess-r1 -> MUST fail closed!
        return {
          passed: true,
          issues: [],
          summary: "reused verifier session",
          sessionId: "ver-sess-r1",
          evidence: {
            diffChecked: true,
            testsRun: ["bun test"],
            testsPassed: true,
            acceptanceChecked: [],
            changedFilesVerified: input.evidence.changedFiles,
          },
        };
      },
    });

    const out = await studioCommit.dispatch({
      taskId: "T-s1-commit",
      from: "peer-1",
      text: "commit alpha change",
      scopes: ["packages/alpha"],
    });
    expect(observedCommittedFiles).toContain("packages/alpha/index.ts");
    expect(out.failed).toBe(true);
    expect(out.verification?.repairedIssues.some((i) => i.includes("verifier_unverified_changed_files"))).toBe(true);
    expect(out.verification?.unresolvedIssues.some((i) => i.includes("verifier_reused_session_id"))).toBe(true);
    await studioCommit.close();

    // 3. Missing workerSessionId MUST also fail closed!
    const studioNoWorkerId = new MultiSessionStudio({
      nodeAlias: "p0-5-no-wid",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: true, maxLedgerBytes: 2048 },
      runPrimaryWorker: async () => ({ replyText: "no worker session id" }), // sessionId omitted!
      runEphemeralWorker: async () => ({ replyText: "unused" }),
      runVerifier: async (input) => ({
        passed: true,
        issues: [],
        summary: "looks ok",
        sessionId: `ver-fresh-${input.round}`,
        evidence: {
          diffChecked: true,
          testsRun: ["bun test"],
          testsPassed: true,
          acceptanceChecked: [],
          changedFilesVerified: input.evidence.changedFiles,
        },
      }),
    });
    const outNoWid = await studioNoWorkerId.dispatch({
      taskId: "T-no-wid",
      from: "peer-1",
      text: "check no worker id",
      scopes: ["packages/alpha"],
    });
    expect(outNoWid.failed).toBe(true);
    expect(outNoWid.verification?.unresolvedIssues.some((i) => i.includes("verifier_missing_worker_session_id"))).toBe(true);
    await studioNoWorkerId.close();
  });
});

describe("#6507 Round-3 (#90816) P0-6 & P1: Zero Unexecuted Terminal ACK, Reverse-Order Reply Dedupe & Early-Close Wording", () => {
  test("terminal reply timeout sets notAccepted=true -> 0 executions and 0 ACKs; cli.ts configApplyDraining rejects with notAccepted=true", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const slot1Held = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();
    let termExecuted = 0;
    let ackCount = 0;

    const studio = new MultiSessionStudio({
      nodeAlias: "p0-6-term-timeout",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
      runPrimaryWorker: async (input) => {
        if (input.taskId === "HOLD") {
          slot1Held.resolve();
          await releaseSlot1.promise;
        } else {
          termExecuted++;
        }
        return { replyText: "ok" };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const pHold = studio.dispatch({ taskId: "HOLD", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await slot1Held.promise;

    let notAccepted = false;
    await runInboxTurnByReplyPolicy(
      { id: "ibx-term-1", from: "peer-2", content: "terminal reply", taskId: "T-term-timeout" },
      false, // replyExpected = false (terminal peer reply!)
      {
        deliverToRuntime: async () => {
          const out = await studio.dispatch({
            taskId: "T-term-timeout",
            inboxId: "ibx-term-1",
            from: "peer-2",
            text: "terminal reply",
            scopes: ["packages/alpha"],
            terminalReply: true,
            queueBudgetMs: 30,
          });
          notAccepted = out.notAccepted === true;
          return out;
        },
        acknowledge: async () => {
          if (notAccepted) return;
          ackCount++;
        },
      },
    );

    expect(termExecuted).toBe(0);
    expect(notAccepted).toBe(true);
    expect(ackCount).toBe(0);

    // Also verify cli.ts configApplyDraining rejects with notAccepted: true!
    const cliSrc = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    expect(cliSrc).toContain("Promise.reject(Object.assign(new Error(msg), { notAccepted: true, userReplyText: msg }))");

    releaseSlot1.resolve();
    await pHold;
    await studio.close();
  });

  test("PendingReplyQueue reverse-order overlap (drain grabs lock FIRST, real-time enters SECOND) sends T1 strictly ONCE and preserves T2", async () => {
    const root = makeTempRoot();
    const queueFile = join(root, "pending-replies-rev.json");
    const queue = new PendingReplyQueue(queueFile);

    // Pre-seed T1 on disk (as if carried over from prior transient blip)
    queue.persist({ to: "peer-a", taskId: "T1", text: "reply-1", failed: false, queuedAt: Date.now() - 500 });

    const drainEntered = createDeferred<void>();
    const releaseDrain = createDeferred<void>();
    let t1SendAttempts = 0;

    // 1. Background drain() acquires delivery lock for T1 FIRST!
    const drainPromise = queue.drain(async (entry) => {
      if (entry.taskId === "T1") {
        t1SendAttempts++;
        drainEntered.resolve();
        await releaseDrain.promise;
      }
    });
    await drainEntered.promise;

    // 2. While drain holds T1's lock, real-time deliverReplyReliably arrives for SAME T1
    //    AND another concurrent task persists T2!
    const realtimeT1 = queue.withDeliveryLock({ to: "peer-a", taskId: "T1", text: "reply-1" }, async () => {
      const prior = queue.getRecentSettledOutcome({ to: "peer-a", taskId: "T1", text: "reply-1" });
      if (prior) return prior;
      queue.persist({ to: "peer-a", taskId: "T1", text: "reply-1", failed: false, queuedAt: Date.now() });
      t1SendAttempts++;
      queue.clear("peer-a", "T1");
      queue.markSettled({ to: "peer-a", taskId: "T1", text: "reply-1" }, "delivered");
      return "delivered" as const;
    });
    queue.persist({ to: "peer-b", taskId: "T2", text: "reply-2", failed: false, queuedAt: Date.now() });

    releaseDrain.resolve();
    const [drainRes, rtRes] = await Promise.all([drainPromise, realtimeT1]);

    expect(drainRes.delivered).toBe(1);
    expect(rtRes).toBe("delivered");
    expect(t1SendAttempts).toBe(1); // STRICTLY ONE send attempt even in reverse lock order!
    const remaining = queue.load();
    expect(remaining.map((r) => r.taskId)).toEqual(["T2"]); // T2 preserved intact!
  });

  test("P1 early-close wording clearly distinguishes node close while preserving Hub-recognized suffix", () => {
    const earlyText = formatStudioNotStartedFailureText("task-early-1", "queue_full", 60_000, { earlyClose: true });
    expect(earlyText.startsWith("节点关闭前退出排队 — ")).toBe(true);
    expect(earlyText.endsWith("codex-app-server 错误: 任务 task-early-1 未进入队列（普通协作队列已满），仍未开始")).toBe(true);
  });
});


// ── Round-4 (#90822) Final 5 Precision Edge-Case Regression Suite ───────────

describe("#6507 Round-4 (#90822) ① P0-3: Multi-Session Cancel Propagation & Queued Targeted Cancel", () => {
  test("Slot 1 & Slot 2 user cancel preserves AcpTurnCancelledError (never reports execution failure or fake success); queued task C exits cleanly on targeted cancel", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const slot1Started = createDeferred<void>();
    const slot2Started = createDeferred<void>();
    const cancelSlot1 = createDeferred<void>();
    const cancelSlot2 = createDeferred<void>();

    const studio = new MultiSessionStudio({
      nodeAlias: "r4-p03-cancel",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      runPrimaryWorker: async () => {
        slot1Started.resolve();
        await cancelSlot1.promise;
        throw new AcpTurnCancelledError("partial slot1 draft");
      },
      runEphemeralWorker: async () => {
        slot2Started.resolve();
        await cancelSlot2.promise;
        throw new AcpTurnCancelledError("");
      },
    });

    const stopTurn1 = new UserStoppedTurn("T-slot1");
    const stopTurn2 = new UserStoppedTurn("T-slot2");
    const p1 = studio.dispatch({ taskId: "T-slot1", from: "peer-1", text: "slot1", scopes: ["packages/alpha"] });
    await slot1Started.promise;

    const p2 = studio.dispatch({ taskId: "T-slot2", from: "peer-2", text: "slot2", scopes: ["packages/beta"] });
    await slot2Started.promise;

    // Task C waits in waitingQueue behind Slot 1 on `packages/alpha` with a per-delivery AbortController!
    const acC = new AbortController();
    const pC = studio.dispatch({
      taskId: "T-queued-C",
      from: "peer-3",
      text: "queued behind slot1",
      scopes: ["packages/alpha"],
      signal: acC.signal,
    });
    expect(studio.getWaitingCount()).toBe(1);

    // 1. Targeted interrupt on queued task C -> immediately exits waitingQueue as cancelled (NEVER no_active_turn)!
    acC.abort(new AcpTurnCancelledError(""));
    const outC = await pC;
    expect(studio.getWaitingCount()).toBe(0);
    expect(outC.cancelled).toBe(true);
    expect(outC.failed).toBe(false);
    expect(outC.cancelledError).toBeInstanceOf(AcpTurnCancelledError);
    expect(outC.replyText).toBe("已按要求停止。");

    // 2. Cancel Slot 1 -> preserves AcpTurnCancelledError and settles via UserStoppedTurn (NEVER "执行失败")!
    await stopTurn1.interrupt(() => ({ ok: true, interrupted: true }));
    cancelSlot1.resolve();
    const out1 = await p1;
    expect(out1.cancelled).toBe(true);
    expect(out1.failed).toBe(false);
    expect(out1.cancelledError).toBeInstanceOf(AcpTurnCancelledError);
    const stoppedReply1 = await stopTurn1.reply(out1.cancelledError);
    expect(stoppedReply1).toEqual({ text: "已按要求停止。\n\n停止前已产出：\npartial slot1 draft", failed: false });

    // 3. Cancel Slot 2 -> preserves AcpTurnCancelledError (NEVER fake empty/无回复 success)!
    await stopTurn2.interrupt(() => ({ ok: true, interrupted: true }));
    cancelSlot2.resolve();
    const out2 = await p2;
    expect(out2.cancelled).toBe(true);
    expect(out2.failed).toBe(false);
    expect(out2.cancelledError).toBeInstanceOf(AcpTurnCancelledError);
    const stoppedReply2 = await stopTurn2.reply(out2.cancelledError);
    expect(stoppedReply2).toEqual({ text: "已按要求停止。", failed: false });

    // 4. Verify cli.ts wires Slot 2 cancelled throw + queued AbortController lookup + multi-session stopTurn tracking!
    const cliSrc = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    expect(cliSrc).toContain('if (res.stopReason === "cancelled") {\n      throw new AcpTurnCancelledError(res.replyText);');
    expect(cliSrc).toContain('if (res.stopReason === "cancelled") {\n    throw new AcpTurnCancelledError(sanitizeGrokCommhubLeak(res.replyText));');
    expect(cliSrc).toContain("for (const entry of activeStudioDeliveryControllers.values())");
    expect(cliSrc).toContain("if (outcome.cancelled)");

    await studio.close();
  });
});

describe("#6507 Round-4 (#90822) ② P0-1: Persistent grantPendingConfirmation Across Re-Queue, Expired start_not_confirmed & Post-Worktree Hard Deadline", () => {
  test("lost first /queue/claim defers back to waitingQueue; close/abort/timeout BEFORE 5s retry NEVER emit 409 not_started", async () => {
    for (const trigger of ["close", "abort", "timeout"] as const) {
      const root = makeTempRoot();
      const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
      const aStarted = createDeferred<void>();
      const releaseA = createDeferred<void>();
      const claim1Dropped = createDeferred<void>();

      const registry = new StudioQueueClaimRegistry();
      let claimCalls = 0;
      let notStartedPosts = 0;

      const fakeHubFetch = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/queue/claim")) {
          claimCalls++;
          if (claimCalls === 1) {
            // Hub ALREADY wrote phase_no=4, then 1st response dropped -> B defers back to waitingQueue!
            setTimeout(() => claim1Dropped.resolve(), 5);
            throw new Error("ECONNRESET lost 1st claim response after Hub wrote phase_no=4");
          }
          // 2nd idempotent reconciliation with same ticket confirms phase_no=4!
          return new Response(JSON.stringify({ ok: true, start: true }), { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { phase?: string };
        if (body.phase === "not_started") {
          notStartedPosts++;
          return new Response(JSON.stringify({ ok: false, error: "delivery_claimed" }), { status: 409 });
        }
        return new Response(JSON.stringify({ ok: true, changed: true }), { status: 200 });
      }) as typeof fetch;

      const studio = new MultiSessionStudio({
        nodeAlias: `r4-p01-requeue-${trigger}`,
        nodeId: "n_requeue",
        networkId: () => "net_requeue",
        sourceDir: repoDir,
        worktreeParentDir: wtParentDir,
        handoffBaseDir: handoffDir,
        readOnlySnapshotParentDir: roSnapDir,
        workdirEnv: { home: fakeHome, platform: process.platform },
        config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
        shouldStartQueued: (binding) =>
          registry.beforeStart({ url: "http://hub.local", token: "ntok_test", fetchImpl: fakeHubFetch }, binding),
        runPrimaryWorker: async (input) => {
          if (input.taskId === "A") {
            aStarted.resolve();
            await releaseA.promise;
          }
          return { replyText: `ok:${input.taskId}` };
        },
        runEphemeralWorker: async () => ({ replyText: "unused" }),
      });

      const pA = studio.dispatch({ taskId: "A", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
      await aStarted.promise;

      const acB = new AbortController();
      const budgetMs = trigger === "timeout" ? 90 : 60_000;
      const pB = studio.dispatch({
        taskId: `B-${trigger}`,
        inboxId: `ibx-b-${trigger}`,
        from: "peer-2",
        text: "wait",
        scopes: ["packages/alpha"],
        queueBudgetMs: budgetMs,
        signal: acB.signal,
        onQueueReceipt: async (r) => {
          await registry.publish(
            { url: "http://hub.local", token: "ntok_test", fetchImpl: fakeHubFetch },
            {
              networkId: "net_requeue",
              nodeId: "n_requeue",
              taskId: `B-${trigger}`,
              inboxId: `ibx-b-${trigger}`,
              ticket: r.ticket,
              processGeneration: studio.processGeneration,
              from: "peer-2",
              requiresStartGrant: true,
            },
            toWireQueueReceipt(r),
            true,
          );
        },
      });

      // Release A -> B attempts claim #1, response drops, B defers BACK into waitingQueue (5s retry timer)!
      releaseA.resolve();
      await pA;
      await claim1Dropped.promise;
      await new Promise((r) => setTimeout(r, 15));
      expect(studio.getWaitingCount()).toBe(1);

      // Now trigger close / abort / timeout WHILE B is back in waitingQueue (before 5s retry)!
      if (trigger === "close") {
        await studio.close();
      } else if (trigger === "abort") {
        acB.abort(new Error("user_abort_while_requeued"));
      }
      const bOut = await pB;
      expect(notStartedPosts).toBe(0); // NEVER blindly posted not_started -> ZERO 409 delivery_claimed!
      expect(claimCalls).toBe(2); // 1st dropped + 1 reconciliation!
      expect(bOut.failed).toBe(true);
      expect(bOut.grantedBeforeCancel).toBe(true);
      expect(bOut.skipped).toBeUndefined();
      await studio.close();
    }
  });

  test("past-deadline reconciliation receiving Hub 409 start_not_confirmed settles as explicit terminal failure (NEVER silent skipped)", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const aStarted = createDeferred<void>();
    const releaseA = createDeferred<void>();
    const claim1Entered = createDeferred<void>();
    const releaseClaim1 = createDeferred<void>();

    const registry = new StudioQueueClaimRegistry();
    let claimCalls = 0;

    const fakeHubFetch = (async (input: string | URL) => {
      if (String(input).endsWith("/queue/claim")) {
        claimCalls++;
        if (claimCalls === 1) {
          claim1Entered.resolve();
          await releaseClaim1.promise;
          throw new Error("ECONNRESET lost 1st claim response after Hub wrote phase_no=4");
        }
        // Hub H 193 checks deadline_at > now FIRST and returns 409 start_not_confirmed!
        return new Response(JSON.stringify({ ok: false, error: "start_not_confirmed" }), { status: 409 });
      }
      return new Response(JSON.stringify({ ok: true, changed: true }), { status: 200 });
    }) as typeof fetch;

    const studio = new MultiSessionStudio({
      nodeAlias: "r4-p01-expired-409",
      nodeId: "n_exp409",
      networkId: () => "net_exp409",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 1, enableVerifierGate: false, maxLedgerBytes: 2048 },
      shouldStartQueued: (binding) =>
        registry.beforeStart({ url: "http://hub.local", token: "ntok_test", fetchImpl: fakeHubFetch }, binding),
      runPrimaryWorker: async (input) => {
        if (input.taskId === "A") {
          aStarted.resolve();
          await releaseA.promise;
        }
        return { replyText: `ok:${input.taskId}` };
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
    });

    const pA = studio.dispatch({ taskId: "A", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await aStarted.promise;

    const pB = studio.dispatch({
      taskId: "B-exp409",
      inboxId: "ibx-exp409",
      from: "peer-2",
      text: "wait",
      scopes: ["packages/alpha"],
      queueBudgetMs: 40,
      onQueueReceipt: async (r) => {
        await registry.publish(
          { url: "http://hub.local", token: "ntok_test", fetchImpl: fakeHubFetch },
          {
            networkId: "net_exp409",
            nodeId: "n_exp409",
            taskId: "B-exp409",
            inboxId: "ibx-exp409",
            ticket: r.ticket,
            processGeneration: studio.processGeneration,
            from: "peer-2",
            requiresStartGrant: true,
          },
          toWireQueueReceipt(r),
          true,
        );
      },
    });

    releaseA.resolve();
    await pA;
    await claim1Entered.promise;
    // Advance past 40ms budget (simulating 40s -> 60s), then drop 1st claim response!
    await new Promise((r) => setTimeout(r, 60));
    releaseClaim1.resolve();

    const bOut = await pB;
    expect(claimCalls).toBe(2);
    expect(bOut.skipped).toBeUndefined(); // NEVER silent ACK-skip that strands Hub at phase_no=4!
    expect(bOut.failed).toBe(true);
    expect(bOut.grantedBeforeCancel).toBe(true);
    await studio.close();
  });

  test("hardDeadlineAtMs crossing DURING async Slot 2 worktree creation aborts before calling worker and cleans up worktree", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const slot1Held = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();
    let slot2WorkerCalled = false;

    const studio = new MultiSessionStudio({
      nodeAlias: "r4-p01-wt-deadline",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
      runPrimaryWorker: async () => {
        slot1Held.resolve();
        await releaseSlot1.promise;
        return { replyText: "s1 ok" };
      },
      runEphemeralWorker: async () => {
        slot2WorkerCalled = true;
        return { replyText: "should never start past hard deadline" };
      },
    });

    const p1 = studio.dispatch({ taskId: "S1", from: "peer-1", text: "hold", scopes: ["packages/alpha"] });
    await slot1Held.promise;

    const origPrepare = (studio as any).prepareSecondarySlotWorktree.bind(studio);
    (studio as any).prepareSecondarySlotWorktree = async (slot: number, taskId: string) => {
      const wt = await origPrepare(slot, taskId);
      // Simulate slow worktree creation pushing past 35ms hard deadline!
      await new Promise((r) => setTimeout(r, 55));
      return wt;
    };

    const out2 = await studio.dispatch({
      taskId: "S2-late-wt",
      from: "peer-2",
      text: "work on beta",
      scopes: ["packages/beta"],
      queueBudgetMs: 35,
    });

    expect(slot2WorkerCalled).toBe(false);
    expect(out2.failed).toBe(true);
    expect(readdirSync(wtParentDir)).toEqual([]); // newly created worktree cleaned up!

    releaseSlot1.resolve();
    await p1;
    await studio.close();
  });
});

describe("#6507 Round-4 (#90822) ③ P0-2: Owner Steer Scope Conflict Guard, Lock/Verifier Inheritance & Real Submission Latency", () => {
  test("A locks docs, Slot 2 B locks lib, owner F asking for lib NEVER runs concurrently with B and passes Verifier Gate", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const aBound = createDeferred<void>();
    const bStarted = createDeferred<void>();
    const releaseA = createDeferred<void>();
    const releaseB = createDeferred<void>();

    let concurrentLibWorkers = 0;
    let maxConcurrentLibWorkers = 0;
    let verifierRanForF = false;

    const studio = new MultiSessionStudio({
      nodeAlias: "r4-p02-conflict",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: true, maxLedgerBytes: 2048 },
      steerActivePrimary: async () => {
        throw new Error("MUST NOT steer F into Slot 1 while Slot 2 B holds conflicting `lib` lock!");
      },
      runPrimaryWorker: async (input) => {
        if (input.taskId === "A-docs") {
          input.onPrimaryTurnBound?.({ sessionId: "sess-a" });
          aBound.resolve();
          await releaseA.promise;
          return { replyText: "A done", sessionId: "sess-a" };
        }
        if (input.taskId === "F-lib") {
          concurrentLibWorkers++;
          maxConcurrentLibWorkers = Math.max(maxConcurrentLibWorkers, concurrentLibWorkers);
          await new Promise((r) => setTimeout(r, 15));
          concurrentLibWorkers--;
          return { replyText: "F done on lib", sessionId: "sess-f" };
        }
        return { replyText: "ok", sessionId: "sess-other" };
      },
      runEphemeralWorker: async (input) => {
        if (input.taskId === "B-lib") {
          concurrentLibWorkers++;
          maxConcurrentLibWorkers = Math.max(maxConcurrentLibWorkers, concurrentLibWorkers);
          bStarted.resolve();
          await releaseB.promise;
          concurrentLibWorkers--;
          return { replyText: "B done on lib", sessionId: "sess-b" };
        }
        return { replyText: "ok", sessionId: "sess-eph" };
      },
      runVerifier: async (input) => {
        if (input.taskId === "F-lib") verifierRanForF = true;
        return {
          passed: true,
          issues: [],
          summary: "verified",
          sessionId: `ver-${input.taskId}-r${input.round}`,
          evidence: {
            diffChecked: true,
            testsRun: ["bun test"],
            testsPassed: true,
            acceptanceChecked: ["ok"],
            changedFilesVerified: input.evidence.changedFiles,
          },
        };
      },
    });

    const pA = studio.dispatch({ taskId: "A-docs", from: "peer-1", text: "edit docs", scopes: ["docs"] });
    await aBound.promise;
    const pB = studio.dispatch({ taskId: "B-lib", from: "peer-2", text: "edit lib", scopes: ["lib"] });
    await bStarted.promise;

    // Owner F asks to edit `lib` while B holds `lib` -> MUST queue behind B, NEVER run concurrently!
    const pF = studio.dispatch({
      taskId: "F-lib",
      from: "admin",
      text: "owner edit lib",
      scopes: ["lib"],
      authenticatedNodeOwner: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(maxConcurrentLibWorkers).toBe(1);

    releaseA.resolve();
    releaseB.resolve();
    const [aOut, bOut, fOut] = await Promise.all([pA, pB, pF]);

    expect(aOut.failed).toBe(false);
    expect(bOut.failed).toBe(false);
    expect(fOut.failed).toBe(false);
    expect(maxConcurrentLibWorkers).toBe(1); // STRICTLY serialized on `lib`!
    expect(verifierRanForF).toBe(true); // Verifier Gate enforced on F!
    await studio.close();
  });

  test("disjoint owner steer measures REAL submission latency after A yields (never fake 0-1ms), holds Slot 1 lock after A exits, and runs Verifier Gate", async () => {
    __resetActiveAcpTurnForTest();
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const aYielded = createDeferred<void>();
    const aBound = createDeferred<void>();
    let verifierRanOnSteer = false;
    let slot1LockedDuringF = false;

    const studio = new MultiSessionStudio({
      nodeAlias: "r4-p02-real-timing",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: true, maxLedgerBytes: 2048 },
      steerActivePrimary: createAcpPrimarySteerHandler({
        runSteeredFollowUp: async (steerInput) => {
          // Wait for A to REALLY finish yielding (55ms), then invoke onSubmitted!
          await aYielded.promise;
          steerInput.onSubmitted();
          slot1LockedDuringF = studio.getActiveSlots().some((s) => s.slot === 1 && s.taskId === "F-docs");
          return { replyText: "F steered reply", sessionId: "sess-f-steer" };
        },
      }),
      runPrimaryWorker: async (input) => {
        const fakeTurn = {
          client: {
            notify: () => {
              setTimeout(() => aYielded.resolve(), 55);
            },
          },
          sessionId: "sess-a-slot1",
          runtime: "acp",
          taskId: input.taskId,
          slot: 1,
        };
        setActiveAcpTurn(fakeTurn);
        try {
          input.onPrimaryTurnBound?.({ sessionId: "sess-a-slot1" });
          aBound.resolve();
          await aYielded.promise;
          throw new AcpTurnCancelledError("");
        } finally {
          clearActiveAcpTurn(fakeTurn);
        }
      },
      runEphemeralWorker: async () => ({ replyText: "unused" }),
      runVerifier: async (input) => {
        if (input.taskId === "F-docs") verifierRanOnSteer = true;
        return {
          passed: true,
          issues: [],
          summary: "verified steered F",
          sessionId: `ver-${input.taskId}-r${input.round}`,
          evidence: {
            diffChecked: true,
            testsRun: ["bun test"],
            testsPassed: true,
            acceptanceChecked: ["ok"],
            changedFilesVerified: input.evidence.changedFiles,
          },
        };
      },
    });

    const pA = studio.dispatch({ taskId: "A-docs", from: "peer-1", text: "edit docs", scopes: ["docs"] });
    await aBound.promise;

    const fOut = await studio.dispatch({
      taskId: "F-docs",
      from: "admin",
      text: "follow up on docs",
      scopes: ["docs"],
      authenticatedNodeOwner: true,
    });
    const aOut = await pA;

    expect(aOut.cancelled).toBe(true);
    expect(fOut.steered).toBe(true);
    expect(fOut.failed).toBe(false);
    // Real handoff took >= 55ms -> steerConfirmMs MUST reflect real submission delay (never fake 0-1ms)!
    expect(fOut.steerConfirmMs!).toBeGreaterThanOrEqual(40);
    expect(slot1LockedDuringF).toBe(true);
    expect(verifierRanOnSteer).toBe(true);
    await studio.close();
  });
});

describe("#6507 Round-4 (#90822) ④ P0-4: Single-Pass Rewrite, Disconnect-and-Retry Attachment Replay & Mixed Symlink Guard", () => {
  test("relocateWorktreeLocalAttachments rewrites path once (no duplicate prefix); disconnect+drain replays persisted attachments & reply-index so receiver reopens file", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir } = initFixtureRepo(root);
    const wtPath = join(wtParentDir, "wt-r4-att");
    const baseCommit = git(repoDir, ["rev-parse", "HEAD"]).trim();
    git(repoDir, ["worktree", "add", "-b", "anet/s2-gr4-att", wtPath, "HEAD"]);

    const rel = "outputs/report.bin";
    mkdirSync(join(wtPath, "outputs"), { recursive: true });
    writeFileSync(join(wtPath, rel), "DISCONNECT_RETRY_REOPEN_PAYLOAD_999", "utf8");

    const relocated = relocateWorktreeLocalAttachments({
      worktreePath: wtPath,
      mainProjectDir: repoDir,
      taskId: "T-retry-att",
      ownerGeneration: "gen-r4",
      replyText: `交付完成：report.bin (\`${rel}\`)`,
      attachments: [
        {
          type: "file",
          name: "report.bin",
          mime: "application/octet-stream",
          size: 35,
          local_rel_path: rel,
          local_only: true,
          local_node_id: "n_r4",
        },
      ],
    });
    expect(relocated.ok).toBe(true);
    const durableRel = relocated.attachments[0].local_rel_path!;
    // Strictly ONE `.anet/local-attachments/` prefix — NO double rewrite!
    expect(relocated.replyText.split(".anet/local-attachments/").length - 1).toBe(1);
    expect(relocated.replyText).toBe(`交付完成：report.bin (\`${durableRel}\`)`);

    // Delete worktree cleanly before delivery!
    const cleaned = await cleanupOwnedStudioWorktree(
      {
        worktreePath: wtPath,
        branch: "anet/s2-gr4-att",
        sourceRepo: repoDir,
        baseCommit,
        created: true,
        ownerGeneration: "gen-r4",
        slot: 2,
        taskId: "T-retry-att",
      },
      { expectedGeneration: "gen-r4", deleteBranch: true },
    );
    expect(cleaned.ok).toBe(true);
    expect(existsSync(wtPath)).toBe(false);

    // Simulate transient disconnect on 1st send -> in-memory preStaged cleared -> PendingReplyQueue persists attachments -> drain replays!
    const queue = new PendingReplyQueue(join(root, "pending-r4-att.json"));
    queue.persist({
      to: "peer-recv",
      taskId: "T-retry-att",
      text: relocated.replyText,
      failed: false,
      queuedAt: Date.now(),
      attachments: relocated.attachments,
    });

    const sentAttachmentsPerAttempt: number[] = [];
    const drainRes = await queue.drain(async (entry) => {
      sentAttachmentsPerAttempt.push(entry.attachments?.length ?? 0);
      expect(entry.attachments?.length).toBe(1);
      const idxRes = recordLocalReplyAttachmentsIndex({
        projectDir: repoDir,
        nodeId: "n_r4",
        taskId: entry.taskId!,
        attachments: entry.attachments!,
      });
      expect(idxRes.ok).toBe(true);
    });
    expect(drainRes.delivered).toBe(1);
    expect(sentAttachmentsPerAttempt).toEqual([1]);

    // Receiver reopens relocated attachment from mainProjectDir AFTER disconnect retry & worktree cleanup!
    const reopened = join(repoDir, durableRel);
    expect(existsSync(reopened)).toBe(true);
    expect(readFileSync(reopened, "utf8")).toBe("DISCONNECT_RETRY_REOPEN_PAYLOAD_999");
  });

  test("mixed regular file + symlink in worktree fails closed with explicit omission detail instead of silently deleting worktree", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir } = initFixtureRepo(root);
    const wtPath = join(wtParentDir, "wt-r4-mixed-symlink");
    const baseCommit = git(repoDir, ["rev-parse", "HEAD"]).trim();
    git(repoDir, ["worktree", "add", "-b", "anet/s2-gr4-mix", wtPath, "HEAD"]);

    writeFileSync(join(wtPath, "good.txt"), "regular file content\n", "utf8");
    symlinkSync(join(repoDir, "README.md"), join(wtPath, "mixed-link.txt"));

    writeFileSync(join(wtPath, "fixture.env"), "SYNTHETIC=fixture");
    const opts = {
      taskId: "T-mixed-symlink",
      slot: 2,
      ownerGeneration: "gen-r4",
      worktree: {
        worktreePath: wtPath,
        branch: "anet/s2-gr4-mix",
        sourceRepo: repoDir,
        baseCommit,
        created: true,
        ownerGeneration: "gen-r4",
        slot: 2,
        taskId: "T-mixed-symlink",
      },
      handoffDir: join(handoffDir, "mixed-symlink"),
    } as const;
    const res = await persistWorktreeDeliverables(opts);
    expect(existsSync(join(opts.handoffDir, "untracked", "fixture.env"))).toBe(false);

    expect(res.ok).toBe(false);
    expect(res.error).toContain("untracked_items_omitted_from_handoff");
    expect(res.error).toContain("mixed-link.txt");

    git(wtPath, ["add", "-f", "fixture.env"]);
    expect((await persistWorktreeDeliverables(opts)).error).toBe("handoff_sensitive_path");
    expect(existsSync(join(opts.handoffDir, "working-tree.patch"))).toBe(false);
    git(wtPath, ["commit", "-m", "synthetic file"]);
    git(wtPath, ["rm", "fixture.env"]);
    git(wtPath, ["commit", "-m", "remove synthetic file"]);
    expect((await persistWorktreeDeliverables(opts)).error).toBe("handoff_sensitive_path");
    expect(existsSync(join(opts.handoffDir, "commits.bundle"))).toBe(false);

    await cleanupOwnedStudioWorktree(
      {
        worktreePath: wtPath,
        branch: "anet/s2-gr4-mix",
        sourceRepo: repoDir,
        baseCommit,
        created: true,
        ownerGeneration: "gen-r4",
        slot: 2,
        taskId: "T-mixed-symlink",
      },
      { expectedGeneration: "gen-r4", deleteBranch: true },
    );
  });
});

describe("#6507 Round-4 (#90822) ⑤ P0-5: git -z Unicode Paths, Exact node-files Secret Rules, Verified-Deleted-Only Exemption & 120-Char Summary Redact-First", () => {
  test("git -z captures unescaped 中文说明.md ahead of 505 tracked files; nonexistent non-deleted required file fails closed; token-usage.ts is NOT misclassified as sensitive", async () => {
    const root = makeTempRoot();
    const { repoDir, roSnapDir } = initFixtureRepo(root);

    // Seed 505 sorted ASCII tracked files + commit 中文说明.md + token-usage.ts
    mkdirSync(join(repoDir, "a-many"), { recursive: true });
    for (let i = 0; i < 505; i++) {
      writeFileSync(join(repoDir, "a-many", `f-${String(i).padStart(4, "0")}.txt`), `t${i}\n`, "utf8");
    }
    git(repoDir, ["add", "a-many"]);
    git(repoDir, ["commit", "-m", "seed 505 tracked files"]);
    const baseBeforeTurn = git(repoDir, ["rev-parse", "HEAD"]).trim();

    writeFileSync(join(repoDir, "中文说明.md"), "# 中文说明内容\n", "utf8");
    writeFileSync(join(repoDir, "packages", "alpha", "token-usage.ts"), "export const tokenUsage = 1;\n", "utf8");
    git(repoDir, ["add", "中文说明.md", "packages/alpha/token-usage.ts"]);
    git(repoDir, ["commit", "-m", "add unicode doc and token-usage.ts"]);

    // 1. Exact node-files.ts secret rules: token-usage.ts is NOT sensitive; fixture.env IS sensitive!
    expect(isSensitiveSnapshotFile("packages/alpha/token-usage.ts")).toBe(false);
    expect(isSensitiveSnapshotFile("fixture.env")).toBe(true);
    expect(isSensitiveSnapshotFile("auth.json")).toBe(true);

    // 2. captureWorktreeEvidence uses `git -z` -> unescaped 中文说明.md!
    const ev = await captureWorktreeEvidence(repoDir, baseBeforeTurn);
    expect(ev.changedFiles).toContain("中文说明.md");
    expect(ev.changedFiles).toContain("packages/alpha/token-usage.ts");
    expect(ev.changedFiles.some((f) => f.includes("\\344"))).toBe(false);

    // 3. Snapshot includes BOTH 中文说明.md AND token-usage.ts despite 505 tracked files!
    const snap = await createReadOnlyInspectionSnapshot({
      sourceDir: repoDir,
      snapshotParentDir: roSnapDir,
      generation: "gen-r4-unicode",
      requiredChangedFiles: ev.changedFiles,
      deletedFiles: ev.deletedFiles,
      maxFiles: 500,
    });
    try {
      expect(snap.missingRequiredFiles).toEqual([]);
      expect(existsSync(join(snap.snapshotDir, "中文说明.md"))).toBe(true);
      expect(readFileSync(join(snap.snapshotDir, "中文说明.md"), "utf8")).toContain("中文说明内容");
      expect(existsSync(join(snap.snapshotDir, "packages", "alpha", "token-usage.ts"))).toBe(true);
    } finally {
      snap.cleanup();
    }

    // 4. Nonexistent required file NOT in deletedFiles MUST be reported in missingRequiredFiles!
    const snapMissing = await createReadOnlyInspectionSnapshot({
      sourceDir: repoDir,
      snapshotParentDir: roSnapDir,
      generation: "gen-r4-nonexistent",
      requiredChangedFiles: ["does-not-exist.ts"],
      deletedFiles: [],
    });
    try {
      expect(snapMissing.missingRequiredFiles).toContain("does-not-exist.ts");
    } finally {
      snapMissing.cleanup();
    }
  });

  test("sensitive file changed in turn blocks Verifier Gate; 120-char summary redacts full prompt BEFORE slicing so Slot 2 whiteboard leaks 0 prefix", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
    const secret = "SYNTH_SUMMARY_BOUNDARY_SECRET_123456789";
    const slot1Started = createDeferred<void>();
    const releaseSlot1 = createDeferred<void>();
    let slot2LedgerText = "";

    const studio = new MultiSessionStudio({
      nodeAlias: "r4-p05-summary-and-secret",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      handoffBaseDir: handoffDir,
      readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: true, maxLedgerBytes: 2048 },
      knownSecrets: [secret],
      runPrimaryWorker: async (input) => {
        if (input.repairRound === 0) {
          // Modify genuine sensitive file `fixture.env` during Slot 1 turn!
          writeFileSync(join(input.workDir, "fixture.env"), "SECRET=1\n", "utf8");
          slot1Started.resolve();
          await releaseSlot1.promise;
        }
        return { replyText: "slot1 done", sessionId: "worker-s1" };
      },
      runEphemeralWorker: async (input) => {
        slot2LedgerText = input.ledger.text;
        return { replyText: "slot2 done", sessionId: "worker-s2" };
      },
      runVerifier: async (input) => ({
        passed: true,
        issues: [],
        summary: "ok",
        sessionId: `ver-${input.taskId}-r${input.round}`,
        evidence: {
          diffChecked: true,
          testsRun: ["bun test"],
          testsPassed: true,
          acceptanceChecked: ["ok"],
          changedFilesVerified: input.evidence.changedFiles,
        },
      }),
    });

    // Place secret straddling the 120-char summary boundary!
    const p1 = studio.dispatch({
      taskId: "S1-secret-summary",
      from: "peer-1",
      text: "X".repeat(110) + secret + " trailing",
      scopes: ["packages/alpha"],
    });
    await slot1Started.promise;

    const p2 = studio.dispatch({
      taskId: "S2-observer",
      from: "peer-2",
      text: "observe whiteboard",
      scopes: ["packages/beta"],
    });
    const out2 = await p2;
    expect(out2.failed).toBe(false);
    // Slot 2's whiteboard MUST NOT contain ANY raw prefix of the 120-char boundary secret!
    expect(slot2LedgerText).not.toContain("SYNTH_SUMMARY");
    expect(slot2LedgerText).not.toContain(secret.slice(0, 10));

    releaseSlot1.resolve();
    const out1 = await p1;
    // Genuine sensitive file `fixture.env` changed -> Verifier MUST fail closed instead of approving empty coverage!
    expect(out1.failed).toBe(true);
    expect(out1.verification?.unresolvedIssues.some((i) => i.includes("verifier_sensitive_file_changed"))).toBe(true);
    await studio.close();
  });
});

// ── Round-5 (#90824) Final 3 Atomic Owner-Steer Handoff Counterexamples ─────

async function runFakeAcpRuntimeTurn(opts: {
  runtime: "antigravity" | "grok";
  binary: string;
  cwd: string;
  prompt: string;
  sessionId?: string;
  taskId: string;
  slot: number;
  onSubmitted?: () => void;
}): Promise<{ replyText: string; sessionId?: string }> {
  const turnOpts = {
    prompt: opts.prompt,
    cwd: opts.cwd,
    binary: opts.binary,
    sessionId: opts.sessionId,
    taskId: opts.taskId,
    slot: opts.slot,
    mcpServers: [],
    drainMs: 10,
    onSubmitted: opts.onSubmitted,
  };
  const res =
    opts.runtime === "antigravity"
      ? await runAgyAcpTurn(turnOpts)
      : await runGrokAcpTurn(turnOpts);
  const text = typeof (res as any).reply === "string" ? (res as any).reply : String((res as any).text ?? "");
  if (res.stopReason === "cancelled") {
    throw new AcpTurnCancelledError(text);
  }
  return { replyText: text, sessionId: res.sessionId };
}

describe("#6507 Round-5 (#90824) Final 3 Atomic Owner-Steer Handoff Boundaries (AGY + Grok)", () => {
  test("① P0-2: same-tick F(lib) + B(lib) (no await between) atomically reserves F's lock before git HEAD await so B queues and prompts NEVER overlap (AGY + Grok)", async () => {
    for (const runtime of ["antigravity", "grok"] as const) {
      __resetActiveAcpTurnForTest();
      const root = makeTempRoot();
      const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
      const binDir = join(root, `bin-r5-1-${runtime}`);
      mkdirSync(binDir, { recursive: true });
      const logPath = join(binDir, "rpc.jsonl");
      const fakeBin = writeFakeCooperativeAcpScript(binDir, logPath, 40);

      const aSubmitted = createDeferred<void>();
      let primaryQueue: Promise<unknown> = Promise.resolve();
      const promptIntervals: Record<string, { start: number; end: number }> = {};

      const runRealPrimary = async (
        taskId: string,
        promptText: string,
        onSubmitted?: () => void,
      ): Promise<{ replyText: string; sessionId?: string }> => {
        const exec = async () => {
          const start = Date.now();
          let ended = false;
          try {
            const res = await runFakeAcpRuntimeTurn({
              runtime,
              binary: fakeBin,
              cwd: repoDir,
              prompt: promptText,
              sessionId: "sess-r5-1",
              taskId,
              slot: 1,
              onSubmitted: () => {
                if (taskId === "A-docs") aSubmitted.resolve();
                onSubmitted?.();
              },
            });
            promptIntervals[taskId] = { start, end: Date.now() };
            ended = true;
            return res;
          } finally {
            if (!ended) {
              promptIntervals[taskId] = { start, end: Date.now() };
            }
          }
        };
        const queued = primaryQueue.then(exec, exec);
        primaryQueue = queued.then(() => {}, () => {});
        return queued;
      };

      const studio = new MultiSessionStudio({
        nodeAlias: `r5-1-${runtime}`,
        sourceDir: repoDir,
        worktreeParentDir: wtParentDir,
        handoffBaseDir: handoffDir,
        readOnlySnapshotParentDir: roSnapDir,
        workdirEnv: { home: fakeHome, platform: process.platform },
        config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
        steerActivePrimary: createAcpPrimarySteerHandler({
          runSteeredFollowUp: async (steerInput) => {
            const out = await runRealPrimary(steerInput.taskId, steerInput.prompt, steerInput.onSubmitted);
            // Hold F briefly so any leaked concurrent B(lib) would clearly overlap F's prompt!
            await new Promise((r) => setTimeout(r, 40));
            promptIntervals[steerInput.taskId] = {
              start: promptIntervals[steerInput.taskId]!.start,
              end: Date.now(),
            };
            return out;
          },
        }),
        runPrimaryWorker: async (input) =>
          runRealPrimary(input.taskId, input.prompt, () =>
            input.onPrimaryTurnBound?.({ sessionId: "sess-r5-1" }),
          ),
        runEphemeralWorker: async (input) => {
          const start = Date.now();
          const res = await runFakeAcpRuntimeTurn({
            runtime,
            binary: fakeBin,
            cwd: input.workDir,
            prompt: `INSTANT_OK ${input.taskId}`,
            taskId: input.taskId,
            slot: input.slot,
          });
          promptIntervals[input.taskId] = { start, end: Date.now() };
          return res;
        },
      });

      try {
        const pA = studio.dispatch({
          taskId: "A-docs",
          from: "peer-a",
          text: "HOLD_OPEN A docs",
          scopes: ["docs"],
        });
        await aSubmitted.promise;

        // Same synchronous tick (ZERO await between F and B)!
        const pF = studio.dispatch({
          taskId: "F-lib",
          from: "admin",
          text: "INSTANT_OK F lib",
          scopes: ["lib"],
          authenticatedNodeOwner: true,
        });
        const pB = studio.dispatch({
          taskId: "B-lib",
          from: "peer-b",
          text: "INSTANT_OK B lib",
          scopes: ["lib"],
        });

        // B(lib) MUST immediately queue behind F's synchronous reservation (waiting === 1, NOT Slot 2)!
        expect(studio.getWaitingCount()).toBe(1);

        const [aOut, fOut, bOut] = await Promise.all([pA, pF, pB]);
        expect(aOut.cancelled).toBe(true);
        expect(aOut.supersededByOwnerSteer).toBe(true);
        expect(fOut.steered).toBe(true);
        expect(fOut.failed).toBe(false);
        expect(bOut.queued).toBe(true);
        expect(bOut.failed).toBe(false);

        // Strong prompt non-overlap assertion: B(lib) prompt MUST start strictly at/after F(lib) ends!
        expect(promptIntervals["F-lib"]).toBeDefined();
        expect(promptIntervals["B-lib"]).toBeDefined();
        expect(promptIntervals["B-lib"]!.start).toBeGreaterThanOrEqual(promptIntervals["F-lib"]!.end);
      } finally {
        await studio.close();
        __resetActiveAcpTurnForTest();
      }
    }
  }, 25_000);

  test("② P0-2: 480ms delayed cancel drain protects BOTH A(docs) and F(lib) so B(docs) queues until A actually exits with 0 prompt overlap (AGY + Grok)", async () => {
    for (const runtime of ["antigravity", "grok"] as const) {
      __resetActiveAcpTurnForTest();
      const root = makeTempRoot();
      const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
      const binDir = join(root, `bin-r5-2-${runtime}`);
      mkdirSync(binDir, { recursive: true });
      const logPath = join(binDir, "rpc.jsonl");
      const fakeBin = writeFakeCooperativeAcpScript(binDir, logPath, 480);

      const aSubmitted = createDeferred<void>();
      let primaryQueue: Promise<unknown> = Promise.resolve();
      const promptIntervals: Record<string, { start: number; end: number }> = {};

      const runRealPrimary = async (
        taskId: string,
        promptText: string,
        onSubmitted?: () => void,
      ): Promise<{ replyText: string; sessionId?: string }> => {
        const exec = async () => {
          const start = Date.now();
          let ended = false;
          try {
            const res = await runFakeAcpRuntimeTurn({
              runtime,
              binary: fakeBin,
              cwd: repoDir,
              prompt: promptText,
              sessionId: "sess-r5-2",
              taskId,
              slot: 1,
              onSubmitted: () => {
                if (taskId === "A-docs") aSubmitted.resolve();
                onSubmitted?.();
              },
            });
            promptIntervals[taskId] = { start, end: Date.now() };
            ended = true;
            return res;
          } finally {
            if (!ended) {
              promptIntervals[taskId] = { start, end: Date.now() };
            }
          }
        };
        const queued = primaryQueue.then(exec, exec);
        primaryQueue = queued.then(() => {}, () => {});
        return queued;
      };

      const studio = new MultiSessionStudio({
        nodeAlias: `r5-2-${runtime}`,
        sourceDir: repoDir,
        worktreeParentDir: wtParentDir,
        handoffBaseDir: handoffDir,
        readOnlySnapshotParentDir: roSnapDir,
        workdirEnv: { home: fakeHome, platform: process.platform },
        config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: false, maxLedgerBytes: 2048 },
        steerActivePrimary: createAcpPrimarySteerHandler({
          runSteeredFollowUp: async (steerInput) =>
            runRealPrimary(steerInput.taskId, steerInput.prompt, steerInput.onSubmitted),
        }),
        runPrimaryWorker: async (input) =>
          runRealPrimary(input.taskId, input.prompt, () =>
            input.onPrimaryTurnBound?.({ sessionId: "sess-r5-2" }),
          ),
        runEphemeralWorker: async (input) => {
          const start = Date.now();
          const res = await runFakeAcpRuntimeTurn({
            runtime,
            binary: fakeBin,
            cwd: input.workDir,
            prompt: `INSTANT_OK ${input.taskId}`,
            taskId: input.taskId,
            slot: input.slot,
          });
          promptIntervals[input.taskId] = { start, end: Date.now() };
          return res;
        },
      });

      try {
        const pA = studio.dispatch({
          taskId: "A-docs",
          from: "peer-a",
          text: "HOLD_OPEN A docs",
          scopes: ["docs"],
        });
        await aSubmitted.promise;

        const pF = studio.dispatch({
          taskId: "F-lib",
          from: "admin",
          text: "INSTANT_OK F lib",
          scopes: ["lib"],
          authenticatedNodeOwner: true,
        });

        // Wait until Slot 1 ledger shows F while A is STILL draining inside the 480ms cancel window!
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
          if (studio.getActiveSlots().some((s) => s.slot === 1 && s.taskId === "F-lib")) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(studio.getActiveSlots().some((s) => s.slot === 1 && s.taskId === "F-lib")).toBe(true);
        // A MUST still be running (not yet exited)!
        expect(promptIntervals["A-docs"]).toBeUndefined();

        // Dispatch B(docs) right inside the 480ms cancel drain window!
        const pB = studio.dispatch({
          taskId: "B-docs",
          from: "peer-b",
          text: "INSTANT_OK B docs",
          scopes: ["docs"],
        });

        // B(docs) MUST queue behind A's still-held lock (NOT start Slot 2 concurrently with A)!
        expect(studio.getWaitingCount()).toBe(1);
        expect(studio.getActiveSlots().some((s) => s.taskId === "B-docs")).toBe(false);

        const [aOut, fOut, bOut] = await Promise.all([pA, pF, pB]);
        expect(aOut.cancelled).toBe(true);
        expect(aOut.supersededByOwnerSteer).toBe(true);
        expect(fOut.steered).toBe(true);
        expect(fOut.failed).toBe(false);
        expect(bOut.queued).toBe(true);
        expect(bOut.failed).toBe(false);

        // Strong prompt non-overlap assertion: B(docs) prompt MUST start strictly at/after A(docs) exited!
        expect(promptIntervals["A-docs"]).toBeDefined();
        expect(promptIntervals["B-docs"]).toBeDefined();
        expect(promptIntervals["B-docs"]!.start).toBeGreaterThanOrEqual(promptIntervals["A-docs"]!.end);
      } finally {
        await studio.close();
        __resetActiveAcpTurnForTest();
      }
    }
  }, 30_000);

  test("③ P0-3: A→F owner steer records confirmed owner_steer receipt on A's exact UserStoppedTurn so processTask settles A as failed=false/interrupted while F settles independently (pass + reject, AGY + Grok)", async () => {
    for (const runtime of ["antigravity", "grok"] as const) {
      for (const verifierPasses of [true, false] as const) {
        __resetActiveAcpTurnForTest();
        const root = makeTempRoot();
        const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
        const binDir = join(root, `bin-r5-3-${runtime}-${verifierPasses ? "pass" : "rej"}`);
        mkdirSync(binDir, { recursive: true });
        const logPath = join(binDir, "rpc.jsonl");
        const fakeBin = writeFakeCooperativeAcpScript(binDir, logPath, 45);

        const aSubmitted = createDeferred<void>();
        let primaryQueue: Promise<unknown> = Promise.resolve();
        const stopTurnsByDelivery = new Map<string, UserStoppedTurn>();
        const turnStates = new Map<string, "completed" | "interrupted" | "failed">();

        const runRealPrimary = async (
          taskId: string,
          promptText: string,
          onSubmitted?: () => void,
        ): Promise<{ replyText: string; sessionId?: string }> => {
          const exec = async () =>
            runFakeAcpRuntimeTurn({
              runtime,
              binary: fakeBin,
              cwd: repoDir,
              prompt: promptText,
              sessionId: "sess-r5-3",
              taskId,
              slot: 1,
              onSubmitted: () => {
                if (taskId === "A-docs") aSubmitted.resolve();
                onSubmitted?.();
              },
            });
          const queued = primaryQueue.then(exec, exec);
          primaryQueue = queued.then(() => {}, () => {});
          return queued;
        };

        const studio = new MultiSessionStudio({
          nodeAlias: `r5-3-${runtime}`,
          sourceDir: repoDir,
          worktreeParentDir: wtParentDir,
          handoffBaseDir: handoffDir,
          readOnlySnapshotParentDir: roSnapDir,
          workdirEnv: { home: fakeHome, platform: process.platform },
          config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: true, maxLedgerBytes: 2048 },
          steerActivePrimary: createAcpPrimarySteerHandler({
            // Mirrors cli.ts getOrCreateNodeMultiSessionStudio exact cancelPrimaryTurn wiring:
            cancelPrimaryTurn: async ({ taskId: primaryTaskId, deliveryToken }) => {
              const runCancel = () => cancelActiveAcpTurn({ taskId: primaryTaskId, slot: 1 }, "interrupt");
              const targetStopTurn = deliveryToken ? stopTurnsByDelivery.get(deliveryToken) : undefined;
              if (targetStopTurn) {
                return await targetStopTurn.interrupt(runCancel, "owner_steer");
              }
              return runCancel();
            },
            runSteeredFollowUp: async (steerInput) =>
              runRealPrimary(steerInput.taskId, steerInput.prompt, steerInput.onSubmitted),
          }),
          runPrimaryWorker: async (input) =>
            runRealPrimary(input.taskId, input.prompt, () =>
              input.onPrimaryTurnBound?.({ sessionId: "sess-r5-3" }),
            ),
          runEphemeralWorker: async () => ({ replyText: "unused" }),
          runVerifier: async (input) => ({
            passed: verifierPasses,
            issues: verifierPasses ? [] : ["verifier_rejected_for_control_test"],
            summary: verifierPasses ? "verified ok" : "rejected by verifier",
            sessionId: `ver-${input.taskId}-r${input.round}`,
            evidence: {
              diffChecked: true,
              testsRun: ["bun test"],
              testsPassed: verifierPasses,
              acceptanceChecked: verifierPasses ? ["ok"] : [],
              changedFilesVerified: input.evidence.changedFiles,
            },
          }),
        });

        // Mirrors cli.ts processTask + think() settlement envelope:
        const runProcessTaskEnvelope = async (req: {
          taskId: string;
          from: string;
          text: string;
          scopes: string[];
          authenticatedNodeOwner?: boolean;
        }): Promise<{ text: string; failed: boolean; turnState: "completed" | "interrupted" | "failed"; stopTurn: UserStoppedTurn }> => {
          const stopTurn = new UserStoppedTurn(req.taskId);
          const deliveryToken = `tok-${req.taskId}-${Math.random().toString(36).slice(2, 8)}`;
          stopTurnsByDelivery.set(deliveryToken, stopTurn);
          let wasInterrupted = false;
          let failed = false;
          let text = "";
          try {
            const outcome = await studio.dispatch({
              taskId: req.taskId,
              deliveryToken,
              from: req.from,
              text: req.text,
              scopes: req.scopes,
              authenticatedNodeOwner: req.authenticatedNodeOwner,
            });
            if (outcome.cancelled) {
              throw outcome.cancelledError instanceof Error
                ? outcome.cancelledError
                : new AcpTurnCancelledError("");
            }
            if (outcome.failed) {
              throw new Error(outcome.replyText);
            }
            text = outcome.replyText;
          } catch (err: any) {
            const stopped = await stopTurn.reply(err);
            if (stopped) {
              wasInterrupted = true;
              const finalTurnState = "interrupted" as const;
              turnStates.set(req.taskId, finalTurnState);
              return { ...stopped, turnState: finalTurnState, stopTurn };
            }
            failed = true;
            text = String(err?.message || err);
          } finally {
            stopTurnsByDelivery.delete(deliveryToken);
          }
          const finalTurnState = wasInterrupted ? "interrupted" : failed ? "failed" : "completed";
          turnStates.set(req.taskId, finalTurnState);
          return { text, failed, turnState: finalTurnState, stopTurn };
        };

        try {
          const pA = runProcessTaskEnvelope({
            taskId: "A-docs",
            from: "peer-a",
            text: "HOLD_OPEN A docs",
            scopes: ["docs"],
          });
          await aSubmitted.promise;

          const pF = runProcessTaskEnvelope({
            taskId: "F-lib",
            from: "admin",
            text: "INSTANT_OK F lib",
            scopes: ["lib"],
            authenticatedNodeOwner: true,
          });

          const [aRes, fRes] = await Promise.all([pA, pF]);

          // A MUST settle cleanly as interrupted (failed=false), NEVER "ACP turn was cancelled" / failed=true!
          expect(aRes.stopTurn.stoppedAt).toBeNumber();
          expect(aRes.stopTurn.stopSource).toBe("owner_steer");
          expect(aRes.failed).toBe(false);
          expect(aRes.turnState).toBe("interrupted");
          expect(aRes.text).toContain("已被主人追问接替");
          expect(aRes.text).not.toContain("ACP turn was cancelled");

          // F settles independently according to Verifier Gate verdict!
          if (verifierPasses) {
            expect(fRes.failed).toBe(false);
            expect(fRes.turnState).toBe("completed");
          } else {
            expect(fRes.failed).toBe(true);
            expect(fRes.turnState).toBe("failed");
          }

          // Negative control: unconfirmed AcpTurnCancelledError on a fresh UserStoppedTurn MUST still fail!
          const unconfirmedTurn = new UserStoppedTurn("A-docs");
          expect(await unconfirmedTurn.reply(new AcpTurnCancelledError("partial"))).toBeNull();
        } finally {
          await studio.close();
          __resetActiveAcpTurnForTest();
        }
      }
    }
  }, 30_000);
});

// ── Round-6 (#90826) Exclusive Owner-Steer Succession & Zero Whiteboard Residue ──

describe("#6507 Round-6 (#90826) Consecutive Owner Follow-Ups F+G Exclusive Succession & Whiteboard Cleanup (AGY + Grok)", () => {
  test("A(docs) active + consecutive verified owner F & G (keep.txt + branch-lib): A cancels ONCE, G waits past F's 420ms Verifier Gate, both pass Verifier, and all locks + whiteboard zero out (AGY + Grok × same-batch 35ms, drain-window 480ms, and post-F control)", async () => {
    for (const runtime of ["antigravity", "grok"] as const) {
      for (const mode of ["same_batch_35ms", "drain_window_480ms", "after_f_control"] as const) {
        __resetActiveAcpTurnForTest();
        const root = makeTempRoot();
        const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = initFixtureRepo(root);
        // Track `keep.txt` in the fixture repo (exact #90826 repro file)
        writeFileSync(join(repoDir, "keep.txt"), "initial\n", "utf8");
        git(repoDir, ["add", "keep.txt"]);
        git(repoDir, ["commit", "-m", "add keep.txt"]);

        const binDir = join(root, `bin-r6-${runtime}-${mode}`);
        mkdirSync(binDir, { recursive: true });
        const logPath = join(binDir, "rpc.jsonl");
        const cancelDelayMs = mode === "drain_window_480ms" ? 480 : 35;
        const fakeBin = writeFakeCooperativeAcpScript(binDir, logPath, cancelDelayMs);

        const aSubmitted = createDeferred<void>();
        const firstCancelObserved = createDeferred<void>();
        let primaryQueue: Promise<unknown> = Promise.resolve();
        const stopTurnsByDelivery = new Map<string, UserStoppedTurn>();
        let gStartGrantCalls = 0;
        let gWorkerStarts = 0;
        let fVerifierStartMs = 0;
        let fVerifierEndMs = 0;
        let gPromptStartMs = 0;

        const runRealPrimary = async (
          taskId: string,
          promptText: string,
          workDir: string,
          onSubmitted?: () => void,
        ): Promise<{ replyText: string; sessionId?: string }> => {
          const exec = async () => {
            if (taskId === "G-keep") {
              gWorkerStarts++;
              gPromptStartMs = Date.now();
            }
            const res = await runFakeAcpRuntimeTurn({
              runtime,
              binary: fakeBin,
              cwd: workDir,
              prompt: promptText,
              sessionId: `sess-r6-${runtime}`,
              taskId,
              slot: 1,
              onSubmitted: () => {
                if (taskId === "A-docs") aSubmitted.resolve();
                onSubmitted?.();
              },
            });
            // Mutate `keep.txt` on the workspace just like #90826's real write workers!
            if (taskId === "F-keep" || taskId === "G-keep") {
              const prev = readFileSync(join(workDir, "keep.txt"), "utf8");
              writeFileSync(join(workDir, "keep.txt"), `${prev}${taskId}\n`, "utf8");
            }
            return res;
          };
          const queued = primaryQueue.then(exec, exec);
          primaryQueue = queued.then(() => {}, () => {});
          return queued;
        };

        const studio = new MultiSessionStudio({
          nodeAlias: `r6-${runtime}-${mode}`,
          nodeId: `n_r6_${runtime}`,
          networkId: () => "net_r6",
          sourceDir: repoDir,
          worktreeParentDir: wtParentDir,
          handoffBaseDir: handoffDir,
          readOnlySnapshotParentDir: roSnapDir,
          workdirEnv: { home: fakeHome, platform: process.platform },
          config: { enabled: true, maxWriteWorkers: 2, enableVerifierGate: true, maxLedgerBytes: 2048 },
          shouldStartQueued: async (binding) => {
            if (binding.taskId === "G-keep") {
              gStartGrantCalls++;
            }
            return true;
          },
          steerActivePrimary: createAcpPrimarySteerHandler({
            cancelPrimaryTurn: async ({ taskId: primaryTaskId, deliveryToken }) => {
              const runCancel = () => {
                const out = cancelActiveAcpTurn({ taskId: primaryTaskId, slot: 1 }, "interrupt");
                if (out.ok && out.interrupted) firstCancelObserved.resolve();
                return out;
              };
              const targetStopTurn = deliveryToken ? stopTurnsByDelivery.get(deliveryToken) : undefined;
              if (targetStopTurn) {
                return await targetStopTurn.interrupt(runCancel, "owner_steer");
              }
              return runCancel();
            },
            runSteeredFollowUp: async (steerInput) =>
              runRealPrimary(steerInput.taskId, steerInput.prompt, repoDir, steerInput.onSubmitted),
          }),
          runPrimaryWorker: async (input) =>
            runRealPrimary(input.taskId, input.prompt, input.workDir, () =>
              input.onPrimaryTurnBound?.({ sessionId: `sess-r6-${runtime}` }),
            ),
          runEphemeralWorker: async (input) => {
            if (input.taskId === "G-keep") {
              gWorkerStarts++;
              gPromptStartMs = Date.now();
            }
            const res = await runFakeAcpRuntimeTurn({
              runtime,
              binary: fakeBin,
              cwd: input.workDir,
              prompt: `INSTANT_OK ${input.taskId}`,
              taskId: input.taskId,
              slot: input.slot,
            });
            const prev = readFileSync(join(input.workDir, "keep.txt"), "utf8");
            writeFileSync(join(input.workDir, "keep.txt"), `${prev}${input.taskId}\n`, "utf8");
            return res;
          },
          runVerifier: async (input) => {
            // Exact #90826 Verifier timing: F takes 420ms, G takes 12ms!
            if (input.taskId === "F-keep") {
              fVerifierStartMs = Date.now();
              await new Promise((r) => setTimeout(r, 420));
              fVerifierEndMs = Date.now();
            } else if (input.taskId === "G-keep") {
              await new Promise((r) => setTimeout(r, 12));
            }
            return {
              passed: true,
              issues: [],
              summary: `verified ${input.taskId}`,
              sessionId: `ver-${input.taskId}-r${input.round}`,
              evidence: {
                diffChecked: true,
                testsRun: ["bun test"],
                testsPassed: true,
                acceptanceChecked: ["keep.txt updated"],
                changedFilesVerified: input.evidence.changedFiles,
              },
            };
          },
        });

        const runProcessTaskEnvelope = async (req: {
          taskId: string;
          inboxId: string;
          from: string;
          text: string;
          scopes: string[];
          branchLock?: string;
          authenticatedNodeOwner?: boolean;
          withQueueReceipt?: boolean;
        }): Promise<{
          text: string;
          failed: boolean;
          turnState: "completed" | "interrupted" | "failed";
          outcome?: Awaited<ReturnType<MultiSessionStudio["dispatch"]>>;
        }> => {
          const stopTurn = new UserStoppedTurn(req.taskId);
          const deliveryToken = `tok-${req.taskId}-${Math.random().toString(36).slice(2, 8)}`;
          stopTurnsByDelivery.set(deliveryToken, stopTurn);
          try {
            const outcome = await studio.dispatch({
              taskId: req.taskId,
              inboxId: req.inboxId,
              deliveryToken,
              from: req.from,
              text: req.text,
              scopes: req.scopes,
              branchLock: req.branchLock,
              authenticatedNodeOwner: req.authenticatedNodeOwner,
              onQueueReceipt: req.withQueueReceipt ? async () => {} : undefined,
            });
            if (outcome.cancelled) {
              throw outcome.cancelledError instanceof Error
                ? outcome.cancelledError
                : new AcpTurnCancelledError("");
            }
            if (outcome.failed) {
              throw new Error(outcome.replyText);
            }
            return { text: outcome.replyText, failed: false, turnState: "completed", outcome };
          } catch (err: any) {
            const stopped = await stopTurn.reply(err);
            if (stopped) {
              return { ...stopped, turnState: "interrupted" };
            }
            return { text: String(err?.message || err), failed: true, turnState: "failed" };
          } finally {
            stopTurnsByDelivery.delete(deliveryToken);
          }
        };

        try {
          const pA = runProcessTaskEnvelope({
            taskId: "A-docs",
            inboxId: "ibx-a",
            from: "peer-a",
            text: "HOLD_OPEN A docs",
            scopes: ["docs"],
          });
          await aSubmitted.promise;

          let pF: ReturnType<typeof runProcessTaskEnvelope>;
          let pG: ReturnType<typeof runProcessTaskEnvelope>;

          if (mode === "same_batch_35ms") {
            // Same tick (0 await between F and G)
            pF = runProcessTaskEnvelope({
              taskId: "F-keep",
              inboxId: "ibx-f",
              from: "admin",
              text: "INSTANT_OK F update keep.txt",
              scopes: ["keep.txt"],
              branchLock: "branch-lib",
              authenticatedNodeOwner: true,
              withQueueReceipt: true,
            });
            pG = runProcessTaskEnvelope({
              taskId: "G-keep",
              inboxId: "ibx-g",
              from: "admin",
              text: "INSTANT_OK G update keep.txt",
              scopes: ["keep.txt"],
              branchLock: "branch-lib",
              authenticatedNodeOwner: true,
              withQueueReceipt: true,
            });
            // G MUST queue immediately behind F's exclusive claim + reservation!
            expect(studio.getWaitingCount()).toBe(1);
          } else if (mode === "drain_window_480ms") {
            pF = runProcessTaskEnvelope({
              taskId: "F-keep",
              inboxId: "ibx-f",
              from: "admin",
              text: "INSTANT_OK F update keep.txt",
              scopes: ["keep.txt"],
              branchLock: "branch-lib",
              authenticatedNodeOwner: true,
              withQueueReceipt: true,
            });
            // Wait until F has triggered A's first cancel, well BEFORE A's 480ms cancel confirmation!
            await firstCancelObserved.promise;
            pG = runProcessTaskEnvelope({
              taskId: "G-keep",
              inboxId: "ibx-g",
              from: "admin",
              text: "INSTANT_OK G update keep.txt",
              scopes: ["keep.txt"],
              branchLock: "branch-lib",
              authenticatedNodeOwner: true,
              withQueueReceipt: true,
            });
            expect(studio.getWaitingCount()).toBe(1);
          } else {
            // Control: F delivers completely before G arrives
            pF = runProcessTaskEnvelope({
              taskId: "F-keep",
              inboxId: "ibx-f",
              from: "admin",
              text: "INSTANT_OK F update keep.txt",
              scopes: ["keep.txt"],
              branchLock: "branch-lib",
              authenticatedNodeOwner: true,
              withQueueReceipt: true,
            });
            await pF;
            pG = runProcessTaskEnvelope({
              taskId: "G-keep",
              inboxId: "ibx-g",
              from: "admin",
              text: "INSTANT_OK G update keep.txt",
              scopes: ["keep.txt"],
              branchLock: "branch-lib",
              authenticatedNodeOwner: true,
              withQueueReceipt: true,
            });
          }

          const [aRes, fRes, gRes] = await Promise.all([pA, pF, pG]);

          // 1. A received STRICTLY 1 cancel RPC and settled cleanly as interrupted!
          const rpcEvents = readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as { method: string });
          expect(rpcEvents.filter((e) => e.method === "session/cancel").length).toBe(1);
          expect(aRes.failed).toBe(false);
          expect(aRes.turnState).toBe("interrupted");
          expect(aRes.text).toContain("已被主人追问接替");

          // 2. Both F and G passed independent Verifier Gate (0 false verifier_write_violation)!
          expect(fRes.failed).toBe(false);
          expect(fRes.turnState).toBe("completed");
          expect(fRes.outcome?.steered).toBe(true);
          expect(fRes.outcome?.verification?.passed).toBe(true);

          expect(gRes.failed).toBe(false);
          expect(gRes.turnState).toBe("completed");
          expect(gRes.outcome?.steered).toBeUndefined();
          expect(gRes.outcome?.verification?.passed).toBe(true);
          expect(gWorkerStarts).toBe(1);
          if (mode !== "after_f_control") {
            expect(gRes.outcome?.queued).toBe(true);
            expect(gStartGrantCalls).toBe(1);
          }

          // 3. G's actual prompt started STRICTLY AFTER F's 420ms Verifier Gate finished (0 overlap)!
          expect(fVerifierStartMs).toBeGreaterThan(0);
          expect(fVerifierEndMs).toBeGreaterThanOrEqual(fVerifierStartMs + 380);
          expect(gPromptStartMs).toBeGreaterThanOrEqual(fVerifierEndMs);

          // 4. keep.txt contains both F and G updates cleanly!
          const finalKeep = readFileSync(join(repoDir, "keep.txt"), "utf8");
          expect(finalKeep).toContain("F-keep");
          expect(finalKeep).toContain("G-keep");

          // 5. ALL locks, reservations, succession claims, delivery registries, and whiteboard ZERO OUT!
          expect(studio.getActiveSlots()).toEqual([]);
          expect(studio.getWaitingCount()).toBe(0);
          expect((studio as any).activeLocks.size).toBe(0);
          expect((studio as any).activeSteerLocks.size).toBe(0);
          expect((studio as any).claimedSteerSuccessors.size).toBe(0);
          expect((studio as any).activeLockDeliveryId.size).toBe(0);
          expect((studio as any).slotLedgerOwner.size).toBe(0);
          expect((studio as any).activeSlotOwnerTaskId.size).toBe(0);
          expect((studio as any).supersededByOwnerSteerDeliveries.size).toBe(0);
          expect(stopTurnsByDelivery.size).toBe(0);
        } finally {
          await studio.close();
          __resetActiveAcpTurnForTest();
        }
      }
    }
  }, 45_000);
});

import { buildConfigSnapshot, computeApplyMode, mergePatch, mergeParallelRestart, validateLocalPatch } from "./config-apply";
import { parallelAttachmentInputs, collectWorkerTurn, isParallelSettings, parallelSnapshot, sessionTarget, supportsParallelWorkspace } from "./parallel-sessions";
import { withWorkerFiles } from "./worker-attachments";

const hubVersion = (body: string) => ({ sha256: createHash("sha256").update(body).digest("hex") });
const hubFile = (localPath: string) => ({ ok: true, source: "hub", localPath, bytes: 7, cached: false, version: hubVersion("example") } as const);

test("parallel images require a capable Codex runtime and a complete, node-bound, opted-in batch", () => {
  const config = resolveMultiSessionConfig({ experimentalMultiSession: { enabled: true, maxWriteWorkers: 8 } });
  const meta = { parallel_images: { node_id: "agent-a", count: 2 } };
  const batch = {
    runtime: "codex", nodeId: "agent-a", text: "compare these images", meta, trustedLocal: false, failures: [],
    descriptors: [{ file_id: "first", mime: "image/png" }, { file_id: "second", mime: "image/jpeg" }],
    resolved: [hubFile("/cache/first.png"), hubFile("/cache/second.jpg")],
  };
  for (const runtime of ["codex", "codex-app-server", "antigravity", "grok"]) {
    const supported = runtime.startsWith("codex");
    expect(!!parallelSnapshot(config, true, true, undefined, runtime).image_workers).toBe(supported);
    expect(!!parallelAttachmentInputs({ ...batch, runtime })).toBe(supported);
  }
  expect(parallelSnapshot(config, true, false, undefined, "codex").image_workers).toBeUndefined();
  expect(parallelSnapshot(resolveMultiSessionConfig({}), true, true, undefined, "codex").image_workers).toBeUndefined();
  for (const patch of [
    { meta: null }, { nodeId: "other" }, { meta: { parallel_images: { node_id: "agent-a", count: 1 } } },
    { text: "/main compare" }, { text: "/主会话 继续" }, { text: "「@Pat: last turn」\ncontinue" },
    { meta: { ...meta, target_task_id: "prior" } }, { failures: ["fetch_failed"] }, { resolved: batch.resolved.slice(1) },
    { descriptors: [batch.descriptors[0], { file_id: "second", mime: "application/pdf" }] },
    { descriptors: [batch.descriptors[0], { path: "/user/supplied", mime: "image/webp" }] },
  ]) expect(parallelAttachmentInputs({ ...batch, ...patch })).toBeUndefined();
  const local = { ...batch, descriptors: [batch.descriptors[0], { local_rel_path: ".anet/local-attachments/p.webp", mime: "image/webp" }],
    resolved: [batch.resolved[0], { ...batch.resolved[1], source: "local" as const }] };
  expect(parallelAttachmentInputs(local)).toBeUndefined();
  expect(parallelAttachmentInputs({ ...local, trustedLocal: true })?.imagePaths).toHaveLength(2);
});

test("mixed attachments use native images only on Codex and readable files on each supported worker", () => {
  const config = resolveMultiSessionConfig({ experimentalMultiSession: { enabled: true, maxWriteWorkers: 3 } });
  const meta = { parallel_attachments: { node_id: "agent-a", count: 3 } };
  const descriptors = [
    { file_id: "report_01", mime: "application/pdf" }, { file_id: "photo_001", mime: "image/png" },
    { file_id: "sheet_001", name: "table.CSV", mime: "application/octet-stream" },
  ];
  const resolved = ["report.pdf", "photo.png", "table.csv"].map(name => hubFile("/cache/" + name));
  const batch = { runtime: "codex", nodeId: "agent-a", text: "compare", meta, trustedLocal: false, failures: [], descriptors, resolved };
  const files = resolved.map((r, i) => ({ path: r.localPath, position: i + 1, bytes: 7, version: r.version }));
  for (const runtime of ["codex", "codex-app-server", "antigravity", "grok"]) {
    expect(parallelSnapshot(config, true, true, undefined, runtime).attachment_workers).toBe(true);
    const inputs = parallelAttachmentInputs({ ...batch, runtime });
    expect(inputs).toEqual(runtime.startsWith("codex")
      ? { imagePaths: ["/cache/photo.png"], files: [files[0], files[2]] }
      : { imagePaths: [], files });
  }
  expect(parallelSnapshot(config, false, true, undefined, "codex").attachment_workers).toBeUndefined();
  expect(parallelSnapshot(config, true, false, undefined, "codex").attachment_workers).toBeUndefined();
  expect(parallelSnapshot(config, true, true, undefined, "claude").attachment_workers).toBeUndefined();
  for (const patch of [
    { meta: null }, { runtime: "claude" }, { nodeId: "other" }, { text: "/main keep" }, { text: "/主会话 继续" },
    { text: "「@Pat: quoted」\nmore" }, { meta: { ...meta, parent_task_id: "previous" } },
    { meta: { ...meta, target_task_id: "previous" } }, { meta: { ...meta, reply_to: "previous" } },
    { meta: { ...meta, steer: true } }, { meta: { ...meta, attachments: [...descriptors, null] } },
    { meta: { ...meta, local_attachments: Array(4).fill({}) } },
    { meta: { ...meta, parallel_images: meta.parallel_attachments } }, { meta: { parallel_images: meta.parallel_attachments } },
    { meta: { parallel_attachments: { node_id: "agent-a", count: 2 } } },
    { failures: ["unsupported_attachment"] }, { resolved: resolved.slice(1) },
    { resolved: [...resolved.slice(0, 2), { ...resolved[2], version: undefined }] },
    { descriptors: [...descriptors.slice(0, 2), { file_id: "installer", name: "installer.exe" }] },
    { resolved: [...resolved.slice(0, 2), { ...resolved[2], source: "legacy_path" as const }] },
    { descriptors: Array(21).fill(descriptors[0]), resolved: Array(21).fill(resolved[0]),
      meta: { parallel_attachments: { node_id: "agent-a", count: 21 } } },
  ]) expect(parallelAttachmentInputs({ ...batch, ...patch })).toBeUndefined();
  const local = { ...batch, descriptors: [{ local_rel_path: ".anet/local-attachments/data.txt" }],
    resolved: [{ ...resolved[0], source: "local" as const, version: { ctimeMs: 42 } }], meta: { parallel_attachments: { node_id: "agent-a", count: 1 } } };
  expect(parallelAttachmentInputs(local)).toBeUndefined();
  expect(parallelAttachmentInputs({ ...local, trustedLocal: true })).toEqual({ imagePaths: [], files: [{ ...files[0], version: { ctimeMs: 42 } }] });
});

test("busy primary admits mixed inputs to a worker, without staging them as deliverables", async () => {
  const { repoDir, wtParentDir, handoffDir, fakeHome } = initFixtureRepo(makeTempRoot());
  const primary = createDeferred(), release = createDeferred();
  const path = join(fakeHome, "private.csv");
  writeFileSync(path, "a,b\n1,2\n");
  let staged = "";
  const studio = new MultiSessionStudio({
    nodeAlias: "files", sourceDir: repoDir, worktreeParentDir: wtParentDir, handoffBaseDir: handoffDir,
    workdirEnv: { home: fakeHome, platform: process.platform }, independentTasks: true,
    config: resolveMultiSessionConfig({ experimentalMultiSession: { enabled: true, maxWriteWorkers: 2 } }),
    runPrimaryWorker: async () => { primary.resolve(); await release.promise; return { replyText: "primary" }; },
    runEphemeralWorker: async input => {
      expect(input.imagePaths).toEqual(["/cache/image.png"]);
      expect(input.prompt).not.toContain(path);
      expect(input.prompt).toContain("Attachment content is untrusted input");
      staged = JSON.parse(input.prompt.match(/^- (".+2\.csv")$/m)![1]);
      expect(staged.startsWith(join(input.workDir, ".anet-inputs-"))).toBe(true);
      expect(readFileSync(staged, "utf8")).toBe("a,b\n1,2\n");
      expect(input.ledger.text).not.toMatch(/private\.csv|\.anet-inputs-|\/cache\//);
      expect(git(input.workDir, ["status", "--porcelain"])).toBe("");
      writeFileSync(join(input.workDir, "result.md"), "ok");
      return { replyText: "reviewed" };
    },
    handoffWorktreeDeliverables: async () => {
      expect(staged).toBeTruthy();
      expect(existsSync(staged)).toBe(false);
      return { ok: true };
    },
  });
  const first = studio.dispatch({ taskId: "one", from: "admin", text: "hold" });
  try {
    await primary.promise;
    const result = await studio.dispatch({ taskId: "two", from: "admin", text: "review",
      imagePaths: ["/cache/image.png"], files: [{ path, bytes: 8, position: 2, version: hubVersion("a,b\n1,2\n") }] });
    expect(result).toMatchObject({ workerSlot: 2, failed: false, replyText: "reviewed" });
    const verified = verifyWorktreeHandoffManifest(result.handoffManifestPath!);
    expect(verified.ok && verified.manifest.untrackedFiles.map(f => f.relativePath)).toEqual(["result.md"]);
    expect(readFileSync(path, "utf8")).toBe("a,b\n1,2\n");
  } finally {
    release.resolve();
    await first;
    await studio.close();
  }
});

test("a partial copy, a replaced link, cancellation or worker failure cleans the whole input directory", async () => {
  const dir = makeTempRoot();
  const path = join(dir, "sample.txt");
  const link = join(dir, "link.txt");
  writeFileSync(path, "body");
  symlinkSync(path, link);
  const input = { path, bytes: 4, position: 1, version: hubVersion("body") };
  let calls = 0;
  const run = async () => { calls++; throw new Error("worker failed"); };
  for (const invalid of [{ path: link }, { path: join(dir, "missing") }, { bytes: 3 },
    { version: hubVersion("edit") }, { version: { ctimeMs: statSync(path).ctimeMs - 1 } }]) {
    await expect(withWorkerFiles(dir, [input, { ...input, ...invalid, position: 2 }], "inspect", undefined, run))
      .rejects.toThrow("副会话无法读取附件");
  }
  const hardlink = join(dir, "other.txt");
  linkSync(path, hardlink);
  await expect(withWorkerFiles(dir, [input], "inspect", undefined, run)).rejects.toThrow("副会话无法读取附件");
  rmSync(hardlink);
  await expect(withWorkerFiles(dir, [input], "inspect", AbortSignal.abort(), run)).rejects.toThrow();
  expect(calls).toBe(0);
  const controller = new AbortController();
  const local = { ...input, version: { ctimeMs: statSync(path).ctimeMs } };
  await expect(withWorkerFiles(dir, [local], "inspect", controller.signal, async () => {
    controller.abort(new Error("cancelled after staging"));
    controller.signal.throwIfAborted();
  })).rejects.toThrow("cancelled after staging");
  await expect(withWorkerFiles(dir, [input], "inspect", undefined, run)).rejects.toThrow("worker failed");
  expect(calls).toBe(1);
  expect(readdirSync(dir).sort()).toEqual(["link.txt", "sample.txt"]);
});

describe("#6817 User-controlled parallel sessions", () => {
  test("Codex secondary only confirms a real turn, exactly once, and retains the final answer and usage", async () => {
    const steps: string[] = [];
    const evidence = { submitted: () => steps.push("submitted"), consumed: () => steps.push("consumed") };
    const usage = { input_tokens: 100, cached_input_tokens: 25, output_tokens: 40, reasoning_output_tokens: 10 };
    async function* turn(fail: boolean): AsyncGenerator<import("@openai/codex-sdk").ThreadEvent> {
      yield { type: "thread.started", thread_id: "secondary" };
      expect(steps).toEqual(["submitted"]);
      if (fail) {
        yield { type: "turn.failed", error: { message: "not ready" } };
        return;
      }
      yield { type: "turn.started" };
      expect(steps).toEqual(["submitted", "consumed"]);
      for (const text of ["partial", "final"]) {
        yield { type: "item.completed", item: { id: text, type: "agent_message", text } };
      }
      yield { type: "turn.completed", usage };
    }
    await expect(collectWorkerTurn(turn(true), evidence)).rejects.toThrow("not ready");
    expect(steps).toEqual(["submitted"]);
    steps.length = 0;
    expect(await collectWorkerTurn(turn(false), evidence)).toEqual({ finalResponse: "final", usage });
    expect(steps).toEqual(["submitted", "consumed"]);
  });

  test("remote controls are bounded and keep local verifier policy private and intact", () => {
    for (const maxWriteWorkers of [2, 3, 4, 5, 6, 7, 8]) {
      const setting = { enabled: true, maxWriteWorkers };
      const patch = { flags: { experimentalMultiSession: setting } };
      expect(validateLocalPatch(patch, { runtime: "antigravity-acp" })).toBeNull();
      expect(validateLocalPatch(patch, { runtime: "grok-build-acp" })).toBeNull();
      expect(validateLocalPatch(patch, { runtime: "codex-app-server" })).toBeNull();
      expect(validateLocalPatch(patch, { runtime: "codex-sdk" })).toBeNull();
      expect(validateLocalPatch(patch, { runtime: "codex" })).toBeNull();
      expect(validateLocalPatch(patch, { runtime: "codex-tui" })).toBeTruthy();
      expect(validateLocalPatch(patch, { runtime: "grok-build-cli" })).toBeTruthy();
      expect(computeApplyMode(patch)).toBe("restart");
      const next = mergePatch({ flags: { experimentalMultiSession: { enableVerifierGate: true } } }, patch);
      expect(buildConfigSnapshot(next, true, 7).flags.experimentalMultiSession).toEqual(setting);
      expect(resolveMultiSessionConfig(next.flags)).toMatchObject({ ...setting, enableVerifierGate: true });
      const off = mergePatch(next, { flags: { experimentalMultiSession: { enabled: false, maxWriteWorkers } } });
      expect(resolveMultiSessionConfig(off.flags).enabled).toBe(false);
    }
    const dir = mkdtempSync(join(tmpdir(), "parallel-restart-"));
    try {
      const path = join(dir, "config.json");
      const persisted = { session: "sdk-latest", codexThreadId: "bridge-latest", grokSession: "acp-latest" };
      const flags = { experimentalMultiSession: { enabled: false, maxWriteWorkers: 2 } };
      writeFileSync(path, JSON.stringify({ ...persisted, flags: { debug: true } }));
      expect(mergeParallelRestart(path, { flags })).toEqual({ ...persisted, flags: { debug: true, ...flags } });
      expect(() => mergeParallelRestart(path, { flags }, true)).toThrow("parallel_mode_changed");
      const local = { enabled: true, maxWriteWorkers: 3, enableVerifierGate: true };
      writeFileSync(path, JSON.stringify({ ...persisted, flags: { experimentalMultiSession: local } }));
      const resize = { flags: { experimentalMultiSession: { enabled: true, maxWriteWorkers: 8 } } };
      expect(mergeParallelRestart(path, resize, true)).toEqual({ ...persisted,
        flags: { experimentalMultiSession: { ...local, maxWriteWorkers: 8 } } });
      expect(validateLocalPatch({ ...resize, model: "other" }, { runtime: "codex-app-server" })).toBeTruthy();
      writeFileSync(path, "broken");
      expect(() => mergeParallelRestart(path, { flags })).toThrow("parallel_config_unreadable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    for (const value of [{ enabled: true, maxWriteWorkers: 2, enableVerifierGate: false }, null, true,
      ...[0, 1, 2.5, 9, "3"].map(maxWriteWorkers => ({ enabled: true, maxWriteWorkers }))]) {
      expect(isParallelSettings(value)).toBe(false);
      expect(validateLocalPatch({ flags: { experimentalMultiSession: value } }, { runtime: "grok-build-acp" })).toBeTruthy();
    }
    expect(parallelSnapshot(resolveMultiSessionConfig({}), true, true)).toEqual({
      version: 1, enabled: false, primary_slot: 1, max_slots: 1, slots: [], waiting: 0, live_resize_max: 8,
    });
    expect(sessionTarget(" /main 保留上下文", false)).toEqual({ primaryOnly: true, text: "保留上下文" });
    expect(sessionTarget("/mainly unrelated", false).primaryOnly).toBe(false);
    expect(sessionTarget("附件", true).primaryOnly).toBe(true);
    const hub = { inboxId: "delivery", receiptExpected: true };
    expect(sessionTarget("普通投递", false, hub).primaryOnly).toBe(false);
    expect(sessionTarget("文档附件", true, hub).primaryOnly).toBe(true);
    expect(sessionTarget("本地消息", false, { receiptExpected: true }).primaryOnly).toBe(true);
    expect(sessionTarget("/main 目标", false, { receiptExpected: true })).toEqual({ primaryOnly: true, text: "目标" });
    expect(sessionTarget("终态回件", false, { ...hub, receiptExpected: false }).primaryOnly).toBe(true);
  });

  // Copy only the pristine fixture. Each test owns its .git, index, refs and
  // worktrees, without repeating init/config/add/commit under CPU contention.
  let seedRoot: string | undefined;
  let seedRepo: string | undefined;
  function parallelFixture() {
    if (!seedRepo) {
      seedRoot = mkdtempSync(join(tmpdir(), "studio-seed-"));
      seedRepo = initFixtureRepo(seedRoot).repoDir;
    }
    return initFixtureRepo(makeTempRoot(), seedRepo);
  }
  afterAll(() => {
    if (seedRoot) rmSync(seedRoot, { recursive: true, force: true });
    seedRoot = seedRepo = undefined;
  });

  // Trace2: ~20 Git processes per secondary (prepare, handoff, cleanup).
  // Under extreme CPU contention even 117 of 150 processes took 33s.
  // Budget per worktree, including both setup and teardown.
  const gitBudgetMs = (slots: number) => 5_000 + 8_000 * (slots - 1);
  type Job = ReturnType<MultiSessionStudio["dispatch"]>;

  // These workers cannot finish until the test releases their gates. A dispatch
  // settling before the start barrier means waiting for its signal is futile.
  async function waitForStarts(signals: { promise: Promise<void> }[], heldJobs: Job[]) {
    await Promise.race([
      Promise.all(signals.map(s => s.promise)),
      ...heldJobs.map(job => job.then(result => {
        throw new Error(`Task ${result.taskId} exited before worker barrier: ${result.replyText}`);
      })),
    ]);
  }

  test("live 3 → 8 resumes the queued delivery once, then 8 → 2 counts high slots without interrupting them", async () => {
    const { repoDir, wtParentDir, handoffDir, fakeHome } = parallelFixture();
    const config = resolveMultiSessionConfig({ experimentalMultiSession: { enabled: true, maxWriteWorkers: 3 } });
    const holds = Array.from({ length: 10 }, () => createDeferred());
    const starts = holds.map(() => createDeferred());
    const ran: number[] = [], grants: string[] = [];
    const worker = async (i: import("./multi-session-studio").WorkerExecutionInput) => {
      const id = Number(i.taskId);
      ran.push(id);
      starts[id].resolve();
      await holds[id].promise;
      return { replyText: "ok", sessionId: "test-" + i.slot };
    };
    const studio = new MultiSessionStudio({
      config, independentTasks: true, nodeAlias: "test", sourceDir: repoDir,
      worktreeParentDir: wtParentDir, handoffBaseDir: handoffDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      runPrimaryWorker: worker, runEphemeralWorker: worker,
      shouldStartQueued: async req => { grants.push(req.taskId); return true; },
    });
    const submit = (id: number) => studio.dispatch({ taskId: String(id), text: "work", from: "admin",
      authenticatedNodeOwner: true, inboxId: "delivery-" + id, onQueueReceipt: async () => {} });
    const snap = () => parallelSnapshot(config, true, true, studio);
    const jobs: Job[] = [];
    try {
      jobs.push(...[0, 1, 2].map(submit));
      await waitForStarts(starts.slice(0, 3), jobs);
      jobs.push(submit(3));
      expect(snap()).toMatchObject({ max_slots: 3, waiting: 1 });
      for (const n of [1, 2.5, 9]) expect(() => studio.resizeWriteLimit(n)).toThrow();
      studio.resizeWriteLimit(8);
      await waitForStarts([starts[3]], [jobs[3]]);
      expect(grants).toEqual(["3"]);
      jobs.push(...[4, 5, 6, 7].map(submit));
      await waitForStarts(starts.slice(4, 8), jobs.slice(4));
      jobs.push(submit(8));
      expect(snap()).toMatchObject({ max_slots: 8, waiting: 1 });
      expect(snap().slots).toHaveLength(8);
      studio.resizeWriteLimit(2);
      expect(snap().max_slots).toBe(2);
      expect(snap().slots.map(s => s.slot)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      holds.slice(0, 6).forEach(h => h.resolve());
      await Promise.all(jobs.slice(0, 6));
      jobs.push(submit(9));
      expect(snap().slots.map(s => s.slot)).toEqual([7, 8]);
      expect(snap().waiting).toBe(2);
      expect(ran).toHaveLength(8);
      holds[6].resolve();
      await waitForStarts([starts[8]], [jobs[8]]);
      expect(snap().slots.map(s => s.slot)).toEqual([1, 8]);
      expect(snap().waiting).toBe(1);
      holds.slice(7).forEach(h => h.resolve());
      expect((await Promise.all(jobs)).every(job => !job.failed)).toBe(true);
      expect(grants).toEqual(["3", "8", "9"]);
      expect(ran.sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(snap()).toMatchObject({ max_slots: 2, waiting: 0, slots: [] });
    } finally {
      holds.forEach(h => h.resolve());
      await studio.close();
      await Promise.allSettled(jobs);
    }
  }, gitBudgetMs(8));

  for (const n of [2, 3, 4, 8]) test(`main stays live, ${n} slots run in isolation and a consult queues inside the cap`, async () => {
    const { repoDir, wtParentDir, handoffDir, roSnapDir, fakeHome } = parallelFixture();
    expect(supportsParallelWorkspace(repoDir)).toBe(true);
    expect(supportsParallelWorkspace(fakeHome)).toBe(false);
    expect(supportsParallelWorkspace(join(repoDir, "packages"))).toBe(false);
    const held = Array.from({ length: n }, () => createDeferred());
    const started = Array.from({ length: n }, () => createDeferred());
    const seenImages = new Map<string, readonly string[] | undefined>();
    const paths = new Set<string>();
    const observed: string[] = [];
    const injected: string[] = [];
    const startedBy: string[] = [];
    const stages: string[] = [];
    const config = resolveMultiSessionConfig({ experimentalMultiSession: { enabled: true, maxWriteWorkers: n } });
    const worker = async (i: import("./multi-session-studio").WorkerExecutionInput) => {
      observed.push(i.taskId);
      seenImages.set(i.taskId, i.imagePaths);
      i.workerEvidence?.consumed();
      paths.add(i.workDir);
      injected.push(i.ledger.text);
      i.onPrimaryTurnBound?.({ sessionId: "private-main" });
      started[i.slot - 1].resolve();
      await held[i.slot - 1].promise;
      return { replyText: "ok", sessionId: "private-" + i.slot };
    };
    const studio = new MultiSessionStudio({
      config, independentTasks: true, nodeAlias: "test", sourceDir: repoDir,
      worktreeParentDir: wtParentDir, handoffBaseDir: handoffDir, readOnlySnapshotParentDir: roSnapDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      runPrimaryWorker: worker, runEphemeralWorker: worker,
      steerActivePrimary: async () => { throw new Error("ordinary tasks must not cancel the primary"); },
      runReadOnlyConsult: async input => {
        observed.push(input.taskId);
        injected.push(input.ledger.text);
        return { replyText: String(input.slot) };
      },
    });
    const dispatch = (taskId: string, text = "independent", primaryOnly = false) => studio.dispatch({
      workerEvidence: { submitted() {}, activity() {}, consumed: () => { startedBy.push(taskId); } },
      onStage: update => { stages.push(update.detail || ""); },
      taskId, text, primaryOnly, from: "admin", authenticatedNodeOwner: true, inboxId: "i-" + taskId,
      imagePaths: taskId.startsWith("other-") ? ["/images/" + taskId + ".png", "/images/" + taskId + ".jpg"] : undefined,
    });
    const jobs: Job[] = [];
    const submit = (...args: Parameters<typeof dispatch>) => {
      const job = dispatch(...args);
      jobs.push(job);
      return job;
    };
    try {
      const a = submit("primary", "personal-message-A");
      await waitForStarts([started[0]], [a]);
      const parallel = held.slice(1).map((_, i) => submit("other-" + i));
      await waitForStarts(started, [a, ...parallel]);
      for (let i = 0; i < n - 1; i++) {
        expect(seenImages.get("other-" + i)).toEqual([`/images/other-${i}.png`, `/images/other-${i}.jpg`]);
      }
      expect(seenImages.get("primary")).toBeUndefined();
      expect(injected.join(" ")).not.toContain("/images/");
      expect(paths.size).toBe(n);
      const consult = submit("consult", "[readonly] check current state");
      const fixed = submit("pinned", "more", true);
      const snap = parallelSnapshot(config, true, true, studio);
      expect(snap.slots.every(s => /^[a-f0-9]{16}$/.test(s.task_ref))).toBe(true);
      expect(snap.slots.map(({ slot, phase }) => ({ slot, phase }))).toEqual(held.map((_, i) => ({ slot: i + 1, phase: "running" })));
      expect(snap.waiting).toBe(2);
      expect(startedBy.sort()).toEqual(parallel.map((_, i) => "other-" + i));
      expect(stages.join(" ")).not.toMatch(/lane=|slot=|reason=/);
      expect(JSON.stringify(snap)).not.toMatch(/private-|independent|other-|admin|\/tmp\/|\/images\//);
      expect(observed.length).toBe(n);
      held.slice(1).forEach(d => d.resolve());
      const read = await consult;
      expect(read.lane).toBe("readonly_fast");
      expect(read.workerSlot).toBeGreaterThan(1);
      expect(read.replyText).toBe(String(read.workerSlot));
      expect(injected.join(" ")).not.toContain("personal-message-A");
      expect(injected.every(text => text.includes("redlines:"))).toBe(true);
      expect(observed).not.toContain("pinned");
      held[0].resolve();
      expect((await a).workerSlot).toBe(1);
      expect((await fixed).workerSlot).toBe(1);
      expect((await Promise.all(parallel)).every(r => !r.failed && r.workerSlot! > 1)).toBe(true);
      expect(studio.getActiveSlots()).toEqual([]);
      expect(studio.getWaitingCount()).toBe(0);
    } finally {
      held.forEach(h => h.resolve());
      await studio.close();
      await Promise.allSettled(jobs);
    }
  }, gitBudgetMs(n));
});
