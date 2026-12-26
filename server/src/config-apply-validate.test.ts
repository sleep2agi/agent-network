// Coverage for the RFC-024 patch validators / classifiers. Pinned at
// the helper layer so the contract (allowlist + security-flag gate +
// per-field range/enum + apply-mode classification) can't drift
// silently. SEC-2 fail-closed regression guard included — any future
// "convenience" change that lets non-admin remote-flip a security flag
// fails these tests.

import { describe, expect, test } from "bun:test";
import {
  ALLOWED_FLAGS,
  SECURITY_SENSITIVE_FLAGS,
  RESTART_REQUIRED_FLAGS,
  EDITABLE_CHANNELS,
  isAllowedToChangeFlag,
  computeApplyMode,
  readOpencodeSnapshotFlags,
  readAgyHotModelCapable,
  readConfigUpdateCapable,
  configUpdateCapabilityDivergence,
  readSystemdSupervision,
  validatePatch,
  validateUploadAllowlistFlag,
  sanitizeUploadAllowlistSnapshot,
  flagValueMatchesSnapshot,
  narrowChannelsPatch,
} from "./config-apply-validate";

describe("ALLOWED_FLAGS — exact contract (no silent extension)", () => {
  test("contains exactly the 5 fields from RFC-024 §4 (teammateMode dropped per #290 review)", () => {
    // teammateMode was originally listed in the 6-flag scope but
    // investigation found it's only consumed by the claude-code-cli
    // spawn path (agent-network/bin/cli.ts), NOT by the agent-node-
    // driven runtimes the config-apply pipeline targets. Including it
    // would silently ack `applied` for no-op changes — same class as
    // the BLOCKER 2 schema-mismatch issue. P2 to add a claude-code-cli
    // config-apply path.
    expect([...ALLOWED_FLAGS].sort()).toEqual([
      "approvalPolicy",
      "budget",
      "copresenceFullAccess",
      "dangerouslySkipPermissions",
      "experimentalMultiSession",
      "maxTurns",
      "modelReasoningEffort",
      "permissionMode",
      "sandboxMode",
      "skipGitRepoCheck",
      "timeout",
      "uploadAllowlist",
    ]);
  });
});

describe("SECURITY_SENSITIVE_FLAGS — privilege-elevation surface", () => {
  test("contains privilege-elevation flags (teammateMode dropped — see ALLOWED_FLAGS comment)", () => {
    expect([...SECURITY_SENSITIVE_FLAGS].sort()).toEqual([
      "approvalPolicy",
      "copresenceFullAccess",
      "dangerouslySkipPermissions",
      "experimentalMultiSession",
      "permissionMode",
      "sandboxMode",
      "uploadAllowlist",
    ]);
  });

  test("every security-sensitive flag is also in ALLOWED_FLAGS (sanity)", () => {
    for (const f of SECURITY_SENSITIVE_FLAGS) expect(ALLOWED_FLAGS.has(f)).toBe(true);
  });
});

