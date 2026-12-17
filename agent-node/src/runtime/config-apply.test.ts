// Coverage for the node-side config-apply runtime — pure helpers that
// don't need a real hub, real fs in tmp dirs for atomic-write / boot
// self-heal / .prev backup paths.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  validateLocalPatch,
  computeApplyMode,
  atomicWriteJson,
  atomicWritePrivateText,
  backupConfigPrev,
  repairPrivateConfigPermissions,
  loadConfigWithSelfHeal,
  mergePatch,
  buildConfigSnapshot,
  RESTART_SENTINEL,
} from "./config-apply";

let scratch = "";
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "rfc024-"));
});
afterEach(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

describe("RESTART_SENTINEL — exact value pin", () => {
  test("equals 75 (BSD EX_TEMPFAIL semantics, parent supervisor checks this exact code)", () => {
    expect(RESTART_SENTINEL).toBe(75);
  });
});

describe("#633 private text writer", () => {
  test("replaces a leaf symlink without following it", () => {
    const managed = join(scratch, ".anet");
    const victim = join(scratch, "victim.txt");
    const secret = join(managed, ".env.local");
    mkdirSync(managed, { recursive: true, mode: 0o700 });
    writeFileSync(victim, "victim-unchanged\n", { mode: 0o600 });
    symlinkSync(victim, secret);

    atomicWritePrivateText(secret, "PRIVATE_FIXTURE=1\n");

    expect(readFileSync(victim, "utf8")).toBe("victim-unchanged\n");
    expect(lstatSync(secret).isSymbolicLink()).toBe(false);
    expect(readFileSync(secret, "utf8")).toBe("PRIVATE_FIXTURE=1\n");
    expect(lstatSync(secret).mode & 0o777).toBe(0o600);
  });
});

describe("validateLocalPatch — defense-in-depth", () => {
  test("undefined model + empty flags passes (no-op patch)", () => {
    expect(validateLocalPatch({})).toBeNull();
  });
  test("valid full patch passes", () => {
    expect(validateLocalPatch({ model: "claude-opus-4", flags: { maxTurns: 50, budget: 100 } })).toBeNull();
  });
  test("unknown flag rejected (even if hub validator drifts loose)", () => {
    const r = validateLocalPatch({ flags: { godmode: true } as any });
    expect(r?.field).toBe("flags.godmode");
  });
  test("OpenCode generation and unsafe consent are not editable flags", () => {
    expect(validateLocalPatch({ flags: { opencodeGeneration: "v2" } as any })?.field).toBe("flags.opencodeGeneration");
    expect(validateLocalPatch({ flags: { opencodeUnsafeTools: true } as any })?.field).toBe("flags.opencodeUnsafeTools");
    expect(validateLocalPatch({ flags: { opencodeMode: "copresence" } as any })?.field).toBe("flags.opencodeMode");
  });
  test("permissionMode invalid enum rejected", () => {
    const r = validateLocalPatch({ flags: { permissionMode: "leetmode" } as any });
    expect(r?.field).toBe("flags.permissionMode");
  });
  test("dangerouslySkipPermissions non-boolean rejected", () => {
    const r = validateLocalPatch({ flags: { dangerouslySkipPermissions: 1 } as any });
    expect(r?.field).toBe("flags.dangerouslySkipPermissions");
  });
  test("maxTurns out of range rejected", () => {
    expect(validateLocalPatch({ flags: { maxTurns: -1 } })?.field).toBe("flags.maxTurns");
    expect(validateLocalPatch({ flags: { maxTurns: 10001 } })?.field).toBe("flags.maxTurns");
  });
  test("timeout invalid rejected", () => {
    expect(validateLocalPatch({ flags: { timeout: 5_000_000 } })?.field).toBe("flags.timeout");
    expect(validateLocalPatch({ flags: { timeout: -1 } })?.field).toBe("flags.timeout");
  });
  test("timeout is milliseconds: 0 or 1000..3_600_000; 1..999 rejected (#605)", () => {
    expect(validateLocalPatch({ flags: { timeout: 0 } })).toBeNull();
    expect(validateLocalPatch({ flags: { timeout: 1000 } })).toBeNull();
    expect(validateLocalPatch({ flags: { timeout: 600_000 } })).toBeNull();
    expect(validateLocalPatch({ flags: { timeout: 3_600_000 } })).toBeNull();
    for (const v of [1, 600, 999]) {
      const r = validateLocalPatch({ flags: { timeout: v } });
      expect(r?.field).toBe("flags.timeout");
      expect(r?.reason).toContain("milliseconds");
    }
  });
  test("empty-string model rejected", () => {
    expect(validateLocalPatch({ model: "" })?.field).toBe("model");
  });
});

describe("computeApplyMode — tier classifier", () => {
  test("V2 without a live hot-switch capability honors an explicit Hub restart", () => {
    expect(computeApplyMode({ model: "stub/stub-model-next" }, {
      runtime: "opencode-cli", opencodeGeneration: "v2",
      requestedMode: "restart", hotModelSwitchAvailable: false,
    })).toBe("restart");
  });
  test("V2 with a live hot-switch capability keeps the existing hot path", () => {
    expect(computeApplyMode({ model: "stub/stub-model-next" }, {
      runtime: "opencode-cli", opencodeGeneration: "v2",
      requestedMode: "restart", hotModelSwitchAvailable: true,
    })).toBe("hot");
  });
  test("missing capability does not invent restart authority from a hot request", () => {
    expect(computeApplyMode({ model: "stub/stub-model-next" }, {
      runtime: "opencode-cli", opencodeGeneration: "v2",
      requestedMode: "hot", hotModelSwitchAvailable: false,
    })).toBe("hot");
  });
  test("missing model-switch capability does not restart unrelated hot flags", () => {
    expect(computeApplyMode({ flags: { maxTurns: 5 } }, {
      runtime: "opencode-cli", opencodeGeneration: "v2",
      requestedMode: "restart", hotModelSwitchAvailable: false,
    })).toBe("hot");
  });
  test("empty patch → restart_only (restart_node)", () => {
    expect(computeApplyMode({})).toBe("restart_only");
  });
  test("model only → restart", () => {
    expect(computeApplyMode({ model: "claude-opus-4" })).toBe("restart");
  });
  test("OpenCode V2 model only → hot (live session switch, no restart)", () => {
    expect(computeApplyMode({ model: "deepseek/deepseek-flash" }, { runtime: "opencode-cli", opencodeGeneration: "v2" })).toBe("hot");
    expect(computeApplyMode({ model: "deepseek/deepseek-flash" }, { runtime: "opencode-cli", opencodeGeneration: "v1" })).toBe("restart");
    expect(computeApplyMode({ model: "deepseek/deepseek-flash", flags: { timeout: 60000 } }, { runtime: "opencode-cli", opencodeGeneration: "v2" })).toBe("restart");
  });
  test("Antigravity (agy) model only → hot (next turn runs session/set_model, no restart)", () => {
    for (const runtime of ["antigravity-acp", "antigravity-sdk", "antigravity", "agy"]) {
      expect(computeApplyMode({ model: "claude-opus-5-5-high" }, { runtime })).toBe("hot");
      expect(computeApplyMode({ model: "claude-opus-5-5-high", flags: { maxTurns: 20 } }, { runtime })).toBe("restart");
      expect(computeApplyMode({ model: "claude-opus-5-5-high", channels: ["feishu"] }, { runtime })).toBe("restart");
    }
  });
  test("permissionMode → restart", () => {
    expect(computeApplyMode({ flags: { permissionMode: "auto" } })).toBe("restart");
  });
  test("dangerouslySkipPermissions → restart", () => {
    expect(computeApplyMode({ flags: { dangerouslySkipPermissions: true } })).toBe("restart");
  });
  test("teammateMode no longer in allowlist → ignored by classifier (returns hot since no restart-required flag matches)", () => {
    // teammateMode dropped from P1 schema per #290 review — not consumed
    // by agent-node runtimes. classifier no longer keys on it.
    expect(computeApplyMode({ flags: { teammateMode: false } as any })).toBe("hot");
  });
  test("timeout → restart", () => {
    expect(computeApplyMode({ flags: { timeout: 60000 } })).toBe("restart");
  });
  test("maxTurns only → hot", () => {
    expect(computeApplyMode({ flags: { maxTurns: 50 } })).toBe("hot");
  });
  test("budget only → hot", () => {
    expect(computeApplyMode({ flags: { budget: 100 } })).toBe("hot");
  });
  test("mixed (model + maxTurns) → restart (strictest wins)", () => {
    expect(computeApplyMode({ model: "x", flags: { maxTurns: 50 } })).toBe("restart");
    expect(computeApplyMode({ flags: { modelReasoningEffort: "medium" } })).toBe("restart");
  });
});

describe("atomicWriteJson — temp + rename", () => {
  test("creates file with JSON content + trailing newline", () => {
    const path = join(scratch, "config.json");
    atomicWriteJson(path, { foo: 1, nested: { bar: "baz" } });
    const txt = readFileSync(path, "utf-8");
    expect(JSON.parse(txt)).toEqual({ foo: 1, nested: { bar: "baz" } });
    expect(txt.endsWith("\n")).toBe(true);
  });

  test("overwrites existing file atomically (no .tmp left behind)", () => {
    const path = join(scratch, "config.json");
    writeFileSync(path, '{"old": true}');
    atomicWriteJson(path, { new: true });
    expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ new: true });
    // No .tmp file should remain after the rename.
    const tmpFiles = require("node:fs").readdirSync(scratch).filter((f: string) => f.includes(".tmp."));
    expect(tmpFiles.length).toBe(0);
  });
});

