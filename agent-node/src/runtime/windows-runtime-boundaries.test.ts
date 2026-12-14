// #6238 — Native Windows host_supervisor runtime boundaries, readiness probing,
// create_node refusals, and capability snapshot contracts (simulated on Linux/macOS CI).

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import {
  describeWindowsRuntimeBoundary,
  WINDOWS_ACP_OPT_IN_RUNTIMES,
  WINDOWS_DEFAULT_RUNTIMES,
  windowsCodexCopresenceNode,
  windowsCreateNodeRefusalError,
  windowsOpencodeSharedNode,
  windowsRuntimeBoundariesSummary,
  windowsRuntimeInstallSupported,
  windowsRuntimeSupported,
} from "../shared/windows-runtime.js";
import {
  attachRuntimeInstallCapability,
  attachWindowsRuntimeBoundaries,
  buildConfigSnapshot,
} from "./config-apply.js";
import { handleCreateNodeDoorbell, type CreateNodeDeps } from "./create-node-daemon.js";
import { INSTALLABLE_RUNTIMES } from "./runtime-installer.js";
import {
  cliCandidatesOnPath,
  probeRuntimeReadiness,
  type ExecResult,
  type ReadinessDeps,
} from "./runtime-readiness.js";

const WIN_HOME = "C:\\Users\\user";
const WIN_PATH = "C:\\Program Files\\nodejs;C:\\Windows\\System32";

function winReadinessDeps(over: Partial<ReadinessDeps> & {
  files?: string[];
  bins?: Record<string, ExecResult>;
  net?: Record<string, "reachable" | "unreachable">;
} = {}): ReadinessDeps & { calls: { exec: string[]; head: string[]; filesChecked: string[] } } {
  const files = new Set((over.files ?? []).map((rel) => win32.join(WIN_HOME, rel)));
  const bins = over.bins ?? {};
  const net = over.net ?? {};
  const calls = { exec: [] as string[], head: [] as string[], filesChecked: [] as string[] };
  return {
    platform: "win32",
    home: WIN_HOME,
    childEnv: { PATH: WIN_PATH, HOME: WIN_HOME, USERPROFILE: WIN_HOME, LANG: "C.UTF-8" },
    daemonEnv: {},
    fileExists: (p) => {
      calls.filesChecked.push(p);
      return files.has(p);
    },
    resolveOnPath: (bin) => (bin in bins ? win32.join("C:\\Tools", `${bin}.cmd`) : null),
    execVersion: (bin) => {
      calls.exec.push(bin);
      const base = bin.split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat)$/i, "");
      return Promise.resolve(bins[base] ?? { kind: "error" });
    },
    httpHead: (url) => {
      calls.head.push(url);
      const host = new URL(url).host;
      return Promise.resolve(net[host] ?? "reachable");
    },
    codexSharedCount: () => 0,
    now: () => Date.parse("2026-12-14T08:00:00Z"),
    calls,
    ...over,
  } as any;
}