describe("isAllowedToChangeFlag — SEC-2 admin-gate (final policy 2026-06-28)", () => {
  // Security-sensitive flags require admin role on the caller's
  // network. Any non-admin role is rejected. Harmless flags fall
  // through (`canWrite` upstream handles role !== viewer).

  test("member role + dangerouslySkipPermissions → reject", () => {
    const r = isAllowedToChangeFlag("member", { dangerouslySkipPermissions: true });
    expect(r).not.toBeNull();
    expect(r?.field).toBe("flags.dangerouslySkipPermissions");
    expect(r?.reason).toMatch(/admin or owner/i);
  });

  test("admin role + dangerouslySkipPermissions → pass (allowed)", () => {
    expect(isAllowedToChangeFlag("admin", { dangerouslySkipPermissions: false })).toBeNull();
  });

  test("admin role + permissionMode → pass", () => {
    expect(isAllowedToChangeFlag("admin", { permissionMode: "default" })).toBeNull();
  });

  test("teammateMode dropped from schema (P1 scope) — no role check fires for it", () => {
    // teammateMode no longer in SECURITY_SENSITIVE_FLAGS, so SEC-2 gate
    // doesn't fire. The patch-allowlist gate (validatePatch) rejects it
    // separately as "not in allowlist", which is the correct surface.
    expect(isAllowedToChangeFlag("admin", { teammateMode: true } as any)).toBeNull();
  });

  test("owner role + permissionMode → pass (owner is higher than admin in anet RBAC)", () => {
    // owner > admin in the network_members hierarchy (auth.ts line 354
    // explicitly treats owner as the highest tier; updateMemberRole
    // refuses to assign owner). The SEC-2 gate uses an admin-or-above
    // semantic so the highest-privilege user isn't accidentally locked
    // out of a permission their subordinates can use.
    expect(isAllowedToChangeFlag("owner", { permissionMode: "default" })).toBeNull();
  });

  test("owner role + dangerouslySkipPermissions → pass", () => {
    expect(isAllowedToChangeFlag("owner", { dangerouslySkipPermissions: true })).toBeNull();
  });

  test("viewer role + any security flag → reject", () => {
    expect(isAllowedToChangeFlag("viewer", { dangerouslySkipPermissions: true })).not.toBeNull();
  });

  test("null role (no network membership) + any security flag → reject", () => {
    expect(isAllowedToChangeFlag(null, { dangerouslySkipPermissions: true })).not.toBeNull();
  });

  test("member role + mixed bag with security flag → reject (checks every flag, not just first)", () => {
    const r = isAllowedToChangeFlag("member", { permissionMode: "default", dangerouslySkipPermissions: true });
    expect(r).not.toBeNull();
  });

  test("admin role + mixed bag (security + harmless) → pass", () => {
    expect(isAllowedToChangeFlag("admin", { dangerouslySkipPermissions: true, maxTurns: 50 })).toBeNull();
  });

  test("member role + only harmless flags (maxTurns) → pass", () => {
    expect(isAllowedToChangeFlag("member", { maxTurns: 50 })).toBeNull();
  });

  test("member role + only harmless flags (maxTurns + budget) → pass", () => {
    expect(isAllowedToChangeFlag("member", { maxTurns: 50, budget: 100 })).toBeNull();
  });

  test("any role + empty flag bag → pass (no flags to gate)", () => {
    expect(isAllowedToChangeFlag(null, {})).toBeNull();
    expect(isAllowedToChangeFlag("viewer", {})).toBeNull();
    expect(isAllowedToChangeFlag("member", {})).toBeNull();
    expect(isAllowedToChangeFlag("admin", {})).toBeNull();
  });
});

describe("computeApplyMode — tier classifier (RFC-024 §4)", () => {
  test("empty patch (model + flags both empty) → restart_only", () => {
    expect(computeApplyMode(undefined, {})).toBe("restart_only");
  });

  test("model alone → restart (SDK reinit needed)", () => {
    expect(computeApplyMode("claude-opus-4", {})).toBe("restart");
  });

  test("flags.permissionMode alone → restart", () => {
    expect(computeApplyMode(undefined, { permissionMode: "auto" })).toBe("restart");
  });

  test("flags.dangerouslySkipPermissions alone → restart", () => {
    expect(computeApplyMode(undefined, { dangerouslySkipPermissions: true })).toBe("restart");
  });

  test("teammateMode dropped from RESTART_REQUIRED_FLAGS (no longer in scope)", () => {
    // teammateMode no longer in RESTART_REQUIRED_FLAGS. computeApplyMode
    // sees only unknown-to-tier-table flags → returns "hot" by default.
    // The patch-allowlist gate (validatePatch) rejects it separately.
    expect(computeApplyMode(undefined, { teammateMode: false } as any)).toBe("hot");
  });

  test("flags.timeout alone → restart (per RFC-024 §4 — module-level const today)", () => {
    expect(computeApplyMode(undefined, { timeout: 60000 })).toBe("restart");
  });

  test("flags.maxTurns alone → hot", () => {
    expect(computeApplyMode(undefined, { maxTurns: 50 })).toBe("hot");
  });

  test("flags.budget alone → hot", () => {
    expect(computeApplyMode(undefined, { budget: 100 })).toBe("hot");
  });

  test("mixed (model + maxTurns) → restart (strictest wins)", () => {
    expect(computeApplyMode("gpt-5", { maxTurns: 50 })).toBe("restart");
  });

  test("modelReasoningEffort flag alone → restart tier", () => {
    expect(computeApplyMode(undefined, { modelReasoningEffort: "medium" })).toBe("restart");
  });

  test("mixed (only hot flags) → hot", () => {
    expect(computeApplyMode(undefined, { maxTurns: 50, budget: 100 })).toBe("hot");
  });

  test("mixed (hot + one restart flag) → restart", () => {
    expect(computeApplyMode(undefined, { maxTurns: 50, timeout: 60000 })).toBe("restart");
  });
});