describe("#472 private config permissions", () => {
  const mode = (path: string) => lstatSync(path).mode & 0o777;

  for (const mask of [0o000, 0o002, 0o022, 0o077]) {
    test(`atomic write is 0600 under umask ${mask.toString(8)}`, () => {
      const parent = join(scratch, ".anet", "nodes", "n_test");
      mkdirSync(parent, { recursive: true });
      const path = join(parent, "config.json");
      chmodSync(parent, 0o777);
      const previous = process.umask(mask);
      try { atomicWriteJson(path, { token: "ntok_synthetic" }); }
      finally { process.umask(previous); }
      expect(mode(path)).toBe(0o600);
      expect(mode(parent)).toBe(0o700);
    });
  }

  test("repairs existing primary, backup, and parent before token read", () => {
    const parent = join(scratch, ".anet", "nodes", "n_test");
    mkdirSync(parent, { recursive: true });
    const path = join(parent, "config.json");
    writeFileSync(path, JSON.stringify({ token: "ntok_primary" }));
    writeFileSync(`${path}.prev`, JSON.stringify({ token: "ntok_backup" }));
    chmodSync(parent, 0o775);
    chmodSync(path, 0o664);
    chmodSync(`${path}.prev`, 0o644);
    repairPrivateConfigPermissions(path);
    expect(mode(parent)).toBe(0o700);
    expect(mode(path)).toBe(0o600);
    expect(mode(`${path}.prev`)).toBe(0o600);
  });

  test("custom --config parent is never chmodded", () => {
    const parent = join(scratch, "shared-project");
    mkdirSync(parent);
    chmodSync(parent, 0o750);
    const path = join(parent, "agent.json");
    writeFileSync(path, JSON.stringify({ token: "ntok_custom" }));
    chmodSync(path, 0o664);

    repairPrivateConfigPermissions(path);

    expect(mode(parent)).toBe(0o750);
    expect(mode(path)).toBe(0o600);
  });

  test("atomic custom --config write preserves parent mode", () => {
    const parent = join(scratch, "shared-project");
    mkdirSync(parent);
    chmodSync(parent, 0o755);
    const path = join(parent, "agent.json");

    atomicWriteJson(path, { token: "ntok_custom" });

    expect(mode(parent)).toBe(0o755);
    expect(mode(path)).toBe(0o600);
  });

  test("backup atomically replaces a legacy broad .prev", () => {
    const path = join(scratch, "config.json");
    writeFileSync(path, JSON.stringify({ token: "ntok_fresh" }), { mode: 0o600 });
    writeFileSync(`${path}.prev`, JSON.stringify({ token: "ntok_old" }));
    chmodSync(`${path}.prev`, 0o664);
    backupConfigPrev(path);
    expect(mode(`${path}.prev`)).toBe(0o600);
    expect(JSON.parse(readFileSync(`${path}.prev`, "utf8")).token).toBe("ntok_fresh");
  });
});

