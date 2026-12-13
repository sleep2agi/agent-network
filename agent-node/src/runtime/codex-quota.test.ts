// #5937 / #6162 — Unit & invariant tests for Codex 5h/weekly quota collection,
// cross-version protocol compatibility (codex-cli 0.133.0 / 0.162.1 / 0.177.4),
// rollout JSONL fallback, sparse notification merge, silent auth/API-key degradation,
// and strict schema/security sanitization.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_QUOTA_MAX_ROLLOUT_TAIL_BYTES,
  CODEX_QUOTA_MAX_TIMEOUT_MS,
  CODEX_QUOTA_RPC_METHOD,
  createCodexQuotaMonitor,
  findRecentCodexRolloutFiles,
  isCodexQuotaWindowExpired,
  mergeCodexQuotaSnapshot,
  parseAccountRateLimitsReadResponse,
  parseAccountRateLimitsUpdatedNotification,
  parseCodexCreditsSnapshot,
  parseCodexRateLimitSnapshot,
  parseCodexRateLimitWindow,
  parseCodexRolloutRateLimitsText,
  probeCodexQuotaViaAppServer,
  readCodexQuotaFromRollout,
  sanitizeCodexQuotaSnapshot,
  type CodexQuotaSnapshot,
  type CodexRateLimitsRequester,
} from "./codex-quota.js";

const NOW_MS = Date.parse("2026-12-13T10:00:00.000Z");
const FIVE_H_RESET_SEC = Math.floor(Date.parse("2026-12-13T13:30:00.000Z") / 1000);
const WEEKLY_RESET_SEC = Math.floor(Date.parse("2026-12-19T00:00:00.000Z") / 1000);
const PAST_RESET_SEC = Math.floor(Date.parse("2026-12-13T09:00:00.000Z") / 1000);

describe("#5937 parseCodexRateLimitWindow — strict validation & whole-window discard", () => {
  test("parses official app-server v2 camelCase RateLimitWindow (0.133.0 / 0.162.1 / 0.177.4)", () => {
    const win = parseCodexRateLimitWindow({
      usedPercent: 34,
      windowDurationMins: 300,
      resetsAt: FIVE_H_RESET_SEC,
    });
    expect(win).toEqual({
      used_pct: 34,
      remaining_pct: 66,
      window_minutes: 300,
      resets_at: "2026-12-13T13:30:00.000Z",
    });
  });

  test("parses official rollout snake_case RateLimitWindow including fractional used_percent", () => {
    const win = parseCodexRateLimitWindow({
      used_percent: 12.5,
      window_minutes: 10080,
      resets_at: WEEKLY_RESET_SEC,
    });
    expect(win).toEqual({
      used_pct: 12.5,
      remaining_pct: 87.5,
      window_minutes: 10080,
      resets_at: "2026-12-19T00:00:00.000Z",
    });
  });

  test("preserves genuine 0% and 100% usage as well as nullable duration/resetsAt", () => {
    expect(
      parseCodexRateLimitWindow({ usedPercent: 0, windowDurationMins: null, resetsAt: null }),
    ).toEqual({
      used_pct: 0,
      remaining_pct: 100,
      window_minutes: null,
      resets_at: null,
    });
    expect(
      parseCodexRateLimitWindow({ usedPercent: 100, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC }),
    ).toEqual({
      used_pct: 100,
      remaining_pct: 0,
      window_minutes: 300,
      resets_at: "2026-12-13T13:30:00.000Z",
    });
  });

  test("discards entire window when usedPercent is missing, non-numeric, NaN, Infinity, <0, or >100 (never fabricates 0)", () => {
    const badUsedValues: unknown[] = [
      undefined,
      null,
      "25",
      true,
      NaN,
      Infinity,
      -Infinity,
      -0.1,
      -5,
      100.1,
      150,
      {},
      [],
    ];
    for (const bad of badUsedValues) {
      expect(
        parseCodexRateLimitWindow({
          usedPercent: bad,
          windowDurationMins: 300,
          resetsAt: FIVE_H_RESET_SEC,
        }),
      ).toBeNull();
    }
  });

  test("discards entire window when windowDurationMins/window_minutes is malformed", () => {
    const badDurations: unknown[] = [0, -300, 1.5, NaN, Infinity, "300", true, 525_601, {}];
    for (const bad of badDurations) {
      expect(
        parseCodexRateLimitWindow({
          usedPercent: 20,
          windowDurationMins: bad,
          resetsAt: FIVE_H_RESET_SEC,
        }),
      ).toBeNull();
    }
  });

  test("discards entire window when resetsAt/resets_at is malformed (0, negative, ms-scale, float, garbage string)", () => {
    const badResets: unknown[] = [
      0,
      -1,
      100,
      FIVE_H_RESET_SEC + 0.5,
      FIVE_H_RESET_SEC * 1000, // ms instead of Unix seconds -> out of range
      NaN,
      Infinity,
      "not-a-date",
      "1999-12-31T23:59:59Z",
      "2026-12-13", // missing time & UTC suffix
      true,
      {},
    ];
    for (const bad of badResets) {
      expect(
        parseCodexRateLimitWindow({
          usedPercent: 20,
          windowDurationMins: 300,
          resetsAt: bad,
        }),
      ).toBeNull();
    }
  });

  test("preserves valid past resetsAt without inferring 0% recovery and reports expired accurately", () => {
    const expired = parseCodexRateLimitWindow({
      usedPercent: 92,
      windowDurationMins: 300,
      resetsAt: PAST_RESET_SEC,
    });
    expect(expired).toEqual({
      used_pct: 92,
      remaining_pct: 8,
      window_minutes: 300,
      resets_at: "2026-12-13T09:00:00.000Z",
    });
    expect(isCodexQuotaWindowExpired(expired, NOW_MS)).toBe(true);

    const active = parseCodexRateLimitWindow({
      usedPercent: 92,
      windowDurationMins: 300,
      resetsAt: FIVE_H_RESET_SEC,
    });
    expect(isCodexQuotaWindowExpired(active, NOW_MS)).toBe(false);
    expect(isCodexQuotaWindowExpired({ ...active!, resets_at: null }, NOW_MS)).toBe(false);
  });
});

