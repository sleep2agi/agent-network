// #6135 (#6131 PR 2) — Unit tests for Codex Device Code doorbell op dispatch in rules-file.ts.

import { describe, expect, test } from "bun:test";
import { processRulesFileRequests, type RulesFileRequest } from "./rules-file";

describe("#6135 rules-file codex_login_* doorbell dispatch", () => {
  test("dispatches codex_login_start / read / cancel without logging userCode", async () => {
    const queue: RulesFileRequest[] = [
      { request_id: "req_start", op: "codex_login_start" },
      { request_id: "req_read", op: "codex_login_read", content: JSON.stringify({ login_id: "cx_1" }) },
      { request_id: "req_cancel", op: "codex_login_cancel", content: JSON.stringify({ login_id: "cx_1" }) },
    ];
    const acks: Array<Record<string, unknown>> = [];
    const logs: string[] = [];
    const statusCalls: Array<string | undefined> = [];
    const cancelCalls: Array<string | undefined> = [];

    const handled = await processRulesFileRequests({
      runtime: "codex-app-server",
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
      codexLogin: {
        start: async () => ({
          ok: true,
          view: {
            loginId: "cx_1",
            status: "awaiting_user",
            challenge: {
              loginId: "cx_1",
              verificationUrl: "https://auth.openai.com/codex/device",
              userCode: "SECR-9999",
              expiresAt: 1_900_000_000_000,
            },
          },
        }),
        status: (loginId) => {
          statusCalls.push(loginId);
          return { loginId: loginId ?? null, status: "authenticated", account: "van***hu@gmail.com" };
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
    expect(JSON.parse(String(acks[0]?.content))).toMatchObject({ loginId: "cx_1", status: "awaiting_user" });
    expect(acks[1]?.status).toBe("done");
    expect(statusCalls).toEqual(["cx_1"]);
    expect(JSON.parse(String(acks[1]?.content))).toEqual({ loginId: "cx_1", status: "authenticated", account: "van***hu@gmail.com" });
    expect(acks[2]?.status).toBe("done");
    expect(cancelCalls).toEqual(["cx_1"]);
    expect(JSON.parse(String(acks[2]?.content))).toEqual({ cancelled: true });
    // User code must never be printed to node logs.
    expect(logs.join("\n")).not.toContain("SECR-9999");
  });

  test("fails closed with file_name=codex-login when runtime does not inject codexLogin", async () => {
    const queue: RulesFileRequest[] = [{ request_id: "req_non_codex", op: "codex_login_start" }];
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
    expect(handled).toBe(1);
    expect(acks[0]?.status).toBe("failed");
    expect(acks[0]?.file_name).toBe("codex-login");
    expect(String(acks[0]?.error)).toContain("does not serve codex login");
  });
});