describe("backupConfigPrev — pre-write snapshot", () => {
  test("copies existing config to .prev", () => {
    const path = join(scratch, "config.json");
    writeFileSync(path, '{"v": 1}');
    const r = backupConfigPrev(path);
    expect(r.backedUp).toBe(true);
    expect(readFileSync(`${path}.prev`, "utf-8")).toBe('{"v": 1}');
  });

  test("returns backedUp=false when no config exists yet (first-write case)", () => {
    const path = join(scratch, "config.json");
    expect(backupConfigPrev(path).backedUp).toBe(false);
    expect(existsSync(`${path}.prev`)).toBe(false);
  });

  test("overwrites previous .prev (single-generation rotation)", () => {
    const path = join(scratch, "config.json");
    writeFileSync(path, '{"v": 1}');
    backupConfigPrev(path);
    writeFileSync(path, '{"v": 2}');
    backupConfigPrev(path);
    expect(JSON.parse(readFileSync(`${path}.prev`, "utf-8"))).toEqual({ v: 2 });
  });
});

describe("loadConfigWithSelfHeal — boot recovery", () => {
  test("primary parses → returns primary", () => {
    const path = join(scratch, "config.json");
    writeFileSync(path, '{"model": "claude-opus-4"}');
    const r = loadConfigWithSelfHeal(path);
    expect(r.source).toBe("primary");
    expect(r.config).toEqual({ model: "claude-opus-4" });
  });

  test("primary corrupted + .prev valid → restores .prev + reports source=prev", () => {
    const path = join(scratch, "config.json");
    writeFileSync(path, "{this is not json");
    writeFileSync(`${path}.prev`, '{"recovered": true}');
    const r = loadConfigWithSelfHeal(path);
    expect(r.source).toBe("prev");
    expect(r.config).toEqual({ recovered: true });
    expect(r.primaryError).toBeDefined();
    // Recovery side effect: primary now mirrors .prev.
    expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ recovered: true });
  });

  test("primary corrupted + no .prev → throws (truly bricked, caller surfaces)", () => {
    const path = join(scratch, "config.json");
    writeFileSync(path, "broken");
    expect(() => loadConfigWithSelfHeal(path)).toThrow(/no .prev/);
  });

  test("primary AND .prev corrupted → throws with both errors", () => {
    const path = join(scratch, "config.json");
    writeFileSync(path, "broken1");
    writeFileSync(`${path}.prev`, "broken2");
    expect(() => loadConfigWithSelfHeal(path)).toThrow(/parse also failed/);
  });

  test("primary missing entirely → throws (caller will skip / first-boot path)", () => {
    const path = join(scratch, "no-such.json");
    expect(() => loadConfigWithSelfHeal(path)).toThrow();
  });
});

describe("mergePatch — patch + existing → new config (no mutation)", () => {
  test("model replace", () => {
    const existing = { model: "old", flags: { maxTurns: 1 } };
    const next = mergePatch(existing, { model: "new" });
    expect(next.model).toBe("new");
    expect(next.flags.maxTurns).toBe(1);
    // Source not mutated.
    expect(existing.model).toBe("old");
  });

  test("flags merge (does not replace whole flags obj)", () => {
    const existing = { flags: { maxTurns: 1, budget: 5 } };
    const next = mergePatch(existing, { flags: { maxTurns: 99 } });
    expect(next.flags).toEqual({ maxTurns: 99, budget: 5 });
  });

  test("empty existing + patch → patch only", () => {
    expect(mergePatch({}, { model: "x", flags: { budget: 5 } })).toEqual({ model: "x", flags: { budget: 5 } });
  });

  test("empty patch → existing unchanged (deep clone)", () => {
    const existing = { model: "y", flags: { maxTurns: 10 } };
    const next = mergePatch(existing, {});
    expect(next).toEqual(existing);
    expect(next).not.toBe(existing);  // deep clone, not alias
  });
});

describe("buildConfigSnapshot — pure helper contract (#290 final, drain-omit guard)", () => {
  // The premature-finalize fix in cli.ts.reportStatus omits
  // config_snapshot from the report payload when configApplyDraining
  // is true. buildConfigSnapshot itself stays pure (no global state
  // reads) so this test verifies the snapshot is always shape-valid
  // and the caller is the only place that decides whether to send
  // it. If anyone tries to fold drain detection into the builder, the
  // pure-helper signature changes and this test forces a re-think.
  // 2026-10-31 —— 实例身份是**内核口径**，不是自报值。
  // 判据：同一进程内两次构建，三者必须全同；pid 必须是本进程；
  //       starttime 若是数字则必须非负（Linux 上应可读；其他平台允许 null）。
  test("carries kernel-level instance identity (boot_id / pid / starttime) as boot snapshots", () => {
    const a = buildConfigSnapshot({ model: "m" }, true, 1);
    const b = buildConfigSnapshot({ model: "m" }, true, 1);
    expect(a.pid).toBe(process.pid);
    // 进程内不可能变 ⇒ 两次必须逐值相同（否则「它重启过」这个判据会自己假阳性）
    expect(a.boot_id).toBe(b.boot_id);
    expect(a.proc_starttime_ticks).toBe(b.proc_starttime_ticks);
    // 形态约束：boot_id 要么是 null，要么是 uuid 形态；starttime 要么 null，要么 ≥ 0
    if (a.boot_id !== null && a.boot_id !== undefined) expect(a.boot_id).toMatch(/^[0-9a-f-]{16,64}$/i);
    if (a.proc_starttime_ticks !== null && a.proc_starttime_ticks !== undefined) {
      expect(a.proc_starttime_ticks).toBeGreaterThanOrEqual(0);
    }
  });

  test("buildConfigSnapshot returns a valid snapshot regardless of caller drain state (pure)", () => {
    const s = buildConfigSnapshot(
      { model: "m", flags: { maxTurns: 50 } },
      true,
      3,
    );
    expect(s.model).toBe("m");
    expect(s.flags.maxTurns).toBe(50);
    expect(s.config_revision).toBe(3);
    expect(s.config_update_capable).toBe(true);
    expect(s.peer_reply_inbox_capable).toBe(true);
  });
});

