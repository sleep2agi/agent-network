// #6197 PR 1 — Unit & integration tests for host_supervisor whitelisted isolated Codex CLI installer,
// automatic PATH discovery, runtime_readiness auto-refresh, daemon_capabilities, and doorbell ops.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSafeInstallerEnv,
  createRuntimeInstaller,
  existingManagedRuntimeToolBinDirs,
  INSTALLABLE_RUNTIMES,
  isInstallableRuntime,
  managedRuntimeToolBinDir,
  managedRuntimeToolRoot,
  sanitizeInstallerText,
  type NpmExecInvocation,
  type NpmExecOutcome,
} from "./runtime-installer.js";
import {
  attachRuntimeInstallCapability,
  buildConfigSnapshot,
} from "./config-apply.js";
import { minimalEnv } from "./create-node-daemon.js";
import {
  createRuntimeReadinessMonitor,
  probeRuntimeReadiness,
  realReadinessDeps,
} from "./runtime-readiness.js";
import { processRulesFileRequests, type RulesFileRequest } from "./rules-file.js";

function writeFakeCodexBin(stageDir: string, versionOutput: string, exitCode = 0): string {
  const binDir = join(stageDir, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, "codex");
  const script = `#!/bin/sh\necho ${JSON.stringify(versionOutput)}\nexit ${exitCode}\n`;
  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

async function waitForJobState(
  read: () => ReturnType<ReturnType<typeof createRuntimeInstaller>["read"]>,
  targetStates: readonly string[],
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = read();
    if (view.ok && targetStates.includes(view.state)) return view;
    await new Promise((r) => setTimeout(r, 10));
  }
  return read();
}