describe("#5937 parseCodexCreditsSnapshot — validation & secret defense", () => {
  test("parses camelCase and snake_case credits snapshots", () => {
    expect(
      parseCodexCreditsSnapshot({ hasCredits: true, unlimited: false, balance: "$14.25" }),
    ).toEqual({ has_credits: true, unlimited: false, balance: "$14.25" });
    expect(
      parseCodexCreditsSnapshot({ has_credits: false, unlimited: true, balance: null }),
    ).toEqual({ has_credits: false, unlimited: true, balance: null });
  });

  test("rejects malformed types, control chars, oversized strings, and secret-like balances", () => {
    expect(parseCodexCreditsSnapshot({ hasCredits: "true", unlimited: false, balance: null })).toBeNull();
    expect(parseCodexCreditsSnapshot({ hasCredits: true, unlimited: 0, balance: null })).toBeNull();
    expect(parseCodexCreditsSnapshot({ hasCredits: true, unlimited: false, balance: 12.5 })).toBeNull();
    expect(parseCodexCreditsSnapshot({ hasCredits: true, unlimited: false, balance: "10\nsecret" })).toBeNull();
    expect(parseCodexCreditsSnapshot({ hasCredits: true, unlimited: false, balance: "sk-proj1234567890" })).toBeNull();
    expect(parseCodexCreditsSnapshot({ hasCredits: true, unlimited: false, balance: "eyJhbGciOiJIUzI1NiJ9.abc.def" })).toBeNull();
    expect(parseCodexCreditsSnapshot({ hasCredits: true, unlimited: false, balance: "Bearer secret_tok" })).toBeNull();
    expect(parseCodexCreditsSnapshot({ hasCredits: true, unlimited: false, balance: "x".repeat(40) })).toBeNull();
  });
});