describe("#6238 Windows runtime boundaries & strict allowlist preservation", () => {
  test("preserves strict Windows allowlist without loosening whitelist", () => {
    expect(WINDOWS_DEFAULT_RUNTIMES).toEqual(["claude-agent-sdk"]);
    expect(WINDOWS_ACP_OPT_IN_RUNTIMES).toEqual(["antigravity-acp"]);

    const off = {} as NodeJS.ProcessEnv;
    const on = { ANET_ALLOW_ACP_WINDOWS: "1" } as NodeJS.ProcessEnv;
    expect(windowsRuntimeSupported("claude-agent-sdk", "win32", off)).toBe(true);
    expect(windowsRuntimeSupported("codex-app-server", "win32", off)).toBe(false);
    expect(windowsRuntimeSupported("codex-sdk", "win32", off)).toBe(false);
    expect(windowsRuntimeSupported("opencode-cli", "win32", off)).toBe(false);
    expect(windowsRuntimeSupported("claude-code-cli", "win32", off)).toBe(false);
    expect(windowsRuntimeSupported("grok-build-acp", "win32", off)).toBe(false);
    expect(windowsRuntimeSupported("grok-build-cli", "win32", off)).toBe(false);
    expect(windowsRuntimeSupported("antigravity-acp", "win32", off)).toBe(false);
    expect(windowsRuntimeSupported("antigravity-acp", "win32", on)).toBe(true);
    expect(windowsRuntimeSupported("codex-app-server", "win32", on)).toBe(false);
    expect(windowsRuntimeSupported("opencode-cli", "win32", on)).toBe(false);
  });

  test("windowsCodexCopresenceNode & windowsOpencodeSharedNode match CLI native-Windows predicates", () => {
    expect(windowsCodexCopresenceNode({ runtime: "codex-app-server", codexCopresence: true })).toBe(true);
    expect(windowsCodexCopresenceNode({ runtime: "codex-app-server" }, true)).toBe(true);
    expect(windowsCodexCopresenceNode({ runtime: "codex-app-server" }, false)).toBe(false);
    expect(windowsCodexCopresenceNode({ runtime: "codex-sdk", codexCopresence: true })).toBe(false);

    expect(windowsOpencodeSharedNode({
      runtime: "opencode-cli",
      opencodeGeneration: "v2",
      opencodeSharedServerUrl: "http://127.0.0.1:4097",
      opencodeSharedServerPasswordFile: "C:\\Users\\user\\.anet\\pw",
    })).toBe(true);
    expect(windowsOpencodeSharedNode({
      runtime: "opencode-cli",
      opencodeGeneration: "v1",
      opencodeSharedServerUrl: "http://127.0.0.1:4097",
      opencodeSharedServerPasswordFile: "C:\\Users\\user\\.anet\\pw",
    })).toBe(false);
  });

  test("describeWindowsRuntimeBoundary classifies every runtime accurately with safe entry hints", () => {
    const claude = describeWindowsRuntimeBoundary("claude-agent-sdk", {});
    expect(claude.kind).toBe("daemon_supported");
    expect(claude.daemon_create_supported).toBe(true);
    expect(claude.cli_path_available).toBe(true);

    const codexCopresence = describeWindowsRuntimeBoundary("codex-app-server", {});
    expect(codexCopresence.kind).toBe("cli_only");
    expect(codexCopresence.daemon_create_supported).toBe(false);
    expect(codexCopresence.cli_path_available).toBe(true);
    expect(codexCopresence.entry_hint).toContain("--runtime codex-app-server --copresence");

    const codexSdk = describeWindowsRuntimeBoundary("codex-sdk", {});
    expect(codexSdk.kind).toBe("unsupported");
    expect(codexSdk.daemon_create_supported).toBe(false);
    expect(codexSdk.cli_path_available).toBe(false);

    const ocWithoutReg = describeWindowsRuntimeBoundary("opencode-cli", {}, { hasSharedOpenCodeRegistry: false });
    expect(ocWithoutReg.kind).toBe("cli_shared_v2_only");
    expect(ocWithoutReg.daemon_create_supported).toBe(false);
    expect(ocWithoutReg.cli_path_available).toBe(true);
    expect(ocWithoutReg.reason).toContain("%USERPROFILE%\\.anet\\opencode-shared-server.json");
    expect(ocWithoutReg.reason).toContain("OpenCode V1");

    const ocWithReg = describeWindowsRuntimeBoundary("opencode-cli", {}, { hasSharedOpenCodeRegistry: true });
    expect(ocWithReg.kind).toBe("cli_shared_v2_only");
    expect(ocWithReg.reason).toContain("检测到本机已有");

    const agyOff = describeWindowsRuntimeBoundary("antigravity-acp", {});
    expect(agyOff.kind).toBe("opt_in_disabled");
    expect(agyOff.daemon_create_supported).toBe(false);
    expect(agyOff.entry_hint).toBe("ANET_ALLOW_ACP_WINDOWS=1");

    const agyOn = describeWindowsRuntimeBoundary("antigravity-acp", { ANET_ALLOW_ACP_WINDOWS: "1" });
    expect(agyOn.kind).toBe("daemon_supported");
    expect(agyOn.daemon_create_supported).toBe(true);

    const summary = windowsRuntimeBoundariesSummary({});
    expect(Object.keys(summary)).toEqual([
      "claude-agent-sdk",
      "codex-app-server",
      "codex-sdk",
      "opencode-cli",
      "claude-code-cli",
      "grok-build-acp",
      "grok-build-cli",
      "antigravity-acp",
    ]);
    // Never leaks host-specific paths or POSIX /usr/local/bin in any boundary text
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("/usr/local/bin");
    expect(serialized).not.toContain("/home/");
  });
});

