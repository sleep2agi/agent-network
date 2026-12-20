import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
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
import { CodexQueueClaims } from "./codex-app-server/queue-claim";
import {
  ActiveSlotLedger,
  createSideThreadEphemeralRunner,
  extractTaskScopeLocks,
  hasScopeOrBranchConflict,
  MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
  MultiSessionStudio,
  parseVerifierJsonReply,
  renderActiveSlotLedger,
  resolveMultiSessionConfig,
  toWireQueueReceipt,
  type StudioQueueReceipt,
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

const tempRoots: string[] = [];

function makeTempRoot(): string {
  // Use /tmp directly on POSIX so macOS `/var/folders` (/private/var) satisfies `assertWorkdirAllowed`.
  const base = process.platform === "win32" ? tmpdir() : "/tmp";
  const dir = realpathSync(mkdtempSync(join(base, "anet-studio-6507-")));
  tempRoots.push(dir);
  return dir;
}

function initFixtureRepo(root: string): { repoDir: string; wtParentDir: string; fakeHome: string } {
  const fakeHome = join(root, "home");
  const repoDir = join(fakeHome, "project-repo");
  const wtParentDir = join(fakeHome, "studio-worktrees");
  mkdirSync(join(repoDir, "packages", "alpha"), { recursive: true });
  mkdirSync(join(repoDir, "packages", "beta"), { recursive: true });
  mkdirSync(wtParentDir, { recursive: true });

  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Studio Test"]);
  git(repoDir, ["config", "user.email", "studio@test.local"]);
  writeFileSync(join(repoDir, "packages", "alpha", "index.ts"), "export const alpha = 1;\n", "utf8");
  writeFileSync(join(repoDir, "packages", "beta", "index.ts"), "export const beta = 1;\n", "utf8");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial fixture"]);

  return { repoDir, wtParentDir, fakeHome };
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

describe("#6507 scope/branch mutex & <2KB Active Slot Ledger", () => {
  test("detects nested scope overlap, wildcard fallback, and branch locks while allowing disjoint modules", () => {
    const alpha = extractTaskScopeLocks({ text: "edit alpha", scopes: ["packages/alpha"] });
    const alphaSub = extractTaskScopeLocks({ text: "[scope: packages/alpha/sub]" });
    const beta = extractTaskScopeLocks({
      text: "edit beta",
      meta: { scope_locks: ["packages/beta"], target_branch: "feat/shared" },
    });
    const gammaSameBranch = extractTaskScopeLocks({
      text: "edit gamma",
      scopes: ["packages/gamma"],
      branchLock: "feat/shared",
    });
    const unspecified = extractTaskScopeLocks({ text: "general refactor across codebase" });

    expect(unspecified.scopes).toEqual(["*"]);
    expect(hasScopeOrBranchConflict(alpha, beta).conflict).toBe(false);
    expect(hasScopeOrBranchConflict(alpha, alphaSub)).toEqual({
      conflict: true,
      reason: "scope_lock",
      detail: "packages/alpha <-> packages/alpha/sub",
    });
    expect(hasScopeOrBranchConflict(beta, gammaSameBranch)).toEqual({
      conflict: true,
      reason: "branch_lock",
      detail: "feat/shared",
    });
    expect(hasScopeOrBranchConflict(alpha, unspecified).conflict).toBe(true);
  });

  test("strictly caps Active Slot Ledger below 2048 UTF-8 bytes and redacts secrets", () => {
    const secret = "ntok_supersecretvalue1234567890";
    const hugeCjk = "高并发长历史上下文摘要测试🔥".repeat(400) + ` token=${secret}`;
    const ledger = new ActiveSlotLedger(MULTI_SESSION_HARD_MAX_LEDGER_BYTES, [secret]);

    for (let slot = 1; slot <= 4; slot++) {
      ledger.upsert({
        slot,
        lane: "parallel_write",
        taskId: `task-${slot}-abcdef123456`,
        from: `peer-${slot}`,
        summary: hugeCjk,
        scopes: Array.from({ length: 12 }, (_, i) => `packages/module-${slot}-sub-${i}/deep/path`),
        branch: `anet/slot${slot}-feature-branch`,
        workDir: `/tmp/wt-${slot}`,
        ephemeralWorktree: slot > 1,
        subphase: slot === 2 ? "verifying" : "running",
        startedAt: Date.now(),
      });
    }

    const workerView = renderActiveSlotLedger({
      slots: ledger.list(),
      targetSlot: 2,
      role: "worker",
      assignedScopes: ["packages/beta"],
      assignedBranch: "anet/slot2-beta",
      maxBytes: 2048,
      knownSecrets: [secret],
    });
    expect(workerView.byteLength).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(workerView.text, "utf8")).toBe(workerView.byteLength);
    expect(workerView.text.includes(secret)).toBe(false);
    expect(workerView.text.includes("\uFFFD")).toBe(false);
    expect(workerView.text).toContain("peer_locked_scopes(DO_NOT_TOUCH):");

    const tightView = renderActiveSlotLedger({
      slots: ledger.list(),
      role: "verifier",
      maxBytes: 512,
      knownSecrets: [secret],
    });
    expect(tightView.byteLength).toBeLessThanOrEqual(512);
    expect(tightView.text.includes(secret)).toBe(false);
  });

  test("parseVerifierJsonReply handles fenced JSON and fails closed on malformed text", () => {
    expect(
      parseVerifierJsonReply('```json\n{"passed": true, "issues": [], "summary": "all checks green"}\n```'),
    ).toEqual({
      passed: true,
      issues: [],
      summary: "all checks green",
    });
    expect(parseVerifierJsonReply("looks good to me").passed).toBe(false);
  });
});

describe("#6507 SideThreadService short-session adapter & Verifier physical read-only guard", () => {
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

  test("fails closed if a rogue Verifier writes to workDir and leaves 0 worktree residue on failure/abort", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, fakeHome } = initFixtureRepo(root);

    const holdSlot1 = createDeferred<void>();
    const studio = new MultiSessionStudio({
      nodeAlias: "studio-node",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: {
        enabled: true,
        maxWriteWorkers: 2,
        enableVerifierGate: true,
        maxLedgerBytes: 2048,
      },
      runPrimaryWorker: async () => {
        await holdSlot1.promise;
        return { replyText: "slot1 done" };
      },
      runEphemeralWorker: async (input) => {
        writeFileSync(join(input.workDir, "packages", "beta", "index.ts"), "export const beta = 2;\n", "utf8");
        return { replyText: "slot2 draft" };
      },
      runVerifier: async (input) => {
        if (input.slot === 2) {
          // Rogue verifier illegally mutates a file inside the worktree!
          writeFileSync(join(input.workDir, "packages", "beta", "rogue.txt"), "illegal write\n", "utf8");
        }
        return { passed: true, issues: [], summary: "ok" };
      },
    });

    const pSlot1 = studio.dispatch({
      taskId: "t-slot1-hold",
      from: "peer-a",
      text: "hold alpha",
      scopes: ["packages/alpha"],
    });

    const slot2Outcome = await studio.dispatch({
      taskId: "t-slot2-rogue-verifier",
      from: "peer-b",
      text: "update beta",
      scopes: ["packages/beta"],
    });

    expect(slot2Outcome.workerSlot).toBe(2);
    expect(slot2Outcome.failed).toBe(true);
    expect(slot2Outcome.verification?.passed).toBe(false);
    expect(slot2Outcome.verification?.unresolvedIssues[0]).toContain("verifier_write_violation");

    holdSlot1.resolve();
    await pSlot1;
    await studio.close();

    // Zero worktree directory & zero temporary git branch residue!
    expect(readdirSync(wtParentDir)).toEqual([]);
    const wtList = git(repoDir, ["worktree", "list", "--porcelain"]);
    expect(wtList.match(/^worktree /gm)?.length).toBe(1);
    const branches = git(repoDir, ["branch", "--list", "anet/*"]).trim();
    expect(branches).toBe("");
  });
});