describe("#5937 codex-cli 0.133.0 vs 0.162.1 vs 0.177.4 account/rateLimits/read compatibility", () => {
  test("parses codex-cli 0.133.0 GetAccountRateLimitsResponse shape", () => {
    const resp0133 = {
      rateLimits: {
        limitId: "codex",
        limitName: "Codex",
        primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
        secondary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
        credits: { hasCredits: false, unlimited: false, balance: null },
        planType: "plus",
        rateLimitReachedType: null,
      },
      rateLimitsByLimitId: null,
    };

    const snap = parseAccountRateLimitsReadResponse(resp0133, { nowMs: NOW_MS });
    expect(snap).toEqual({
      status: "ok",
      observed_at: "2026-12-13T10:00:00.000Z",
      source: "app_server_read",
      limit_id: "codex",
      limit_name: "Codex",
      plan_type: "plus",
      primary: {
        used_pct: 18,
        remaining_pct: 82,
        window_minutes: 300,
        resets_at: "2026-12-13T13:30:00.000Z",
      },
      secondary: {
        used_pct: 41,
        remaining_pct: 59,
        window_minutes: 10080,
        resets_at: "2026-12-19T00:00:00.000Z",
      },
      credits: { has_credits: false, unlimited: false, balance: null },
      ordinary_usage_allowed: null,
      rate_limit_reached_type: null,
      five_hour_remaining_pct: 82,
      five_hour_used_pct: 18,
      five_hour_reset_at: "2026-12-13T13:30:00.000Z",
      weekly_remaining_pct: 59,
      weekly_used_pct: 41,
      weekly_reset_at: "2026-12-19T00:00:00.000Z",
    });
  });

  test("parses codex-cli 0.162.1 response, supports new planType/ordinaryUsageAllowed, and drops accountId & rateLimitUpsell", () => {
    const resp0162 = {
      ordinaryUsageAllowed: true,
      accountId: "acct_live_sensitive_999",
      rateLimitUpsell: { banner: "upgrade", raw_secret: "should_never_leak" },
      rateLimitResetCredits: { availableCount: 2, credits: null },
      rateLimits: {
        limitId: "codex",
        limitName: "Codex",
        normalModelSlug: "gpt-5.4",
        primary: { usedPercent: 65, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
        secondary: { usedPercent: 22, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
        credits: { hasCredits: true, unlimited: false, balance: "$9.50" },
        individualLimit: { limit: "$100", used: "$12", remainingPercent: 88, resetsAt: WEEKLY_RESET_SEC },
        spendControlReached: false,
        planType: "promax",
        rateLimitReachedType: "rate_limit_reached",
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          limitName: "Codex",
          normalModelSlug: "gpt-5.4",
          primary: { usedPercent: 65, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
          secondary: { usedPercent: 22, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
          credits: { hasCredits: true, unlimited: false, balance: "$9.50" },
          planType: "promax",
          rateLimitReachedType: "rate_limit_reached",
        },
        codex_spark: {
          limitId: "codex_spark",
          limitName: "GPT-5.3-Codex-Spark",
          normalModelSlug: "gpt-5.3-codex-spark",
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
          secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
          credits: null,
          planType: "promax",
          rateLimitReachedType: null,
        },
      },
    };

    const snap = parseAccountRateLimitsReadResponse(resp0162, { nowMs: NOW_MS });
    expect(snap).not.toBeNull();
    expect(snap!.plan_type).toBe("promax");
    expect(snap!.ordinary_usage_allowed).toBe(true);
    expect(snap!.rate_limit_reached_type).toBe("rate_limit_reached");
    expect(snap!.five_hour_remaining_pct).toBe(35);
    expect(snap!.weekly_remaining_pct).toBe(78);
    expect(snap!.credits).toEqual({ has_credits: true, unlimited: false, balance: "$9.50" });

    // Strict zero-leakage check: accountId / rateLimitUpsell never copied anywhere.
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain("acct_live_sensitive_999");
    expect(serialized).not.toContain("should_never_leak");
    expect("accountId" in (snap as unknown as Record<string, unknown>)).toBe(false);
    expect("rateLimitUpsell" in (snap as unknown as Record<string, unknown>)).toBe(false);

    // Matching active model via `normalModelSlug` picks the dedicated bucket in `rateLimitsByLimitId`.
    const sparkSnap = parseAccountRateLimitsReadResponse(resp0162, {
      nowMs: NOW_MS,
      currentModel: "gpt-5.3-codex-spark",
    });
    expect(sparkSnap?.limit_id).toBe("codex_spark");
    expect(sparkSnap?.five_hour_used_pct).toBe(10);
    expect(sparkSnap?.five_hour_remaining_pct).toBe(90);
  });

  test("accepts forward-compatible 0.177.4 plan types (sci_plus / finserv) and falls back to rateLimitsByLimitId when primary rateLimits is malformed", () => {
    const resp0177 = {
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 999, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
        secondary: null,
        credits: null,
        planType: "sci_plus",
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          limitName: "Codex",
          primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
          secondary: null,
          credits: null,
          planType: "sci_plus",
          rateLimitReachedType: null,
        },
      },
    };
    const snap = parseAccountRateLimitsReadResponse(resp0177, { nowMs: NOW_MS });
    expect(snap?.plan_type).toBe("sci_plus");
    expect(snap?.five_hour_used_pct).toBe(15);
    expect(snap?.weekly_remaining_pct).toBeNull();
  });

  test("discards malformed primary window while preserving valid weekly secondary window", () => {
    const snap = parseCodexRateLimitSnapshot(
      {
        limitId: "codex",
        primary: { usedPercent: -10, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
        secondary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
        credits: null,
        planType: "team",
      },
      { source: "app_server_read", observedAtIso: "2026-12-13T10:00:00.000Z" },
    );
    expect(snap).not.toBeNull();
    expect(snap!.primary).toBeNull();
    expect(snap!.five_hour_used_pct).toBeNull();
    expect(snap!.five_hour_remaining_pct).toBeNull();
    expect(snap!.five_hour_reset_at).toBeNull();
    expect(snap!.secondary).toEqual({
      used_pct: 55,
      remaining_pct: 45,
      window_minutes: 10080,
      resets_at: "2026-12-19T00:00:00.000Z",
    });
    expect(snap!.weekly_remaining_pct).toBe(45);
    expect(snap!.weekly_used_pct).toBe(55);
  });

  test("maps weekly-only primary window (10080m) to weekly_* and leaves 24h custom window unclassified", () => {
    const weeklyOnly = parseCodexRateLimitSnapshot(
      {
        primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
        secondary: null,
        credits: null,
        planType: "free",
      },
      { source: "app_server_read", observedAtIso: "2026-12-13T10:00:00.000Z" },
    );
    expect(weeklyOnly?.five_hour_remaining_pct).toBeNull();
    expect(weeklyOnly?.weekly_remaining_pct).toBe(70);
    expect(weeklyOnly?.weekly_reset_at).toBe("2026-12-19T00:00:00.000Z");

    const custom24h = parseCodexRateLimitSnapshot(
      {
        primary: { usedPercent: 40, windowDurationMins: 1440, resetsAt: FIVE_H_RESET_SEC },
        secondary: null,
        credits: null,
        planType: "enterprise",
      },
      { source: "app_server_read", observedAtIso: "2026-12-13T10:00:00.000Z" },
    );
    expect(custom24h?.primary?.window_minutes).toBe(1440);
    expect(custom24h?.five_hour_remaining_pct).toBeNull();
    expect(custom24h?.weekly_remaining_pct).toBeNull();
  });

  test("returns null when both windows are malformed/absent and credits is absent/malformed", () => {
    expect(
      parseAccountRateLimitsReadResponse({
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: NaN, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
          secondary: { usedPercent: 20, windowDurationMins: -1, resetsAt: WEEKLY_RESET_SEC },
          credits: { hasCredits: "bad", unlimited: false, balance: null },
          planType: "pro",
        },
        rateLimitsByLimitId: null,
      }),
    ).toBeNull();
  });
});

describe("#5937 account/rateLimits/updated sparse rolling merge", () => {
  test("preserves previously observed plan_type, credits, ordinary_usage_allowed, and missing windows on sparse rolling update", () => {
    const initial = parseAccountRateLimitsReadResponse(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: "codex",
          limitName: "Codex",
          primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
          secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
          credits: { hasCredits: true, unlimited: false, balance: "$8.00" },
          planType: "pro",
          rateLimitReachedType: null,
        },
        rateLimitsByLimitId: null,
      },
      { nowMs: NOW_MS },
    )!;

    const sparseUpdate = parseAccountRateLimitsUpdatedNotification(
      {
        rateLimits: {
          limitId: "codex",
          limitName: null,
          primary: { usedPercent: 45, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
          secondary: null,
          credits: null,
          planType: null,
          rateLimitReachedType: null,
        },
      },
      { nowMs: NOW_MS + 60_000 },
    )!;

    const merged = mergeCodexQuotaSnapshot(initial, sparseUpdate)!;
    expect(merged.source).toBe("app_server_updated");
    expect(merged.observed_at).toBe("2026-12-13T10:01:00.000Z");
    expect(merged.five_hour_used_pct).toBe(45);
    expect(merged.five_hour_remaining_pct).toBe(55);
    // Preserved from prior `account/rateLimits/read`:
    expect(merged.weekly_used_pct).toBe(40);
    expect(merged.weekly_remaining_pct).toBe(60);
    expect(merged.plan_type).toBe("pro");
    expect(merged.limit_name).toBe("Codex");
    expect(merged.credits).toEqual({ has_credits: true, unlimited: false, balance: "$8.00" });
    expect(merged.ordinary_usage_allowed).toBe(true);
  });

  test("does not mix metadata across different limit_id buckets and prevents stale rollout from clobbering newer app-server read", () => {
    const initial = parseAccountRateLimitsReadResponse(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: "codex",
          limitName: "Codex",
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
          secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
          credits: { hasCredits: true, unlimited: false, balance: "$5.00" },
          planType: "pro",
          rateLimitReachedType: null,
        },
        rateLimitsByLimitId: null,
      },
      { nowMs: NOW_MS },
    )!;

    const otherBucket = parseAccountRateLimitsUpdatedNotification(
      {
        rateLimits: {
          limitId: "codex_spark",
          limitName: "Spark",
          primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
          secondary: null,
          credits: null,
          planType: null,
          rateLimitReachedType: null,
        },
      },
      { nowMs: NOW_MS + 10_000 },
    )!;
    const swapped = mergeCodexQuotaSnapshot(initial, otherBucket)!;
    expect(swapped.limit_id).toBe("codex_spark");
    expect(swapped.secondary).toBeNull();
    expect(swapped.credits).toBeNull();

    const olderRollout = parseCodexRolloutRateLimitsText(
      JSON.stringify({
        timestamp: "2026-12-13T09:55:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 10, window_minutes: 300, resets_at: FIVE_H_RESET_SEC },
            secondary: null,
          },
        },
      }),
      { nowMs: NOW_MS },
    )!;
    expect(mergeCodexQuotaSnapshot(initial, olderRollout)).toBe(initial);
  });
});