describe("validateLocalPatch — teammateMode dropped (#290 review)", () => {
  // teammateMode no longer in ALLOWED_FLAGS for agent-node runtimes
  // (consumer only exists in agent-network's claude-code-cli spawn,
  // not in agent-node). Patch should now be rejected as not-in-allowlist.
  test("teammateMode rejected (was: allowed boolean; now: not-in-allowlist)", () => {
    const r = validateLocalPatch({ flags: { teammateMode: true } as any });
    expect(r?.field).toBe("flags.teammateMode");
    expect(r?.reason).toMatch(/allowlist/i);
  });
});

describe("computeApplyMode — teammateMode is no longer restart-required (#290 review)", () => {
  test("teammateMode-only patch → hot (no longer in RESTART_REQUIRED_FLAGS)", () => {
    // Note: validatePatch would reject this before computeApplyMode
    // ever sees it; this test just pins the classifier's behaviour
    // for the case where teammateMode somehow slipped past the gate.
    expect(computeApplyMode({ flags: { teammateMode: false } as any })).toBe("hot");
  });
});

describe("buildConfigSnapshot — masked report (no secrets)", () => {
  test("includes model + ALLOWED_FLAGS only", () => {
    const file = {
      model: "claude-opus-4",
      flags: { maxTurns: 50, dangerouslySkipPermissions: true, mysteryFlag: "x" },
      env: { SECRET: "should-not-leak" },
      token: "ntok_leak",
    };
    const snap = buildConfigSnapshot(file, true, 3);
    expect(snap.model).toBe("claude-opus-4");
    expect(snap.flags.maxTurns).toBe(50);
    expect(snap.flags.dangerouslySkipPermissions).toBe(true);
    expect("mysteryFlag" in snap.flags).toBe(false);
    expect(snap.config_update_capable).toBe(true);
    expect(snap.peer_reply_inbox_capable).toBe(true);
    expect(snap.config_revision).toBe(3);
    // Critical: no env / token leak.
    expect("env" in snap).toBe(false);
    expect("token" in snap).toBe(false);
  });

  test("opencode-cli echoes generation, mode and unsafe consent without making them editable", () => {
    const snap = buildConfigSnapshot({
      runtime: "opencode-cli",
      model: "stub/model",
      opencodeGeneration: "v2",
      opencodeMode: "copresence",
      flags: { opencodeUnsafeTools: true, timeout: 600000, mysteryFlag: "x" },
    }, true, 4);
    expect(snap.flags.opencodeGeneration).toBe("v2");
    expect(snap.flags.opencodeMode).toBe("copresence");
    expect(snap.flags.opencodeUnsafeTools).toBe(true);
    expect(snap.flags.timeout).toBe(600000);
    expect("mysteryFlag" in snap.flags).toBe(false);
    const other = buildConfigSnapshot({
      runtime: "codex-app-server",
      opencodeGeneration: "v2",
      opencodeMode: "copresence",
      flags: { opencodeUnsafeTools: true, mysteryFlag: "x" },
    }, false, 0);
    expect(other.flags.opencodeGeneration).toBeUndefined();
    expect(other.flags.opencodeMode).toBeUndefined();
    expect(other.flags.opencodeUnsafeTools).toBeUndefined();
    expect("mysteryFlag" in other.flags).toBe(false);
  });

  test("missing model → null (not undefined, dashboard renders explicitly)", () => {
    const snap = buildConfigSnapshot({ flags: {} }, false, 0);
    expect(snap.model).toBeNull();
  });

  test("config_update_capable=false signals bare node (no supervisor wrapper)", () => {
    const snap = buildConfigSnapshot({}, false, 0);
    expect(snap.config_update_capable).toBe(false);
  });
});

// PR3 #338 nit ④ — buildConfigSnapshot role + daemon_capabilities wire-format
// lock. PR1 added `role`, PR2 added daemon self-declare at top level, neither
// asserted on the output shape. Hub side reads daemon_capabilities.* canonically
// (tools.ts:2010/2075) so any drift here silently breaks daemon discovery +
// allowlist enforcement.
describe("buildConfigSnapshot — role (PR1 #338)", () => {
  test("role: host_supervisor passes through (string)", () => {
    expect(buildConfigSnapshot({ role: "host_supervisor" }, false, 0).role).toBe("host_supervisor");
  });

  test("role: member passes through", () => {
    expect(buildConfigSnapshot({ role: "member" }, false, 0).role).toBe("member");
  });

  test("role: missing → null (not undefined; dashboard distinguishes)", () => {
    expect(buildConfigSnapshot({}, false, 0).role).toBeNull();
  });

  test("role: non-string narrowed to null (typeof guard)", () => {
    expect(buildConfigSnapshot({ role: 42 }, false, 0).role).toBeNull();
    expect(buildConfigSnapshot({ role: { evil: "obj" } }, false, 0).role).toBeNull();
    expect(buildConfigSnapshot({ role: ["leader"] }, false, 0).role).toBeNull();
    expect(buildConfigSnapshot({ role: null }, false, 0).role).toBeNull();
  });
});