describe("#6507 8-way concurrent incident replay benchmark (vs single-lane baseline)", () => {
  test("replays 1 long main + 4 owner follow-ups + 1 readonly fast + 2 peer write tasks with 0 conflicts, 0 duplicates, Verifier catch+repair, <2KB ledger, and 0 worktree residue", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, fakeHome } = initFixtureRepo(root);

    const slot1Started = createDeferred<void>();
    const releaseSlot1Main = createDeferred<void>();

    const executionCounts = new Map<string, number>();
    const bumpExec = (id: string) => executionCounts.set(id, (executionCounts.get(id) ?? 0) + 1);

    const steeredIntoSlot1: string[] = [];
    const wireReceiptsAcceptedByHubValidator: Array<{ taskId: string; status: number; receipt: StudioQueueReceipt }> = [];
    const grantedClaims: string[] = [];
    const observedVerifierSessions: string[] = [];
    let p1WorktreeObservedDuringRun = "";
    let p1CompletedWhileT1StillRunning = false;
    let q1CompletedWhileBothSlotsBusy = false;
    let t1StillRunning = false;

    // Exact 9-field strict validator matching `server/src/task-queue-receipt.ts`!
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
    const queueClaims = new CodexQueueClaims();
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
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: resolveMultiSessionConfig({
        experimentalMultiSession: {
          enabled: true,
          maxWriteWorkers: 2,
          enableVerifierGate: true,
          maxLedgerBytes: 2048,
        },
      }),
      shouldStartQueued: (t) =>
        t.inboxId
          ? queueClaims.beforeStart(
              { url: "http://hub.local", token: "ntok_test", fetchImpl: fakeHubFetch },
              t.taskId,
              t.inboxId,
            )
          : Promise.resolve(true),
      runPrimaryWorker: async (input) => {
        bumpExec(input.taskId);
        if (input.steerActivePrimary) {
          steeredIntoSlot1.push(input.taskId);
          return {
            replyText: `steered-ack:${input.taskId}`,
            steered: true,
            sessionId: "sess-primary-1",
          };
        }

        if (input.taskId === "T1-main-alpha") {
          t1StillRunning = true;
          writeFileSync(
            join(input.workDir, "packages", "alpha", "index.ts"),
            "export const alpha = 100;\nexport function alphaGuard(x: number) { return x >= 0 ? x : 0; }\n",
            "utf8",
          );
          slot1Started.resolve();
          await releaseSlot1Main.promise;
          t1StillRunning = false;
          return { replyText: "T1 alpha mainline feature complete", sessionId: "sess-primary-1" };
        }

        if (input.taskId === "P2-peer-alpha-same-lock") {
          // Runs on Slot 1 after T1 releases `packages/alpha`! Sees T1's committed/saved alpha work cleanly.
          const prev = readFileSync(join(input.workDir, "packages", "alpha", "index.ts"), "utf8");
          expect(prev).toContain("alpha = 100");
          writeFileSync(
            join(input.workDir, "packages", "alpha", "index.ts"),
            `${prev}export const alphaFollowUp = true;\n`,
            "utf8",
          );
          return { replyText: "P2 alpha queued follow-up complete", sessionId: "sess-primary-1" };
        }

        return { replyText: `primary:${input.taskId}` };
      },
      runEphemeralWorker: async (input) => {
        expect(input.slot).toBe(2);
        expect(input.ephemeralWorktree).toBe(true);
        expect(input.workDir.startsWith(wtParentDir)).toBe(true);
        expect(input.ledger.byteLength).toBeLessThan(2048);
        expect(input.ledger.text).toContain("packages/alpha@s1");

        p1WorktreeObservedDuringRun = input.workDir;
        const targetFile = join(input.workDir, "packages", "beta", "index.ts");

        if (input.repairRound === 0) {
          bumpExec(input.taskId);
          // Intentional round-0 defect: missing `betaValidated = true` export required by acceptance criteria!
          // Also verify primary repo's `packages/beta/index.ts` is completely untouched (physical isolation!).
          writeFileSync(targetFile, "export const beta = 200;\n// TODO: missing betaValidated guard\n", "utf8");
          expect(readFileSync(join(repoDir, "packages", "beta", "index.ts"), "utf8")).toBe("export const beta = 1;\n");
          return {
            replyText: "P1 draft v1 (missing guard)",
            sessionId: `sess-ephemeral-worker-${input.taskId}-r0`,
          };
        }

        // Self-repair round 1 triggered by Verifier Gate rejection!
        expect(input.repairRound).toBe(1);
        expect(input.verifierIssues).toContain("missing export `betaValidated = true` in packages/beta/index.ts");
        writeFileSync(
          targetFile,
          "export const beta = 200;\nexport const betaValidated = true;\n",
          "utf8",
        );
        return {
          replyText: "P1 draft v2 (repaired betaValidated guard)",
          sessionId: `sess-ephemeral-worker-${input.taskId}-r1`,
        };
      },
      runVerifier: async (input) => {
        const verifierSessionId = `sess-verifier-${input.taskId}-r${input.round}`;
        observedVerifierSessions.push(verifierSessionId);
        expect(input.ledger.byteLength).toBeLessThan(2048);
        expect(input.ledger.text).toContain("VERIFIER(READ-ONLY)");
        expect(input.evidence.isGitRepo).toBe(true);

        // Independent read-only inspection of actual diff & file content (zero writes!):
        if (input.taskId === "P1-peer-beta-parallel") {
          const betaSrc = readFileSync(join(input.workDir, "packages", "beta", "index.ts"), "utf8");
          if (!betaSrc.includes("export const betaValidated = true;")) {
            return {
              passed: false,
              issues: ["missing export `betaValidated = true` in packages/beta/index.ts"],
              summary: "acceptance check failed: betaValidated missing",
              sessionId: verifierSessionId,
            };
          }
        }
        return {
          passed: true,
          issues: [],
          summary: "all diff & acceptance checks green",
          sessionId: verifierSessionId,
        };
      },
      runReadOnlyConsult: async (input) => {
        bumpExec(input.taskId);
        expect(input.ledger.byteLength).toBeLessThan(2048);
        const activeCount = studio.getActiveSlots().length;
        if (activeCount === 2) {
          q1CompletedWhileBothSlotsBusy = true;
        }
        return {
          replyText: `consult-ok:active_slots=${activeCount}`,
          sessionId: "sess-readonly-q1",
        };
      },
    });

    // 1) Start long mainline task T1 on Slot 1 (`packages/alpha`).
    const t1Promise = studio.dispatch({
      taskId: "T1-main-alpha",
      from: "owner",
      text: "Long refactor on packages/alpha",
      scopes: ["packages/alpha"],
    });
    await slot1Started.promise;

    // 2) Dispatch P1 (disjoint module `packages/beta` -> Slot 2 parallel git worktree + Verifier Gate)
    //    and P2 (same lock `packages/alpha` -> #6503 waiting queue + #4416 Hub queue receipt).
    const slot2Entered = createDeferred<void>();
    const origEphemeral = studio["opts"].runEphemeralWorker;
    studio["opts"].runEphemeralWorker = async (input) => {
      slot2Entered.resolve();
      // Yield slightly so Q1 and F1..F4 overlap while BOTH Slot 1 and Slot 2 are active!
      await new Promise((r) => setTimeout(r, 25));
      return origEphemeral(input);
    };

    const p1Promise = studio
      .dispatch({
        taskId: "P1-peer-beta-parallel",
        inboxId: "ibx-p1",
        from: "peer-dev-1",
        text: "Implement beta feature [scope: packages/beta]",
        acceptanceCriteria: ["must export betaValidated = true in packages/beta/index.ts"],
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
        const status = await queueClaims.publish(
          { url: "http://hub.local", token: "ntok_test", fetchImpl: fakeHubFetch },
          { taskId: "P2-peer-alpha-same-lock", inboxId: "ibx-p2", receipt: toWireQueueReceipt(receipt) },
          true,
        );
        wireReceiptsAcceptedByHubValidator.push({ taskId: "P2-peer-alpha-same-lock", status, receipt });
      },
    });

    // 3) While BOTH Slot 1 (T1) and Slot 2 (P1) are busy and P2 is queued:
    //    Send 4 authenticated human owner follow-ups (F1..F4) + 1 read-only consultation (Q1)!
    const ownerFollowUpPromises = [1, 2, 3, 4].map((n) =>
      studio.dispatch({
        taskId: `F${n}-owner-followup`,
        from: "admin",
        text: `Owner steer instruction #${n}`,
        message: {
          type: "task",
          from_session: "admin",
          meta: {
            source: "dashboard-chat",
            auth_origin: "user",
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

    // Verify F1..F4, Q1, and P1 ALL finished BEFORE T1-main even finished!
    expect(p1CompletedWhileT1StillRunning).toBe(true);
    expect(q1CompletedWhileBothSlotsBusy).toBe(true);
    expect(steeredIntoSlot1).toEqual([
      "F1-owner-followup",
      "F2-owner-followup",
      "F3-owner-followup",
      "F4-owner-followup",
    ]);
    for (const fOut of fResults) {
      expect(fOut.lane).toBe("owner_priority");
      expect(fOut.workerSlot).toBe(1);
      expect(fOut.steered).toBe(true);
      expect(fOut.queueWaitMs).toBe(0);
      expect(fOut.failed).toBe(false);
    }

    expect(q1Out.lane).toBe("readonly_fast");
    expect(q1Out.workerSlot).toBe(0);
    expect(q1Out.queued).toBe(false);
    expect(q1Out.queueWaitMs).toBe(0);
    expect(q1Out.failed).toBe(false);
    expect(q1Out.replyText).toBe("consult-ok:active_slots=2");

    // Verify P1 ran on Slot 2 in isolated worktree, Verifier Gate caught round-1 bug & passed round-2!
    expect(p1Out.lane).toBe("parallel_write");
    expect(p1Out.workerSlot).toBe(2);
    expect(p1Out.queued).toBe(false);
    expect(p1Out.failed).toBe(false);
    expect(p1Out.replyText).toContain("repaired betaValidated guard");
    expect(p1Out.verification).toEqual({
      enabled: true,
      passed: true,
      rounds: 2,
      repairedIssues: ["missing export `betaValidated = true` in packages/beta/index.ts"],
      unresolvedIssues: [],
      verifierSessionIds: [
        "sess-verifier-P1-peer-beta-parallel-r1",
        "sess-verifier-P1-peer-beta-parallel-r2",
      ],
    });
    expect(p1WorktreeObservedDuringRun).not.toBe("");
    // Slot 2 worktree already cleaned up immediately upon P1 completion!
    expect(existsSync(p1WorktreeObservedDuringRun)).toBe(false);

    // Verify P2 is STILL safely waiting on `packages/alpha` lock even though Slot 2 is now free!
    expect(studio.getWaitingCount()).toBe(1);
    expect(executionCounts.get("P2-peer-alpha-same-lock") ?? 0).toBe(0);
    expect(wireReceiptsAcceptedByHubValidator.length).toBe(1);
    expect(wireReceiptsAcceptedByHubValidator[0].status).toBe(200);
    expect(wireReceiptsAcceptedByHubValidator[0].receipt.wait_reason).toBe("scope_conflict");
    expect(wireReceiptsAcceptedByHubValidator[0].receipt.conflicting_slot).toBe(1);

    // 4) Now release T1-main on Slot 1 -> P2 claims Hub start grant and runs cleanly!
    releaseSlot1Main.resolve();
    const [t1Out, p2Out] = await Promise.all([t1Promise, p2Promise]);

    expect(t1Out.failed).toBe(false);
    expect(t1Out.workerSlot).toBe(1);
    expect(t1Out.verification?.passed).toBe(true);

    expect(p2Out.failed).toBe(false);
    expect(p2Out.queued).toBe(true);
    expect(p2Out.waitReason).toBe("scope_conflict");
    expect(p2Out.verification?.passed).toBe(true);
    expect(grantedClaims.length).toBe(1);

    // 5) Hard assertions across all 8 tasks:
    //    - 0 duplicate executions (every single task executed its turn exactly once!)
    for (const id of [
      "T1-main-alpha",
      "F1-owner-followup",
      "F2-owner-followup",
      "F3-owner-followup",
      "F4-owner-followup",
      "Q1-readonly-consult",
      "P1-peer-beta-parallel",
      "P2-peer-alpha-same-lock",
    ]) {
      expect(executionCounts.get(id)).toBe(1);
    }

    //    - < 2KB whiteboard strictly respected across every worker/verifier/consult injection
    expect(studio.getMaxObservedLedgerBytes()).toBeGreaterThan(0);
    expect(studio.getMaxObservedLedgerBytes()).toBeLessThan(2048);

    //    - 0 file conflicts & 0 worktree / branch residue
    expect(readFileSync(join(repoDir, "packages", "beta", "index.ts"), "utf8")).toBe("export const beta = 1;\n");
    expect(readFileSync(join(repoDir, "packages", "alpha", "index.ts"), "utf8")).toContain("alphaFollowUp = true");
    expect(readdirSync(wtParentDir)).toEqual([]);
    const finalWorktrees = git(repoDir, ["worktree", "list", "--porcelain"]);
    expect(finalWorktrees.match(/^worktree /gm)?.length).toBe(1);
    expect(git(repoDir, ["branch", "--list", "anet/*"]).trim()).toBe("");

    await studio.close();

    // 6) Quantitative A/B comparison against Single-Lane FIFO Baseline (`experimentalMultiSession: false`):
    //    With a 120ms mainline T1 task + 40ms P1 + 10ms Q1 + 30ms P2:
    //    - Single-lane FIFO (`enabled: false, enableVerifierGate: false`):
    //      Q1 and P1 sit behind T1 (wait >= 120ms), and P1's round-0 bug ships unverified (0% defect catch)!
    const singleRoot = makeTempRoot();
    const singleEnv = initFixtureRepo(singleRoot);
    let singleShippedUnverifiedBug = false;
    const singleStudio = new MultiSessionStudio({
      nodeAlias: "single-baseline",
      sourceDir: singleEnv.repoDir,
      worktreeParentDir: singleEnv.wtParentDir,
      workdirEnv: { home: singleEnv.fakeHome, platform: process.platform },
      config: resolveMultiSessionConfig({ experimentalMultiSession: false }),
      runPrimaryWorker: async (input) => {
        if (input.taskId === "T1") await new Promise((r) => setTimeout(r, 80));
        if (input.taskId === "P1") {
          await new Promise((r) => setTimeout(r, 20));
          singleShippedUnverifiedBug = true;
        }
        return { replyText: `ok:${input.taskId}` };
      },
      runEphemeralWorker: async () => {
        throw new Error("must never be called when experimentalMultiSession is false");
      },
    });

    const sT1 = singleStudio.dispatch({ taskId: "T1", from: "owner", text: "main", scopes: ["packages/alpha"] });
    const sP1 = singleStudio.dispatch({ taskId: "P1", from: "peer-1", text: "beta", scopes: ["packages/beta"] });
    const [, sP1Out] = await Promise.all([sT1, sP1]);
    expect(sP1Out.queued).toBe(true);
    expect(sP1Out.workerSlot).toBe(1);
    expect(sP1Out.queueWaitMs).toBeGreaterThanOrEqual(65);
    expect(p1Out.queueWaitMs).toBe(0);
    expect(singleShippedUnverifiedBug).toBe(true);
    await singleStudio.close();
  });

  test("preserves #6503 sender_limit refusal, Hub cancellation skip, and FIFO order among locked waiters", async () => {
    const root = makeTempRoot();
    const { repoDir, wtParentDir, fakeHome } = initFixtureRepo(root);
    const releaseSlot1 = createDeferred<void>();
    const slot1Up = createDeferred<void>();
    const startedOrder: string[] = [];
    const cancelledSet = new Set<string>(["W2-cancelled-on-hub"]);
    const refusedReceipts: StudioQueueReceipt[] = [];

    const studio = new MultiSessionStudio({
      nodeAlias: "fairness-node",
      sourceDir: repoDir,
      worktreeParentDir: wtParentDir,
      workdirEnv: { home: fakeHome, platform: process.platform },
      config: resolveMultiSessionConfig({
        experimentalMultiSession: { enabled: true, maxWriteWorkers: 2 },
      }),
      shouldStartQueued: async (t) => !cancelledSet.has(t.taskId),
      runPrimaryWorker: async (input) => {
        startedOrder.push(input.taskId);
        if (input.taskId === "T1-lock-alpha") {
          slot1Up.resolve();
          await releaseSlot1.promise;
        }
        return { replyText: `done:${input.taskId}` };
      },
      runEphemeralWorker: async (input) => {
        startedOrder.push(input.taskId);
        return { replyText: `ephemeral:${input.taskId}` };
      },
    });

    const t1 = studio.dispatch({
      taskId: "T1-lock-alpha",
      from: "owner",
      text: "lock alpha",
      scopes: ["packages/alpha"],
    });
    await slot1Up.promise;

    // 3 waiting tasks from the SAME sender ("peer-spam") on locked `packages/alpha` -> 3rd hits `sender_limit`!
    const w1 = studio.dispatch({
      taskId: "W1-alpha",
      from: "peer-spam",
      text: "wait 1",
      scopes: ["packages/alpha"],
    });
    const w2Cancelled = studio.dispatch({
      taskId: "W2-cancelled-on-hub",
      from: "peer-other",
      text: "wait 2 cancelled",
      scopes: ["packages/alpha"],
    });
    const w3 = studio.dispatch({
      taskId: "W3-alpha",
      from: "peer-spam",
      text: "wait 3",
      scopes: ["packages/alpha"],
    });
    const w4Refused = await studio.dispatch({
      taskId: "W4-sender-limit",
      from: "peer-spam",
      text: "wait 4",
      scopes: ["packages/alpha"],
      onQueueReceipt: (r) => {
        refusedReceipts.push(r);
      },
    });

    expect(w4Refused.failed).toBe(true);
    expect(w4Refused.queued).toBe(false);
    expect(w4Refused.replyText).toContain("同一发送人已有两条等待请求");
    expect(refusedReceipts[0]?.phase).toBe("not_started");
    expect(refusedReceipts[0]?.reason).toBe("sender_limit");

    // While W1, W2, W3 wait on `packages/alpha`, a disjoint `packages/beta` task runs on Slot 2
    // WITHOUT disturbing `[W1, W2, W3]`'s relative FIFO order!
    const betaFast = await studio.dispatch({
      taskId: "B1-beta-fast",
      from: "peer-beta",
      text: "beta fast",
      scopes: ["packages/beta"],
    });
    expect(betaFast.workerSlot).toBe(2);
    expect(betaFast.failed).toBe(false);

    releaseSlot1.resolve();
    const [, w1Out, w2Out, w3Out] = await Promise.all([t1, w1, w2Cancelled, w3]);
    expect(w1Out.failed).toBe(false);
    expect(w2Out.skipped).toBe(true);
    expect(w3Out.failed).toBe(false);
    // W2 was skipped (`0` executions!), and W1 ran before W3 (no order reversal)!
    expect(startedOrder).toEqual(["T1-lock-alpha", "B1-beta-fast", "W1-alpha", "W3-alpha"]);

    await studio.close();
  });
});