// #3146 —— 客户端「切模型不必重启」。agent-node 从 OpenCode V2 共存起就能
// 在运行中的 TUI 会话里换模型，但 hub 把所有 `model` patch 一律判成
// restart，于是客户端显示「重启中」而节点永远不会重启。
describe("computeApplyMode — OpenCode V2 hot model switch (#3146)", () => {
  const v2Copresence = {
    runtime: "opencode-sdk",
    opencodeGeneration: "v2" as const,
    opencodeMode: "copresence",
  };

  test("model alone on an OpenCode V2 co-presence node → hot", () => {
    expect(computeApplyMode("deepseek/deepseek-flash", {}, undefined, v2Copresence)).toBe("hot");
  });

  test("runtime spelling aliases all resolve to hot (opencode-cli / opencode / opencode-sdk)", () => {
    for (const runtime of ["opencode-sdk", "opencode-cli", "opencode"]) {
      expect(computeApplyMode("m", {}, undefined, { ...v2Copresence, runtime })).toBe("hot");
    }
  });

  test("model alone without opts keeps the pre-#3146 restart answer", () => {
    expect(computeApplyMode("deepseek/deepseek-flash", {})).toBe("restart");
  });

  test("v1 node → restart (no live V2 session to switch)", () => {
    expect(computeApplyMode("m", {}, undefined, { ...v2Copresence, opencodeGeneration: "v1" })).toBe("restart");
  });

  test("unknown generation → restart", () => {
    expect(computeApplyMode("m", {}, undefined, { ...v2Copresence, opencodeGeneration: null })).toBe("restart");
  });

  test("Antigravity (agy) model only → hot ONLY when node advertises agy_hot_model_capable", () => {
    for (const runtime of ["antigravity-acp", "antigravity-sdk", "antigravity", "agy"]) {
      expect(computeApplyMode("claude-opus-5-5-high", {}, undefined, { runtime, agyHotModelCapable: true })).toBe("hot");
      expect(computeApplyMode("claude-opus-5-5-high", {}, undefined, { runtime, agyHotModelCapable: false })).toBe("restart");
      expect(computeApplyMode("claude-opus-5-5-high", {}, undefined, { runtime })).toBe("restart");
      expect(computeApplyMode("claude-opus-5-5-high", { maxTurns: 10 }, undefined, { runtime, agyHotModelCapable: true })).toBe("restart");
      expect(computeApplyMode("claude-opus-5-5-high", {}, ["feishu"], { runtime, agyHotModelCapable: true })).toBe("restart");
    }
    expect(readAgyHotModelCapable(JSON.stringify({ agy_hot_model_capable: true }))).toBe(true);
    expect(readAgyHotModelCapable(JSON.stringify({ agy_hot_model_capable: false }))).toBe(false);
    expect(readAgyHotModelCapable(null)).toBe(false);
    expect(readAgyHotModelCapable("not-json")).toBe(false);
  });

  test("headless V2 node → restart (no co-presence session to drive)", () => {
    expect(computeApplyMode("m", {}, undefined, { ...v2Copresence, opencodeMode: "headless" })).toBe("restart");
  });

  test("non-OpenCode runtime → restart", () => {
    expect(computeApplyMode("m", {}, undefined, { ...v2Copresence, runtime: "codex-app-server-sdk" })).toBe("restart");
  });

  test("model + any flag → restart (mixed patch stays on the restart path)", () => {
    expect(computeApplyMode("m", { maxTurns: 50 }, undefined, v2Copresence)).toBe("restart");
    expect(computeApplyMode("m", { timeout: 60000 }, undefined, v2Copresence)).toBe("restart");
  });

  test("model + channels → restart", () => {
    expect(computeApplyMode("m", {}, ["feishu"], v2Copresence)).toBe("restart");
  });

  test("readOpencodeSnapshotFlags parses text, object, and junk", () => {
    expect(readOpencodeSnapshotFlags('{"flags":{"opencodeGeneration":"v2","opencodeMode":"copresence"}}'))
      .toEqual({ opencodeGeneration: "v2", opencodeMode: "copresence" });
    expect(readOpencodeSnapshotFlags({ flags: { opencodeGeneration: "v1" } }))
      .toEqual({ opencodeGeneration: "v1", opencodeMode: null });
    expect(readOpencodeSnapshotFlags("not json")).toEqual({ opencodeGeneration: null, opencodeMode: null });
    expect(readOpencodeSnapshotFlags(null)).toEqual({ opencodeGeneration: null, opencodeMode: null });
    expect(readOpencodeSnapshotFlags('{"flags":{"opencodeGeneration":"v9"}}'))
      .toEqual({ opencodeGeneration: null, opencodeMode: null });
  });
});

describe("validatePatch — model field", () => {
  test("undefined model passes (no change)", () => {
    expect(validatePatch(undefined, {})).toBeNull();
  });
  test("valid model string passes", () => {
    expect(validatePatch("claude-opus-4", {})).toBeNull();
  });
  test("empty model string rejected", () => {
    const r = validatePatch("", {});
    expect(r?.field).toBe("model");
  });
  test("model >200 chars rejected", () => {
    const r = validatePatch("x".repeat(201), {});
    expect(r?.field).toBe("model");
  });
  test("non-string model rejected", () => {
    const r = validatePatch(123 as any, {});
    expect(r?.field).toBe("model");
  });
});

