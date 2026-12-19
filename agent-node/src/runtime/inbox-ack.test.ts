import { describe, expect, it } from "vitest";
import { createDeliveryAckTracker, deliveryAckKey, isBenignAckRejection } from "./inbox-ack";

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
