import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inboxDeliveryPolicy } from "./inbox-message-policy";
import {
  decideSelfReplyHandling,
  fetchInboxWithTaskIsolation,
  hasActiveChannelBridgeConsumer,
  prioritizeExecutableInboxRows,
  type FetchInboxPageParams,
  type InboxRowLike,
} from "./inbox-task-isolation";

interface SimInboxRow extends InboxRowLike {
  id: string;
  type: "task" | "broadcast" | "reply" | "message" | "control" | "ack";
  priority: "high" | "normal" | "low";
  from_session: string;
  content: string;
  acked?: boolean;
}

describe("#6774 hasActiveChannelBridgeConsumer & decideSelfReplyHandling", () => {
  test("default channels=[] and server:commhub-only have no external channel bridge consumer", () => {
    expect(hasActiveChannelBridgeConsumer({ bridgeChannelCount: 0, externalChannels: [] })).toBe(false);
    expect(hasActiveChannelBridgeConsumer({ bridgeChannelCount: 0, externalChannels: ["server:commhub"] })).toBe(false);
    expect(hasActiveChannelBridgeConsumer({ bridgeChannelCount: 0, externalChannels: ["  SERVER:COMMHUB "] })).toBe(false);
  });

  test("active local telegram/feishu bridges or plugin:* external channels enable channel bridge consumer", () => {
    expect(hasActiveChannelBridgeConsumer({ bridgeChannelCount: 1, externalChannels: [] })).toBe(true);
    expect(hasActiveChannelBridgeConsumer({ bridgeChannelCount: 0, externalChannels: ["plugin:telegram@claude-plugins-official"] })).toBe(true);
    expect(hasActiveChannelBridgeConsumer({ bridgeChannelCount: 0, externalChannels: ["server:commhub", "plugin:feishu@custom"] })).toBe(true);
  });

  test("self reply ACKs immediately when no channel bridge is active, and stays unacked only when bridge is active", () => {
    expect(decideSelfReplyHandling({
      msgType: "reply",
      from: "小苹果公众号鸽",
      alias: "小苹果公众号鸽",
      hasChannelBridgeConsumer: false,
    })).toBe("ack-self-reply");

    expect(decideSelfReplyHandling({
      msgType: "reply",
      from: "小苹果公众号鸽",
      alias: "小苹果公众号鸽",
      hasChannelBridgeConsumer: true,
    })).toBe("leave-for-channel-bridge");

    // Post-rename live alias also matches self reply
    expect(decideSelfReplyHandling({
      msgType: "reply",
      from: "renamed-alias",
      alias: "initial-alias",
      aliases: ["renamed-alias"],
      hasChannelBridgeConsumer: false,
    })).toBe("ack-self-reply");

    // Peer replies and tasks are untouched by self-reply handling
    expect(decideSelfReplyHandling({
      msgType: "reply",
      from: "other-peer",
      alias: "小苹果公众号鸽",
      hasChannelBridgeConsumer: false,
    })).toBe("not-self-reply");

    expect(decideSelfReplyHandling({
      msgType: "task",
      from: "小苹果公众号鸽",
      alias: "小苹果公众号鸽",
      hasChannelBridgeConsumer: false,
    })).toBe("not-self-reply");
  });
});