describe("validatePatch — flag allowlist (anything not in ALLOWED_FLAGS rejected)", () => {
  test("unknown flag rejected", () => {
    const r = validatePatch(undefined, { mysteryFlag: 1 } as any);
    expect(r?.field).toBe("flags.mysteryFlag");
    expect(r?.reason).toMatch(/allowlist/);
  });
  test("typo of allowed flag rejected (no fuzzy match)", () => {
    const r = validatePatch(undefined, { permission_mode: "auto" } as any);
    expect(r?.field).toBe("flags.permission_mode");
  });
});

describe("validatePatch — per-flag enum / range", () => {
  test("permissionMode valid values", () => {
    for (const v of ["default", "auto", "bypassPermissions", "acceptEdits", "plan"]) {
      expect(validatePatch(undefined, { permissionMode: v })).toBeNull();
    }
  });
  test("permissionMode invalid value rejected", () => {
    const r = validatePatch(undefined, { permissionMode: "godmode" } as any);
    expect(r?.field).toBe("flags.permissionMode");
  });
  test("dangerouslySkipPermissions must be boolean", () => {
    expect(validatePatch(undefined, { dangerouslySkipPermissions: true })).toBeNull();
    expect(validatePatch(undefined, { dangerouslySkipPermissions: false })).toBeNull();
    expect(validatePatch(undefined, { dangerouslySkipPermissions: "true" } as any)?.field).toBe("flags.dangerouslySkipPermissions");
    expect(validatePatch(undefined, { dangerouslySkipPermissions: 1 } as any)?.field).toBe("flags.dangerouslySkipPermissions");
  });
  test("teammateMode rejected as not-in-allowlist (dropped from P1 scope)", () => {
    // teammateMode was originally allowed but dropped per #290 review
    // (no consumer in agent-node runtimes). validatePatch now rejects
    // it the same way it rejects any unknown flag.
    const r = validatePatch(undefined, { teammateMode: true } as any);
    expect(r?.field).toBe("flags.teammateMode");
    expect(r?.reason).toMatch(/allowlist/);
  });
  test("maxTurns must be integer in [0, 10000]", () => {
    expect(validatePatch(undefined, { maxTurns: 0 })).toBeNull();
    expect(validatePatch(undefined, { maxTurns: 10000 })).toBeNull();
    expect(validatePatch(undefined, { maxTurns: -1 })?.field).toBe("flags.maxTurns");
    expect(validatePatch(undefined, { maxTurns: 10001 })?.field).toBe("flags.maxTurns");
    expect(validatePatch(undefined, { maxTurns: 1.5 })?.field).toBe("flags.maxTurns");
    expect(validatePatch(undefined, { maxTurns: "5" } as any)?.field).toBe("flags.maxTurns");
  });
  test("budget must be number in [0, 1_000_000]", () => {
    expect(validatePatch(undefined, { budget: 0 })).toBeNull();
    expect(validatePatch(undefined, { budget: 500.5 })).toBeNull();
    expect(validatePatch(undefined, { budget: 1_000_000 })).toBeNull();
    expect(validatePatch(undefined, { budget: -1 })?.field).toBe("flags.budget");
    expect(validatePatch(undefined, { budget: 1_000_001 })?.field).toBe("flags.budget");
  });
  test("timeout must be integer ms in [0, 3_600_000]", () => {
    expect(validatePatch(undefined, { timeout: 30000 })).toBeNull();
    expect(validatePatch(undefined, { timeout: 3_600_000 })).toBeNull();
    expect(validatePatch(undefined, { timeout: -1 })?.field).toBe("flags.timeout");
    expect(validatePatch(undefined, { timeout: 3_600_001 })?.field).toBe("flags.timeout");
    expect(validatePatch(undefined, { timeout: 60.5 })?.field).toBe("flags.timeout");
  });
  test("timeout: 0 = no limit; 1..999 is seconds-shaped and rejected (#605)", () => {
    expect(validatePatch(undefined, { timeout: 0 })).toBeNull();
    expect(validatePatch(undefined, { timeout: 1000 })).toBeNull();
    for (const v of [1, 600, 999]) {
      const r = validatePatch(undefined, { timeout: v });
      expect(r?.field).toBe("flags.timeout");
      expect(r?.reason).toContain("milliseconds");
    }
  });
});

describe("validatePatch — combinations", () => {
  test("valid model + valid flag bag passes", () => {
    expect(validatePatch("claude-opus-4", { maxTurns: 50, budget: 100 })).toBeNull();
  });
  test("first invalid field surfaces (good model + bad flag)", () => {
    const r = validatePatch("claude-opus-4", { maxTurns: -1 });
    expect(r?.field).toBe("flags.maxTurns");
  });
});