describe("buildConfigSnapshot — daemon_capabilities (PR3 #338 nit ①)", () => {
  test("nests runtimes_supported + allowed_secret_keys + max_concurrent_children", () => {
    const snap = buildConfigSnapshot({
      runtimes_supported: ["claude-agent-sdk", "codex-sdk"],
      allowed_secret_keys: ["ANTHROPIC_API_KEY"],
      max_concurrent_children: 50,
    }, false, 0);
    expect(snap.daemon_capabilities).toEqual({
      runtimes_supported: ["claude-agent-sdk", "codex-sdk"],
      allowed_secret_keys: ["ANTHROPIC_API_KEY"],
      max_concurrent_children: 50,
    });
  });

  test("matches hub canonical path snap.daemon_capabilities.* — NOT at top level", () => {
    // tools.ts:2075 reads exactly `snap?.daemon_capabilities?.max_concurrent_children`.
    // PR1+PR2 mistakenly put fields at top level → hub fell back to the hardcoded
    // 20 default + allowlist enforcement was bypassed. This test pins the location.
    const snap = buildConfigSnapshot({
      runtimes_supported: ["X"],
      allowed_secret_keys: ["Y"],
      max_concurrent_children: 99,
    }, false, 0);
    expect(snap.daemon_capabilities?.max_concurrent_children).toBe(99);
    expect(snap.daemon_capabilities?.runtimes_supported).toEqual(["X"]);
    expect(snap.daemon_capabilities?.allowed_secret_keys).toEqual(["Y"]);
    // The PR1/PR2 misplacement guard:
    expect((snap as any).max_concurrent_children).toBeUndefined();
    expect((snap as any).runtimes_supported).toBeUndefined();
    expect((snap as any).allowed_secret_keys).toBeUndefined();
  });

  test("partial declare: only runtimes_supported emits, others omitted", () => {
    const snap = buildConfigSnapshot({ runtimes_supported: ["claude-agent-sdk"] }, false, 0);
    expect(snap.daemon_capabilities).toEqual({ runtimes_supported: ["claude-agent-sdk"] });
    expect(snap.daemon_capabilities?.allowed_secret_keys).toBeUndefined();
    expect(snap.daemon_capabilities?.max_concurrent_children).toBeUndefined();
  });

  test("missing → daemon_capabilities undefined (regular non-daemon node)", () => {
    expect(buildConfigSnapshot({}, false, 0).daemon_capabilities).toBeUndefined();
  });

  test("typeof narrow: non-array runtimes_supported dropped silently", () => {
    expect(buildConfigSnapshot({ runtimes_supported: "claude-agent-sdk" }, false, 0)
      .daemon_capabilities).toBeUndefined();
    expect(buildConfigSnapshot({ runtimes_supported: 42 }, false, 0)
      .daemon_capabilities).toBeUndefined();
    expect(buildConfigSnapshot({ runtimes_supported: null }, false, 0)
      .daemon_capabilities).toBeUndefined();
  });

  test("typeof narrow: array with non-string element dropped silently", () => {
    expect(buildConfigSnapshot({ runtimes_supported: ["claude-agent-sdk", 42] }, false, 0)
      .daemon_capabilities).toBeUndefined();
    expect(buildConfigSnapshot({ allowed_secret_keys: ["KEY", null] }, false, 0)
      .daemon_capabilities).toBeUndefined();
  });

  test("typeof narrow: max_concurrent_children non-finite or non-positive dropped", () => {
    expect(buildConfigSnapshot({ max_concurrent_children: 0 }, false, 0)
      .daemon_capabilities).toBeUndefined();
    expect(buildConfigSnapshot({ max_concurrent_children: -5 }, false, 0)
      .daemon_capabilities).toBeUndefined();
    expect(buildConfigSnapshot({ max_concurrent_children: "20" }, false, 0)
      .daemon_capabilities).toBeUndefined();
    expect(buildConfigSnapshot({ max_concurrent_children: NaN }, false, 0)
      .daemon_capabilities).toBeUndefined();
    expect(buildConfigSnapshot({ max_concurrent_children: Infinity }, false, 0)
      .daemon_capabilities).toBeUndefined();
  });

  test("partial valid + partial invalid: only valid fields included", () => {
    const snap = buildConfigSnapshot({
      runtimes_supported: ["claude-agent-sdk"],   // valid
      allowed_secret_keys: "not-array",            // invalid → dropped
      max_concurrent_children: 30,                 // valid
    }, false, 0);
    expect(snap.daemon_capabilities).toEqual({
      runtimes_supported: ["claude-agent-sdk"],
      max_concurrent_children: 30,
    });
    expect(snap.daemon_capabilities?.allowed_secret_keys).toBeUndefined();
  });
});

// ── #260 P5 — channels support (restart-tier, defense-in-depth) ────
describe("channels — validateLocalPatch", () => {
  test("valid keys pass", () => {
    expect(validateLocalPatch({ channels: ["telegram"] })).toBeNull();
    expect(validateLocalPatch({ channels: ["feishu"] })).toBeNull();
    expect(validateLocalPatch({ channels: ["telegram", "feishu"] })).toBeNull();
    expect(validateLocalPatch({ channels: [] })).toBeNull();
  });
  test("commhub rejected — not a fork target (cli.ts:673 UNSUPPORTED_CHANNEL guard)", () => {
    const r = validateLocalPatch({ channels: ["commhub"] });
    expect(r?.field).toBe("channels.commhub");
  });
  test("unknown channel key rejected (defense-in-depth vs hub drift)", () => {
    const r = validateLocalPatch({ channels: ["wechat"] });
    expect(r?.field).toBe("channels.wechat");
    expect(r?.reason).toMatch(/allowlist/);
  });
  test("non-array rejected", () => {
    const r = validateLocalPatch({ channels: "telegram" as any });
    expect(r?.field).toBe("channels");
    expect(r?.reason).toMatch(/array/);
  });
  test("non-string element rejected", () => {
    const r = validateLocalPatch({ channels: [42 as any] });
    expect(r?.field).toBe("channels");
  });
  test("more than 16 entries rejected", () => {
    const big = Array.from({ length: 17 }, () => "telegram");
    const r = validateLocalPatch({ channels: big });
    expect(r?.field).toBe("channels");
    expect(r?.reason).toMatch(/16/);
  });
});

describe("channels — computeApplyMode", () => {
  test("channels-present patch is restart-tier", () => {
    expect(computeApplyMode({ channels: ["feishu"] })).toBe("restart");
  });
  test("channels: [] still a state change → restart", () => {
    expect(computeApplyMode({ channels: [] })).toBe("restart");
  });
  test("channels + hot flag upgrades to restart", () => {
    expect(computeApplyMode({ channels: ["telegram"], flags: { maxTurns: 5 } })).toBe("restart");
  });
  test("model + channels → restart", () => {
    expect(computeApplyMode({ model: "gpt-5", channels: ["feishu"] })).toBe("restart");
  });
  test("empty patch → restart_only", () => {
    expect(computeApplyMode({})).toBe("restart_only");
  });
});

