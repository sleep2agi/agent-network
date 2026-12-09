import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPENCODE_V2_BACKEND } from "../opencode-backend";
import {
  buildOpenCodeV2UsageSnapshot,
  extractContextTokensFromDescMessages,
  lookupModelContextLimit,
  opencodeUsageCountersChanged,
  toOpenCodeUsageHeartbeatSnapshot,
  type OpenCodeV2UsageSnapshot,
} from "./usage";
import { openVettedOpenCodeV2Copresence } from "./v2-session";

describe("OpenCode V2 usage & active context parsing (#6047)", () => {
  test("parses real @opencode/cli@2.0.22 Session.Info + Assistant message + Model.Info payloads", () => {
    const sessionBody = {
      data: {
        id: "ses_demo123",
        projectID: "proj_1",
        cost: 1.2345678,
        tokens: {
          input: 12_500,
          output: 3_400,
          reasoning: 900,
          cache: { read: 180_000, write: 4_200 },
        },
        model: { providerID: "anthropic", id: "claude-sonnet-4-6", variant: "high" },
      },
    };
    // order=desc (newest first)
    const messagesDescBody = {
      data: [
        { id: "msg_idle", type: "idle", outcome: "succeeded" },
        {
          id: "msg_asst_latest",
          type: "assistant",
          model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
          cost: 0.12,
          tokens: {
            input: 400,
            output: 1_200,
            reasoning: 300,
            cache: { read: 42_000, write: 1_100 },
          },
          content: [{ type: "text", text: "sensitive reply text must never leak" }],
        },
        {
          id: "msg_asst_older",
          type: "assistant",
          model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
          tokens: { input: 200, output: 500, reasoning: 0, cache: { read: 10_000, write: 0 } },
        },
      ],
    };
    const modelCatalogBody = {
      location: { directory: "/ws" },
      data: [
        {
          id: "claude-sonnet-4-6",
          modelID: "claude-sonnet-4-6",
          providerID: "anthropic",
          limit: { context: 200_000, output: 64_000 },
        },
      ],
    };

    const snap = buildOpenCodeV2UsageSnapshot({
      sessionBody,
      messagesDescBody,
      modelCatalogBody,
      nowIso: "2026-12-09T10:15:00.000Z",
    });

    expect(snap).toEqual({
      input: 12_500,
      output: 3_400,
      reasoning: 900,
      cache: { read: 180_000, write: 4_200 },
      costUsd: 1.234568,
      contextTokens: 45_000, // 400 + 1200 + 300 + 42000 + 1100 (OpenCode V2 EC()/Np())
      contextLimit: 200_000,
      observedAt: "2026-12-09T10:15:00.000Z",
    });

    const hb = toOpenCodeUsageHeartbeatSnapshot(snap);
    expect(hb).toEqual({
      observed_at: "2026-12-09T10:15:00.000Z",
      context_tokens: 45_000,
      context_limit: 200_000,
      session_input: 12_500,
      session_output: 3_400,
      session_cache_read: 180_000,
      cost_usd: 1.234568,
    });
    expect(JSON.stringify(hb)).not.toContain("sensitive reply text");
  });

  test("stops at completed compaction boundary and falls back to session model for context_limit", () => {
    const messagesDescBody = {
      data: [
        { id: "msg_c", type: "compaction", status: "completed" },
        {
          id: "msg_pre_compact",
          type: "assistant",
          model: { providerID: "openai", id: "gpt-5.4" },
          tokens: { input: 50_000, output: 10_000, reasoning: 0, cache: { read: 100_000, write: 0 } },
        },
      ],
    };
    const extracted = extractContextTokensFromDescMessages(messagesDescBody);
    expect(extracted).toEqual({ contextTokens: null });

    const snap = buildOpenCodeV2UsageSnapshot({
      sessionBody: {
        data: {
          cost: 0.45,
          tokens: { input: 50_000, output: 10_000, reasoning: 0, cache: { read: 100_000, write: 0 } },
          model: { providerID: "openai", id: "gpt-5.4" },
        },
      },
      messagesDescBody,
      modelCatalogBody: {
        data: [{ providerID: "openai", id: "gpt-5.4", limit: { context: 1_000_000, output: 128_000 } }],
      },
      nowIso: "2026-12-09T10:16:00.000Z",
    });
    expect(snap?.contextTokens).toBeNull();
    expect(snap?.contextLimit).toBe(1_000_000);
  });

  test("degrades missing, malformed, or negative fields to null without fabricating numbers", () => {
    expect(buildOpenCodeV2UsageSnapshot({ sessionBody: null })).toBeUndefined();
    expect(buildOpenCodeV2UsageSnapshot({ sessionBody: { data: {} } })).toBeUndefined();
    expect(lookupModelContextLimit({ data: [{ providerID: "p", id: "m", limit: { context: 0 } }] }, { providerID: "p", id: "m" })).toBeNull();

    const partial = buildOpenCodeV2UsageSnapshot({
      sessionBody: {
        data: {
          cost: -5,
          tokens: { input: 100, output: Number.NaN, cache: { read: -1 } },
        },
      },
      messagesDescBody: { data: [{ type: "assistant", tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }] },
      modelCatalogBody: undefined,
      nowIso: "2026-12-09T10:17:00.000Z",
    });
    expect(partial).toEqual({
      input: 100,
      costUsd: null,
      contextTokens: null,
      contextLimit: null,
      observedAt: "2026-12-09T10:17:00.000Z",
    });
    expect(toOpenCodeUsageHeartbeatSnapshot(partial)).toEqual({
      observed_at: "2026-12-09T10:17:00.000Z",
      context_tokens: null,
      context_limit: null,
      session_input: 100,
      session_output: null,
      session_cache_read: null,
      cost_usd: null,
    });
    expect(toOpenCodeUsageHeartbeatSnapshot({
      costUsd: null,
      contextTokens: null,
      contextLimit: null,
    } as OpenCodeV2UsageSnapshot)).toBeNull();
  });

  test("opencodeUsageCountersChanged ignores timestamp-only refreshes and detects counter changes", () => {
    const a = {
      observed_at: "2026-12-09T10:00:00.000Z",
      context_tokens: 10_000,
      context_limit: 200_000,
      session_input: 2_000,
      session_output: 800,
      session_cache_read: 7_200,
      cost_usd: 0.05,
    };
    const b = { ...a, observed_at: "2026-12-09T10:05:00.000Z" };
    expect(opencodeUsageCountersChanged(null, a)).toBe(true);
    expect(opencodeUsageCountersChanged(a, b)).toBe(false);
    expect(opencodeUsageCountersChanged(a, { ...b, context_tokens: 12_000 })).toBe(true);
    expect(opencodeUsageCountersChanged(a, { ...b, cost_usd: 0.06 })).toBe(true);
  });

  test("v2-session usageSnapshot() fetches session+messages+model, caches /api/model, and degrades gracefully on endpoint failure", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "anet-oc-v2-usage-"));
    const password = "test-v2-usage-pass";
    const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    const sid = "ses_UsageTest6047";
    let modelCalls = 0;
    let failEnrichment = false;
    let hangMessages = false;

    const server = createServer((req, res) => {
      if (req.headers.authorization !== expectedAuth) {
        res.statusCode = 401;
        res.end("unauthorized");
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      res.setHeader("content-type", "application/json");
      if (url.pathname === "/api/info") {
        res.end(JSON.stringify({ version: "2.0.22", pid: process.pid }));
        return;
      }
      if (url.pathname === "/api/mcp") {
        res.end(JSON.stringify({ data: [{ name: "commhub", status: { status: "connected" } }], location: { directory: workDir } }));
        return;
      }
      if (url.pathname === "/api/rpc/anet.commhub-readiness/ready") {
        res.end(JSON.stringify({ output: { ready: true } }));
        return;
      }
      if (url.pathname === "/api/session" && req.method === "POST") {
        res.end(JSON.stringify({ data: { id: sid, location: { directory: workDir }, model: { providerID: "stub", id: "m1" } } }));
        return;
      }
      if (url.pathname === `/api/session/${sid}` && req.method === "GET") {
        res.end(JSON.stringify({
          data: {
            id: sid,
            location: { directory: workDir },
            model: { providerID: "stub", id: "m1" },
            cost: 0.42,
            tokens: { input: 1_500, output: 600, reasoning: 100, cache: { read: 8_000, write: 200 } },
          },
        }));
        return;
      }
      if (url.pathname === `/api/session/${sid}/message` && req.method === "GET") {
        if (hangMessages) {
          // Intentionally never respond; usageSnapshot() must stay bounded within ~2s and degrade cleanly.
          return;
        }
        if (failEnrichment) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: "boom" }));
          return;
        }
        res.end(JSON.stringify({
          data: [
            {
              id: "msg_a1",
              type: "assistant",
              model: { providerID: "stub", id: "m1" },
              tokens: { input: 500, output: 200, reasoning: 50, cache: { read: 4_000, write: 100 } },
            },
          ],
          cursor: { previous: null, next: null },
        }));
        return;
      }
      if (url.pathname === "/api/model" && req.method === "GET") {
        modelCalls += 1;
        res.end(JSON.stringify({
          location: { directory: workDir },
          data: [{ providerID: "stub", id: "m1", modelID: "m1", limit: { context: 128_000, output: 16_000 } }],
        }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };

    const session = await openVettedOpenCodeV2Copresence({
      backend: OPENCODE_V2_BACKEND,
      binary: "",
      env: {},
      cwd: workDir,
      workDir,
      model: "stub/m1",
      sharedServer: { url: `http://127.0.0.1:${port}`, password },
      tmuxRunner: () => "",
      tmuxRespawn: () => {},
    });

    try {
      const first = await session.usageSnapshot?.();
      expect(first).toMatchObject({
        input: 1_500,
        output: 600,
        reasoning: 100,
        cache: { read: 8_000, write: 200 },
        costUsd: 0.42,
        contextTokens: 4_850,
        contextLimit: 128_000,
      });
      expect(typeof first?.observedAt).toBe("string");
      expect(modelCalls).toBe(1);

      // Second snapshot reuses cached /api/model (still 1 call)
      const second = await session.usageSnapshot?.();
      expect(second?.contextLimit).toBe(128_000);
      expect(modelCalls).toBe(1);

      // If /message fails, session tokens + costUsd + cached contextLimit still survive with contextTokens=null
      failEnrichment = true;
      const degraded = await session.usageSnapshot?.();
      expect(degraded).toMatchObject({
        input: 1_500,
        output: 600,
        costUsd: 0.42,
        contextTokens: null,
        contextLimit: 128_000,
      });

      // If /message hangs, usageSnapshot() stays strictly bounded (~2s) and degrades contextTokens to null
      failEnrichment = false;
      hangMessages = true;
      const t0 = Date.now();
      const timedOut = await session.usageSnapshot?.();
      const elapsedMs = Date.now() - t0;
      expect(elapsedMs).toBeLessThan(3_500);
      expect(timedOut).toMatchObject({
        input: 1_500,
        output: 600,
        costUsd: 0.42,
        contextTokens: null,
        contextLimit: 128_000,
      });
    } finally {
      await session.close();
      server.closeAllConnections?.();
      server.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 15_000);
});