describe("#5937 rollout JSONL token_count.rate_limits fallback", () => {
  test("reads latest valid token_count.rate_limits, skips rate_limits:null and prose, and enforces maxAgeMs", () => {
    const lines = [
      JSON.stringify({
        timestamp: "2026-12-13T09:40:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            limit_name: "Codex",
            primary: { used_percent: 11.5, window_minutes: 300, resets_at: FIVE_H_RESET_SEC },
            secondary: { used_percent: 29, window_minutes: 10080, resets_at: WEEKLY_RESET_SEC },
            credits: { has_credits: false, unlimited: false, balance: null },
            plan_type: "pro",
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-13T09:50:00.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: 'ignoring "token_count" mentioned in prose' },
      }),
      JSON.stringify({
        timestamp: "2026-12-13T09:55:00.000Z",
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: { total_tokens: 100 } }, rate_limits: null },
      }),
    ].join("\n");

    const snap = parseCodexRolloutRateLimitsText(lines, { nowMs: NOW_MS });
    expect(snap).not.toBeNull();
    expect(snap!.source).toBe("rollout_token_count");
    expect(snap!.observed_at).toBe("2026-12-13T09:40:00.000Z");
    expect(snap!.five_hour_used_pct).toBe(11.5);
    expect(snap!.five_hour_remaining_pct).toBe(88.5);
    expect(snap!.weekly_used_pct).toBe(29);
    expect(snap!.weekly_remaining_pct).toBe(71);
    expect(snap!.plan_type).toBe("pro");

    // Stale rollout older than maxAgeMs -> null
    expect(parseCodexRolloutRateLimitsText(lines, { nowMs: NOW_MS, maxAgeMs: 5 * 60_000 })).toBeNull();
  });

  test("scans <CODEX_HOME>/sessions/YYYY/MM/DD, handles >256KiB files via tail read, and rejects symlinks & traversal", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-quota-test-"));
    try {
      const dayDir = join(root, "sessions", "2026", "12", "13");
      mkdirSync(dayDir, { recursive: true });

      const threadId = "11111111-2222-3333-4444-555555555555";
      const largeFile = join(dayDir, `rollout-2026-12-13T09-58-00-${threadId}.jsonl`);
      // > 300 KiB padding followed by a valid token_count record at the tail.
      const padLine = JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "x".repeat(4096) } }) + "\n";
      const padding = padLine.repeat(Math.ceil((CODEX_QUOTA_MAX_ROLLOUT_TAIL_BYTES + 64_000) / padLine.length));
      const tailRecord = JSON.stringify({
        timestamp: "2026-12-13T09:59:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 48, window_minutes: 300, resets_at: FIVE_H_RESET_SEC },
            secondary: { used_percent: 72, window_minutes: 10080, resets_at: WEEKLY_RESET_SEC },
            plan_type: "plus",
          },
        },
      });
      writeFileSync(largeFile, `${padding}${tailRecord}\n`);

      const snap = readCodexQuotaFromRollout({ codexHome: root, threadId, nowMs: NOW_MS });
      expect(snap?.five_hour_used_pct).toBe(48);
      expect(snap?.weekly_used_pct).toBe(72);
      expect(snap?.plan_type).toBe("plus");

      // Path traversal threadId rejected
      expect(findRecentCodexRolloutFiles(join(root, "sessions"), { threadId: "../evil" })).toEqual([]);

      // Symlink rollout file rejected (both small target where lstat.size would otherwise read JSON and directory scan)
      const smallTarget = join(root, "outside-secret-rollout.jsonl");
      writeFileSync(smallTarget, `${tailRecord}\n`);
      const linkPath = join(dayDir, "rollout-2026-12-13T23-59-59-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
      symlinkSync(smallTarget, linkPath);
      expect(readCodexQuotaFromRollout({ rolloutPath: linkPath, nowMs: NOW_MS })).toBeNull();
      const found = findRecentCodexRolloutFiles(join(root, "sessions"));
      expect(found).toEqual([largeFile]);

      // Symlinked sessions root also rejected
      const linkedHome = join(root, "linked-home");
      mkdirSync(linkedHome, { recursive: true });
      symlinkSync(join(root, "sessions"), join(linkedHome, "sessions"));
      expect(readCodexQuotaFromRollout({ codexHome: linkedHome, nowMs: NOW_MS })).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#5937 probeCodexQuotaViaAppServer & createCodexQuotaMonitor", () => {
  test("sends params=undefined for 0.133.0/0.162.1 compat, clamps timeout <=5s, and silently returns null on 401/API-key/errors", async () => {
    const calls: Array<{ method: string; params: unknown; timeoutMs: number | undefined }> = [];
    const okRequester: CodexRateLimitsRequester = {
      async request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
        calls.push({ method, params, timeoutMs });
        return {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
            secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
            credits: null,
            planType: "pro",
            rateLimitReachedType: null,
          },
          rateLimitsByLimitId: null,
        } as T;
      },
    };

    const snap = await probeCodexQuotaViaAppServer(okRequester, { timeoutMs: 30_000, nowMs: NOW_MS });
    expect(snap?.five_hour_remaining_pct).toBe(75);
    expect(calls).toEqual([
      { method: CODEX_QUOTA_RPC_METHOD, params: undefined, timeoutMs: CODEX_QUOTA_MAX_TIMEOUT_MS },
    ]);

    // API-key / unauthenticated mode skips RPC completely
    calls.length = 0;
    expect(await probeCodexQuotaViaAppServer(okRequester, { skipAuthUnavailable: true })).toBeNull();
    expect(calls.length).toBe(0);

    // 401 / method-not-found / timeout / secret-bearing error silently return null without throwing
    const failingErrors = [
      new Error("401 Unauthorized: Bearer eyJsecret.jwt.token"),
      new Error("-32601: Method not found"),
      new Error("Codex API key auth does not support ChatGPT rate limits"),
      new Error("request timeout"),
    ];
    for (const err of failingErrors) {
      const failRequester: CodexRateLimitsRequester = {
        async request() {
          throw err;
        },
      };
      expect(await probeCodexQuotaViaAppServer(failRequester, { nowMs: NOW_MS })).toBeNull();
    }
  });

  test("monitor supports single-flight refresh, rollout fallback, sparse notification merge, stale cache, and clear()", async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-quota-mon-"));
    try {
      const dayDir = join(root, "sessions", "2026", "12", "13");
      mkdirSync(dayDir, { recursive: true });
      writeFileSync(
        join(dayDir, "rollout-2026-12-13T09-58-00-aaaa.jsonl"),
        JSON.stringify({
          timestamp: "2026-12-13T09:58:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              primary: { used_percent: 33, window_minutes: 300, resets_at: FIVE_H_RESET_SEC },
              secondary: null,
              plan_type: "plus",
            },
          },
        }) + "\n",
      );

      let clock = NOW_MS;
      let mode: "ok" | "fail" = "ok";
      let unsupported = false;
      let rpcCount = 0;
      const updates: Array<CodexQuotaSnapshot | null> = [];

      const requester: CodexRateLimitsRequester = {
        async request<T>() {
          rpcCount += 1;
          if (mode === "fail") throw new Error("401 Unauthorized");
          return {
            ordinaryUsageAllowed: true,
            rateLimits: {
              limitId: "codex",
              limitName: "Codex",
              primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
              secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
              credits: { hasCredits: false, unlimited: false, balance: null },
              planType: "pro",
              rateLimitReachedType: null,
            },
            rateLimitsByLimitId: null,
          } as T;
        },
      };

      const monitor = createCodexQuotaMonitor({
        getRequester: () => requester,
        codexHome: root,
        isQuotaUnsupported: () => unsupported,
        now: () => clock,
        turnDebounceMs: 30_000,
        staleCacheMaxAgeMs: 30 * 60_000,
        onUpdated: (s) => updates.push(s),
      });

      // Single-flight concurrent refresh deduplicates RPC calls.
      const [r1, r2] = await Promise.all([
        monitor.refresh({ notifyOnChange: true }),
        monitor.refresh({ notifyOnChange: true }),
      ]);
      expect(rpcCount).toBe(1);
      expect(r1?.five_hour_remaining_pct).toBe(80);
      expect(r2?.five_hour_remaining_pct).toBe(80);
      expect(updates.length).toBe(1);

      // Debounced refreshAfterTurn skips RPC within 30s.
      clock += 10_000;
      await monitor.refreshAfterTurn();
      expect(rpcCount).toBe(1);

      // Live sparse notification updates 5h while preserving weekly & plan_type.
      clock += 5_000;
      const afterNotif = monitor.applyNotification({
        rateLimits: {
          limitId: "codex",
          limitName: null,
          primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
          secondary: null,
          credits: null,
          planType: null,
          rateLimitReachedType: null,
        },
      });
      expect(afterNotif?.five_hour_used_pct).toBe(55);
      expect(afterNotif?.weekly_used_pct).toBe(40);
      expect(afterNotif?.plan_type).toBe("pro");
      expect(updates.length).toBe(2);

      // Transient RPC failure keeps newer cached snapshot (older rollout 09:58 does NOT clobber 10:00:15).
      mode = "fail";
      clock += 60_000;
      const afterFail = await monitor.refresh({ notifyOnChange: true });
      expect(afterFail?.five_hour_used_pct).toBe(55);

      // Explicit switch to API-key/unauthenticated mode clears quota immediately without errors.
      unsupported = true;
      const afterUnsupported = await monitor.refresh({ notifyOnChange: true });
      expect(afterUnsupported).toBeNull();
      expect(monitor.current()).toBeNull();
      expect(updates[updates.length - 1]).toBeNull();

      // When RPC is unavailable on fresh start, falls back to rollout JSONL cleanly.
      unsupported = false;
      monitor.clear();
      const fromRollout = await monitor.refresh({ notifyOnChange: true });
      expect(fromRollout?.source).toBe("rollout_token_count");
      expect(fromRollout?.five_hour_used_pct).toBe(33);
      expect(fromRollout?.plan_type).toBe("plus");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#5937 sanitizeCodexQuotaSnapshot & static security boundaries", () => {
  test("whitelist-projects valid snapshots, strips untrusted keys, and rejects tampered/malformed payloads", () => {
    const valid = parseAccountRateLimitsReadResponse(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: "codex",
          limitName: "Codex",
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: FIVE_H_RESET_SEC },
          secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: WEEKLY_RESET_SEC },
          credits: { hasCredits: true, unlimited: false, balance: "$12.00" },
          planType: "pro",
          rateLimitReachedType: null,
        },
        rateLimitsByLimitId: null,
      },
      { nowMs: NOW_MS },
    )!;

    const clean = sanitizeCodexQuotaSnapshot({
      ...valid,
      // Tamper summary & inject untrusted secret keys:
      five_hour_remaining_pct: 99,
      accountId: "acct_leaked",
      access_token: "eyJleaked.jwt.tok",
    });
    expect(clean).toEqual(valid);
    expect("accountId" in (clean as unknown as Record<string, unknown>)).toBe(false);
    expect("access_token" in (clean as unknown as Record<string, unknown>)).toBe(false);

    // Invalid status / source / observed_at -> null
    expect(sanitizeCodexQuotaSnapshot({ ...valid, status: "needs_login" })).toBeNull();
    expect(sanitizeCodexQuotaSnapshot({ ...valid, source: "bogus" })).toBeNull();
    expect(sanitizeCodexQuotaSnapshot({ ...valid, observed_at: "not-iso" })).toBeNull();
    expect(
      sanitizeCodexQuotaSnapshot({
        ...valid,
        primary: { ...valid.primary!, used_pct: 120 },
        secondary: null,
        credits: null,
      }),
    ).toBeNull();
  });

  test("codex-quota.ts is strictly read-only, never logs to console, and never reads auth.json", () => {
    const src = readFileSync(join(import.meta.dir, "codex-quota.ts"), "utf8");
    expect(src).not.toMatch(/\bconsole\.(?:log|warn|error|info|debug)\b/);
    expect(src).not.toMatch(/\b(?:writeFile|appendFile|rename|unlink|mkdir)(?:Sync)?\b/);
    expect(src).not.toContain("auth.json");
  });

  test("#5937 PR 2 cli.ts & bridge wiring preserves full lifecycle hooks without polluting processWithCodexAppServer sandbox", () => {
    const cliSrc = readFileSync(join(import.meta.dir, "../cli.ts"), "utf8");
    expect(cliSrc).toContain("createCodexQuotaMonitor");
    expect(cliSrc).toContain("codexQuotaSnapshotFields");
    expect(cliSrc).toContain("isCodexQuotaAuthUnavailable");
    expect(cliSrc).toContain('opened.bridge.on("rate_limits_updated"');
    expect(cliSrc).toContain("codexQuotaMonitor?.applyNotification(params)");
    expect(cliSrc).toContain("codexQuotaMonitor?.refreshAfterTurn()");
    expect(cliSrc).toContain("codexQuotaMonitor?.clear(");
    expect(cliSrc).toContain("codexQuotaMonitor?.stop()");

    const bridgeSrc = readFileSync(join(import.meta.dir, "codex-app-server-bridge.ts"), "utf8");
    expect(bridgeSrc).toContain('"account/rateLimits/updated"');
    expect(bridgeSrc).toContain('"rate_limits_updated"');
  });
});