describe("channels — mergePatch replaces, does not merge", () => {
  test("channels absent in patch: existing.channels preserved", () => {
    const merged = mergePatch({ channels: ["telegram"], model: "x" }, { model: "y" });
    expect(merged.channels).toEqual(["telegram"]);
    expect(merged.model).toBe("y");
  });
  test("channels present: existing.channels REPLACED wholesale", () => {
    const merged = mergePatch({ channels: ["telegram", "feishu"] }, { channels: ["commhub"] });
    expect(merged.channels).toEqual(["commhub"]);
  });
  test("channels: [] disables all editable channels", () => {
    const merged = mergePatch({ channels: ["telegram", "feishu"] }, { channels: [] });
    expect(merged.channels).toEqual([]);
  });
  test("first-write case (existing has no channels key)", () => {
    const merged = mergePatch({ model: "x" }, { channels: ["feishu"] });
    expect(merged.channels).toEqual(["feishu"]);
  });
  test("defensive clone — patch mutation does not leak into merged", () => {
    const arr = ["feishu"];
    const merged = mergePatch({}, { channels: arr });
    arr.push("telegram");
    expect(merged.channels).toEqual(["feishu"]);
  });
});

// ── #260 P5 codex-catch regression tests ───────────────────────────
describe("mergePatch — path-qualified specs preserved", () => {
  test("bare-type patch preserves existing telegram:/abs/path", () => {
    const existing = { channels: ["telegram:/opt/bots/tg", "feishu:/opt/bots/feishu"] };
    const merged = mergePatch(existing, { channels: ["telegram"] });
    // "telegram" resolves to the existing path-qualified spec.
    expect(merged.channels).toEqual(["telegram:/opt/bots/tg"]);
  });
  test("bare-type patch keeps both when both were path-qualified", () => {
    const existing = { channels: ["telegram:/opt/tg", "feishu:/opt/feishu"] };
    const merged = mergePatch(existing, { channels: ["telegram", "feishu"] });
    expect(merged.channels).toEqual(["telegram:/opt/tg", "feishu:/opt/feishu"]);
  });
  test("bare-type patch adds new bare key when existing had no matching spec", () => {
    const existing = { channels: ["telegram:/opt/tg"] };
    const merged = mergePatch(existing, { channels: ["telegram", "feishu"] });
    expect(merged.channels).toEqual(["telegram:/opt/tg", "feishu"]);
  });
  test("disable-all still works — empty patch wipes even path-qualified specs", () => {
    const existing = { channels: ["telegram:/opt/tg"] };
    const merged = mergePatch(existing, { channels: [] });
    expect(merged.channels).toEqual([]);
  });
  test("first-write no existing channels: bare types stay bare", () => {
    const merged = mergePatch({ model: "x" }, { channels: ["feishu"] });
    expect(merged.channels).toEqual(["feishu"]);
  });
});

describe("buildConfigSnapshot — always emits channels for content-match finalize", () => {
  test("empty config emits channels=[]", () => {
    expect(buildConfigSnapshot({}, false, 0).channels).toEqual([]);
  });
  test("bare-type list emitted verbatim + sorted", () => {
    expect(buildConfigSnapshot({ channels: ["telegram", "feishu"] }, false, 0).channels)
      .toEqual(["feishu", "telegram"]);
  });
  test("path-qualified specs collapse to bare type", () => {
    expect(buildConfigSnapshot({ channels: ["telegram:/opt/tg", "feishu:/opt/feishu"] }, false, 0).channels)
      .toEqual(["feishu", "telegram"]);
  });
  test("dupes deduped, unparseable dropped", () => {
    expect(buildConfigSnapshot({ channels: ["telegram", "telegram:/opt/tg", ":", "feishu:"] }, false, 0).channels)
      .toEqual(["telegram"]);
  });
  test("non-array channels field yields []", () => {
    expect(buildConfigSnapshot({ channels: "telegram" }, false, 0).channels).toEqual([]);
    expect(buildConfigSnapshot({ channels: null }, false, 0).channels).toEqual([]);
  });
});

// ─── #1353 —— daemon 把「我现在能不能创建节点」上报给 hub ──────────────
//
// 背景：创建子节点要用一个已验证的 anet 二进制 pin，它只来自
// `/etc/anet-daemon/path.conf`（生产信任根）或显式开启的 ANET_BIN_ABS 环境变量。
// 🔴 环境变量重启不带就会丢，而丢了之后 daemon 照常注册、在线、收 doorbell，
//    hub 返回 ok:true —— 节点永远不出现。**「在线」和「能干活」是两件事。**
//
// 这几条测的是：那件事**说得出口**了没有。
describe("#1353 buildConfigSnapshot — 上报「当下能不能创建节点」", () => {
  const cfg = { role: "host_supervisor", runtimes_supported: ["claude-agent-sdk"] };

  test("不传能力参数时，快照里完全不出现这两个字段（旧调用点行为逐字不变）", () => {
    const s: any = buildConfigSnapshot(cfg, true, 3);
    // 🔴 断言的是「键不存在」，不是「值为 undefined」——
    //    一个恒为 undefined 的键照样会被 JSON.stringify 丢掉，两者在线上无法区分；
    //    但在对象层面它们不同，而 hub 的 zod 对多余键的处理取决于键在不在。
    expect("can_create_nodes" in (s.daemon_capabilities ?? {})).toBe(false);
    expect("create_nodes_blocked_reason" in (s.daemon_capabilities ?? {})).toBe(false);
    // 正控：既有字段仍然在，证明这个快照不是空的
    expect(s.daemon_capabilities?.runtimes_supported).toEqual(["claude-agent-sdk"]);
  });

  test("能力可用时上报 can_create_nodes=true，且不带 reason", () => {
    const s: any = buildConfigSnapshot(cfg, true, 3, { ok: true });
    expect(s.daemon_capabilities.can_create_nodes).toBe(true);
    expect("create_nodes_blocked_reason" in s.daemon_capabilities).toBe(false);
  });

  test("能力不可用时上报 false + 原因代码", () => {
    const s: any = buildConfigSnapshot(cfg, true, 3, { ok: false, reason: "anet_bin_pin_unresolved" });
    expect(s.daemon_capabilities.can_create_nodes).toBe(false);
    expect(s.daemon_capabilities.create_nodes_blocked_reason).toBe("anet_bin_pin_unresolved");
  });

  test("🔴 上报的原因里不能出现任何路径", () => {
    const s: any = buildConfigSnapshot(cfg, true, 3, { ok: false, reason: "anet_bin_pin_unresolved" });
    const reason = String(s.daemon_capabilities.create_nodes_blocked_reason);
    // unsafePathHelp() 的原始消息里带完整机器路径（/etc/anet-daemon/path.conf、
    // /home/…/node_modules/…/anet.cjs）。这个字段会一路走到 Dashboard，
    // 而一条「哪台机器的哪个路径缺什么」本身就是一张地图。
    expect(reason).not.toContain("/");
    expect(reason).not.toContain("\\");
    // 正控：这条断言不是恒真 —— 拿真会出现在原始消息里的串喂进去，它必须判否
    expect("no ANET_BIN_ABS resolved from /etc/anet-daemon/path.conf").toContain("/");
  });

  test("🔴 整个快照里不能夹带 anet 二进制的绝对路径", () => {
    const s = buildConfigSnapshot(cfg, true, 3, { ok: false, reason: "anet_bin_pin_unresolved" });
    const blob = JSON.stringify(s);
    expect(blob).not.toContain("/etc/anet-daemon");
    expect(blob).not.toContain("anet.cjs");
    expect(blob).not.toContain("node_modules");
  });
});

