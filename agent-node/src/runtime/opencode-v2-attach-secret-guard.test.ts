import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  ATTACH_CLEAN_ENV,
  ATTACH_GEN_ENV,
  attachRecordPath,
  collectConfigEnvAttachExclusions,
  countLiveLegacyAttachTuis,
  legacyAttachRecordPath,
  previousAttachRecordPath,
  readStartTicks,
  relaunchPreviousAttach,
  resetLegacyAttachStateForTest,
  stopRecordedAttach,
} from "./opencode-copresence/attach-tui";
import { buildV2AttachScriptEnv, writeAttachScript } from "./opencode-copresence/runtime";
import { OPENCODE_V1_BACKEND, OPENCODE_V2_BACKEND } from "./opencode-backend";
import {
  cleanupStaleAttachScripts,
  countLiveOrphanManagedChildren,
  MANAGED_CHILDREN_FILE,
  resetStaleAttachCleanupBlockedForTest,
} from "./managed-child-registry";
import { LAUNCH_HEALTH_FILE, readLiveProcess } from "./opencode-copresence/launcher-health";

const linuxOnly = process.platform === "linux" ? test : test.skip;

function mkDir(prefix = "v2-attach-guard-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return {
    dir,
    cleanup() {
      resetStaleAttachCleanupBlockedForTest(dir);
      resetLegacyAttachStateForTest(dir);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function spawnSleeper() {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 60));
  const startTicks = readStartTicks(child.pid!);
  if (!startTicks) throw new Error("failed to read sleeper startTicks");
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return {
    child,
    pid: child.pid!,
    startTicks,
    async killAndWait() {
      try { child.kill("SIGKILL"); } catch {}
      await exited;
    },
  };
}

