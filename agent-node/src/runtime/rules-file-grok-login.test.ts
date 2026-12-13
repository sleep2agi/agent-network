// #6175 — Unit tests for Grok Device Code doorbell op dispatch in rules-file.ts.

import { describe, expect, test } from "bun:test";
import { processRulesFileRequests, type RulesFileRequest } from "./rules-file";

describe("#6175 rules-file grok_login_* doorbell dispatch", () => {
  test("dispatches grok_login_start / read / cancel without logging userCode or verificationUrl", async () => {
    const queue: RulesFileRequest[] = [
      { request_id: "req_g_start", op: "grok_login_start" },
      { request_id: "req_g_read", op: "grok_login_read", content: JSON.stringify({ login_id: "gk_1" }) },
      { request_id: "req_g_cancel", op: "grok_login_cancel", content: JSON.stringify({ login_id: "gk_1" }) },
    ];
    const acks: Array<Record<string, unknown>> = [];
    const logs: string[] = [];
    const statusCalls: Array<string | undefined> = [];
    const cancelCalls: Array<string | undefined> = [];

    const handled = await processRulesFileRequests({
      runtime: "grok",
      workDir: process.cwd(),
      log: (m) => logs.push(m),
      warn: (m) => logs.push(m),
      callCommHub: async (method, params) => {
        if (method === "get_rules_file_request") return { ok: true, request: queue.shift() ?? null };
        if (method === "ack_rules_file_request") {
          acks.push(params);
          return { ok: true };
        }
        return { ok: true };
      },
      grokLogin: {
        start: async () => ({
          ok: true,
          view: {
            loginId: "gk_1",
            status: "awaiting_user",
            challenge: {
              loginId: "gk_1",
              verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH",
              userCode: "ABCD-EFGH",
              expiresAt: 1_900_000_000_000,
            },
          },
        }),
        status: (loginId) => {
          statusCalls.push(loginId);
          return { loginId: loginId ?? null, status: "authenticated", account: "ali***ce@example.com" };
        },
        cancel: (loginId) => {
          cancelCalls.push(loginId);
          return true;
        },
      },
    });

    expect(handled).toBe(3);
    expect(acks).toHaveLength(3);
    expect(acks[0]?.status).toBe("done");
    expect(acks[0]?.file_name).toBe("grok-login");
    expect(JSON.parse(String(acks[0]?.content))).toMatchObject({
      loginId: "gk_1",
      status: "awaiting_user",
      challenge: {
        verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH",
        userCode: "ABCD-EFGH",
      },
    });
    expect(acks[1]?.status).toBe("done");
    expect(acks[1]?.file_name).toBe("grok-login");
    expect(statusCalls).toEqual(["gk_1"]);
    expect(JSON.parse(String(acks[1]?.content))).toEqual({
      loginId: "gk_1",
      status: "authenticated",
      account: "ali***ce@example.com",
    });
    expect(acks[2]?.status).toBe("done");
    expect(acks[2]?.file_name).toBe("grok-login");
    expect(cancelCalls).toEqual(["gk_1"]);
    expect(JSON.parse(String(acks[2]?.content))).toEqual({ cancelled: true });

    // One-time device code and verification URL must NEVER appear in node logs.
    const joinedLogs = logs.join("\n");
    expect(joinedLogs).not.toContain("ABCD-EFGH");
    expect(joinedLogs).not.toContain("accounts.x.ai");
  });

  test("handles empty or malformed content on grok_login_read / grok_login_cancel gracefully", async () => {
    const queue: RulesFileRequest[] = [
      { request_id: "req_g_read_empty", op: "grok_login_read" },
      { request_id: "req_g_cancel_bad", op: "grok_login_cancel", content: "{not-json" },
    ];
    const acks: Array<Record<string, unknown>> = [];
    const seenRead: Array<string | undefined> = [];
    const seenCancel: Array<string | undefined> = [];

    const handled = await processRulesFileRequests({
      runtime: "grok",
      workDir: process.cwd(),
      log: () => {},
      warn: () => {},
      callCommHub: async (method, params) => {
        if (method === "get_rules_file_request") return { ok: true, request: queue.shift() ?? null };
        if (method === "ack_rules_file_request") {
          acks.push(params);
          return { ok: true };
        }
        return { ok: true };
      },
      grokLogin: {
        start: async () => ({ ok: false, reason: "no_challenge", view: { loginId: null, status: "failed", error: "no_challenge" } }),
        status: (loginId) => {
          seenRead.push(loginId);
          return { loginId: null, status: "idle" };
        },
        cancel: (loginId) => {
          seenCancel.push(loginId);
          return false;
        },
      },
    });

    expect(handled).toBe(2);
    expect(seenRead).toEqual([undefined]);
    expect(seenCancel).toEqual([undefined]);
    expect(acks[0]?.status).toBe("done");
    expect(acks[1]?.status).toBe("done");
  });

  test("fails closed with file_name=grok-login on non-Grok runtimes and start errors", async () => {
    const queue: RulesFileRequest[] = [
      { request_id: "req_non_grok_start", op: "grok_login_start" },
      { request_id: "req_non_grok_read", op: "grok_login_read" },
      { request_id: "req_non_grok_cancel", op: "grok_login_cancel" },
    ];
    const acks: Array<Record<string, unknown>> = [];

    const handled = await processRulesFileRequests({
      runtime: "claude",
      workDir: process.cwd(),
      log: () => {},
      warn: () => {},
      callCommHub: async (method, params) => {
        if (method === "get_rules_file_request") return { ok: true, request: queue.shift() ?? null };
        if (method === "ack_rules_file_request") {
          acks.push(params);
          return { ok: true };
        }
        return { ok: true };
      },
    });

    expect(handled).toBe(3);
    for (const ack of acks) {
      expect(ack.status).toBe("failed");
      expect(ack.file_name).toBe("grok-login");
      expect(String(ack.error)).toContain("does not serve grok login");
    }

    // Start failure from grokLogin also acks failed with file_name=grok-login.
    const errQueue: RulesFileRequest[] = [{ request_id: "req_fail", op: "grok_login_start" }];
    const errAcks: Array<Record<string, unknown>> = [];
    await processRulesFileRequests({
      runtime: "grok",
      workDir: process.cwd(),
      log: () => {},
      warn: () => {},
      callCommHub: async (method, params) => {
        if (method === "get_rules_file_request") return { ok: true, request: errQueue.shift() ?? null };
        if (method === "ack_rules_file_request") {
          errAcks.push(params);
          return { ok: true };
        }
        return { ok: true };
      },
      grokLogin: {
        start: async () => ({
          ok: false,
          reason: "invalid_challenge",
          view: { loginId: "gk_bad", status: "failed", error: "invalid_challenge" },
        }),
        status: () => ({ loginId: null, status: "idle" }),
        cancel: () => false,
      },
    });
    expect(errAcks[0]?.status).toBe("failed");
    expect(errAcks[0]?.file_name).toBe("grok-login");
    expect(String(errAcks[0]?.error)).toContain("invalid_challenge");
  });
});
