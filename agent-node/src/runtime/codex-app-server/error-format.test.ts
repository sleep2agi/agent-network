import { describe, expect, test } from "bun:test";
import {
  extractCodexTurnErrorText,
  formatCodexAppServerClientError,
  isRetryingCodexClientError,
} from "./error-format";
import { probeCodexModelList } from "./runtime";
import { classifyModelAuthError } from "../codex-health";
import { parseCodexModelsCatalog } from "../codex-catalog";

describe("codex-app-server client error formatting & auth signal preservation", () => {
  test("formats JSON-RPC error notification objects into readable text (never [object Object])", () => {
    const payload = {
      threadId: "thr_1",
      turnId: "turn_1",
      willRetry: false,
      error: {
        message: "unexpected status 401 Unauthorized: token refresh failed",
        codexErrorInfo: "unauthorized",
        additionalDetails: "refresh_token_reused",
      },
    };
    const formatted = formatCodexAppServerClientError(payload);
    expect(formatted).not.toContain("[object Object]");
    expect(formatted).toContain("401 Unauthorized");
    expect(formatted).toContain("refresh_token_reused");
    expect(formatted).toContain("willRetry=false");
    expect(isRetryingCodexClientError(payload)).toBe(false);
    expect(classifyModelAuthError(formatted)).toBe("revoked");
  });

  test("preserves 401 signal when only codexErrorInfo indicates unauthorized or httpStatusCode=401", () => {
    const unauthorizedEnum = {
      willRetry: false,
      error: {
        message: "upstream request failed",
        codexErrorInfo: "unauthorized",
      },
    };
    const formattedEnum = formatCodexAppServerClientError(unauthorizedEnum);
    expect(formattedEnum).toContain("status=401 Unauthorized");
    expect(classifyModelAuthError(formattedEnum)).toBe("expired");

    const http401Nested = {
      willRetry: true,
      error: {
        message: "connection failed",
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
      },
    };
    const formattedNested = formatCodexAppServerClientError(http401Nested);
    expect(formattedNested).toContain("status=401 Unauthorized");
    expect(formattedNested).toContain("willRetry=true");
    expect(isRetryingCodexClientError(http401Nested)).toBe(true);
    expect(classifyModelAuthError(formattedNested)).toBe("expired");
  });

  test("redacts bearer tokens, API keys, and query tokens while handling unknown/circular objects", () => {
    const leaky = {
      message: "Authorization: Bearer secret_abc123 sk-1234567890abcdef ntok_xyz12345 https://example.com/cb?refresh_token=supersecret",
    };
    const formatted = formatCodexAppServerClientError(leaky);
    expect(formatted).not.toContain("secret_abc123");
    expect(formatted).not.toContain("sk-1234567890abcdef");
    expect(formatted).not.toContain("ntok_xyz12345");
    expect(formatted).not.toContain("supersecret");
    expect(formatted).toContain("[redacted]");

    const circular: Record<string, unknown> = { detail: "custom" };
    circular.self = circular;
    const formattedCircular = formatCodexAppServerClientError(circular);
    expect(formattedCircular).not.toContain("[object Object]");
    expect(formattedCircular).toContain("custom");

    expect(formatCodexAppServerClientError({})).toBe("unknown client error object");
  });

  test("extractCodexTurnErrorText keeps plain message verbatim and preserves additionalDetails/401", () => {
    expect(extractCodexTurnErrorText({ message: "boom" })).toBe("boom");
    expect(
      extractCodexTurnErrorText({
        message: "request failed",
        additionalDetails: "invalid_grant",
        codexErrorInfo: "unauthorized",
      }),
    ).toBe("request failed (invalid_grant; status=401 Unauthorized)");
    expect(extractCodexTurnErrorText(null)).toBeUndefined();
  });
});

describe("probeCodexModelList (codex-cli 0.162.1 & legacy graceful degradation)", () => {
  test("probes paginated model/list with gpt-6.1-sol, gpt-6-astra and full effort tiers", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const client = {
      async request<R = unknown>(method: string, params?: unknown): Promise<R> {
        calls.push({ method, params });
        const cursor = (params as { cursor?: string } | undefined)?.cursor;
        if (!cursor) {
          return {
            data: [
              {
                id: "gpt-6.1-sol",
                supportedReasoningEfforts: [
                  { reasoningEffort: "low" },
                  { reasoningEffort: "medium" },
                  { reasoningEffort: "high" },
                  { reasoningEffort: "xhigh" },
                  { reasoningEffort: "max" },
                  { reasoningEffort: "ultra" },
                ],
              },
            ],
            nextCursor: "page_2",
          } as R;
        }
        return {
          data: [
            {
              id: "gpt-6-astra",
              supportedReasoningEfforts: [
                { reasoningEffort: "low" },
                { reasoningEffort: "medium" },
                { reasoningEffort: "high" },
                { reasoningEffort: "xhigh" },
                { reasoningEffort: "max" },
                { reasoningEffort: "ultra" },
              ],
            },
          ],
          nextCursor: null,
        } as R;
      },
    };

    const raw = await probeCodexModelList(client);
    expect(calls).toHaveLength(2);
    const parsed = parseCodexModelsCatalog(raw);
    expect(parsed).toEqual({
      models: ["gpt-6.1-sol", "gpt-6-astra"],
      efforts: [
        "gpt-6.1-sol=low,medium,high,xhigh,max,ultra",
        "gpt-6-astra=low,medium,high,xhigh,max,ultra",
      ],
    });
  });

  test("degrades gracefully when older codex-cli rejects model/list (-32601)", async () => {
    const client = {
      async request<R = unknown>(): Promise<R> {
        const err = new Error("codex JSON-RPC error -32601: Method not found (method=model/list)");
        (err as Error & { code?: number }).code = -32601;
        throw err;
      },
    };
    const raw = await probeCodexModelList(client);
    expect(raw).toBeNull();
    expect(parseCodexModelsCatalog(raw)).toBeNull();
  });
});