// ── #260 P5 — channels support (restart-tier, non-security-sensitive) ─
describe("EDITABLE_CHANNELS — mirrors agent-node runtime capability (cli.ts:671-676)", () => {
  test("contains exactly telegram + feishu (channels agent-node actually forks workers for)", () => {
    expect(EDITABLE_CHANNELS.size).toBe(2);
    expect(EDITABLE_CHANNELS.has("telegram")).toBe(true);
    expect(EDITABLE_CHANNELS.has("feishu")).toBe(true);
  });
  test("commhub is NOT editable — it's the RPC transport, not a per-node channel worker", () => {
    expect(EDITABLE_CHANNELS.has("commhub")).toBe(false);
  });
  test("wechat is NOT editable — roadmap only on dashboard", () => {
    expect(EDITABLE_CHANNELS.has("wechat")).toBe(false);
  });
});

describe("narrowChannelsPatch — hostile input hygiene at the wire boundary", () => {
  test("straight allow-listed input passes verbatim", () => {
    expect(narrowChannelsPatch(["telegram", "feishu"])).toEqual(["telegram", "feishu"]);
  });
  test("empty array preserved — 'disable all editable channels' is a real state", () => {
    expect(narrowChannelsPatch([])).toEqual([]);
  });
  test("non-array returns null (patch didn't touch channels)", () => {
    expect(narrowChannelsPatch(undefined)).toBeNull();
    expect(narrowChannelsPatch("telegram" as any)).toBeNull();
    expect(narrowChannelsPatch({} as any)).toBeNull();
  });
  test("case-folded to lower", () => {
    expect(narrowChannelsPatch(["FEISHU", "Telegram"])).toEqual(["feishu", "telegram"]);
  });
  test("duplicates deduped (Set)", () => {
    expect(narrowChannelsPatch(["telegram", "telegram", "feishu", "TELEGRAM"])).toEqual(["telegram", "feishu"]);
  });
  test("unknown channel keys dropped silently (roadmap wechat, transport commhub, evil keys)", () => {
    expect(narrowChannelsPatch(["wechat", "telegram", "evil-hacker", "commhub"])).toEqual(["telegram"]);
  });
  test("non-string entries dropped (numbers, objects, nulls)", () => {
    expect(narrowChannelsPatch(["telegram", 42, {}, null, "feishu"] as any)).toEqual(["telegram", "feishu"]);
  });
  test("SQL-injection-shaped value dropped (not exact key match)", () => {
    expect(narrowChannelsPatch(["telegram; drop table users;", "feishu"])).toEqual(["feishu"]);
  });
  test("whitespace around a key still trims to the key", () => {
    expect(narrowChannelsPatch(["  feishu  "])).toEqual(["feishu"]);
  });
});

describe("computeApplyMode — channels tier (restart)", () => {
  test("channels-only patch → restart (boot forks per-channel workers)", () => {
    expect(computeApplyMode(undefined, {}, ["feishu"])).toBe("restart");
  });
  test("empty-array channels → restart (still a state change)", () => {
    expect(computeApplyMode(undefined, {}, [])).toBe("restart");
  });
  test("no channels key + no flags + no model → restart_only", () => {
    expect(computeApplyMode(undefined, {}, undefined)).toBe("restart_only");
  });
  test("channels + hot-tier flag together stays restart (upgrade rules)", () => {
    expect(computeApplyMode(undefined, { maxTurns: 5 }, ["telegram"])).toBe("restart");
  });
  test("channels + model → restart (model was already restart)", () => {
    expect(computeApplyMode("gpt-5", {}, ["feishu"])).toBe("restart");
  });
});

describe("validatePatch — channels defensive gate", () => {
  test("valid channels array passes", () => {
    expect(validatePatch(undefined, {}, ["telegram", "feishu"])).toBeNull();
    expect(validatePatch(undefined, {}, [])).toBeNull();
    expect(validatePatch(undefined, {}, ["telegram"])).toBeNull();
  });
  test("commhub rejected — RPC transport, not a per-node channel", () => {
    const r = validatePatch(undefined, {}, ["commhub"]);
    expect(r?.field).toBe("channels.commhub");
  });
  test("out-of-allowlist channel rejected (caller bypassed narrowing)", () => {
    const r = validatePatch(undefined, {}, ["wechat"]);
    expect(r?.field).toBe("channels.wechat");
    expect(r?.reason).toMatch(/allowlist/);
  });
  test("non-string entry rejected", () => {
    const r = validatePatch(undefined, {}, [42] as any);
    expect(r?.field).toBe("channels");
  });
  test("non-array rejected", () => {
    const r = validatePatch(undefined, {}, "telegram" as any);
    expect(r?.field).toBe("channels");
  });
});