describe("#6197 runtime-installer: whitelist, zero-shell argv, env allowlist, redaction", () => {
  test("strictly whitelists only 'codex' and rejects all other runtimes or shell injection attempts", () => {
    expect(INSTALLABLE_RUNTIMES).toEqual(["codex"]);
    expect(isInstallableRuntime("codex")).toBe(true);
    for (const bad of ["claude", "grok", "opencode-cli", "codex; rm -rf /", "@openai/codex", "", null, undefined, 42, ["codex"]]) {
      expect(isInstallableRuntime(bad)).toBe(false);
    }

    const home = mkdtempSync(join(tmpdir(), "anet-rinst-wl-"));
    try {
      let spawnCount = 0;
      const installer = createRuntimeInstaller({
        home,
        runNpmInstall: async () => {
          spawnCount += 1;
          return { ok: true };
        },
      });
      for (const bad of ["claude", "codex && id", "", null]) {
        const res = installer.start(bad);
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error_code).toBe("unsupported_runtime");
      }
      expect(spawnCount).toBe(0);
      installer.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("buildSafeInstallerEnv inherits daemon proxy & npm settings while stripping CommHub/provider secrets", () => {
    const env = buildSafeInstallerEnv(
      {
        HOME: "/Users/user",
        PATH: "/usr/bin:/bin",
        HTTPS_PROXY: "http://127.0.0.1:7890",
        HTTP_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "localhost,127.0.0.1",
        NODE_USE_ENV_PROXY: "1",
        npm_config_registry: "https://registry.npmmirror.com",
        COMMHUB_TOKEN: "ntok_super_secret",
        OPENAI_API_KEY: "sk-proj-secret12345678901234567890",
        ANTHROPIC_API_KEY: "sk-ant-secret12345678901234567890",
        S2AGI_GITHUB_PAT: "ghp_secret12345678901234567890",
      },
      "linux",
      "/opt/nvm/v24/bin/node",
    );
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1");
    expect(env.NODE_USE_ENV_PROXY).toBe("1");
    expect(env.npm_config_registry).toBe("https://registry.npmmirror.com");
    expect(env.PATH?.startsWith("/opt/nvm/v24/bin:")).toBe(true);
    expect(env.COMMHUB_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.S2AGI_GITHUB_PAT).toBeUndefined();
  });

  test("sanitizeInstallerText redacts tokens, proxy creds, and absolute paths", () => {
    const scrubbed = sanitizeInstallerText(
      "npm ERR! http://user:superpass@proxy.local:8080 failed with ntok_abc12345 and Bearer eyJhbGciOiJIUzI1NiJ9 at /home/user/.anet-tools/codex-cli",
    );
    expect(scrubbed).not.toContain("superpass");
    expect(scrubbed).not.toContain("ntok_abc12345");
    expect(scrubbed).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(scrubbed).not.toContain("/home/user");
    expect(scrubbed).toContain("[REDACTED]");
    expect(scrubbed).toContain("[REDACTED_PATH]");
  });

  test("source invariant: default npm runner uses execFile with shell: false and zero shell exec/execSync", () => {
    const src = readFileSync(new URL("./runtime-installer.ts", import.meta.url), "utf8");
    expect(src).toContain('args: ["install", "--no-audit", "--no-fund", "--prefix", stageDir, spec.pkg]');
    expect(src).toContain("shell: false");
    expect(src).not.toMatch(/\bexecSync\s*\(/);
    expect(src).not.toMatch(/\bchild_process.*\bexec\b/);
  });
});

describe("#6197 runtime-installer: single-flight, atomic swap, failure rollback, hook refresh", () => {
  test("single-flight reuses in-flight request_id, runs zero-shell argv, verifies version, swaps atomically, and triggers onInstallSuccess", async () => {
    const home = mkdtempSync(join(tmpdir(), "anet-rinst-ok-"));
    try {
      let releaseInstall!: (outcome: NpmExecOutcome) => void;
      const seenInvocations: NpmExecInvocation[] = [];
      const hookEvents: Array<{ runtime: string; version: string; binDir: string }> = [];

      const installer = createRuntimeInstaller({
        home,
        platform: "linux",
        daemonEnv: {
          HOME: home,
          PATH: process.env.PATH,
          HTTPS_PROXY: "http://127.0.0.1:7890",
          COMMHUB_TOKEN: "ntok_never_leak",
        },
        runNpmInstall: (inv) => {
          seenInvocations.push(inv);
          return new Promise<NpmExecOutcome>((resolve) => {
            releaseInstall = (outcome) => {
              if (outcome.ok) {
                const stageDir = inv.args[inv.args.indexOf("--prefix") + 1];
                writeFakeCodexBin(stageDir, "codex-cli 0.177.4");
              }
              resolve(outcome);
            };
          });
        },
        onInstallSuccess: async (info) => {
          hookEvents.push(info);
        },
      });

      // Start returns immediately without waiting for npm install
      const first = installer.start("codex", "req_install_1");
      expect(first).toEqual({
        ok: true,
        request_id: "req_install_1",
        runtime: "codex",
        state: "installing",
        stage: "npm_install",
      });

      // Duplicate start while in-flight reuses the exact in-flight request_id
      const dup = installer.start("codex", "req_install_2");
      expect(dup).toEqual(first);
      expect(seenInvocations).toHaveLength(1);
      expect(seenInvocations[0].command).toBe("npm");
      expect(seenInvocations[0].args.slice(0, 4)).toEqual(["install", "--no-audit", "--no-fund", "--prefix"]);
      expect(seenInvocations[0].args[5]).toBe("@openai/codex");
      expect(seenInvocations[0].env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
      expect(seenInvocations[0].env.COMMHUB_TOKEN).toBeUndefined();

      releaseInstall({ ok: true });
      const finalView = await waitForJobState(() => installer.read("req_install_1"), ["succeeded", "failed"]);
      expect(finalView).toEqual({
        ok: true,
        request_id: "req_install_1",
        runtime: "codex",
        state: "succeeded",
        stage: "done",
        version: "0.177.4",
      });

      // Target installed cleanly, zero leftover staging/backup dirs, hook fired with live binDir
      const expectedBinDir = managedRuntimeToolBinDir(home, "codex", "linux");
      expect(existsSync(join(expectedBinDir, "codex"))).toBe(true);
      expect(readdirSync(join(home, ".anet-tools"))).toEqual(["codex-cli"]);
      expect(hookEvents).toEqual([{ runtime: "codex", version: "0.177.4", binDir: expectedBinDir }]);
      installer.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("failed npm install or failed --version cleans up staging and preserves pre-existing installation untouched", async () => {
    const home = mkdtempSync(join(tmpdir(), "anet-rinst-rollback-"));
    try {
      // Seed an existing working v0.150.0 installation
      const liveRoot = managedRuntimeToolRoot(home, "codex", "linux");
      writeFakeCodexBin(liveRoot, "codex-cli 0.150.0");
      const markerPath = join(liveRoot, "sentinel.txt");
      writeFileSync(markerPath, "keep-me-v0.150.0");

      // Case 1: npm install fails with leaked secret + path -> error is redacted & old install intact
      const failNpm = createRuntimeInstaller({
        home,
        platform: "linux",
        runNpmInstall: async () => ({
          ok: false,
          code: "npm_install_failed",
          detail: "ECONNREFUSED http://u:secretpass@proxy:8080 at /home/user/.anet-tools",
        }),
      });
      const r1 = failNpm.start("codex", "req_fail_npm");
      expect(r1.ok).toBe(true);
      const v1 = await waitForJobState(() => failNpm.read("req_fail_npm"), ["failed"]);
      expect(v1.ok).toBe(true);
      if (v1.ok) {
        expect(v1.state).toBe("failed");
        expect(v1.error_code).toBe("npm_install_failed");
        expect(v1.error_message).not.toContain("secretpass");
        expect(v1.error_message).not.toContain("/home/user");
      }
      expect(readFileSync(markerPath, "utf8")).toBe("keep-me-v0.150.0");
      expect(readdirSync(join(home, ".anet-tools"))).toEqual(["codex-cli"]);
      failNpm.close();

      // Case 2: npm succeeds but staged `codex --version` fails -> old install remains intact
      const failVerify = createRuntimeInstaller({
        home,
        platform: "linux",
        runNpmInstall: async (inv) => {
          const stageDir = inv.args[inv.args.indexOf("--prefix") + 1];
          writeFakeCodexBin(stageDir, "broken binary", 1);
          return { ok: true };
        },
      });
      const r2 = failVerify.start("codex", "req_fail_verify");
      expect(r2.ok).toBe(true);
      const v2 = await waitForJobState(() => failVerify.read("req_fail_verify"), ["failed"]);
      expect(v2.ok).toBe(true);
      if (v2.ok) {
        expect(v2.state).toBe("failed");
        expect(v2.error_code).toBe("verify_failed");
      }
      expect(readFileSync(markerPath, "utf8")).toBe("keep-me-v0.150.0");
      expect(readdirSync(join(home, ".anet-tools"))).toEqual(["codex-cli"]);
      failVerify.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("default execFile('npm', ..., { shell: false }) runner succeeds end-to-end with a real fake npm executable and handles install timeout cleanly", async () => {
    const home = mkdtempSync(join(tmpdir(), "anet-rinst-realnpm-"));
    const fakeBinDir = join(home, "fake-bin");
    mkdirSync(fakeBinDir, { recursive: true });
    try {
      // 1) Real fake npm executable that validates exact argv and writes a fake codex binary into stageDir
      const fakeNpm = join(fakeBinDir, "npm");
      const argvCapture = join(home, "npm-argv.json");
      writeFileSync(
        fakeNpm,
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argvCapture)}, JSON.stringify(args));
if (process.env.FAKE_NPM_HANG === "1") {
  setTimeout(() => {}, 30000);
  return;
}
const prefixIdx = args.indexOf("--prefix");
const stageDir = args[prefixIdx + 1];
const binDir = path.join(stageDir, "node_modules", ".bin");
fs.mkdirSync(binDir, { recursive: true });
const codexPath = path.join(binDir, "codex");
fs.writeFileSync(codexPath, "#!/bin/sh\\necho 'codex-cli 0.178.0'\\n", { mode: 0o755 });
fs.chmodSync(codexPath, 0o755);
`,
        { mode: 0o755 },
      );
      chmodSync(fakeNpm, 0o755);

      const installer = createRuntimeInstaller({
        home,
        platform: "linux",
        daemonEnv: {
          HOME: home,
          PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          HTTPS_PROXY: "http://127.0.0.1:7890",
        },
        // Use the fake node/npm dir on PATH with default execFile runner (no runNpmInstall stub!)
        execPath: join(fakeBinDir, "node-placeholder"),
      });

      const started = installer.start("codex", "req_real_exec");
      expect(started.ok).toBe(true);
      const done = await waitForJobState(() => installer.read("req_real_exec"), ["succeeded", "failed"], 5_000);
      expect(done).toEqual({
        ok: true,
        request_id: "req_real_exec",
        runtime: "codex",
        state: "succeeded",
        stage: "done",
        version: "0.178.0",
      });
      const recordedArgs = JSON.parse(readFileSync(argvCapture, "utf8")) as string[];
      expect(recordedArgs.slice(0, 4)).toEqual(["install", "--no-audit", "--no-fund", "--prefix"]);
      expect(recordedArgs[5]).toBe("@openai/codex");
      installer.close();

      // 2) Timeout path kills hanging child and cleans up staging without touching installed codex-cli
      const slowNpm = join(fakeBinDir, "npm");
      writeFileSync(
        slowNpm,
        `#!/usr/bin/env node\nsetTimeout(() => {}, 60000);\n`,
        { mode: 0o755 },
      );
      chmodSync(slowNpm, 0o755);
      const timeoutInstaller = createRuntimeInstaller({
        home,
        platform: "linux",
        installTimeoutMs: 1_000,
        daemonEnv: {
          HOME: home,
          PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        },
        execPath: join(fakeBinDir, "node-placeholder"),
      });
      timeoutInstaller.start("codex", "req_real_timeout");
      const timedOut = await waitForJobState(() => timeoutInstaller.read("req_real_timeout"), ["succeeded", "failed"], 4_000);
      expect(timedOut.ok).toBe(true);
      if (timedOut.ok) {
        expect(timedOut.state).toBe("failed");
        expect(timedOut.error_code).toBe("install_timeout");
      }
      // Existing live install stays intact and staging dir is removed
      expect(readdirSync(join(home, ".anet-tools"))).toEqual(["codex-cli"]);
      timeoutInstaller.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("close() cancels active install cleanly and unknown read returns not_found", async () => {
    const home = mkdtempSync(join(tmpdir(), "anet-rinst-close-"));
    try {
      let cancelCalled = false;
      const installer = createRuntimeInstaller({
        home,
        platform: "linux",
        runNpmInstall: (_inv, onCancel) => new Promise<NpmExecOutcome>((resolve) => {
          onCancel(() => {
            cancelCalled = true;
            resolve({ ok: false, code: "cancelled" });
          });
        }),
      });
      expect(installer.read("does_not_exist")).toEqual({
        ok: false,
        request_id: "does_not_exist",
        error_code: "not_found",
        error_message: "install request not found",
      });
      const started = installer.start("codex", "req_cancel_1");
      expect(started.ok).toBe(true);
      installer.close();
      expect(cancelCalled).toBe(true);
      const after = installer.read("req_cancel_1");
      expect(after.ok).toBe(true);
      if (after.ok) {
        expect(after.state).toBe("failed");
        expect(after.error_code).toBe("cancelled");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("#6197 PATH auto-discovery, child env passthrough & readiness refresh", () => {
  test("minimalEnv and realReadinessDeps stay unchanged before install, then auto-discover ~/.anet-tools/codex-cli/node_modules/.bin after install", async () => {
    const home = mkdtempSync(join(tmpdir(), "anet-rinst-path-"));
    try {
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { refresh_token: "rt-test" } }));

      // Before install: managed dir does not exist -> minimalEnv PATH has no .anet-tools
      expect(existingManagedRuntimeToolBinDirs(home, "linux")).toEqual([]);
      const beforeEnv = minimalEnv({}, "linux", { HOME: home });
      expect(beforeEnv.PATH).not.toContain(".anet-tools");

      // Readiness with isolated minimal PATH reports missing_cli
      const beforeDeps = {
        ...realReadinessDeps({ childEnv: { HOME: home, PATH: "/nonexistent-bin" }, platform: "linux" }),
        httpHead: async () => "reachable" as const,
        codexSharedCount: () => 0,
      };
      const beforeReady = await probeRuntimeReadiness(["codex-app-server"], beforeDeps);
      expect(beforeReady["codex-app-server"].state).toBe("missing_cli");

      // Now install fake codex into ~/.anet-tools/codex-cli
      const liveRoot = managedRuntimeToolRoot(home, "codex", "linux");
      const binDir = managedRuntimeToolBinDir(home, "codex", "linux");
      writeFakeCodexBin(liveRoot, "codex-cli 0.177.4");

      // After install: BOTH minimalEnv (child node spawn) AND realReadinessDeps automatically include binDir!
      expect(existingManagedRuntimeToolBinDirs(home, "linux")).toEqual([binDir]);
      const afterEnv = minimalEnv({}, "linux", { HOME: home });
      expect(afterEnv.PATH?.split(":")).toContain(binDir);

      const afterDeps = {
        ...realReadinessDeps({ childEnv: { HOME: home, PATH: "/nonexistent-bin" }, platform: "linux" }),
        httpHead: async () => "reachable" as const,
        codexSharedCount: () => 0,
      };
      expect(afterDeps.childEnv.PATH?.split(":")).toContain(binDir);
      const afterReady = await probeRuntimeReadiness(["codex-app-server"], afterDeps);
      expect(afterReady["codex-app-server"].state).toBe("ready");
      expect(afterReady["codex-app-server"].ok).toBe(true);
      expect(afterReady["codex-app-server"].version).toBe("0.177.4");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("createRuntimeReadinessMonitor.refreshNow guarantees a fresh post-install probe even if an older probe was already in flight", async () => {
    let cliInstalled = false;
    let releaseFirstExec!: () => void;
    let probePass = 0;
    const changes: string[] = [];

    const mon = createRuntimeReadinessMonitor({
      runtimes: () => ["codex-app-server"],
      deps: () => {
        const pass = ++probePass;
        return {
          platform: "linux",
          home: "/tmp/fake-home",
          childEnv: { HOME: "/tmp/fake-home", PATH: "/usr/bin" },
          daemonEnv: {},
          fileExists: (p) => p.endsWith(".codex/auth.json"),
          // Pass 1 sees a broken CLI (slow execVersion returning error); Pass 2 sees installed v0.177.4
          resolveOnPath: () => (pass === 1 || cliInstalled ? "/tmp/fake-home/.anet-tools/codex-cli/node_modules/.bin/codex" : null),
          execVersion: async () => {
            if (pass === 1) {
              await new Promise<void>((r) => { releaseFirstExec = r; });
              return { kind: "error" as const };
            }
            return { kind: "ok" as const, stdout: "codex-cli 0.177.4\n" };
          },
          httpHead: async () => "reachable" as const,
          codexSharedCount: () => 0,
          now: () => Date.now(),
        };
      },
      onChange: (r) => changes.push(r["codex-app-server"].state),
    });

    // Kick off stale probe Pass 1 (will block on releaseFirstExec)
    const p1 = mon.runOnce();
    // While Pass 1 is still in flight, install completes and calls refreshNow()
    cliInstalled = true;
    const pRefresh = mon.refreshNow();
    // Release Pass 1 -> resolves as missing_cli, then refreshNow() MUST run Pass 2 -> ready!
    releaseFirstExec();
    await p1;
    const refreshed = await pRefresh;
    expect(probePass).toBe(2);
    expect(refreshed?.["codex-app-server"].state).toBe("ready");
    expect(refreshed?.["codex-app-server"].version).toBe("0.177.4");
    expect(changes).toEqual(["missing_cli", "ready"]);
    mon.stop();
  });
});

describe("#6197 doorbell ops (runtime_install_start / read / runtime_readiness_refresh) & daemon_capabilities", () => {
  test("processes all 3 doorbell ops on host_supervisor and fails closed on non-daemon nodes", async () => {
    const home = mkdtempSync(join(tmpdir(), "anet-rinst-doorbell-"));
    try {
      let refreshCount = 0;
      const installer = createRuntimeInstaller({
        home,
        platform: "linux",
        runNpmInstall: async (inv) => {
          const stageDir = inv.args[inv.args.indexOf("--prefix") + 1];
          writeFakeCodexBin(stageDir, "codex-cli 0.177.4");
          return { ok: true };
        },
        onInstallSuccess: async () => {
          refreshCount += 1;
        },
      });

      const queue: RulesFileRequest[] = [
        { request_id: "ri_start_1", op: "runtime_install_start", content: JSON.stringify({ runtime: "codex" }) },
        { request_id: "ri_bad_rt", op: "runtime_install_start", content: JSON.stringify({ runtime: "claude" }) },
        { request_id: "ri_refresh_1", op: "runtime_readiness_refresh", content: "{}" },
      ];
      const acks: Array<Record<string, unknown>> = [];

      const handled = await processRulesFileRequests({
        runtime: "codex",
        workDir: home,
        log: () => {},
        warn: () => {},
        runtimeInstaller: installer,
        onRuntimeReadinessRefresh: async () => {
          refreshCount += 1;
          return { "codex-app-server": { ok: true, state: "ready", version: "0.177.4", reason: "ok", checked_at: "2026-12-13T00:00:00.000Z" } };
        },
        callCommHub: async (method, params) => {
          if (method === "get_rules_file_request") return { request: queue.shift() ?? null };
          if (method === "ack_rules_file_request") {
            acks.push(params);
            return { ok: true };
          }
          return { ok: true };
        },
      });

      expect(handled).toBe(3);
      // 1) runtime_install_start acked done immediately
      expect(acks[0].request_id).toBe("ri_start_1");
      expect(acks[0].status).toBe("done");
      expect(acks[0].file_name).toBe("runtime-install");
      const startedBody = JSON.parse(String(acks[0].content));
      expect(startedBody.ok).toBe(true);
      expect(startedBody.request_id).toBe("ri_start_1");
      expect(startedBody.runtime).toBe("codex");
      expect(["installing", "verifying", "succeeded"]).toContain(startedBody.state);

      // 2) invalid runtime acked failed
      expect(acks[1].request_id).toBe("ri_bad_rt");
      expect(acks[1].status).toBe("failed");
      expect(acks[1].file_name).toBe("runtime-install");
      expect(String(acks[1].error)).toContain("unsupported_runtime");

      // 3) runtime_readiness_refresh acked done with readiness
      expect(acks[2].request_id).toBe("ri_refresh_1");
      expect(acks[2].status).toBe("done");
      expect(acks[2].file_name).toBe("runtime-readiness");
      expect(JSON.parse(String(acks[2].content)).runtime_readiness["codex-app-server"].state).toBe("ready");

      // Wait for async install to succeed, then read via doorbell
      await waitForJobState(() => installer.read("ri_start_1"), ["succeeded", "failed"]);
      expect(refreshCount).toBeGreaterThanOrEqual(2); // 1 from onInstallSuccess + 1 from refresh doorbell

      const readQueue: RulesFileRequest[] = [
        { request_id: "ri_read_1", op: "runtime_install_read", content: JSON.stringify({ request_id: "ri_start_1" }) },
      ];
      const readAcks: Array<Record<string, unknown>> = [];
      await processRulesFileRequests({
        runtime: "codex",
        workDir: home,
        log: () => {},
        warn: () => {},
        runtimeInstaller: installer,
        callCommHub: async (method, params) => {
          if (method === "get_rules_file_request") return { request: readQueue.shift() ?? null };
          if (method === "ack_rules_file_request") {
            readAcks.push(params);
            return { ok: true };
          }
          return { ok: true };
        },
      });
      expect(readAcks[0].status).toBe("done");
      expect(JSON.parse(String(readAcks[0].content))).toEqual({
        ok: true,
        request_id: "ri_start_1",
        runtime: "codex",
        state: "succeeded",
        stage: "done",
        version: "0.177.4",
      });

      // Non-daemon node without runtimeInstaller rejects cleanly
      const nonDaemonQueue: RulesFileRequest[] = [
        { request_id: "nd_1", op: "runtime_install_start", content: JSON.stringify({ runtime: "codex" }) },
        { request_id: "nd_2", op: "runtime_readiness_refresh", content: "{}" },
      ];
      const nonDaemonAcks: Array<Record<string, unknown>> = [];
      await processRulesFileRequests({
        runtime: "codex",
        workDir: home,
        log: () => {},
        warn: () => {},
        callCommHub: async (method, params) => {
          if (method === "get_rules_file_request") return { request: nonDaemonQueue.shift() ?? null };
          if (method === "ack_rules_file_request") {
            nonDaemonAcks.push(params);
            return { ok: true };
          }
          return { ok: true };
        },
      });
      expect(nonDaemonAcks[0].status).toBe("failed");
      expect(nonDaemonAcks[0].file_name).toBe("runtime-install");
      expect(nonDaemonAcks[1].status).toBe("failed");
      expect(nonDaemonAcks[1].file_name).toBe("runtime-readiness");

      installer.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("attachRuntimeInstallCapability only populates host_supervisor snapshots & cli.ts wires capability + shutdown cleanly", () => {
    const memberSnap = buildConfigSnapshot({ role: "member" }, false, 1);
    expect(attachRuntimeInstallCapability(memberSnap, undefined)).toBe(memberSnap);
    expect(memberSnap.daemon_capabilities).toBeUndefined();

    const daemonSnap = buildConfigSnapshot({ role: "host_supervisor", runtimes_supported: ["codex-app-server"] }, false, 1);
    const withCap = attachRuntimeInstallCapability(daemonSnap, INSTALLABLE_RUNTIMES);
    expect(withCap.daemon_capabilities?.runtime_install_capable).toBe(true);
    expect(withCap.daemon_capabilities?.installable_runtimes).toEqual(["codex"]);

    const cli = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    expect(cli).toContain("let runtimeInstaller: RuntimeInstaller | null = null;");
    expect(cli).toContain("attachRuntimeInstallCapability(");
    expect(cli).toContain('fileConfig.role === "host_supervisor" ? INSTALLABLE_RUNTIMES : undefined');
    expect(cli).toContain("onRuntimeReadinessRefresh: () => refreshRuntimeReadinessAndPush()");
    expect(cli).toContain("runtimeInstaller?.close();");
    // Ensure declaration precedes rulesFileDeps() usage (zero TDZ)
    expect(cli.indexOf("let runtimeInstaller:")).toBeLessThan(cli.indexOf("function rulesFileDeps()"));
  });
});