describe("OpenCode V2 attach script strict whitelist & stale cleanup / legacy TUI guard", () => {
  test("buildV2AttachScriptEnv and writeAttachScript(V2) strictly whitelist env, exclude secrets/OPENCODE_CONFIG_CONTENT, preserve shared proxy filtering, and leave V1 untouched", () => {
    const t = mkDir();
    try {
      const memSecret = `mem_secret_${randomBytes(12).toString("hex")}`;
      const diskSecret = `disk_secret_${randomBytes(12).toString("hex")}`;
      const hubToken = `ntok_hub_${randomBytes(12).toString("hex")}`;
      const aliasSecret = `alias_secret_${randomBytes(12).toString("hex")}`;
      const embeddedInConfig = `cfg_embed_${randomBytes(12).toString("hex")}`;
      const serverPass = `srvpass_${randomBytes(8).toString("hex")}`;

      const richEnv: NodeJS.ProcessEnv = {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: "/custom/home/node1",
        XDG_CONFIG_HOME: "/custom/xdg/config",
        XDG_DATA_HOME: "/custom/xdg/data",
        XDG_CACHE_HOME: "/custom/xdg/cache",
        XDG_STATE_HOME: "/custom/xdg/state",
        XDG_RUNTIME_DIR: "/custom/xdg/runtime",
        TERM: "xterm-256color",
        LANG: "en_US.UTF-8",
        LC_ALL: "C.UTF-8",
        LC_CTYPE: "C.UTF-8",
        TZ: "UTC",
        TMPDIR: "/custom/tmp",
        OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_CONFIG_DIR: "/custom/opencode/cfg",
        HTTP_PROXY: "http://proxy.internal:3128",
        HTTPS_PROXY: "http://proxy.internal:3128",
        NO_PROXY: "127.0.0.1,localhost",
        // Secrets & non-whitelisted vars that MUST NEVER reach V2 opencode-attach.sh:
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "p/m", secret: embeddedInConfig }),
        OPENCODE_PERMISSION: '{"bash":"allow"}',
        ANET_OPENCODE_COMMHUB_TOKEN: hubToken,
        PROV_MEM_KEY: memSecret,
        PROV_DISK_KEY: diskSecret,
        CUSTOM_ALIAS_SECRET: aliasSecret,
        OPENAI_API_KEY: `oa_${randomBytes(8).toString("hex")}`,
        COMMHUB_AUTH_TOKEN: hubToken,
        ANET_MANAGED_NODE_ID: "node_1",
      };

      // Owned V2 serve (no passwordFile): keeps whitelisted + proxy, strips all secrets/config content
      const ownedFiltered = buildV2AttachScriptEnv(richEnv);
      expect(ownedFiltered.PATH).toBe(richEnv.PATH);
      expect(ownedFiltered.HOME).toBe(richEnv.HOME);
      expect(ownedFiltered.XDG_CONFIG_HOME).toBe(richEnv.XDG_CONFIG_HOME);
      expect(ownedFiltered.LC_ALL).toBe("C.UTF-8");
      expect(ownedFiltered.LC_CTYPE).toBe("C.UTF-8");
      expect(ownedFiltered.TMPDIR).toBe("/custom/tmp");
      expect(ownedFiltered.OPENCODE_DISABLE_AUTOUPDATE).toBe("true");
      expect(ownedFiltered.OPENCODE_CONFIG_DIR).toBe("/custom/opencode/cfg");
      expect(ownedFiltered.HTTPS_PROXY).toBe("http://proxy.internal:3128");
      for (const forbidden of [
        "OPENCODE_CONFIG_CONTENT",
        "OPENCODE_PERMISSION",
        "ANET_OPENCODE_COMMHUB_TOKEN",
        "PROV_MEM_KEY",
        "PROV_DISK_KEY",
        "CUSTOM_ALIAS_SECRET",
        "OPENAI_API_KEY",
        "COMMHUB_AUTH_TOKEN",
        "ANET_MANAGED_NODE_ID",
      ]) {
        expect(ownedFiltered[forbidden]).toBeUndefined();
      }

      // Shared V2 serve (passwordFile present): proxy vars MUST remain filtered
      const sharedFiltered = buildV2AttachScriptEnv(richEnv, { sharedPasswordFile: "/tmp/shared.pass" });
      expect(sharedFiltered.HTTP_PROXY).toBeUndefined();
      expect(sharedFiltered.HTTPS_PROXY).toBeUndefined();
      expect(sharedFiltered.NO_PROXY).toBeUndefined();
      expect(sharedFiltered.HOME).toBe(richEnv.HOME);
      expect(sharedFiltered.PROV_MEM_KEY).toBeUndefined();

      // Actual written V2 attach script (owned)
      const v2Path = join(t.dir, "opencode-attach.sh");
      writeAttachScript(
        OPENCODE_V2_BACKEND,
        v2Path,
        "/opt/opencode",
        richEnv,
        "http://127.0.0.1:41234",
        serverPass,
        "ses_v2_test",
        "/tmp/ws",
        t.dir,
      );
      const v2Text = readFileSync(v2Path, "utf8");
      expect(v2Text).toContain("export HOME='/custom/home/node1'");
      expect(v2Text).toContain("export XDG_CONFIG_HOME='/custom/xdg/config'");
      expect(v2Text).toContain("export LC_ALL='C.UTF-8'");
      expect(v2Text).toContain("export OPENCODE_SERVER_USERNAME='opencode'");
      expect(v2Text).toContain(`export OPENCODE_SERVER_PASSWORD='${serverPass}'`);
      expect(v2Text).toContain('"cleanEnv":true');
      expect(v2Text).toContain("/usr/bin/env -i");
      expect(v2Text).toContain(`export ${ATTACH_CLEAN_ENV}='1'`);
      expect(v2Text).not.toContain("export OPENCODE_CONFIG_CONTENT=");
      expect(v2Text).not.toContain("export OPENCODE_PERMISSION=");
      expect(v2Text).not.toContain("export ANET_OPENCODE_COMMHUB_TOKEN=");
      for (const needle of [memSecret, diskSecret, hubToken, aliasSecret, embeddedInConfig, "PROV_MEM_KEY", "PROV_DISK_KEY"]) {
        expect(v2Text).not.toContain(needle);
      }

      // Shared V2 attach script: reads password from passwordFile and omits proxy vars
      const v2SharedPath = join(t.dir, "opencode-attach-shared.sh");
      writeAttachScript(
        OPENCODE_V2_BACKEND,
        v2SharedPath,
        "/opt/opencode",
        richEnv,
        "http://127.0.0.1:41235",
        serverPass,
        "ses_v2_shared",
        "/tmp/ws",
        t.dir,
        "/run/shared-pw",
      );
      const v2SharedText = readFileSync(v2SharedPath, "utf8");
      expect(v2SharedText).toContain('export OPENCODE_SERVER_PASSWORD="$(<\'/run/shared-pw\')"');
      expect(v2SharedText).not.toContain("HTTPS_PROXY");
      expect(v2SharedText).not.toContain("HTTP_PROXY");
      expect(v2SharedText).not.toContain(memSecret);
      expect(v2SharedText).not.toContain(serverPass);

      // V1 attach script stays untouched (no cleanEnv marker; V1 golden contract preserved)
      const v1Path = join(t.dir, "opencode-attach-v1.sh");
      writeAttachScript(
        OPENCODE_V1_BACKEND,
        v1Path,
        "/opt/opencode-v1",
        richEnv,
        "http://127.0.0.1:41236",
        serverPass,
        "ses_v1_test",
        "/tmp/ws",
        t.dir,
      );
      const v1Text = readFileSync(v1Path, "utf8");
      expect(v1Text).not.toContain('"cleanEnv":true');
      expect(v1Text).toContain("OPENCODE_CONFIG_CONTENT=");
    } finally {
      t.cleanup();
    }
  });

  linuxOnly("live legacy attach TUI blocks revoked_cleaned across SIGKILL, new clean TUI overwrite, and failed relaunchPreviousAttach — without killing TUI — and unblocks once exited", async () => {
    const t = mkDir();
    const legacyTui = await spawnSleeper();
    const cleanTui = await spawnSleeper();
    try {
      // 1. SIGKILL scenario: opencode-attach.json holds a pre-whitelist legacy TUI (no cleanEnv)
      writeFileSync(
        attachRecordPath(t.dir),
        JSON.stringify({ pid: legacyTui.pid, startTicks: legacyTui.startTicks, pane: "%9", gen: "ses_legacy" }),
        { mode: 0o600 },
      );

      // Startup cleanup snapshots legacy TUI into opencode-attach.legacy.json WITHOUT killing it
      const res = cleanupStaleAttachScripts(t.dir);
      expect(res.liveLegacyTuis).toBe(1);
      expect(existsSync(legacyAttachRecordPath(t.dir))).toBe(true);
      expect(readStartTicks(legacyTui.pid)).toBe(legacyTui.startTicks); // NOT killed!
      expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(1);

      // Even if a new whitelisted cleanEnv:true TUI overwrites opencode-attach.json, legacy TUI STILL blocks!
      writeFileSync(
        attachRecordPath(t.dir),
        JSON.stringify({ pid: cleanTui.pid, startTicks: cleanTui.startTicks, pane: "%10", gen: "ses_new", cleanEnv: true }),
        { mode: 0o600 },
      );
      expect(countLiveLegacyAttachTuis(t.dir)).toBe(1);
      expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(1);

      // Once legacy TUI exits, cleanEnv:true TUI alone does NOT block, and legacy file is pruned
      await legacyTui.killAndWait();
      expect(countLiveLegacyAttachTuis(t.dir)).toBe(0);
      expect(countLiveOrphanManagedChildren(t.dir)).toBe(0);
      expect(existsSync(legacyAttachRecordPath(t.dir))).toBe(false);

      // 2. relaunchPreviousAttach failure scenario: live legacy TUI in .prev + respawn throws -> still blocks until exit
      const legacyTui2 = await spawnSleeper();
      try {
        writeFileSync(
          previousAttachRecordPath(t.dir),
          JSON.stringify({ pid: legacyTui2.pid, startTicks: legacyTui2.startTicks, pane: "%11", gen: "ses_prev" }),
          { mode: 0o600 },
        );
        const warns: string[] = [];
        const outcome = relaunchPreviousAttach(t.dir, join(t.dir, "opencode-attach.sh"), {
          warn: (m) => warns.push(m),
          respawn: () => { throw new Error("pane %11 no longer exists"); },
        });
        expect(outcome?.action).toBe("manual");
        expect(warns.join("\n")).toContain("pane %11 no longer exists");
        expect(readStartTicks(legacyTui2.pid)).toBe(legacyTui2.startTicks); // still alive, NOT killed!
        expect(countLiveLegacyAttachTuis(t.dir)).toBe(1);
        expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(1);

        // 3. Reused PID (mismatched startTicks) never blocks
        writeFileSync(
          attachRecordPath(t.dir),
          JSON.stringify({ pid: cleanTui.pid, startTicks: String(Number(cleanTui.startTicks) + 99), pane: "%12", gen: "ses_reused" }),
          { mode: 0o600 },
        );
        await legacyTui2.killAndWait();
        expect(countLiveLegacyAttachTuis(t.dir)).toBe(0);
        expect(countLiveOrphanManagedChildren(t.dir)).toBe(0);
      } finally {
        await legacyTui2.killAndWait();
      }
    } finally {
      await legacyTui.killAndWait();
      await cleanTui.killAndWait();
      t.cleanup();
    }
  });

  linuxOnly("stopRecordedAttach tracks a legacy TUI that survives SIGTERM until it actually exits", async () => {
    const t = mkDir();
    // Spawn a child that ignores SIGTERM
    const child = spawn("bash", ["-c", "trap '' TERM; exec sleep 60"], { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 120));
    const startTicks = readStartTicks(child.pid!);
    expect(startTicks).toBeDefined();
    try {
      writeFileSync(
        attachRecordPath(t.dir),
        JSON.stringify({ pid: child.pid, startTicks, pane: "", gen: "ses_ignore_term" }),
        { mode: 0o600 },
      );
      const out = stopRecordedAttach(t.dir, { restart: true });
      expect(out.action).toBe("signalled");
      await new Promise((r) => setTimeout(r, 80));
      // Still alive after SIGTERM -> tracked in legacy file, blocks revoked_cleaned!
      expect(countLiveLegacyAttachTuis(t.dir)).toBe(1);
      expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(1);
      const exited = new Promise<void>((r) => child.once("exit", () => r()));
      child.kill("SIGKILL");
      await exited;
      expect(countLiveLegacyAttachTuis(t.dir)).toBe(0);
      expect(countLiveOrphanManagedChildren(t.dir)).toBe(0);
    } finally {
      try { child.kill("SIGKILL"); } catch {}
      t.cleanup();
    }
  });

  linuxOnly("cleanupStaleAttachScripts honors all boundaries: live owner refused, dead owner cleans script + tmp (even after runtime switch), symlinks/unowned/borrowed V1 untouched, unlink failure blocks revoked_cleaned without throwing", async () => {
    const genScript = "#!/usr/bin/env bash\nset -eu\nexport OPENCODE_SERVER_USERNAME='opencode'\nexport PROV_SECRET='should_not_appear_in_logs'\n";

    // A. Live owner via opencode-launch-health.json -> MUST NOT delete and MUST block
    {
      const t = mkDir();
      const liveOwner = await spawnSleeper();
      try {
        const liveBridge = readLiveProcess(liveOwner.pid)!;
        writeFileSync(
          join(t.dir, LAUNCH_HEALTH_FILE),
          JSON.stringify({ version: 1, generation: "ses_live", writtenAt: Date.now(), bridge: liveBridge, serve: liveBridge }),
          { mode: 0o600 },
        );
        const scriptPath = join(t.dir, "opencode-attach.sh");
        const tmpPath = join(t.dir, "opencode-attach.sh.tmp-999999-deadbeef01234567");
        writeFileSync(scriptPath, genScript, { mode: 0o700 });
        writeFileSync(tmpPath, genScript, { mode: 0o700 });
        const warns: string[] = [];
        const res = cleanupStaleAttachScripts(t.dir, { warn: (m) => warns.push(m) });
        expect(res.skippedLiveOwner).toBe(true);
        expect(res.blocked).toBe(true);
        expect(res.removed).toEqual([]);
        expect(existsSync(scriptPath)).toBe(true);
        expect(existsSync(tmpPath)).toBe(true);
        expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(1);
        expect(warns.join("\n")).not.toContain("PROV_SECRET");
        expect(warns.join("\n")).not.toContain("should_not_appear_in_logs");
      } finally {
        await liveOwner.killAndWait();
        t.cleanup();
      }
    }

    // B. Dead owner + node switched to another runtime (e.g., codex-cli) -> cleans both script & tmp-*
    {
      const t = mkDir();
      try {
        writeFileSync(join(t.dir, "config.json"), JSON.stringify({ runtime: "codex-cli", node_id: "n_switched" }), { mode: 0o600 });
        writeFileSync(
          join(t.dir, MANAGED_CHILDREN_FILE),
          JSON.stringify({
            schema: 1,
            children: [{
              kind: "opencode-serve",
              pid: 999998,
              pgrp: 999998,
              startTicks: "1",
              detached: true,
              ownerPid: 999997,
              ownerStartTicks: "1",
              ownerBootId: "old_dead_boot",
              createdAt: new Date().toISOString(),
            }],
          }),
          { mode: 0o600 },
        );
        const scriptPath = join(t.dir, "opencode-attach.sh");
        const tmpPath = join(t.dir, "opencode-attach.sh.tmp-999997-a1b2c3d4e5f60708");
        writeFileSync(scriptPath, genScript, { mode: 0o700 });
        writeFileSync(tmpPath, genScript, { mode: 0o700 });
        const res = cleanupStaleAttachScripts(t.dir);
        expect(res.blocked).toBe(false);
        expect(res.skippedLiveOwner).toBe(false);
        expect(res.removed.sort()).toEqual(["opencode-attach.sh", "opencode-attach.sh.tmp-999997-a1b2c3d4e5f60708"]);
        expect(existsSync(scriptPath)).toBe(false);
        expect(existsSync(tmpPath)).toBe(false);
        expect(countLiveOrphanManagedChildren(t.dir)).toBe(0);
      } finally {
        t.cleanup();
      }
    }

    // C. Symlinks -> NEVER followed or unlinked; target untouched; blocks revoked_cleaned
    {
      const t = mkDir();
      const outside = mkDir("v2-symlink-target-");
      try {
        const victim = join(outside.dir, "victim.sh");
        writeFileSync(victim, genScript, { mode: 0o600 });
        symlinkSync(victim, join(t.dir, "opencode-attach.sh"));
        symlinkSync(victim, join(t.dir, "opencode-attach.sh.tmp-1234-abcdef0123456789"));
        const warns: string[] = [];
        const res = cleanupStaleAttachScripts(t.dir, { warn: (m) => warns.push(m) });
        expect(res.blocked).toBe(true);
        expect(res.removed).toEqual([]);
        expect(existsSync(victim)).toBe(true);
        expect(existsSync(join(t.dir, "opencode-attach.sh"))).toBe(true);
        expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(1);
        expect(warns.join("\n")).not.toContain("PROV_SECRET");
      } finally {
        t.cleanup();
        outside.cleanup();
      }
    }

    // D. Unowned user script (does not match generated launcher signature) -> untouched and NOT blocked
    {
      const t = mkDir();
      try {
        const scriptPath = join(t.dir, "opencode-attach.sh");
        writeFileSync(scriptPath, "#!/usr/bin/env bash\necho 'custom user script'\n", { mode: 0o700 });
        const res = cleanupStaleAttachScripts(t.dir);
        expect(res.blocked).toBe(false);
        expect(res.removed).toEqual([]);
        expect(existsSync(scriptPath)).toBe(true);
        expect(countLiveOrphanManagedChildren(t.dir)).toBe(0);
      } finally {
        t.cleanup();
      }
    }

    // E. skip: true (borrowed V1) -> untouched and NOT blocked
    {
      const t = mkDir();
      try {
        const scriptPath = join(t.dir, "opencode-attach.sh");
        writeFileSync(scriptPath, genScript, { mode: 0o700 });
        const res = cleanupStaleAttachScripts(t.dir, { skip: true });
        expect(res.blocked).toBe(false);
        expect(res.removed).toEqual([]);
        expect(existsSync(scriptPath)).toBe(true);
      } finally {
        t.cleanup();
      }
    }

    // F. Unlink failure (EACCES) -> does NOT throw (node still boots!), logs no secret name/value, blocks revoked_cleaned
    {
      const t = mkDir();
      try {
        const scriptPath = join(t.dir, "opencode-attach.sh");
        writeFileSync(scriptPath, genScript, { mode: 0o700 });
        const warns: string[] = [];
        const res = cleanupStaleAttachScripts(t.dir, {
          warn: (m) => warns.push(m),
          unlinkFile: () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); },
        });
        expect(res.blocked).toBe(true);
        expect(res.removed).toEqual([]);
        expect(existsSync(scriptPath)).toBe(true);
        expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(1);
        expect(warns.join("\n")).toContain("EACCES");
        expect(warns.join("\n")).not.toContain("PROV_SECRET");
        expect(warns.join("\n")).not.toContain("should_not_appear_in_logs");
      } finally {
        t.cleanup();
      }
    }
  });

  linuxOnly("Items 6-8: dynamic stale-attach re-check, .pid ancestor wrapper exemption, 1-min stale tmp PID reuse, and strict tmp-<pid>-<16hex> filename matching", async () => {
    const legacyGenScript = "#!/usr/bin/env bash\nset -eu\nexport OPENCODE_SERVER_USERNAME='opencode'\nexport PROV_SECRET='legacy_val'\n";

    // 6a: Old owner alive at startup -> blocked; once old owner dies -> countLiveOrphanManagedChildren re-checks & clears!
    {
      const t = mkDir();
      const oldOwner = await spawnSleeper();
      try {
        const oldBridge = readLiveProcess(oldOwner.pid)!;
        writeFileSync(
          join(t.dir, LAUNCH_HEALTH_FILE),
          JSON.stringify({ version: 1, generation: "ses_old", writtenAt: Date.now(), bridge: oldBridge, serve: oldBridge }),
          { mode: 0o600 },
        );
        const scriptPath = join(t.dir, "opencode-attach.sh");
        writeFileSync(scriptPath, legacyGenScript, { mode: 0o700 });
        const initRes = cleanupStaleAttachScripts(t.dir);
        expect(initRes.blocked).toBe(true);
        expect(countLiveOrphanManagedChildren(t.dir, undefined, undefined, undefined, { staleAttachRecheckIntervalMs: 0 })).toBeGreaterThanOrEqual(1);

        // Old owner dies -> dynamic re-check removes stale script and clears block!
        await oldOwner.killAndWait();
        expect(countLiveOrphanManagedChildren(t.dir, undefined, undefined, undefined, { staleAttachRecheckIntervalMs: 0 })).toBe(0);
        expect(existsSync(scriptPath)).toBe(false);
      } finally {
        await oldOwner.killAndWait();
        t.cleanup();
      }
    }

    // 6b: Blocked at startup -> new clean V2 session overwrites opencode-attach.sh -> dynamic re-check clears block without deleting active clean script!
    {
      const t = mkDir();
      const oldOwner = await spawnSleeper();
      try {
        const oldBridge = readLiveProcess(oldOwner.pid)!;
        writeFileSync(
          join(t.dir, LAUNCH_HEALTH_FILE),
          JSON.stringify({ version: 1, generation: "ses_old2", writtenAt: Date.now(), bridge: oldBridge, serve: oldBridge }),
          { mode: 0o600 },
        );
        const scriptPath = join(t.dir, "opencode-attach.sh");
        writeFileSync(scriptPath, legacyGenScript, { mode: 0o700 });
        expect(cleanupStaleAttachScripts(t.dir).blocked).toBe(true);
        expect(countLiveOrphanManagedChildren(t.dir, undefined, undefined, undefined, { staleAttachRecheckIntervalMs: 0 })).toBeGreaterThanOrEqual(1);

        // New clean V2 session writes clean opencode-attach.sh
        writeAttachScript(
          OPENCODE_V2_BACKEND,
          scriptPath,
          "/opt/opencode",
          { PATH: "/usr/bin:/bin", HOME: t.dir },
          "http://127.0.0.1:41993",
          "srv_clean_pw",
          "ses_new_clean",
          t.dir,
          t.dir,
        );
        expect(countLiveOrphanManagedChildren(t.dir, undefined, undefined, undefined, { staleAttachRecheckIntervalMs: 0 })).toBe(0);
        expect(existsSync(scriptPath)).toBe(true); // active clean script preserved!
      } finally {
        await oldOwner.killAndWait();
        t.cleanup();
      }
    }

    // 6c: .pid holding an intermediate ancestor wrapper PID is exempted, while sibling live agent-node PID is NOT exempted
    {
      const t = mkDir();
      const wrapperOrSibling = await spawnSleeper();
      try {
        writeFileSync(join(t.dir, ".pid"), `${wrapperOrSibling.pid}\n`, { mode: 0o600 });
        const scriptPath = join(t.dir, "opencode-attach.sh");
        writeFileSync(scriptPath, legacyGenScript, { mode: 0o700 });

        // Not in ancestorPids (sibling) -> refuses to delete & blocks
        const siblingRes = cleanupStaleAttachScripts(t.dir, {
          ancestorPids: new Set([process.pid]),
          readCmdline: () => "node agent-node/dist/cli.js --config x",
        });
        expect(siblingRes.skippedLiveOwner).toBe(true);
        expect(siblingRes.blocked).toBe(true);
        expect(existsSync(scriptPath)).toBe(true);

        // In ancestorPids (e.g., anet node start -> shell -> agent-node) -> exempted & cleans!
        const ancestorRes = cleanupStaleAttachScripts(t.dir, {
          ancestorPids: new Set([process.pid, wrapperOrSibling.pid]),
          readCmdline: () => "node anet node start foo",
        });
        expect(ancestorRes.skippedLiveOwner).toBe(false);
        expect(ancestorRes.blocked).toBe(false);
        expect(ancestorRes.removed).toEqual(["opencode-attach.sh"]);
        expect(existsSync(scriptPath)).toBe(false);
      } finally {
        await wrapperOrSibling.killAndWait();
        t.cleanup();
      }
    }

    // 6d: REAL 2-hop grandparent wrapper process (`bash` writing $$ to `.pid` -> `sh -c` -> `bun`)
    {
      const t = mkDir();
      try {
        const scriptPath = join(t.dir, "opencode-attach.sh");
        writeFileSync(scriptPath, legacyGenScript, { mode: 0o700 });
        const registryPath = join(import.meta.dir, "managed-child-registry.ts");
        const { spawnSync } = await import("node:child_process");
        const out = spawnSync(
          "bash",
          [
            "-c",
            `export TEST_GP_PID="$$"; echo "$$" > ${JSON.stringify(join(t.dir, ".pid"))}; sh -c '${process.execPath} -e "import { cleanupStaleAttachScripts, collectProcessAncestorPids } from \\"${registryPath}\\"; const a = collectProcessAncestorPids(); const r = cleanupStaleAttachScripts(\\"${t.dir}\\"); console.log(JSON.stringify({ gpIn: a.has(Number(process.env.TEST_GP_PID)), r }));"; true'; true`,
          ],
          { encoding: "utf8" },
        );
        expect(out.status).toBe(0);
        const parsed = JSON.parse(out.stdout.trim());
        expect(parsed.gpIn).toBe(true);
        expect(parsed.r.blocked).toBe(false);
        expect(parsed.r.skippedLiveOwner).toBe(false);
        expect(parsed.r.removed).toEqual(["opencode-attach.sh"]);
        expect(existsSync(scriptPath)).toBe(false);
      } finally {
        t.cleanup();
      }
    }

    // 7 & 8: PID reused by unrelated `node` process -> fresh (<1m) waits, stale (>1m) cleans;
    // verified `agent-node` writer >1m stays blocked; misspelled `.tmp-*` files untouched!
    {
      const t = mkDir();
      const unrelatedProc = await spawnSleeper();
      try {
        const validTmp = `opencode-attach.sh.tmp-${unrelatedProc.pid}-0123456789abcdef`;
        const unrelatedContentTmp = `opencode-attach.sh.tmp-999998-abcdef0123456789`;
        const misspelled1 = "opencode-attach.sh.tmp-backup";
        const misspelled2 = `opencode-attach.sh.tmp-${unrelatedProc.pid}-short`;
        const misspelled3 = "opencode-attach.sh.tmp-0-0123456789abcdef";
        writeFileSync(join(t.dir, validTmp), legacyGenScript, { mode: 0o700 });
        writeFileSync(join(t.dir, unrelatedContentTmp), "custom user notes not a launcher\n", { mode: 0o600 });
        writeFileSync(join(t.dir, misspelled1), "user backup\n", { mode: 0o600 });
        writeFileSync(join(t.dir, misspelled2), "user short\n", { mode: 0o600 });
        writeFileSync(join(t.dir, misspelled3), "zero pid\n", { mode: 0o600 });

        const baseNow = Date.now();
        // Fresh (< 1 min) with unrelated `node app.js` cmdline -> defers & blocks
        const freshRes = cleanupStaleAttachScripts(t.dir, {
          now: () => baseNow + 10_000,
          readCmdline: () => "node /srv/unrelated-web-app.js",
        });
        expect(freshRes.blocked).toBe(true);
        expect(freshRes.removed).toEqual([]);
        expect(existsSync(join(t.dir, validTmp))).toBe(true);

        // > 1 min with verified `agent-node` cmdline -> STILL blocks!
        const verifiedRes = cleanupStaleAttachScripts(t.dir, {
          now: () => baseNow + 90_000,
          readCmdline: () => "bun /app/agent-node/src/cli.ts --config x",
        });
        expect(verifiedRes.blocked).toBe(true);
        expect(verifiedRes.removed).toEqual([]);

        // > 1 min with unrelated `node` cmdline -> cleaned! Misspelled & unrelated-content tmp files NEVER touched!
        const staleRes = cleanupStaleAttachScripts(t.dir, {
          now: () => baseNow + 90_000,
          readCmdline: () => "node /srv/unrelated-web-app.js",
        });
        expect(staleRes.blocked).toBe(false);
        expect(staleRes.removed).toEqual([validTmp]);
        expect(existsSync(join(t.dir, validTmp))).toBe(false);
        expect(existsSync(join(t.dir, unrelatedContentTmp))).toBe(true);
        expect(existsSync(join(t.dir, misspelled1))).toBe(true);
        expect(existsSync(join(t.dir, misspelled2))).toBe(true);
        expect(existsSync(join(t.dir, misspelled3))).toBe(true);
      } finally {
        await unrelatedProc.killAndWait();
        t.cleanup();
      }
    }
  });

  linuxOnly("Items 3-4 edge cases: /proc scan cmdline fallback on EACCES, fail-closed on attach/empty/unreadable cmdline, macOS startTicks=null fail-closed on same pane, and config.env plain path handling", async () => {
    // /proc scan fail-closed when procRoot unreadable
    {
      const t = mkDir();
      try {
        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: join(t.dir, "nonexistent-proc") })).toBeGreaterThanOrEqual(1);
      } finally {
        t.cleanup();
      }
    }

    // /proc scan: EACCES/EPERM on environ inspects /proc/<pid>/cmdline (no comm allowlist):
    //   - readable, non-empty, unrelated argv (systemd --user, (sd-pam), chrome-sandbox) -> skip (0)
    //   - attach-like argv (V2 --server+--session, V1 attach, opencode binary/script) -> fail-closed (>= 1)
    //   - empty cmdline or unreadable cmdline -> fail-closed (>= 1)
    if (process.getuid?.() !== 0) {
      const t = mkDir();
      const fakeProc = mkDir("v2-fake-proc-");
      const lockedFiles: string[] = [];
      const addFakeProc = (
        pid: string,
        comm: string,
        ticks: string,
        opts: { envText: string; envMode?: number; cmdline?: string; cmdMode?: number },
      ) => {
        const pidDir = join(fakeProc.dir, pid);
        mkdirSync(pidDir, { mode: 0o700 });
        writeFileSync(join(pidDir, "stat"), `${pid} (${comm}) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 0 0\n`);
        writeFileSync(join(pidDir, "comm"), `${comm}\n`);
        const envPath = join(pidDir, "environ");
        writeFileSync(envPath, opts.envText, { mode: opts.envMode ?? 0o600 });
        if (opts.envMode === 0o000) lockedFiles.push(envPath);
        if (opts.cmdline !== undefined) {
          const cmdPath = join(pidDir, "cmdline");
          writeFileSync(cmdPath, opts.cmdline, { mode: opts.cmdMode ?? 0o600 });
          if (opts.cmdMode === 0o000) lockedFiles.push(cmdPath);
        }
        return pidDir;
      };
      try {
        const cfgDir = join(t.dir, ".config", "opencode");
        // Clean V2 TUI in fake /proc -> ignored
        addFakeProc("55501", "opencode", "12345", {
          envText: `${ATTACH_GEN_ENV}=ses_clean\0${ATTACH_CLEAN_ENV}=1\0OPENCODE_CONFIG_DIR=${cfgDir}\0`,
          cmdline: "/opt/opencode\0--server\0http://127.0.0.1:4096\0--session\0ses_clean\0",
        });
        // EACCES environ + unrelated non-empty cmdline (systemd --user, (sd-pam), chrome-sandbox) -> MUST NOT block
        addFakeProc("55502", "systemd", "12346", {
          envText: "SECRET=x\0",
          envMode: 0o000,
          cmdline: "/usr/lib/systemd/systemd\0--user\0--deserialize=24\0",
        });
        addFakeProc("55503", "(sd-pam)", "12347", {
          envText: "SECRET=x\0",
          envMode: 0o000,
          cmdline: "(sd-pam)\0",
        });
        addFakeProc("55504", "chrome-sandbox", "12348", {
          envText: "SECRET=x\0",
          envMode: 0o000,
          cmdline: "/opt/google/chrome/chrome-sandbox\0--type=zygote\0",
        });
        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBe(0);

        // EACCES environ + V2 attach-like cmdline (even with spoofed comm=(sd-pam)) -> MUST fail-closed (>= 1)
        const v2AttachDir = addFakeProc("55505", "(sd-pam)", "12349", {
          envText: "SECRET=y\0",
          envMode: 0o000,
          cmdline: "/usr/local/bin/custom-tui\0--server\0http://127.0.0.1:4096\0--session\0ses_1\0",
        });
        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBeGreaterThanOrEqual(1);
        chmodSync(join(v2AttachDir, "environ"), 0o600);
        rmSync(v2AttachDir, { recursive: true, force: true });

        // EACCES environ + V1 attach subcommand cmdline -> MUST fail-closed (>= 1)
        const v1AttachDir = addFakeProc("55506", "node", "12350", {
          envText: "SECRET=y\0",
          envMode: 0o000,
          cmdline: "/usr/local/bin/custom-tui\0attach\0http://127.0.0.1:4096\0",
        });
        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBeGreaterThanOrEqual(1);
        chmodSync(join(v1AttachDir, "environ"), 0o600);
        rmSync(v1AttachDir, { recursive: true, force: true });

        // EACCES environ + opencode binary/script name -> MUST fail-closed (>= 1)
        const opencodeDir = addFakeProc("55507", "bash", "12351", {
          envText: "SECRET=y\0",
          envMode: 0o000,
          cmdline: "/bin/bash\0/tmp/node/opencode-attach.sh\0",
        });
        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBeGreaterThanOrEqual(1);
        chmodSync(join(opencodeDir, "environ"), 0o600);
        rmSync(opencodeDir, { recursive: true, force: true });

        // EACCES environ + empty cmdline -> MUST fail-closed (>= 1)
        const emptyCmdDir = addFakeProc("55508", "(sd-pam)", "12352", {
          envText: "SECRET=y\0",
          envMode: 0o000,
          cmdline: "",
        });
        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBeGreaterThanOrEqual(1);
        chmodSync(join(emptyCmdDir, "environ"), 0o600);
        rmSync(emptyCmdDir, { recursive: true, force: true });

        // EACCES environ + unreadable (EACCES) cmdline -> MUST fail-closed (>= 1)
        const unreadableCmdDir = addFakeProc("55509", "systemd", "12353", {
          envText: "SECRET=y\0",
          envMode: 0o000,
          cmdline: "/usr/lib/systemd/systemd\0--user\0",
          cmdMode: 0o000,
        });
        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBeGreaterThanOrEqual(1);
        chmodSync(join(unreadableCmdDir, "cmdline"), 0o600);
        chmodSync(join(unreadableCmdDir, "environ"), 0o600);
        rmSync(unreadableCmdDir, { recursive: true, force: true });

        // Process in Linux do_exit() (PF_EXITING=0x4, state=R before EXIT_ZOMBIE) with EACCES environ
        // and empty cmdline (exit_mm() already cleared task->mm) -> MUST NOT false-positive (0)
        const exitingDir = join(fakeProc.dir, "55510");
        mkdirSync(exitingDir, { mode: 0o700 });
        writeFileSync(join(exitingDir, "stat"), "55510 (opencode) R 1 55510 55510 0 -1 4194308 0 0 0 0 0 0 0 0 20 0 1 0 12354 0 0\n");
        writeFileSync(join(exitingDir, "comm"), "opencode\n");
        writeFileSync(join(exitingDir, "environ"), "", { mode: 0o000 });
        lockedFiles.push(join(exitingDir, "environ"));
        writeFileSync(join(exitingDir, "cmdline"), "");
        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBe(0);
        chmodSync(join(exitingDir, "environ"), 0o600);
        rmSync(exitingDir, { recursive: true, force: true });

        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBe(0);
      } finally {
        for (const f of lockedFiles) {
          try { chmodSync(f, 0o600); } catch {}
        }
        t.cleanup();
        fakeProc.cleanup();
      }
    }

    // macOS startTicks=null: stopRecordedAttach preserves into legacy.json without signalling;
    // reopening a clean V2 attach in the same tmux pane MUST NOT supersede a live startTicks-less
    // record (fail-closed until ESRCH / lstart change / hostBootId reboot).
    {
      const t = mkDir();
      const sOld = await spawnSleeper();
      const sNew = await spawnSleeper();
      try {
        writeFileSync(
          attachRecordPath(t.dir),
          JSON.stringify({ pid: sOld.pid, startTicks: null, pane: "%55", gen: "ses_mac_old" }),
          { mode: 0o600 },
        );
        const stopOut = stopRecordedAttach(t.dir, { restart: false });
        expect(stopOut.action).toBe("skipped");
        expect(readStartTicks(sOld.pid)).toBe(sOld.startTicks); // NOT signalled!
        expect(existsSync(legacyAttachRecordPath(t.dir))).toBe(true);
        expect(countLiveLegacyAttachTuis(t.dir, { scanProc: false })).toBe(1);

        // Clean V2 attach in the exact same pane %55 MUST NOT drop the still-alive legacy record
        writeFileSync(
          attachRecordPath(t.dir),
          JSON.stringify({ pid: sNew.pid, startTicks: sNew.startTicks, pane: "%55", gen: "ses_mac_new", cleanEnv: true }),
          { mode: 0o600 },
        );
        expect(countLiveLegacyAttachTuis(t.dir, { scanProc: false })).toBe(1);
        expect(existsSync(legacyAttachRecordPath(t.dir))).toBe(true);

        // Only actual exit (ESRCH) or host reboot (different hostBootId) clears it
        await sOld.killAndWait();
        expect(countLiveLegacyAttachTuis(t.dir, { scanProc: false })).toBe(0);

        // Host reboot (different hostBootId on startTicks-less record) -> unblocks even if PID exists
        writeFileSync(
          legacyAttachRecordPath(t.dir),
          JSON.stringify({ records: [{ pid: sNew.pid, hostBootId: "old-boot-before-reboot", pane: "", gen: "ses_reboot" }] }),
          { mode: 0o600 },
        );
        expect(countLiveLegacyAttachTuis(t.dir, { scanProc: false })).toBe(0);
      } finally {
        await sOld.killAndWait();
        await sNew.killAndWait();
        t.cleanup();
      }
    }

    // collectConfigEnvAttachExclusions: plain PATH/HOME/XDG_* are NOT excluded by config.env alone,
    // while _envRef, secret-shaped strings, empty objects, and non-path keys (COLORTERM/HTTP_PROXY/LC_*) ARE excluded.
    {
      const ex = collectConfigEnvAttachExclusions({
        PATH: "/opt/custom/bin:/usr/bin:/bin",
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.config",
        XDG_DATA_HOME: "/home/user/.local/share",
        XDG_CACHE_HOME: "/home/user/.cache",
        XDG_STATE_HOME: "/home/user/.local/state",
        XDG_RUNTIME_DIR: "/run/user/1000",
        COLORTERM: "truecolor",
        HTTP_PROXY: "http://user:pass@proxy.local:8080",
        LC_SECRET: "plain_non_path",
        API_KEY: {},
      });
      expect(ex.has("PATH")).toBe(false);
      expect(ex.has("HOME")).toBe(false);
      expect(ex.has("XDG_CONFIG_HOME")).toBe(false);
      expect(ex.has("XDG_DATA_HOME")).toBe(false);
      expect(ex.has("XDG_CACHE_HOME")).toBe(false);
      expect(ex.has("XDG_STATE_HOME")).toBe(false);
      expect(ex.has("XDG_RUNTIME_DIR")).toBe(false);
      expect(ex.has("COLORTERM")).toBe(true);
      expect(ex.has("HTTP_PROXY")).toBe(true);
      expect(ex.has("LC_SECRET")).toBe(true);
      expect(ex.has("API_KEY")).toBe(true);

      const exRefs = collectConfigEnvAttachExclusions({
        PATH: { _envRef: "SECRET_PATH_REF" },
        HOME: "sk-live-secret-home",
        XDG_CONFIG_HOME: {},
      });
      expect(exRefs.has("PATH")).toBe(true);
      expect(exRefs.has("SECRET_PATH_REF")).toBe(true);
      expect(exRefs.has("HOME")).toBe(true);
      expect(exRefs.has("XDG_CONFIG_HOME")).toBe(true);
    }

    // Safe-mode launch-root owner marker corrupt -> /proc scan fails closed (>= 1)
    {
      const t = mkDir();
      const fakeProc = mkDir("v2-fake-proc-marker-");
      const launchBase = mkDir("v2-launch-marker-");
      try {
        const launchRoot = join(launchBase.dir, ".anet-opencode-launch-corrupt");
        mkdirSync(join(launchRoot, "data"), { recursive: true, mode: 0o700 });
        writeFileSync(join(launchRoot, ".anet-opencode-launch-owner.json"), "{corrupt", { mode: 0o600 });
        const pidDir = join(fakeProc.dir, "55601");
        mkdirSync(pidDir, { mode: 0o700 });
        writeFileSync(join(pidDir, "stat"), "55601 (opencode) S 1 55601 55601 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12349 0 0\n");
        writeFileSync(join(pidDir, "comm"), "opencode\n");
        writeFileSync(join(pidDir, "environ"), `${ATTACH_GEN_ENV}=ses_safe\0XDG_DATA_HOME=${join(launchRoot, "data")}\0`);
        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBeGreaterThanOrEqual(1);
      } finally {
        t.cleanup();
        fakeProc.cleanup();
        launchBase.cleanup();
      }
    }
  });
});