describe("Codex config flags (#815)", () => {
  test("yolo bundle on codex-app-server passes", () => {
    expect(validatePatch(undefined, {
      approvalPolicy: "never",
      sandboxMode: "danger-full-access",
      skipGitRepoCheck: true,
      copresenceFullAccess: true,
      modelReasoningEffort: "low",
    }, undefined, "codex-app-server")).toBeNull();
  });
  test("modelReasoningEffort invalid enum rejected", () => {
    expect(validatePatch(undefined, { modelReasoningEffort: "turbo" }, undefined, "codex-app-server")?.field)
      .toBe("flags.modelReasoningEffort");
    expect(validatePatch(undefined, { modelReasoningEffort: "max" }, undefined, "codex-app-server")).toBeNull();
    expect(validatePatch(undefined, { modelReasoningEffort: "ultra" }, undefined, "codex-app-server")).toBeNull();
    expect(validatePatch(undefined, { modelReasoningEffort: "persistent" }, undefined, "codex-app-server")).toBeNull();
  });
  test("codex flags on claude runtime rejected", () => {
    expect(validatePatch(undefined, { modelReasoningEffort: "low" }, undefined, "claude-agent-sdk")?.field)
      .toBe("flags.modelReasoningEffort");
  });
});

// 裸起节点（无 supervisor）收到 restart-tier 变更会安静地死掉：
// 写配置 → ack restarting → exit 75 → 没人拉起 → 更新判 timeout，
// 而调用方只看到「超时」。这里锁住「把后果说在前面」的读法。
describe("readConfigUpdateCapable", () => {
  test("true / false / absent / junk", () => {
    expect(readConfigUpdateCapable('{"config_update_capable":true}')).toBe(true);
    expect(readConfigUpdateCapable('{"config_update_capable":false}')).toBe(false);
    expect(readConfigUpdateCapable('{"model":"x"}')).toBeNull();
    expect(readConfigUpdateCapable("not json")).toBeNull();
    expect(readConfigUpdateCapable(null)).toBeNull();
    // 非布尔一律 unknown，不能当成 false —— 否则会给没上报的节点发警告
    expect(readConfigUpdateCapable('{"config_update_capable":"false"}')).toBeNull();
  });
});

describe("readConfigUpdateCapable — restart_supervised 优先", () => {
  test("prefers the named key when both are present", () => {
    expect(readConfigUpdateCapable('{"restart_supervised":true,"config_update_capable":false}')).toBe(true);
    expect(readConfigUpdateCapable('{"restart_supervised":false,"config_update_capable":true}')).toBe(false);
  });
  test("falls back to the legacy key for old nodes", () => {
    expect(readConfigUpdateCapable('{"config_update_capable":true}')).toBe(true);
  });
  test("non-boolean named value falls through to legacy, then unknown", () => {
    expect(readConfigUpdateCapable('{"restart_supervised":"true","config_update_capable":false}')).toBe(false);
    expect(readConfigUpdateCapable('{"restart_supervised":"true"}')).toBeNull();
  });
});

// 2026-10-31 —— 「被遮住的值」必须能被看见。
// readConfigUpdateCapable 一旦选定 restart_supervised，config_update_capable 就再也读不到了；
// 而「两个一致」与「有一个被遮住了」在调用方看来完全一样 —— 这是隐式回退的通用形状。
describe("configUpdateCapabilityDivergence — 双写字段的分歧本身就是读数", () => {
  test("reports both values when they disagree, in either direction", () => {
    expect(configUpdateCapabilityDivergence('{"restart_supervised":true,"config_update_capable":false}'))
      .toEqual({ named: true, legacy: false });
    expect(configUpdateCapabilityDivergence('{"restart_supervised":false,"config_update_capable":true}'))
      .toEqual({ named: false, legacy: true });
  });
  test("stays quiet when they agree — that is the documented normal case", () => {
    expect(configUpdateCapabilityDivergence('{"restart_supervised":true,"config_update_capable":true}')).toBeNull();
    expect(configUpdateCapabilityDivergence('{"restart_supervised":false,"config_update_capable":false}')).toBeNull();
  });
  test("no divergence to report when only one field is present or shapes are unusable", () => {
    expect(configUpdateCapabilityDivergence('{"restart_supervised":true}')).toBeNull();
    expect(configUpdateCapabilityDivergence('{"config_update_capable":true}')).toBeNull();
    expect(configUpdateCapabilityDivergence('{"restart_supervised":"true","config_update_capable":false}')).toBeNull();
    expect(configUpdateCapabilityDivergence("")).toBeNull();
    expect(configUpdateCapabilityDivergence("not json")).toBeNull();
    expect(configUpdateCapabilityDivergence(null)).toBeNull();
    expect(configUpdateCapabilityDivergence(undefined)).toBeNull();
  });
  test("accepts an already-parsed object (nodes may hand us either form)", () => {
    expect(configUpdateCapabilityDivergence({ restart_supervised: true, config_update_capable: false }))
      .toEqual({ named: true, legacy: false });
  });
});