describe("#6238 probeRuntimeReadiness on simulated win32", () => {
  test("claude-agent-sdk probes cleanly on win32 with Windows path hints (no ~/.claude or /usr/local/bin)", async () => {
    const readyDeps = winReadinessDeps({ files: [".claude\\.credentials.json"] });
    const readyRes = await probeRuntimeReadiness(["claude-agent-sdk"], readyDeps);
    expect(readyRes["claude-agent-sdk"].state).toBe("ready");
    expect(readyRes["claude-agent-sdk"].ok).toBe(true);
    expect(readyDeps.calls.filesChecked).toContain("C:\\Users\\user\\.claude\\.credentials.json");

    const unauthDeps = winReadinessDeps({});
    const unauthRes = await probeRuntimeReadiness(["claude-agent-sdk"], unauthDeps);
    expect(unauthRes["claude-agent-sdk"].state).toBe("not_logged_in");
    expect(unauthRes["claude-agent-sdk"].ok).toBe(false);
    expect(unauthRes["claude-agent-sdk"].reason).toContain("%USERPROFILE%\\.claude\\.credentials.json");
    expect(unauthRes["claude-agent-sdk"].reason).not.toContain("~/.claude");
  });

  test("refuses to falsely report ready for Windows-unsupported daemon runtimes and surfaces real entry paths", async () => {
    // Even if every CLI binary, auth file, and network endpoint were present on PATH,
    // a Windows host_supervisor rejects create_node for these runtimes, so readiness MUST NOT say ready.
    const d = winReadinessDeps({
      files: [
        ".codex\\auth.json",
        ".claude\\.credentials.json",
        ".grok\\auth.json",
        ".anet\\opencode-shared-server.json",
      ],
      bins: {
        codex: { kind: "ok", stdout: "codex-cli 0.162.1" },
        opencode: { kind: "ok", stdout: "1.18.1" },
        claude: { kind: "ok", stdout: "2.1.290" },
        grok: { kind: "ok", stdout: "grok 1.0.24" },
        agy: { kind: "ok", stdout: "agy 1.5.13" },
      },
    });
    const res = await probeRuntimeReadiness(
      ["codex-app-server", "codex-sdk", "opencode-cli", "claude-code-cli", "grok-build-acp", "antigravity-acp"],
      d,
    );
    for (const rt of ["codex-app-server", "codex-sdk", "opencode-cli", "claude-code-cli", "grok-build-acp", "antigravity-acp"]) {
      expect(res[rt].ok).toBe(false);
      expect(res[rt].state).toBe("unknown");
      expect(res[rt].network).toBe("skipped");
      expect(res[rt].reason).not.toContain("/usr/local/bin");
    }
    expect(res["codex-app-server"].reason).toContain("Codex 共存入口");
    expect(res["opencode-cli"].reason).toContain("检测到本机已有 %USERPROFILE%\\.anet\\opencode-shared-server.json");
    expect(res["antigravity-acp"].reason).toContain("ANET_ALLOW_ACP_WINDOWS=1");
    // No wasted subprocess execs or HTTP HEAD probes for refused runtimes
    expect(d.calls.exec).toEqual([]);
    expect(d.calls.head).toEqual([]);
  });

  test("opencode-cli on win32 without shared registry explains how to configure %USERPROFILE%\\.anet\\opencode-shared-server.json", async () => {
    const d = winReadinessDeps({});
    const res = await probeRuntimeReadiness(["opencode-cli"], d);
    expect(res["opencode-cli"].ok).toBe(false);
    expect(res["opencode-cli"].state).toBe("unknown");
    expect(res["opencode-cli"].reason).toContain("%USERPROFILE%\\.anet\\opencode-shared-server.json");
    expect(res["opencode-cli"].reason).toContain("不支持 OpenCode V1");
    expect(res["opencode-cli"].reason).not.toContain("检测到本机已有");
  });

  test("antigravity-acp with ANET_ALLOW_ACP_WINDOWS=1 probes normally and uses Windows PATH hints on missing_cli", async () => {
    const d = winReadinessDeps({
      daemonEnv: { ANET_ALLOW_ACP_WINDOWS: "1" },
    });
    const res = await probeRuntimeReadiness(["antigravity-acp"], d);
    expect(res["antigravity-acp"].state).toBe("missing_cli");
    expect(res["antigravity-acp"].reason).toContain("daemonExtraPath");
    expect(res["antigravity-acp"].reason).not.toContain("/usr/local/bin");
    expect(res["antigravity-acp"].reason).not.toContain("curl -fsSL");
  });

  test("cliCandidatesOnPath honors platform=win32 semicolon delimiter and .exe/.cmd extensions", () => {
    const dirA = mkdtempSync(join(tmpdir(), "anet-win-cand-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "anet-win-cand-b-"));
    try {
      // Write non-executable files (Windows ignores POSIX mode bits)
      writeFileSync(join(dirA, "opencode.cmd"), "@echo off\r\n", { mode: 0o644 });
      writeFileSync(join(dirB, "opencode.exe"), "MZ", { mode: 0o644 });
      const candidates = cliCandidatesOnPath("opencode", `${dirA};${dirB}`, "win32");
      expect(candidates).toHaveLength(2);
      expect(candidates[0].endsWith("opencode.cmd")).toBe(true);
      expect(candidates[1].endsWith("opencode.exe")).toBe(true);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});

describe("#6238 handleCreateNodeDoorbell & daemon_capabilities on simulated win32", () => {
  test("handleCreateNodeDoorbell rejects non-allowed Windows runtimes with accurate per-runtime guidance", async () => {
    const cases: Array<{ runtime: string; flags?: Record<string, unknown>; expectSubstr: string }> = [
      {
        runtime: "codex-app-server",
        flags: { copresence: true },
        expectSubstr: "anet node create <name> --runtime codex-app-server --copresence",
      },
      {
        runtime: "codex-sdk",
        expectSubstr: "headless codex-sdk is unavailable on native Windows",
      },
      {
        runtime: "opencode-cli",
        flags: { opencodeGeneration: "v2", opencodeUnsafeTools: true },
        expectSubstr: "%USERPROFILE%\\.anet\\opencode-shared-server.json",
      },
      {
        runtime: "opencode-cli",
        flags: { opencodeGeneration: "v1" },
        expectSubstr: "OpenCode V1 is unsupported on native Windows",
      },
      {
        runtime: "antigravity-acp",
        expectSubstr: "ANET_ALLOW_ACP_WINDOWS=1",
      },
    ];

    for (const c of cases) {
      const acks: any[] = [];
      const deps: CreateNodeDeps = {
        callCommHub: async (tool, args) => {
          if (tool === "get_create_request") {
            return {
              ok: true,
              request_id: "cr_win_test",
              node_spec: { name: "win-node", runtime: c.runtime, flags: c.flags },
              child_token: "ntok_test_placeholder",
            };
          }
          if (tool === "ack_create_request") {
            acks.push(args);
            return { ok: true };
          }
          return { ok: true };
        },
        workDir: tmpdir(),
        hubUrl: "http://127.0.0.1:58122",
        log: () => {},
        warn: () => {},
        serializeEnvLocal: () => "",
        platform: "win32",
        env: {},
      };
      await handleCreateNodeDoorbell({ request_id: "cr_win_test" }, deps);
      expect(acks).toHaveLength(1);
      expect(acks[0].status).toBe("rejected");
      expect(acks[0].error).toStartWith("runtime_unsupported_on_windows:");
      expect(acks[0].error).toContain(c.expectSubstr);
    }

    // Sanity check: admitted runtime returns null refusal error
    expect(windowsCreateNodeRefusalError({ runtime: "claude-agent-sdk" }, "win32", {})).toBeNull();
    expect(windowsCreateNodeRefusalError({ runtime: "antigravity-acp" }, "win32", { ANET_ALLOW_ACP_WINDOWS: "1" })).toBeNull();
  });

  test("attachRuntimeInstallCapability suppresses codex installer advertisement on win32 while preserving Linux/macOS", () => {
    expect(windowsRuntimeInstallSupported("codex", "linux", {})).toBe(true);
    expect(windowsRuntimeInstallSupported("codex", "darwin", {})).toBe(true);
    expect(windowsRuntimeInstallSupported("codex", "win32", {})).toBe(false);

    const base = buildConfigSnapshot({ role: "host_supervisor", runtimes_supported: ["claude-agent-sdk"] }, true, 1);
    const winSnap = attachRuntimeInstallCapability(base, INSTALLABLE_RUNTIMES, { platform: "win32", env: {} });
    expect(winSnap.daemon_capabilities?.runtime_install_capable).toBeUndefined();
    expect(winSnap.daemon_capabilities?.installable_runtimes).toBeUndefined();

    const linuxSnap = attachRuntimeInstallCapability(base, INSTALLABLE_RUNTIMES, { platform: "linux", env: {} });
    expect(linuxSnap.daemon_capabilities?.runtime_install_capable).toBe(true);
    expect(linuxSnap.daemon_capabilities?.installable_runtimes).toEqual(["codex"]);
  });

  test("attachWindowsRuntimeBoundaries populates structured boundaries ONLY for win32 host_supervisor", () => {
    const baseDaemon = buildConfigSnapshot({ role: "host_supervisor", runtimes_supported: ["claude-agent-sdk"] }, true, 1);
    const baseMember = buildConfigSnapshot({ runtime: "claude-agent-sdk" }, true, 1);

    // Non-win32 or non-host_supervisor stays completely unchanged
    expect(attachWindowsRuntimeBoundaries(baseDaemon, { role: "host_supervisor", platform: "linux" })).toBe(baseDaemon);
    expect(attachWindowsRuntimeBoundaries(baseDaemon, { role: "host_supervisor", platform: "darwin" })).toBe(baseDaemon);
    expect(attachWindowsRuntimeBoundaries(baseMember, { role: undefined, platform: "win32" })).toBe(baseMember);

    const winDaemon = attachWindowsRuntimeBoundaries(baseDaemon, {
      role: "host_supervisor",
      platform: "win32",
      env: {},
      hasSharedOpenCodeRegistry: true,
    });
    expect(winDaemon.daemon_capabilities?.host_platform).toBe("win32");
    expect(winDaemon.daemon_capabilities?.windows_runtime_boundaries?.["claude-agent-sdk"]?.daemon_create_supported).toBe(true);
    expect(winDaemon.daemon_capabilities?.windows_runtime_boundaries?.["codex-app-server"]?.kind).toBe("cli_only");
    expect(winDaemon.daemon_capabilities?.windows_runtime_boundaries?.["opencode-cli"]?.kind).toBe("cli_shared_v2_only");
    expect(winDaemon.daemon_capabilities?.windows_runtime_boundaries?.["opencode-cli"]?.reason).toContain("检测到本机已有");

    // Verify cli.ts wires attachWindowsRuntimeBoundaries
    const cliSource = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");
    expect(cliSource).toContain("attachWindowsRuntimeBoundaries(");
  });
});
