import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDeliveryAckTracker, deliveryAckKey, isBenignAckRejection, replyAckInboxId, replyConfirmedAck } from "./inbox-ack";

const tempDirs: string[] = [];
function makePersistPath(name = "pending-inbox-acks.json"): string {
  const dir = mkdtempSync(join(tmpdir(), "anet-inbox-ack-"));
  tempDirs.push(dir);
  return join(dir, name);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("isBenignAckRejection", () => {
  it("treats the Hub's already-acked rejection as benign", () => {
    expect(
      isBenignAckRejection(
        new Error("app-level rejection: message not found or already acknowledged"),
      ),
    ).toBe(true);
  });

  it("treats a bare not-found rejection as benign", () => {
    expect(isBenignAckRejection(new Error("message not found"))).toBe(true);
  });

  it("keeps transport failures fatal", () => {
    expect(isBenignAckRejection(new Error("fetch failed"))).toBe(false);
    expect(isBenignAckRejection(new Error("HTTP 502 bad gateway"))).toBe(false);
    expect(isBenignAckRejection(new Error("unauthorized"))).toBe(false);
  });

  it("accepts non-Error rejections without throwing", () => {
    expect(isBenignAckRejection(undefined)).toBe(false);
    expect(isBenignAckRejection("message not found or already acknowledged")).toBe(true);
  });
});

describe("delivery ACK retries (#3799)", () => {
  const row = { type: "task", id: "transport", from_session: "owner", in_reply_to: "parent" };
  const key = deliveryAckKey("network", "receiver", row, "logical");
  const lost = async () => { throw new Error("lost ACK"); };

  it("retries the receipt on repeated delivery without another turn or early cursor advancement", async () => {
    const tracker = createDeliveryAckTracker();
    let turns = 0;
    let attempts = 0;
    let consumed = 0;
    async function receive() {
      if (!tracker.needsAck(key)) turns++;
      await tracker.acknowledge(key, async () => { if (++attempts < 3) await lost(); });
      consumed++;
    }
    await expect(receive()).rejects.toThrow("lost ACK");
    await expect(receive()).rejects.toThrow("lost ACK");
    expect(consumed).toBe(0);
    await receive();
    expect([turns, attempts, consumed]).toEqual([1, 3, 1]);
    expect(tracker.needsAck(key)).toBe(false);
  });

  it("never shares a receipt with the reply recipient or another task, network or node", async () => {
    const tracker = createDeliveryAckTracker();
    await expect(tracker.acknowledge(key, lost)).rejects.toThrow("lost ACK");
    expect(tracker.needsAck(key)).toBe(true);
    for (const other of [
      deliveryAckKey("other", "receiver", row, "logical"),
      deliveryAckKey("network", "other", row, "logical"),
      deliveryAckKey("network", "receiver", row, "other"),
      ...[{ type: "reply" }, { id: "other" }, { from_session: "other" }, { in_reply_to: "other" }]
        .map(fields => deliveryAckKey("network", "receiver", { ...row, ...fields }, "logical")),
    ]) expect(tracker.needsAck(other)).toBe(false);
  });

  it("does not mark an unconfirmed delivery as finished on ACK failure", async () => {
    const tracker = createDeliveryAckTracker();
    await expect(tracker.acknowledge(undefined, lost)).rejects.toThrow("lost ACK");
    expect(tracker.needsAck(key)).toBe(false);
    await expect(tracker.acknowledge(key, lost)).rejects.toThrow("lost ACK");
    expect(createDeliveryAckTracker().needsAck(key)).toBe(false);
  });

  it("bounds pending receipts when the Hub is unreachable", async () => {
    const tracker = createDeliveryAckTracker();
    for (let i = 0; i < 257; i++) {
      await tracker.acknowledge(String(i), lost).catch(() => {});
    }
    expect(tracker.needsAck("0")).toBe(false);
    expect(tracker.needsAck("256")).toBe(true);
  });
});

describe("persisted delivery ACK ledger across process restarts (#6485)", () => {
  const lost = async () => { throw new Error("lost ACK"); };

  it("recovers task (even when get_task fails), broadcast, and peer reply receipts after cold restart and clears disk on ACK", async () => {
    const persistPath = makePersistPath();
    const cases = [
      {
        label: "task",
        row: { type: "task", id: "row-task-1", from_session: "owner", in_reply_to: undefined },
        taskId: "logical-task-1",
      },
      {
        label: "broadcast",
        row: { type: "broadcast", id: "row-bc-1", from_session: "owner", in_reply_to: undefined },
        taskId: "logical-bc-1",
      },
      {
        label: "peer-reply",
        row: { type: "reply", id: "row-reply-1", from_session: "peer-a", in_reply_to: "orig-task-1" },
        taskId: "row-reply-1",
      },
    ];

    const instance1 = createDeliveryAckTracker({ persistPath });
    const keys = cases.map(c => deliveryAckKey("net-1", "node-a", c.row, c.taskId));
    for (const key of keys) {
      await expect(instance1.acknowledge(key, lost)).rejects.toThrow("lost ACK");
    }

    if (process.platform !== "win32") {
      expect(statSync(persistPath).mode & 0o777).toBe(0o600);
    }
    const persistedRaw = readFileSync(persistPath, "utf8");
    expect(JSON.parse(persistedRaw)).toEqual(keys);

    // Cold-start a fresh instance with the same persistPath.
    const instance2 = createDeliveryAckTracker({ persistPath });
    let modelTurns = 0;
    let getTaskCalls = 0;
    let ackCalls = 0;

    for (let i = 0; i < cases.length; i++) {
      const key = keys[i]!;
      expect(instance2.needsAck(key)).toBe(true);

      // Simulate cli.ts inbox admission: needsAck short-circuits before get_task and model turn.
      if (instance2.needsAck(key)) {
        await instance2.acknowledge(key, async () => {
          ackCalls++;
        });
      } else {
        getTaskCalls++;
        modelTurns++;
      }
      expect(instance2.needsAck(key)).toBe(false);
    }

    expect([modelTurns, getTaskCalls, ackCalls]).toEqual([0, 0, 3]);
    expect(JSON.parse(readFileSync(persistPath, "utf8"))).toEqual([]);
    if (process.platform !== "win32") {
      expect(statSync(persistPath).mode & 0o777).toBe(0o600);
    }

    // A third cold restart sees an empty ledger.
    const instance3 = createDeliveryAckTracker({ persistPath });
    for (const key of keys) {
      expect(instance3.needsAck(key)).toBe(false);
    }
  });

  it("persists the receipt BEFORE awaiting send() so an in-flight crash/SIGKILL survives restart", async () => {
    const persistPath = makePersistPath();
    const row = { type: "task", id: "row-inflight", from_session: "owner", in_reply_to: undefined };
    const key = deliveryAckKey("net-1", "node-a", row, "task-inflight");

    const instance1 = createDeliveryAckTracker({ persistPath });
    let observedOnDiskDuringSend: string[] | null = null;
    let resolveInFlight!: () => void;
    const inFlightAck = instance1.acknowledge(key, () => new Promise<void>((resolve) => {
      observedOnDiskDuringSend = JSON.parse(readFileSync(persistPath, "utf8"));
      resolveInFlight = resolve;
    }));

    // While ack_inbox is still in-flight (simulating abrupt process exit before send resolves),
    // the receipt is already durably written to disk with 0600 permissions.
    expect(observedOnDiskDuringSend).toEqual([key]);
    if (process.platform !== "win32") {
      expect(statSync(persistPath).mode & 0o777).toBe(0o600);
    }

    const restartedInstance = createDeliveryAckTracker({ persistPath });
    expect(restartedInstance.needsAck(key)).toBe(true);

    // Benign rejection handled by upper layer (resolving send()) clears the persisted receipt.
    await restartedInstance.acknowledge(key, async () => {
      const err = new Error("app-level rejection: message not found or already acknowledged");
      if (!isBenignAckRejection(err)) throw err;
    });
    expect(restartedInstance.needsAck(key)).toBe(false);
    expect(JSON.parse(readFileSync(persistPath, "utf8"))).toEqual([]);

    resolveInFlight();
    await inFlightAck;
  });

  it("keeps strict scope isolation across row id, network, receiver, and failed deliveries", async () => {
    const persistPath = makePersistPath();
    const row = { type: "task", id: "row-1", from_session: "owner", in_reply_to: "parent-1" };
    const key = deliveryAckKey("net-1", "node-a", row, "task-1");

    const instance1 = createDeliveryAckTracker({ persistPath });
    // Failed delivery (deliveredKey === undefined) must never persist a receipt.
    await expect(instance1.acknowledge(undefined, lost)).rejects.toThrow("lost ACK");
    expect(createDeliveryAckTracker({ persistPath }).needsAck(key)).toBe(false);

    // Persisted receipt only matches the exact (network, receiver, type, id, taskId, from, in_reply_to) tuple.
    await expect(instance1.acknowledge(key, lost)).rejects.toThrow("lost ACK");
    const instance2 = createDeliveryAckTracker({ persistPath });
    expect(instance2.needsAck(key)).toBe(true);
    for (const other of [
      deliveryAckKey("net-2", "node-a", row, "task-1"),
      deliveryAckKey("net-1", "node-b", row, "task-1"),
      deliveryAckKey("net-1", "node-a", { ...row, id: "row-2" }, "task-1"),
      deliveryAckKey("net-1", "node-a", { ...row, type: "reply" }, "task-1"),
      deliveryAckKey("net-1", "node-a", row, "task-2"),
    ]) {
      expect(instance2.needsAck(other)).toBe(false);
    }
  });

  it("degrades safely to empty memory on corrupt/non-array files and enforces 256-entry FIFO eviction on disk", async () => {
    const corruptPath = makePersistPath("corrupt.json");
    writeFileSync(corruptPath, "{not valid json", { mode: 0o600 });
    expect(() => createDeliveryAckTracker({ persistPath: corruptPath })).not.toThrow();
    expect(createDeliveryAckTracker({ persistPath: corruptPath }).needsAck("any")).toBe(false);

    const nonArrayPath = makePersistPath("non-array.json");
    writeFileSync(nonArrayPath, JSON.stringify({ unexpected: true }), { mode: 0o600 });
    expect(createDeliveryAckTracker({ persistPath: nonArrayPath }).needsAck("any")).toBe(false);

    const boundedPath = makePersistPath("bounded.json");
    const instance1 = createDeliveryAckTracker({ persistPath: boundedPath });
    for (let i = 0; i < 257; i++) {
      await instance1.acknowledge(String(i), lost).catch(() => {});
    }
    const instance2 = createDeliveryAckTracker({ persistPath: boundedPath });
    expect(instance2.needsAck("0")).toBe(false);
    expect(instance2.needsAck("1")).toBe(true);
    expect(instance2.needsAck("256")).toBe(true);
    expect(JSON.parse(readFileSync(boundedPath, "utf8"))).toHaveLength(256);
  });
});

describe("acknowledge the worker delivery with a successful reply (#3799)", () => {
  const row = { id: "retry-2", type: "task", task_id: "logical", reply_ack_capable: true };
  it("only opts in on a capable task, never a peer result or failure", () => {
    expect(replyAckInboxId(row, false)).toBe("retry-2");
    expect(replyAckInboxId(row, true)).toBeUndefined();
    for (const change of [{ id: "" }, { type: "reply" }, { type: "broadcast" },
      { reply_ack_capable: undefined }, { reply_ack_capable: "true" }]) {
      expect(replyAckInboxId({ ...row, ...change }, false)).toBeUndefined();
    }
  });
  it("requires the exact Hub confirmation to skip the separate acknowledgement", () => {
    const ok = { ok: true, acked_inbox_id: row.id };
    expect(replyConfirmedAck(row.id, ok)).toBe(true);
    expect(replyConfirmedAck(undefined, ok)).toBe(false);
    for (const bad of [null, {}, { ok: true }, { ...ok, ok: false }, { ...ok, late: true },
      { ...ok, held_for_idle_redeliver: true }, { ...ok, acked_inbox_id: row.task_id }]) {
      expect(replyConfirmedAck(row.id, bad)).toBe(false);
    }
  });
});