describe("#6774 fetchInboxWithTaskIsolation & 30+ non-task head-of-line anti-starvation", () => {
  test("fast path: skips extra get_inbox call when single page is not truncated", async () => {
    const calls: FetchInboxPageParams[] = [];
    const fetched = await fetchInboxWithTaskIsolation<SimInboxRow>({
      alias: "node-a",
      limit: 20,
      fetchPage: async (params) => {
        calls.push(params);
        return {
          ok: true,
          total_pending: 3,
          has_more: false,
          messages: [
            { id: "r1", type: "reply", priority: "normal", from_session: "node-a", content: "chain_1" },
            { id: "t1", type: "task", priority: "normal", from_session: "scheduler", content: "cron job" },
            { id: "m1", type: "message", priority: "normal", from_session: "peer", content: "fyi" },
          ],
        };
      },
    });
    expect(calls).toHaveLength(1);
    expect(fetched.isolatedTaskFetchUsed).toBe(false);
    // Executable task is prioritized ahead of reply/message even within the same page
    expect(fetched.rows.map((r) => r.id)).toEqual(["t1", "r1", "m1"]);
  });

  test("35+ unacked self reply + message backlog on Hub (types supported): normal scheduled task at #36 executes on pass 1 and backlog drains to 0 when channels=[]", async () => {
    const alias = "小苹果公众号鸽";
    // Simulate Hub 0.9.17 FIFO/priority inbox: 30 chain_* self-replies + 5 plain messages ahead of a normal scheduler task
    const hubInbox: SimInboxRow[] = [
      ...Array.from({ length: 30 }, (_, i) => ({
        id: `chain_reply_${i + 1}`,
        type: "reply" as const,
        priority: "normal" as const,
        from_session: alias,
        content: `chain_${i + 1} completed`,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `plain_msg_${i + 1}`,
        type: "message" as const,
        priority: "normal" as const,
        from_session: "peer-1",
        content: `notice ${i + 1}`,
      })),
      {
        id: "sched_task_36",
        type: "task",
        priority: "normal",
        from_session: "scheduler",
        content: "BlueLeap X 热点巡检",
      },
    ];

    const fetchPage = async (params: FetchInboxPageParams) => {
      const pending = hubInbox.filter((r) => !r.acked);
      const filtered = params.types?.length
        ? pending.filter((r) => params.types!.includes(r.type as "task" | "broadcast"))
        : pending;
      const page = filtered.slice(0, params.limit);
      return {
        ok: true,
        total_pending: filtered.length,
        has_more: filtered.length > page.length,
        messages: page,
      };
    };

    const executedTasks: string[] = [];
    const ackedIds: string[] = [];
    const hasBridge = hasActiveChannelBridgeConsumer({ bridgeChannelCount: 0, externalChannels: [] });

    const runDrainPass = async () => {
      const fetched = await fetchInboxWithTaskIsolation<SimInboxRow>({
        alias,
        limit: 20,
        fetchPage,
      });
      for (const msg of fetched.rows) {
        const selfDecision = decideSelfReplyHandling({
          msgType: msg.type,
          from: msg.from_session,
          alias,
          hasChannelBridgeConsumer: hasBridge,
        });
        if (selfDecision === "leave-for-channel-bridge") continue;
        if (selfDecision === "ack-self-reply") {
          msg.acked = true;
          ackedIds.push(msg.id);
          continue;
        }
        const policy = inboxDeliveryPolicy(msg.type);
        if (!policy.deliverToRuntime) {
          msg.acked = true;
          ackedIds.push(msg.id);
          continue;
        }
        executedTasks.push(msg.id);
        msg.acked = true;
        ackedIds.push(msg.id);
      }
      return fetched;
    };

    // Pass 1: scheduled task #36 MUST execute immediately (not starved behind 35 non-task rows!)
    const pass1 = await runDrainPass();
    expect(pass1.isolatedTaskFetchUsed).toBe(true);
    expect(pass1.legacyWideFallbackUsed).toBe(false);
    expect(executedTasks).toEqual(["sched_task_36"]);
    expect(ackedIds).toHaveLength(21); // task #36 + first 20 self-replies

    // Pass 2: remaining 10 self-replies + 5 plain messages drain cleanly to 0 pending
    await runDrainPass();
    expect(hubInbox.filter((r) => !r.acked)).toHaveLength(0);
    expect(ackedIds).toHaveLength(36);
  });

  test("35+ unacked self replies with active external channel bridge: normal scheduled task executes immediately AND zero self replies are swallowed", async () => {
    const alias = "feishu-node";
    const hubInbox: SimInboxRow[] = [
      ...Array.from({ length: 32 }, (_, i) => ({
        id: `bridge_reply_${i + 1}`,
        type: "reply" as const,
        priority: "normal" as const,
        from_session: alias,
        content: `reply for feishu user #${i + 1}`,
      })),
      {
        id: "sched_task_33",
        type: "task",
        priority: "normal",
        from_session: "scheduler",
        content: "hourly check",
      },
    ];

    const hasBridge = hasActiveChannelBridgeConsumer({
      bridgeChannelCount: 1,
      externalChannels: [],
    });
    expect(hasBridge).toBe(true);

    const fetched = await fetchInboxWithTaskIsolation<SimInboxRow>({
      alias,
      limit: 20,
      fetchPage: async (params) => {
        const pending = hubInbox.filter((r) => !r.acked);
        const filtered = params.types?.length
          ? pending.filter((r) => params.types!.includes(r.type as "task" | "broadcast"))
          : pending;
        return {
          ok: true,
          total_pending: filtered.length,
          has_more: filtered.length > params.limit,
          messages: filtered.slice(0, params.limit),
        };
      },
    });

    const executedTasks: string[] = [];
    for (const msg of fetched.rows) {
      const decision = decideSelfReplyHandling({
        msgType: msg.type,
        from: msg.from_session,
        alias,
        hasChannelBridgeConsumer: hasBridge,
      });
      if (decision === "leave-for-channel-bridge") continue;
      executedTasks.push(msg.id);
      msg.acked = true;
    }

    // Scheduled task executes on pass 1 despite 32 unacked bridge replies ahead of it
    expect(executedTasks).toEqual(["sched_task_33"]);
    // All 32 self-replies remain unacked for the external channel bridge consumer
    const remainingSelfReplies = hubInbox.filter((r) => r.type === "reply" && !r.acked);
    expect(remainingSelfReplies).toHaveLength(32);
  });

  test("ultra-legacy Hub that rejects or ignores `types` falls back safely to limit=100 scan and still rescues task #35", async () => {
    const alias = "legacy-hub-node";
    const rows: SimInboxRow[] = [
      ...Array.from({ length: 34 }, (_, i) => ({
        id: `legacy_reply_${i + 1}`,
        type: "reply" as const,
        priority: "normal" as const,
        from_session: alias,
        content: `legacy reply ${i + 1}`,
      })),
      {
        id: "legacy_sched_35",
        type: "task",
        priority: "normal",
        from_session: "scheduler",
        content: "must not starve",
      },
    ];

    // Variant A: Hub rejects `types` with an error
    const warnings: string[] = [];
    const resReject = await fetchInboxWithTaskIsolation<SimInboxRow>({
      alias,
      limit: 20,
      onWarn: (m) => warnings.push(m),
      fetchPage: async (params) => {
        if (params.types) throw new Error("unknown parameter: types");
        return { ok: true, messages: rows.slice(0, params.limit) };
      },
    });
    expect(resReject.isolatedTaskFetchUsed).toBe(true);
    expect(resReject.legacyWideFallbackUsed).toBe(true);
    expect(resReject.rows[0]?.id).toBe("legacy_sched_35");
    expect(warnings.length).toBeGreaterThan(0);

    // Variant B: Hub silently ignores `types` and returns the same 20 replies
    const resIgnore = await fetchInboxWithTaskIsolation<SimInboxRow>({
      alias,
      limit: 20,
      fetchPage: async (params) => ({ ok: true, messages: rows.slice(0, params.limit) }),
    });
    expect(resIgnore.isolatedTaskFetchUsed).toBe(true);
    expect(resIgnore.legacyWideFallbackUsed).toBe(true);
    expect(resIgnore.rows[0]?.id).toBe("legacy_sched_35");
  });

  test("prioritizeExecutableInboxRows preserves control/steer > task/broadcast > non-task ordering without duplicates", () => {
    const primary: SimInboxRow[] = [
      { id: "r1", type: "reply", priority: "normal", from_session: "a", content: "" },
      { id: "steer1", type: "message", priority: "high", from_session: "u", content: "steer", meta: { delivery: "steer" } },
      { id: "t1", type: "task", priority: "high", from_session: "u", content: "human" },
      { id: "ctrl1", type: "control", priority: "high", from_session: "u", content: "interrupt" },
      { id: "m1", type: "message", priority: "normal", from_session: "p", content: "info" },
    ];
    const isolated: SimInboxRow[] = [
      { id: "t1", type: "task", priority: "high", from_session: "u", content: "human" },
      { id: "t2", type: "task", priority: "normal", from_session: "scheduler", content: "cron" },
      { id: "b1", type: "broadcast", priority: "normal", from_session: "u", content: "all" },
    ];

    const ordered = prioritizeExecutableInboxRows(
      primary,
      isolated,
      (row) => (row.meta as any)?.delivery === "steer",
    );
    expect(ordered.map((r) => r.id)).toEqual(["steer1", "ctrl1", "t1", "t2", "b1", "r1", "m1"]);
  });
});