// #1353 —— 四类失败原因，修法完全不同
describe("#1353 create_nodes_blocked_reason —— 四类而不是一类", () => {
  const cfg = { role: "host_supervisor" };
  for (const r of ["anet_bin_identity", "anet_bin_source", "anet_bin_shape", "anet_bin_permission", "anet_bin_unknown"] as const) {
    test(`上报 ${r}`, () => {
      const s: any = buildConfigSnapshot(cfg, true, 1, { ok: false, reason: r });
      expect(s.daemon_capabilities.can_create_nodes).toBe(false);
      expect(s.daemon_capabilities.create_nodes_blocked_reason).toBe(r);
    });
  }

  test("🔴 每一类都不能夹带路径", () => {
    for (const r of ["anet_bin_identity", "anet_bin_source", "anet_bin_shape", "anet_bin_permission"] as const) {
      const blob = JSON.stringify(buildConfigSnapshot(cfg, true, 1, { ok: false, reason: r }));
      expect(blob).not.toContain("/");
      expect(blob).not.toContain("\\");
    }
    // 正控：真会出现在上游 e.message 里的串，必须含 "/"，证明这条断言不是恒真
    expect("chmod go-w '/home/x/anet.cjs'").toContain("/");
  });

  test("🔴 类别之间必须互不相同 —— 否则拆分等于没拆", () => {
    const set = new Set(["anet_bin_identity", "anet_bin_source", "anet_bin_shape", "anet_bin_permission"]);
    expect(set.size).toBe(4);
  });
});

/* #1545 —— 「能不能」旁边必须带上「**这是什么时候测的**」。
 *
 * 病灶:**agent-node ≤ 2.5.0-preview.54** 的 daemon 用 `_createCapCache` 在开机时算一次就永久缓存。
 * 开机好、之后二进制被 `anet upgrade` 换掉或被 chmod ⇒ 它**永远上报 ready**,
 * 而 create 每次都失败。在 hub 上,那条记录和一条 3 秒前刚测的 ready
 * **在 last_seen_at 上完全一样** —— 心跳是新的,那一格不是。 */
describe("#1545 buildConfigSnapshot —— can_create_nodes 的年龄", () => {
  const cfg = { role: "host_supervisor" };

  test("给了 probedAtMs → 换算成 create_capability_observed_ms_ago", () => {
    const s: any = buildConfigSnapshot(cfg, true, 1,
      { ok: true, probedAtMs: 1_000_000 }, 1_000_042);
    expect(s.daemon_capabilities.create_capability_observed_ms_ago).toBe(42);
  });

  test("刚测的 → 0(不是缺席)", () => {
    const s: any = buildConfigSnapshot(cfg, true, 1,
      { ok: true, probedAtMs: 5_000 }, 5_000);
    expect(s.daemon_capabilities.create_capability_observed_ms_ago).toBe(0);
  });

  /* 🔴 这条是整组的重点:**缺席和 0 必须是两件事**。
   * 旧调用点不传 probedAtMs ⇒ 那一格必须不存在,而不是 0。
   * 渲染成 0 等于替一个从不重算的旧 daemon 宣称"这是刚测的"。 */
  test("🔴 没给 probedAtMs → 那一格**缺席**,绝不能是 0", () => {
    const s: any = buildConfigSnapshot(cfg, true, 1, { ok: true });
    expect(s.daemon_capabilities.can_create_nodes).toBe(true);   // 能力仍在
    expect("create_capability_observed_ms_ago" in s.daemon_capabilities).toBe(false);
    expect(s.daemon_capabilities.create_capability_observed_ms_ago).not.toBe(0);
  });

  test("blocked 时同样带年龄(坏消息也要说是什么时候的)", () => {
    const s: any = buildConfigSnapshot(cfg, true, 1,
      { ok: false, reason: "anet_bin_source", probedAtMs: 100 }, 100 + 180_000);
    expect(s.daemon_capabilities.can_create_nodes).toBe(false);
    expect(s.daemon_capabilities.create_nodes_blocked_reason).toBe("anet_bin_source");
    expect(s.daemon_capabilities.create_capability_observed_ms_ago).toBe(180_000);
  });

  /* 时钟被 NTP 往回拨会让 now < probedAt。夹到 0 而不是让负数流出去:
   * 负数会被 hub 读取侧的消毒整格丢掉(读的人退回「年龄未知」),
   * 而回拨量级(通常 < 1s)远小于这一格要分辨的尺度(分钟 vs 周)。 */
  test("时钟回拨 → 夹到 0,不让负数流到 hub", () => {
    const s: any = buildConfigSnapshot(cfg, true, 1,
      { ok: true, probedAtMs: 10_000 }, 9_000);
    expect(s.daemon_capabilities.create_capability_observed_ms_ago).toBe(0);
  });

  test("probedAtMs 不是有限数 → 当作没给(缺席),不算出 NaN", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const s: any = buildConfigSnapshot(cfg, true, 1,
        { ok: true, probedAtMs: bad as number }, 1000);
      expect("create_capability_observed_ms_ago" in s.daemon_capabilities).toBe(false);
    }
  });

  test("🔴 加了年龄也不许夹带路径(沿用 #1353 的立场)", () => {
    const blob = JSON.stringify(buildConfigSnapshot(cfg, true, 1,
      { ok: false, reason: "anet_bin_permission", probedAtMs: 1 }, 2));
    expect(blob).not.toContain("/");
    expect(blob).not.toContain("\\");
    // 正控:真会出现在上游 e.message 里的串必须含 "/",证明上面不是恒真
    expect("chmod go-w '/home/x/anet.cjs'").toContain("/");
  });

  test("非 daemon 节点(不传能力参数)不受影响 —— 三格都不出现", () => {
    const s: any = buildConfigSnapshot({ role: "member" }, true, 1);
    const caps = s.daemon_capabilities ?? {};
    expect("can_create_nodes" in caps).toBe(false);
    expect("create_nodes_blocked_reason" in caps).toBe(false);
    expect("create_capability_observed_ms_ago" in caps).toBe(false);
  });
});