// 2026-10-31 —— #3168：节点自报的三态托管判定。
// 「它说自己没人拉」与「它说有人拉」处置相反；而「不知道」两边都不能当。
describe("readSystemdSupervision", () => {
  test("reads the three declared states verbatim", () => {
    expect(readSystemdSupervision(JSON.stringify({ systemd_supervision: "supervised" }))).toBe("supervised");
    expect(readSystemdSupervision('{"systemd_supervision":"not_supervised"}')).toBe("not_supervised");
    expect(readSystemdSupervision({ systemd_supervision: "unknown" })).toBe("unknown");
  });

  test("missing field ⇒ null, which is NOT the same as unknown", () => {
    // 缺失 = 这一版还不会报（老节点）；unknown = 会报但这次判不出来。
    expect(readSystemdSupervision('{"config_update_capable":false}')).toBeNull();
    expect(readSystemdSupervision("")).toBeNull();
    expect(readSystemdSupervision("not json")).toBeNull();
  });

  test("rejects values outside the declared set (a typo must not silently mean 'supervised')", () => {
    expect(readSystemdSupervision('{"systemd_supervision":"yes"}')).toBeNull();
    expect(readSystemdSupervision('{"systemd_supervision":true}')).toBeNull();
  });
});

describe("#6391 flags.uploadAllowlist — Hub admin-only, restart-tier, symmetric validation", () => {
  test("is in ALLOWED_FLAGS, SECURITY_SENSITIVE_FLAGS, and RESTART_REQUIRED_FLAGS", () => {
    expect(ALLOWED_FLAGS.has("uploadAllowlist")).toBe(true);
    expect(SECURITY_SENSITIVE_FLAGS.has("uploadAllowlist")).toBe(true);
    expect(RESTART_REQUIRED_FLAGS.has("uploadAllowlist")).toBe(true);
  });

  test("SEC-2 role gate: rejects member/viewer/null and permits admin/owner", () => {
    for (const role of ["member", "viewer", null] as const) {
      const r = isAllowedToChangeFlag(role, { uploadAllowlist: ["skydive_analysis"] });
      expect(r).not.toBeNull();
      expect(r?.field).toBe("flags.uploadAllowlist");
    }
    expect(isAllowedToChangeFlag("admin", { uploadAllowlist: ["skydive_analysis"] })).toBeNull();
    expect(isAllowedToChangeFlag("owner", { uploadAllowlist: null })).toBeNull();
  });

  test("computeApplyMode always classifies uploadAllowlist as restart across all runtimes", () => {
    expect(computeApplyMode(undefined, { uploadAllowlist: ["skydive_analysis"] })).toBe("restart");
    expect(computeApplyMode(undefined, { uploadAllowlist: null })).toBe("restart");
    expect(computeApplyMode("m", { uploadAllowlist: ["reports"] }, undefined, {
      runtime: "opencode-cli", opencodeGeneration: "v2", opencodeMode: "copresence",
    })).toBe("restart");
    expect(computeApplyMode(undefined, { uploadAllowlist: ["reports"] }, undefined, {
      runtime: "codex-app-server", codexHotConfigCapable: true,
    })).toBe("restart");
    expect(computeApplyMode(undefined, { uploadAllowlist: ["reports"] }, undefined, {
      runtime: "grok-build-acp", grokHotConfigCapable: true,
    })).toBe("restart");
  });

  test("accepts valid relative/absolute dirs, empty array, and null clear", () => {
    expect(validatePatch(undefined, { uploadAllowlist: ["skydive_analysis", "reports/2026", "/work/exports", "D:\\deliverables\\q4"] })).toBeNull();
    expect(validatePatch(undefined, { uploadAllowlist: [] })).toBeNull();
    expect(validatePatch(undefined, { uploadAllowlist: null })).toBeNull();
    expect(validateUploadAllowlistFlag(Array.from({ length: 16 }, (_, i) => `dir_${i}`))).toBeNull();
    expect(validateUploadAllowlistFlag(["a".repeat(200)])).toBeNull();
  });

  test("rejects non-array, >16 items, >200 chars, empty/whitespace, and control chars/newlines", () => {
    for (const bad of [
      "skydive_analysis",
      123,
      {},
      [42],
      [""],
      ["   "],
      ["a\nb"],
      ["a\r\nb"],
      ["a\0b"],
      ["a\tb"],
      ["a".repeat(201)],
      Array.from({ length: 17 }, (_, i) => `dir_${i}`),
    ]) {
      const r = validatePatch(undefined, { uploadAllowlist: bad });
      expect(r?.field).toBe("flags.uploadAllowlist");
    }
  });

  test("rejects filesystem roots, home/tilde, bare ./.., traversal segments, and sensitive dirs", () => {
    const forbidden = [
      "/", "///", "\\", "C:\\", "C:/", "C:",
      "~", "~/docs", "~\\docs", "$HOME", "${HOME}", "%USERPROFILE%",
      ".", "./", "./.", "..", "../outside", "skydive_analysis/../secret", "a/..",
      ".git", "repo/.git", ".anet", ".anet/nodes", ".ssh", ".gnupg", ".aws",
      ".codex", ".claude", ".grok", "codex-home", ".env", "sub/.env.local", "prod.env", ".envrc",
    ];
    for (const bad of forbidden) {
      const r = validatePatch(undefined, { uploadAllowlist: [bad] });
      expect(r?.field, `should reject ${JSON.stringify(bad)}`).toBe("flags.uploadAllowlist");
    }
  });

  test("sanitizeUploadAllowlistSnapshot and flagValueMatchesSnapshot handle arrays and null/[] clears", () => {
    expect(sanitizeUploadAllowlistSnapshot(["  skydive_analysis  ", "/", ".git", "skydive_analysis", "/work/out"]))
      .toEqual(["skydive_analysis", "/work/out"]);
    expect(sanitizeUploadAllowlistSnapshot(["/", ".git"])).toBeUndefined();
    expect(sanitizeUploadAllowlistSnapshot(null)).toBeUndefined();

    expect(flagValueMatchesSnapshot("uploadAllowlist", ["skydive_analysis"], ["skydive_analysis"])).toBe(true);
    expect(flagValueMatchesSnapshot("uploadAllowlist", ["skydive_analysis"], undefined)).toBe(false);
    expect(flagValueMatchesSnapshot("uploadAllowlist", ["skydive_analysis"], ["other"])).toBe(false);
    expect(flagValueMatchesSnapshot("uploadAllowlist", null, undefined)).toBe(true);
    expect(flagValueMatchesSnapshot("uploadAllowlist", [], undefined)).toBe(true);
    expect(flagValueMatchesSnapshot("uploadAllowlist", null, ["skydive_analysis"])).toBe(false);
    expect(flagValueMatchesSnapshot("uploadAllowlist", [], ["skydive_analysis"])).toBe(false);
  });
});