describe("#6774 cli.ts wiring contract", () => {
  const cli = readFileSync(join(import.meta.dir, "cli.ts"), "utf8");

  test("cli.ts computes HAS_CHANNEL_BRIDGE_CONSUMER from active local bridges and externalChannels", () => {
    expect(cli).toContain("const HAS_CHANNEL_BRIDGE_CONSUMER = hasActiveChannelBridgeConsumer({");
    expect(cli).toContain("bridgeChannelCount: TELEGRAM_CHANNELS.length + FEISHU_CHANNELS.length");
    expect(cli).toContain("externalChannels: RESOLVED_CHANNELS.externalChannels");
  });

  test("cli.ts routes self replies through decideSelfReplyHandling and ACKs when no channel bridge is active", () => {
    expect(cli).toContain("const selfReplyDecision = decideSelfReplyHandling({");
    expect(cli).toContain('if (selfReplyDecision === "leave-for-channel-bridge")');
    expect(cli).toContain('if (selfReplyDecision === "ack-self-reply")');
    expect(cli).toContain('await ackAndRecordConsumed(msg, "self-reply");');
    // Regression guard: unconditional leave-unacked branch must not remain
    expect(cli).not.toContain('if (msgType === "reply" && from === ALIAS)');
  });

  test("cli.ts wires fetchInboxWithTaskIsolation into getInboxForWorkDrain while preserving getInbox for #1163 and informational lane", () => {
    expect(cli).toContain("const isolateInboxTasksIfNeeded = async (");
    expect(cli).toContain("fetchInboxWithTaskIsolation<OpenCodeInboxMessage & InboxObservation>({");
    expect(cli).toContain("const primaryMessages = await getInbox();");
    expect(cli).toContain("const messages = await isolateInboxTasksIfNeeded(primaryMessages);");
    expect(cli).toContain("const messages: OpenCodeInboxMessage[] = await getInbox();");
    // Preserve #1163 single `human_first: true` request anchor in cli.ts
    expect(cli.split("human_first: true").length).toBe(2);
  });
});