describe("#6391 flags.uploadAllowlist — Daemon symmetric validation, mergePatch, and snapshot echo", () => {
  test("validateLocalPatch accepts valid relative/absolute dirs, [] and null clear", () => {
    expect(validateLocalPatch({ flags: { uploadAllowlist: ["skydive_analysis", "reports/out", "/work/deliverables"] } })).toBeNull();
    expect(validateLocalPatch({ flags: { uploadAllowlist: [] } })).toBeNull();
    expect(validateLocalPatch({ flags: { uploadAllowlist: null } })).toBeNull();
    expect(validateLocalPatch({ flags: { uploadAllowlist: Array.from({ length: 16 }, (_, i) => `dir_${i}`) } })).toBeNull();
    expect(validateLocalPatch({ flags: { uploadAllowlist: ["a".repeat(200)] } })).toBeNull();
  });

  test("validateLocalPatch rejects malformed, oversize, traversal, roots, home dir, and sensitive dirs", () => {
    const fakeHome = "/home/testuser";
    const badValues: unknown[] = [
      "skydive_analysis",
      123,
      [42],
      [""],
      ["   "],
      ["bad\nline"],
      ["bad\0nul"],
      ["a".repeat(201)],
      Array.from({ length: 17 }, (_, i) => `dir_${i}`),
      ["/"],
      ["C:\\"],
      ["~"],
      ["~/docs"],
      ["$HOME"],
      [fakeHome],
      [`${fakeHome}/`],
      ["."],
      ["./"],
      [".."],
      ["../outside"],
      ["skydive_analysis/../secret"],
      [".git"],
      ["sub/.git"],
      [".anet"],
      [".anet/nodes"],
      [".ssh"],
      [".gnupg"],
      [".aws"],
      [".codex"],
      [".claude"],
      [".grok"],
      ["codex-home"],
      [".env"],
      ["sub/.env.local"],
    ];
    for (const bad of badValues) {
      const r = validateLocalPatch({ flags: { uploadAllowlist: bad } }, { home: fakeHome });
      expect(r?.field, `should reject ${JSON.stringify(bad)}`).toBe("flags.uploadAllowlist");
    }
  });

  test("computeApplyMode classifies uploadAllowlist changes as restart across runtimes", () => {
    expect(computeApplyMode({ flags: { uploadAllowlist: ["skydive_analysis"] } })).toBe("restart");
    expect(computeApplyMode({ flags: { uploadAllowlist: null } })).toBe("restart");
    expect(computeApplyMode({ flags: { uploadAllowlist: ["skydive_analysis"] } }, {
      runtime: "opencode-cli", opencodeGeneration: "v2", hotModelSwitchAvailable: true,
    })).toBe("restart");
    expect(computeApplyMode({ flags: { uploadAllowlist: ["skydive_analysis"] } }, {
      runtime: "codex-app-server", codexHotConfigCapable: true,
    })).toBe("restart");
    expect(computeApplyMode({ flags: { uploadAllowlist: ["skydive_analysis"] } }, {
      runtime: "grok-build-acp", grokHotConfigCapable: true,
    })).toBe("restart");
  });

  test("mergePatch writes normalized uploadAllowlist and clears legacy aliases on update or null/[] clear", () => {
    const existing = {
      model: "m",
      uploadAllowlist: ["legacy_dir"],
      uploadRoots: ["legacy_root"],
      flags: { maxTurns: 20, upload_roots: ["legacy_flag"] },
    };
    const updated = mergePatch(existing, {
      flags: { uploadAllowlist: ["  skydive_analysis  ", "/work/reports", "skydive_analysis"] },
    });
    expect(updated.flags.uploadAllowlist).toEqual(["skydive_analysis", "/work/reports"]);
    expect(updated.flags.maxTurns).toBe(20);
    expect("uploadAllowlist" in updated).toBe(false);
    expect("uploadRoots" in updated).toBe(false);
    expect("upload_roots" in updated.flags).toBe(false);

    for (const clearVal of [null, []] as const) {
      const cleared = mergePatch(updated, { flags: { uploadAllowlist: clearVal } });
      expect("uploadAllowlist" in cleared.flags).toBe(false);
      expect(cleared.flags.maxTurns).toBe(20);
    }
  });

  test("buildConfigSnapshot echoes configured flags/top-level uploadAllowlist safely and omits when unconfigured", () => {
    const emptySnap = buildConfigSnapshot({ model: "m", flags: { maxTurns: 10 } }, true, 1);
    expect("uploadAllowlist" in emptySnap.flags).toBe(false);
    expect(emptySnap.flags).toEqual({ maxTurns: 10 });

    const fromFlags = buildConfigSnapshot({
      model: "m",
      flags: { uploadAllowlist: ["skydive_analysis", "/work/out"] },
    }, true, 2);
    expect(fromFlags.flags.uploadAllowlist).toEqual(["skydive_analysis", "/work/out"]);

    const fromTopLevel = buildConfigSnapshot({
      model: "m",
      uploadAllowlist: ["reports/q4"],
      uploadRoots: ["/", ".git", "../escape", "/work/exports"],
    }, true, 3);
    expect(fromTopLevel.flags.uploadAllowlist).toEqual(["reports/q4", "/work/exports"]);

    const allBad = buildConfigSnapshot({
      model: "m",
      flags: { uploadAllowlist: ["/", ".git", ".anet"] },
    }, true, 4);
    expect("uploadAllowlist" in allBad.flags).toBe(false);
  });
});