describe("#6818 parallel sessions", () => {
  const settings = { enabled: true, maxWriteWorkers: 3 };
  const flags = { experimentalMultiSession: settings };
  test("only network admin / owner, supervised restart, standalone and strictly bounded", () => {
    expect(isAllowedToChangeFlag("member", flags)).toBeTruthy();
    expect(isAllowedToChangeFlag("admin", flags)).toBeNull();
    expect(isAllowedToChangeFlag("owner", flags)).toBeNull();
    expect(validatePatch(undefined, flags, undefined, "grok-build-acp")).toBeNull();
    expect(validatePatch(undefined, flags, undefined, "codex-app-server")).toBeNull();
    expect(validatePatch(undefined, flags, undefined, "codex-app-server-sdk")).toBeNull();
    expect(validatePatch(undefined, flags, undefined, "codex-sdk")).toBeNull();
    expect(validatePatch(undefined, flags, undefined, "codex")).toBeNull();
    expect(validatePatch(undefined, flags, undefined, "codex-tui")).toBeTruthy();
    expect(validatePatch(undefined, flags, undefined, "grok-build-cli")).toBeTruthy();
    expect(validatePatch("another", flags, undefined, "antigravity-acp")).toBeTruthy();
    for (const n of [2, 3, 4, 5, 6, 7, 8]) {
      const resize = { experimentalMultiSession: { ...settings, maxWriteWorkers: n } };
      expect(validatePatch(undefined, resize, undefined, "codex-app-server")).toBeNull();
      expect(computeApplyMode(undefined, resize, undefined, { liveParallelResize: true })).toBe("hot");
    }
    expect(computeApplyMode(undefined, { experimentalMultiSession: { ...settings, enabled: false } },
      undefined, { liveParallelResize: true })).toBe("restart");
    for (const n of [0, 1, 2.5, 9, "4", null]) {
      expect(validatePatch(undefined, { experimentalMultiSession: { ...settings, maxWriteWorkers: n } }, undefined, "antigravity-acp")).toBeTruthy();
    }
    expect(validatePatch(undefined, { experimentalMultiSession: { ...settings, unsafe: true } }, undefined, "antigravity-acp")).toBeTruthy();
    expect(computeApplyMode(undefined, flags, undefined)).toBe("restart");
    expect(flagValueMatchesSnapshot("experimentalMultiSession", settings, { ...settings })).toBe(true);
    expect(flagValueMatchesSnapshot("experimentalMultiSession", settings, { ...settings, enabled: false })).toBe(false);
  });
});
