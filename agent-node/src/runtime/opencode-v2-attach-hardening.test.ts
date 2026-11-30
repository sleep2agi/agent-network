import { spawn, spawnSync } from "node:child_process";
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
import { createServer, type AddressInfo } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  ATTACH_GEN_ENV,
  attachRecordPath,
  countLiveLegacyAttachTuis,
  isAttachRecordAlive,
  legacyAttachRecordPath,
  previousAttachRecordPath,
  readAttachRecord,
  readStartTicks,
  recordLiveLegacyAttach,
  relaunchPreviousAttach,
  stopRecordedAttach,
} from "./opencode-copresence/attach-tui";
import { buildV2AttachScriptEnv, writeAttachScript } from "./opencode-copresence/runtime";
import { OPENCODE_V2_BACKEND } from "./opencode-backend";
import {
  countLiveOrphanManagedChildren,
  resetStaleAttachCleanupBlockedForTest,
} from "./managed-child-registry";

const linuxOnly = process.platform === "linux" ? test : test.skip;
const posixNonRoot = process.platform !== "win32" && process.getuid?.() !== 0 ? test : test.skip;

function mkDir(prefix = "v2-attach-harden-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return {
    dir,
    cleanup() {
      try { chmodSync(dir, 0o700); } catch {}
      resetStaleAttachCleanupBlockedForTest(dir);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function spawnSleeper(extraEnv?: Record<string, string>) {
  const child = spawn("sleep", ["60"], {
    stdio: "ignore",
    env: extraEnv ? { PATH: process.env.PATH ?? "/usr/bin:/bin", ...extraEnv } : process.env,
  });
  await new Promise((r) => setTimeout(r, 80));
  const startTicks = readStartTicks(child.pid!);
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return {
    child,
    pid: child.pid!,
    startTicks,
    async killAndWait() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill("SIGKILL"); } catch {}
      await exited;
    },
  };
}

describe("OpenCode V2 attach hardening regressions (Items 1-5: RED on 66fbbd9ee, GREEN after fix)", () => {
  test("Item 1: authorized/provider/config env names colliding with allowlist (COLORTERM, LC_SECRET, HTTP_PROXY) never leak secret values into V2 attach script", () => {
    const t = mkDir();
    try {
      const colorSecret = `sk_colorterm_${randomBytes(10).toString("hex")}`;
      const lcSecret = `sk_lc_secret_${randomBytes(10).toString("hex")}`;
      const proxySecret = `http://user:${randomBytes(10).toString("hex")}@secret-proxy.local:8080`;
      const serverPass = `srv_${randomBytes(8).toString("hex")}`;

      const runtimeEnv: NodeJS.ProcessEnv = {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: t.dir,
        TERM: "xterm-256color",
        LANG: "en_US.UTF-8",
        LC_ALL: "C.UTF-8",
        COLORTERM: colorSecret,
        LC_SECRET: lcSecret,
        HTTP_PROXY: proxySecret,
        http_proxy: proxySecret,
      };
      const outerEnv: NodeJS.ProcessEnv = {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: t.dir,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      };

      const filtered = (buildV2AttachScriptEnv as any)(runtimeEnv, {
        excludedEnvNames: ["COLORTERM", "LC_SECRET", "HTTP_PROXY"],
        outerEnv,
      }) as NodeJS.ProcessEnv;

      expect(filtered.COLORTERM).toBe("truecolor");
      expect(filtered.COLORTERM).not.toBe(colorSecret);
      expect(filtered.LC_SECRET).toBeUndefined();
      expect(filtered.HTTP_PROXY).toBeUndefined();
      expect(filtered.http_proxy).toBeUndefined();
      expect(filtered.LC_ALL).toBe("C.UTF-8");

      const scriptPath = join(t.dir, "opencode-attach.sh");
      (writeAttachScript as any)(
        OPENCODE_V2_BACKEND,
        scriptPath,
        "/opt/opencode",
        runtimeEnv,
        "http://127.0.0.1:41991",
        serverPass,
        "ses_item1",
        t.dir,
        t.dir,
        undefined,
        { excludedEnvNames: ["COLORTERM", "LC_SECRET", "HTTP_PROXY"], outerEnv },
      );
      const text = readFileSync(scriptPath, "utf8");
      expect(text).not.toContain(colorSecret);
      expect(text).not.toContain(lcSecret);
      expect(text).not.toContain(proxySecret);
      expect(text).toContain("COLORTERM");
      expect(text).toContain("truecolor");
    } finally {
      t.cleanup();
    }
  });

  linuxOnly("Item 2: V2 opencode-attach.sh guarantees cleanEnv by construction (scrubs dirty outer shell PRIMARY_KEY, keeps PID, keeps password out of cmdline)", async () => {
    const t = mkDir();
    try {
      const primaryKey = `sk_primary_outer_${randomBytes(10).toString("hex")}`;
      const dirtyColor = `sk_dirty_color_${randomBytes(10).toString("hex")}`;
      const serverPass = `srv_pw_${randomBytes(10).toString("hex")}`;
      const fakeBin = join(t.dir, "fake-opencode");
      const readyFile = join(t.dir, "ready.txt");
      writeFileSync(
        fakeBin,
        `#!/usr/bin/env bash\necho "$$" > ${JSON.stringify(readyFile)}\nexec sleep 60\n`,
        { mode: 0o700 },
      );

      const scriptPath = join(t.dir, "opencode-attach.sh");
      (writeAttachScript as any)(
        OPENCODE_V2_BACKEND,
        scriptPath,
        fakeBin,
        {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: t.dir,
          XDG_CONFIG_HOME: join(t.dir, ".config"),
          OPENCODE_CONFIG_DIR: join(t.dir, ".config", "opencode"),
          TERM: "xterm-256color",
          LANG: "C.UTF-8",
          COLORTERM: dirtyColor,
        },
        "http://127.0.0.1:41992",
        serverPass,
        "ses_item2",
        t.dir,
        t.dir,
        undefined,
        { excludedEnvNames: ["PRIMARY_KEY", "COLORTERM"], outerEnv: { TERM: "xterm-256color" } },
      );

      // Run new script from a DIRTY outer shell holding PRIMARY_KEY and colliding COLORTERM
      const child = spawn("bash", [scriptPath], {
        stdio: "ignore",
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          TERM: "tmux-256color",
          TMUX: "/tmp/tmux-1000/default,123,0",
          TMUX_PANE: "%88",
          PRIMARY_KEY: primaryKey,
          COLORTERM: dirtyColor,
          ARBITRARY_SECRET: "leaked_arbitrary_secret_val",
        },
      });
      try {
        const deadline = Date.now() + 5_000;
        while ((!existsSync(readyFile) || !existsSync(attachRecordPath(t.dir))) && Date.now() < deadline) {
          Bun.sleepSync(25);
        }
        expect(existsSync(readyFile)).toBe(true);
        const rec = readAttachRecord(attachRecordPath(t.dir));
        expect(rec).toBeDefined();
        expect(rec!.cleanEnv).toBe(true);
        // PID must remain identical across exec env -i -> bash -> fake-opencode
        expect(rec!.pid).toBe(child.pid!);
        expect(Number(readFileSync(readyFile, "utf8").trim())).toBe(child.pid!);
        expect(rec!.pane).toBe("%88");

        const procEnviron = readFileSync(`/proc/${child.pid!}/environ`, "utf8");
        expect(procEnviron).not.toContain(primaryKey);
        expect(procEnviron).not.toContain("PRIMARY_KEY=");
        expect(procEnviron).not.toContain("ARBITRARY_SECRET=");
        expect(procEnviron).not.toContain(dirtyColor);
        expect(procEnviron).toContain("TERM=tmux-256color");
        expect(procEnviron).toContain("TMUX_PANE=%88");
        expect(procEnviron).toContain("ANET_OPENCODE_ATTACH_CLEAN=1");
        expect(procEnviron).toContain(`OPENCODE_SERVER_PASSWORD=${serverPass}`);

        const procCmdline = readFileSync(`/proc/${child.pid!}/cmdline`, "utf8");
        expect(procCmdline).not.toContain(serverPass);
      } finally {
        try { child.kill("SIGKILL"); } catch {}
        await new Promise((r) => child.once("exit", () => r(undefined)));
      }
    } finally {
      t.cleanup();
    }
  });

  linuxOnly("Item 3: two concurrent legacy attach TUIs both count (unsafe & safe launch-root modes); closing the 2nd (latest in opencode-attach.json) keeps count=1 until the 1st also exits", async () => {
    const t = mkDir();
    const cfgDir = join(t.dir, ".config", "opencode");
    const safeLaunchBase = mkDir("v2-safe-launch-base-");
    const safeLaunchRoot = join(safeLaunchBase.dir, ".anet-opencode-launch-item3");
    const safeDataDir = join(safeLaunchRoot, "data");
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    mkdirSync(safeDataDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(safeLaunchRoot, ".anet-opencode-launch-owner.json"),
      JSON.stringify({ format: "anet-opencode-launch-v1", workDir: t.dir }) + "\n",
      { mode: 0o600 },
    );
    // legacy1 simulates a safe-mode legacy attach TUI (HOME/XDG_* point into launchRoot, linked via owner marker)
    const legacy1 = await spawnSleeper({
      [ATTACH_GEN_ENV]: "ses_legacy_1",
      HOME: join(safeLaunchRoot, "home"),
      XDG_CONFIG_HOME: join(safeLaunchRoot, "config"),
      XDG_DATA_HOME: safeDataDir,
    });
    // legacy2 simulates an unsafe-mode legacy attach TUI (OPENCODE_CONFIG_DIR under nodeDir)
    const legacy2 = await spawnSleeper({
      [ATTACH_GEN_ENV]: "ses_legacy_2",
      OPENCODE_CONFIG_DIR: cfgDir,
      XDG_CONFIG_HOME: join(t.dir, ".config"),
    });
    try {
      // Simulate single-slot opencode-attach.json overwritten by the 2nd attach window
      writeFileSync(
        attachRecordPath(t.dir),
        JSON.stringify({ pid: legacy1.pid, startTicks: legacy1.startTicks, pane: "%1", gen: "ses_legacy_1" }),
        { mode: 0o600 },
      );
      writeFileSync(
        attachRecordPath(t.dir),
        JSON.stringify({ pid: legacy2.pid, startTicks: legacy2.startTicks, pane: "%2", gen: "ses_legacy_2" }),
        { mode: 0o600 },
      );

      // Both live -> must count 2 (not 1!)
      expect(countLiveLegacyAttachTuis(t.dir)).toBe(2);
      expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(2);

      // Close the 2nd (the one recorded in opencode-attach.json) -> 1st is STILL ALIVE -> must count 1 (NOT 0!)
      await legacy2.killAndWait();
      expect(countLiveLegacyAttachTuis(t.dir)).toBe(1);
      expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(1);

      // Close the 1st -> now 0
      await legacy1.killAndWait();
      expect(countLiveLegacyAttachTuis(t.dir)).toBe(0);
      expect(countLiveOrphanManagedChildren(t.dir)).toBe(0);
    } finally {
      await legacy1.killAndWait();
      await legacy2.killAndWait();
      t.cleanup();
      safeLaunchBase.cleanup();
    }
  });

  test("Item 4: missing startTicks (macOS / non-Linux legacy record) blocks while PID is alive (including EPERM), emits readable hint, and unblocks when PID exits", async () => {
    const t = mkDir();
    const s = await spawnSleeper();
    try {
      writeFileSync(
        attachRecordPath(t.dir),
        JSON.stringify({ pid: s.pid, startTicks: null, pane: "%5", gen: "ses_macos_legacy" }),
        { mode: 0o600 },
      );

      expect(isAttachRecordAlive(s.pid, undefined)).toBe(true);
      const warns: string[] = [];
      expect((countLiveLegacyAttachTuis as any)(t.dir, { warn: (m: string) => warns.push(m) })).toBeGreaterThanOrEqual(1);
      expect(warns.join("\n")).toContain("startTicks");
      expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(1);

      // Simulate macOS (no /proc) with kill(pid, 0) throwing EPERM vs ESRCH
      const origPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
      const origKill = process.kill;
      try {
        Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
        (process as any).kill = () => {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        };
        expect(isAttachRecordAlive(54321, undefined)).toBe(true);
        (process as any).kill = () => {
          throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        };
        expect(isAttachRecordAlive(54321, undefined)).toBe(false);
      } finally {
        process.kill = origKill;
        Object.defineProperty(process, "platform", origPlatform);
      }

      await s.killAndWait();
      expect(isAttachRecordAlive(s.pid, undefined)).toBe(false);
      expect(countLiveLegacyAttachTuis(t.dir)).toBe(0);
      expect(countLiveOrphanManagedChildren(t.dir)).toBe(0);
    } finally {
      await s.killAndWait();
      t.cleanup();
    }
  });

  posixNonRoot("Item 5: symlinked/corrupt/unreadable attach records and failed legacy persistence all fail-closed (>= 1) and preserve .prev.json / opencode-attach.json", async () => {
    // 5a: symlink opencode-attach.json -> fail-closed (>= 1)
    {
      const t = mkDir();
      const outside = mkDir("v2-sym-out-");
      try {
        const target = join(outside.dir, "real.json");
        writeFileSync(target, JSON.stringify({ pid: 999999, startTicks: "1", pane: "", gen: "x", cleanEnv: true }), { mode: 0o600 });
        symlinkSync(target, attachRecordPath(t.dir));
        expect(countLiveLegacyAttachTuis(t.dir)).toBeGreaterThanOrEqual(1);
        expect(countLiveOrphanManagedChildren(t.dir)).toBeGreaterThanOrEqual(1);
      } finally {
        t.cleanup();
        outside.cleanup();
      }
    }

    // 5b: corrupted opencode-attach.json -> fail-closed (>= 1)
    {
      const t = mkDir();
      try {
        writeFileSync(attachRecordPath(t.dir), "{not valid json", { mode: 0o600 });
        expect(countLiveLegacyAttachTuis(t.dir)).toBeGreaterThanOrEqual(1);
      } finally {
        t.cleanup();
      }
    }

    // 5c: corrupted opencode-attach.legacy.json -> fail-closed (>= 1)
    {
      const t = mkDir();
      try {
        writeFileSync(legacyAttachRecordPath(t.dir), "corrupt!!!", { mode: 0o600 });
        expect(countLiveLegacyAttachTuis(t.dir)).toBeGreaterThanOrEqual(1);
      } finally {
        t.cleanup();
      }
    }

    // 5d: read-only dir -> recordLiveLegacyAttach returns false, remembers in memory (>= 1), and relaunchPreviousAttach keeps .prev.json
    {
      const t = mkDir();
      const s = await spawnSleeper();
      try {
        writeFileSync(
          previousAttachRecordPath(t.dir),
          JSON.stringify({ pid: s.pid, startTicks: s.startTicks, pane: "%9", gen: "ses_ro_prev" }),
          { mode: 0o600 },
        );
        chmodSync(t.dir, 0o500);

        const persisted = recordLiveLegacyAttach(t.dir, {
          pid: s.pid,
          startTicks: s.startTicks,
          pane: "%9",
          gen: "ses_ro_prev",
        });
        expect(persisted).toBe(false);
        expect(countLiveLegacyAttachTuis(t.dir)).toBeGreaterThanOrEqual(1);

        relaunchPreviousAttach(t.dir, join(t.dir, "opencode-attach.sh"), {
          respawn: () => { throw new Error("tmux unavailable"); },
        });
        // .prev.json must NOT be deleted when legacy write failed
        expect(existsSync(previousAttachRecordPath(t.dir))).toBe(true);
        expect(countLiveLegacyAttachTuis(t.dir)).toBeGreaterThanOrEqual(1);
      } finally {
        try { chmodSync(t.dir, 0o700); } catch {}
        await s.killAndWait();
        t.cleanup();
      }
    }

    // 5e: stopRecordedAttach(restart: false) when legacy persistence fails (corrupt legacy file) MUST retain opencode-attach.json
    if (process.platform === "linux") {
      const t = mkDir();
      const stubborn = spawn("bash", ["-c", "trap '' TERM; exec sleep 60"], { stdio: "ignore" });
      await new Promise((r) => setTimeout(r, 120));
      const ticks = readStartTicks(stubborn.pid!);
      try {
        writeFileSync(
          attachRecordPath(t.dir),
          JSON.stringify({ pid: stubborn.pid, startTicks: ticks, pane: "", gen: "ses_stop_ro" }),
          { mode: 0o600 },
        );
        writeFileSync(legacyAttachRecordPath(t.dir), "{corrupt", { mode: 0o600 });
        stopRecordedAttach(t.dir, { restart: false });
        expect(existsSync(attachRecordPath(t.dir))).toBe(true);
        expect(countLiveLegacyAttachTuis(t.dir)).toBeGreaterThanOrEqual(1);
      } finally {
        try { stubborn.kill("SIGKILL"); } catch {}
        await new Promise((r) => stubborn.once("exit", () => r(undefined)));
        t.cleanup();
      }
    }
  });
});

describe("OpenCode V2 attach hardening round-2 regressions (Items I-IV: RED on b891a6ad9, GREEN after fix)", () => {
  linuxOnly("Item I: /proc EACCES skips non-attach cmdlines (systemd --user, chrome-sandbox) and fails closed on attach-like (even with spoofed comm) or empty/unreadable cmdline", () => {
    if (process.getuid?.() === 0) return;
    const t = mkDir("v2-r2-item1-");
    const fakeProc = mkDir("v2-r2-fake-proc-");
    const lockedFiles: string[] = [];
    const addEntry = (
      pid: string,
      comm: string,
      ticks: string,
      opts: { cmdline: string; cmdMode?: number; envMode?: number },
    ) => {
      const pidDir = join(fakeProc.dir, pid);
      mkdirSync(pidDir, { mode: 0o700 });
      writeFileSync(join(pidDir, "stat"), `${pid} (${comm}) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 0 0\n`);
      writeFileSync(join(pidDir, "comm"), `${comm}\n`);
      const envPath = join(pidDir, "environ");
      writeFileSync(envPath, "SECRET=1\0", { mode: opts.envMode ?? 0o000 });
      if ((opts.envMode ?? 0o000) === 0o000) lockedFiles.push(envPath);
      const cmdPath = join(pidDir, "cmdline");
      writeFileSync(cmdPath, opts.cmdline, { mode: opts.cmdMode ?? 0o600 });
      if (opts.cmdMode === 0o000) lockedFiles.push(cmdPath);
      return pidDir;
    };
    try {
      // 1) Unreadable environ + unrelated non-empty cmdline (Ubuntu 24.04 systemd --user, (sd-pam), chrome-sandbox) -> 0
      addEntry("61001", "systemd", "20001", { cmdline: "/usr/lib/systemd/systemd\0--user\0" });
      addEntry("61002", "(sd-pam)", "20002", { cmdline: "(sd-pam)\0" });
      addEntry("61003", "chrome-sandbox", "20003", { cmdline: "/opt/google/chrome/chrome-sandbox\0--type=zygote\0" });
      expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBe(0);

      // 2) Unreadable environ + attach-like cmdline (V2 --server+--session, V1 attach, opencode), even with spoofed comm=(sd-pam) -> >= 1
      for (const [pid, comm, cmdline] of [
        ["61011", "(sd-pam)", "/usr/local/bin/tui\0--server\0http://127.0.0.1:4096\0--session\0ses_1\0"],
        ["61012", "(sd-pam)", "/usr/local/bin/tui\0attach\0http://127.0.0.1:4096\0"],
        ["61013", "(sd-pam)", "/home/user/.opencode/bin/opencode\0"],
      ] as const) {
        const dir = addEntry(pid, comm, "20010", { cmdline });
        expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBeGreaterThanOrEqual(1);
        chmodSync(join(dir, "environ"), 0o600);
        rmSync(dir, { recursive: true, force: true });
      }

      // 3) Unreadable environ + empty cmdline or unreadable cmdline -> >= 1
      const emptyDir = addEntry("61021", "(sd-pam)", "20021", { cmdline: "" });
      expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBeGreaterThanOrEqual(1);
      chmodSync(join(emptyDir, "environ"), 0o600);
      rmSync(emptyDir, { recursive: true, force: true });

      const noCmdDir = addEntry("61022", "systemd", "20022", { cmdline: "/usr/lib/systemd/systemd\0--user\0", cmdMode: 0o000 });
      expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBeGreaterThanOrEqual(1);
      chmodSync(join(noCmdDir, "cmdline"), 0o600);
      chmodSync(join(noCmdDir, "environ"), 0o600);
      rmSync(noCmdDir, { recursive: true, force: true });

      expect(countLiveLegacyAttachTuis(t.dir, { procRoot: fakeProc.dir })).toBe(0);
    } finally {
      for (const f of lockedFiles) {
        try { chmodSync(f, 0o600); } catch {}
      }
      t.cleanup();
      fakeProc.cleanup();
    }
  });

  test("Item II: live startTicks-less legacy record is NOT cleared by a new cleanEnv record in the same tmux pane (fail-closed until process exits)", async () => {
    const t = mkDir("v2-r2-item2-");
    const sOld = await spawnSleeper();
    const sNew = await spawnSleeper();
    try {
      writeFileSync(
        attachRecordPath(t.dir),
        JSON.stringify({ pid: sOld.pid, startTicks: null, pane: "%55", gen: "ses_legacy_pane" }),
        { mode: 0o600 },
      );
      expect(countLiveLegacyAttachTuis(t.dir, { scanProc: false, snapshotToLegacy: true })).toBe(1);
      expect(existsSync(legacyAttachRecordPath(t.dir))).toBe(true);

      // Overwrite opencode-attach.json with a clean V2 record on the exact same tmux pane %55
      // (e.g. user Ctrl-Z suspended the old TUI or ran a second tmux server that also has %55)
      writeFileSync(
        attachRecordPath(t.dir),
        JSON.stringify({ pid: sNew.pid, startTicks: sNew.startTicks, pane: "%55", gen: "ses_clean_pane", cleanEnv: true }),
        { mode: 0o600 },
      );
      expect(countLiveLegacyAttachTuis(t.dir, { scanProc: false })).toBe(1);
      expect(existsSync(legacyAttachRecordPath(t.dir))).toBe(true);

      // Only when the real legacy process actually exits (ESRCH) does the count drop to 0
      await sOld.killAndWait();
      expect(countLiveLegacyAttachTuis(t.dir, { scanProc: false })).toBe(0);
      expect(existsSync(legacyAttachRecordPath(t.dir))).toBe(false);
    } finally {
      await sOld.killAndWait();
      await sNew.killAndWait();
      t.cleanup();
    }
  });

  test("Item III: relaunchPreviousAttach preserves live startTicks-less legacy record into legacy.json even when tmux pane_pid !== record.pid", async () => {
    const t = mkDir("v2-r2-item3-");
    const sOld = await spawnSleeper();
    try {
      writeFileSync(
        previousAttachRecordPath(t.dir),
        JSON.stringify({ pid: sOld.pid, startTicks: null, pane: "%7", gen: "ses_prev_manual_shell" }),
        { mode: 0o600 },
      );
      // Simulate manual launch inside a shell: tmux pane_pid belongs to bash (999999), NOT record.pid
      const outcome = relaunchPreviousAttach(t.dir, join(t.dir, "opencode-attach.sh"), {
        respawn: () => {},
        tmux: () => "999999\n",
      });
      expect(outcome).toEqual({ action: "respawned", pane: "%7" });
      expect(existsSync(legacyAttachRecordPath(t.dir))).toBe(true);
      expect(countLiveLegacyAttachTuis(t.dir, { scanProc: false })).toBe(1);

      await sOld.killAndWait();
      expect(countLiveLegacyAttachTuis(t.dir, { scanProc: false })).toBe(0);
    } finally {
      await sOld.killAndWait();
      t.cleanup();
    }
  });

  linuxOnly("Item IV: plain PATH/HOME/XDG_* in config.env keeps #!/usr/bin/env <rt> attach scripts working, while PATH as _envRef or vault secret name never leaks", async () => {
    let safeBase = `/run/user/${process.getuid?.() ?? 1000}`;
    if (!existsSync(safeBase)) {
      safeBase = homedir();
    }
    const rootDir = mkdtempSync(join(safeBase, ".v2-r2-item4-"));
    chmodSync(rootDir, 0o700);
    const root = {
      dir: rootDir,
      cleanup() {
        try { chmodSync(rootDir, 0o700); } catch {}
        rmSync(rootDir, { recursive: true, force: true });
      },
    };
    const customBinDir = join(root.dir, "custom-rt-bin");
    const customHome = join(root.dir, "custom-home");
    const customXdgConfig = join(root.dir, "custom-xdg-config");
    const customXdgCache = join(root.dir, "custom-xdg-cache");
    const customTmp = join(root.dir, "tmp");
    const pkgRoot = join(root.dir, "node_modules", "@opencode", "cli");
    const projectDir = join(root.dir, "project");
    mkdirSync(customBinDir, { recursive: true, mode: 0o700 });
    mkdirSync(customHome, { recursive: true, mode: 0o700 });
    mkdirSync(customXdgConfig, { recursive: true, mode: 0o700 });
    mkdirSync(customXdgCache, { recursive: true, mode: 0o700 });
    mkdirSync(customTmp, { recursive: true, mode: 0o700 });
    mkdirSync(join(pkgRoot, "bin"), { recursive: true, mode: 0o700 });
    mkdirSync(projectDir, { recursive: true, mode: 0o700 });

    const rtName = `anet-item4-rt-${randomBytes(4).toString("hex")}`;
    symlinkSync(process.execPath, join(customBinDir, rtName));

    const fakeV2Src = join(import.meta.dir, "opencode-copresence", "fixtures", "fake-opencode-v2.ts");
    const agentNodeEntry = join(import.meta.dir, "..", "cli.ts");
    const fakeBin = join(pkgRoot, "bin", "opencode.exe");
    const probeOut = join(root.dir, "attach-probe.json");

    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({
      name: "@opencode/cli",
      version: "2.0.22",
      bin: { opencode: "./bin/opencode.exe", opencode2: "./bin/opencode.exe" },
    }), { mode: 0o600 });

    // Wrap fake-opencode-v2.ts with `#!/usr/bin/env <rtName>` (only resolvable via customBinDir on PATH)
    // and dump env on `--server` attach invocation so we can execute the generated opencode-attach.sh.
    const fakeV2Code = readFileSync(fakeV2Src, "utf8")
      .replace(/^#!\/usr\/bin\/env bun\b/, `#!/usr/bin/env ${rtName}`)
      .replace(
        "const args = process.argv.slice(2);",
        `const args = process.argv.slice(2);
if (args.includes("--server")) {
  require("fs").writeFileSync(${JSON.stringify(probeOut)}, JSON.stringify({
    PATH: process.env.PATH ?? null,
    HOME: process.env.HOME ?? null,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,
  }));
  process.exit(0);
}`,
      );
    writeFileSync(fakeBin, fakeV2Code, { mode: 0o700 });
    chmodSync(fakeBin, 0o700);

    // Minimal local mock Hub HTTP server
    const hub = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/mcp" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => { body += String(c); });
        req.on("end", () => {
          let rpc: any = {};
          try { rpc = JSON.parse(body); } catch {}
          if (rpc?.method === "initialize") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "item4-hub", version: "1" } },
            }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc?.id ?? 1,
            result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
          }));
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", () => resolve()));
    const hubPort = (hub.address() as AddressInfo).port;

    const runNodeAndCheckAttach = async (
      name: string,
      configEnv: Record<string, unknown>,
      procEnv: Record<string, string>,
      opts?: {
        extraSetup?: (nodeDir: string, nodeId: string, netId: string) => void;
        onReady?: (scriptPath: string, scriptText: string) => void;
      },
    ): Promise<{ nodeDir: string; scriptText: string }> => {
      const nodeDir = join(root.dir, `node-${name}`);
      mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
      const nodeId = `n_item4_${name}_${randomBytes(3).toString("hex")}`;
      const netId = "net_item4";
      const configPath = join(nodeDir, "config.json");
      writeFileSync(configPath, JSON.stringify({
        id: nodeId,
        alias: nodeId,
        node_id: nodeId,
        network_id: netId,
        hub: `http://127.0.0.1:${hubPort}`,
        token: `ntok_item4_${randomBytes(6).toString("hex")}`,
        runtime: "opencode-cli",
        opencodeMode: "copresence",
        opencodeGeneration: "v2",
        model: "openai/gpt-4o",
        flags: { opencodeUnsafeTools: true },
        env: configEnv,
      }), { mode: 0o600 });
      opts?.extraSetup?.(nodeDir, nodeId, netId);

      const scriptPath = join(nodeDir, "opencode-attach.sh");
      let logs = "";
      const child = spawn(process.execPath, [agentNodeEntry, "--config", configPath, "--no-sse"], {
        cwd: projectDir,
        env: {
          NO_PROXY: "127.0.0.1,localhost",
          TERM: "xterm-256color",
          TMPDIR: customTmp,
          ANET_OPENCODE_SAFE_BASE: root.dir,
          ANET_OPENCODE_MODE: "copresence",
          ANET_OPENCODE_BIN: fakeBin,
          ANET_OPENCODE_VERSION: "2.0.22",
          ANET_PRESTART_VAULT_SYNC_TIMEOUT_MS: "1500",
          ...procEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.on("data", (d) => { logs += String(d); });
      child.stderr?.on("data", (d) => { logs += String(d); });
      try {
        const deadline = Date.now() + 20_000;
        while (!existsSync(scriptPath) && child.exitCode === null && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 80));
        }
        if (!existsSync(scriptPath)) {
          throw new Error(`agent-node (${name}) did not generate opencode-attach.sh (exit=${child.exitCode}):\n${logs.slice(-2000)}`);
        }
        const scriptText = readFileSync(scriptPath, "utf8");
        opts?.onReady?.(scriptPath, scriptText);
        return { nodeDir, scriptText };
      } finally {
        try { child.kill("SIGTERM"); } catch {}
        await Promise.race([
          new Promise((r) => child.once("exit", () => r(undefined))),
          new Promise((r) => setTimeout(r, 3_000)),
        ]);
        if (child.exitCode === null) {
          try { child.kill("SIGKILL"); } catch {}
          await new Promise((r) => child.once("exit", () => r(undefined)));
        }
      }
    };

    try {
      const customPath = `${customBinDir}:/usr/local/bin:/usr/bin:/bin`;

      // 4a-1: plain PATH/HOME/XDG_* in config.env WITHOUT launcher delegation (outerEnv undefined)
      await runNodeAndCheckAttach(
        "plain-no-delegation",
        {
          PATH: customPath,
          HOME: customHome,
          XDG_CONFIG_HOME: customXdgConfig,
          XDG_CACHE_HOME: customXdgCache,
        },
        { PATH: customPath },
        {
          onReady(scriptPath) {
            rmSync(probeOut, { force: true });
            const run = spawnSync("bash", [scriptPath], {
              env: { PATH: "/usr/bin:/bin" },
              encoding: "utf8",
              timeout: 10_000,
            });
            expect(run.status).toBe(0);
            const captured = JSON.parse(readFileSync(probeOut, "utf8"));
            expect(captured.PATH).toContain(customBinDir);
            expect(captured.HOME).toBe(join(root.dir, "node-plain-no-delegation"));
            expect(captured.XDG_CONFIG_HOME).toBe(join(root.dir, "node-plain-no-delegation", ".config"));
            expect(captured.XDG_CACHE_HOME).toContain(root.dir);
            expect(captured.XDG_CACHE_HOME).toMatch(/\/cache$/);
          },
        },
      );

      // 4a-2: plain PATH/HOME in config.env WITH launcher delegation where outerEnv has the SAME values
      await runNodeAndCheckAttach(
        "plain-same-outer",
        { PATH: customPath, HOME: customHome },
        { PATH: customPath, HOME: customHome, ANET_LAUNCHER_SECRETS_DELEGATED: "1" },
        {
          onReady(scriptPath) {
            rmSync(probeOut, { force: true });
            const run = spawnSync("bash", [scriptPath], {
              env: { PATH: "/usr/bin:/bin" },
              encoding: "utf8",
              timeout: 10_000,
            });
            expect(run.status).toBe(0);
            const captured = JSON.parse(readFileSync(probeOut, "utf8"));
            expect(captured.PATH).toContain(customBinDir);
            expect(captured.HOME).toBe(join(root.dir, "node-plain-same-outer"));
          },
        },
      );

      // 4b-1: PATH as _envRef in config.env MUST still be excluded and NEVER leak secret value
      {
        const secretTag = `secret_envref_path_${randomBytes(6).toString("hex")}`;
        const secretPathDir = join(root.dir, secretTag);
        mkdirSync(secretPathDir, { recursive: true, mode: 0o700 });
        const { scriptText } = await runNodeAndCheckAttach(
          "envref-path",
          { PATH: { _envRef: "SECRET_PATH_REF" } },
          {
            PATH: `${secretPathDir}:${customPath}`,
            SECRET_PATH_REF: `${secretPathDir}:${customPath}`,
            HOME: customHome,
          },
        );
        expect(scriptText).not.toContain(secretTag);
      }

      // 4b-2: PATH named in revoked-vault-keys.json AND XDG_CACHE_HOME granted in vault-grants.json MUST NEVER leak
      {
        const vaultPathTag = `vault_path_secret_${randomBytes(6).toString("hex")}`;
        const vaultPathDir = join(root.dir, vaultPathTag);
        const vaultXdgSecret = `vault_xdg_secret_${randomBytes(6).toString("hex")}`;
        mkdirSync(vaultPathDir, { recursive: true, mode: 0o700 });
        const { scriptText } = await runNodeAndCheckAttach(
          "vault-collision",
          {
            PATH: `${vaultPathDir}:${customPath}`,
          },
          {
            PATH: `${vaultPathDir}:${customPath}`,
            HOME: customHome,
          },
          {
            extraSetup(nodeDir, nodeId, netId) {
              writeFileSync(join(nodeDir, "revoked-vault-keys.json"), JSON.stringify({
                schema: 1,
                updated_at: Date.now(),
                keys: ["PATH"],
              }), { mode: 0o600 });
              writeFileSync(join(nodeDir, "vault-grants.json"), JSON.stringify({
                schema: 1,
                node_id: nodeId,
                network_id: netId,
                grants: {
                  XDG_CACHE_HOME: {
                    grant_id: "g_item4_xdg",
                    vault_key: "XDG_CACHE_HOME",
                    version: 1,
                    value: vaultXdgSecret,
                  },
                },
              }), { mode: 0o600 });
            },
          },
        );
        expect(scriptText).not.toContain(vaultPathTag);
        expect(scriptText).not.toContain(vaultXdgSecret);
        // Also assert direct buildV2AttachScriptEnv exclusion when a vault key collides with PATH/XDG_CACHE_HOME
        const direct = (buildV2AttachScriptEnv as any)(
          { PATH: `${vaultPathDir}:/usr/bin:/bin`, XDG_CACHE_HOME: vaultXdgSecret, TERM: "xterm-256color" },
          { excludedEnvNames: ["PATH", "XDG_CACHE_HOME"] },
        ) as NodeJS.ProcessEnv;
        expect(direct.PATH).toBeUndefined();
        expect(direct.XDG_CACHE_HOME).toBeUndefined();
      }
    } finally {
      await new Promise<void>((resolve) => hub.close(() => resolve()));
      root.cleanup();
    }
  }, 45_000);
});

describe("OpenCode V2 attach single-source secret exclusion (real agent-node, allowlisted names)", () => {
  async function withSingleSourceHarness(
    fn: (runScenario: (opts: {
      name: string;
      model: string;
      configEnv: Record<string, unknown>;
      procEnv: Record<string, string>;
      setupNodeDir?: (nodeDir: string, nodeId: string, netId: string) => void;
      assertLive: (info: { serveEnv: string; scriptText: string; tuiEnv: string }) => void;
    }) => Promise<void>) => Promise<void>,
  ) {
    let safeBase = `/run/user/${process.getuid?.() ?? 1000}`;
    if (!existsSync(safeBase)) safeBase = homedir();
    const rootDir = mkdtempSync(join(safeBase, ".v2-single-src-"));
    chmodSync(rootDir, 0o700);
    const customTmp = join(rootDir, "tmp");
    const pkgRoot = join(rootDir, "node_modules", "@opencode", "cli");
    const projectDir = join(rootDir, "project");
    mkdirSync(customTmp, { recursive: true, mode: 0o700 });
    mkdirSync(join(pkgRoot, "bin"), { recursive: true, mode: 0o700 });
    mkdirSync(projectDir, { recursive: true, mode: 0o700 });

    const fakeV2Src = join(import.meta.dir, "opencode-copresence", "fixtures", "fake-opencode-v2.ts");
    const agentNodeEntry = join(import.meta.dir, "..", "cli.ts");
    const fakeBin = join(pkgRoot, "bin", "opencode.exe");
    const attachReadyFile = join(rootDir, "tui-ready.txt");

    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({
      name: "@opencode/cli",
      version: "2.0.22",
      bin: { opencode: "./bin/opencode.exe", opencode2: "./bin/opencode.exe" },
    }), { mode: 0o600 });

    const fakeV2Code = readFileSync(fakeV2Src, "utf8").replace(
      "const args = process.argv.slice(2);",
      `const args = process.argv.slice(2);
if (args.includes("--server")) {
  require("fs").writeFileSync(${JSON.stringify(attachReadyFile)}, String(process.pid));
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}`,
    );
    writeFileSync(fakeBin, fakeV2Code, { mode: 0o700 });
    chmodSync(fakeBin, 0o700);

    const hub = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/mcp" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => { body += String(c); });
        req.on("end", () => {
          let rpc: any = {};
          try { rpc = JSON.parse(body); } catch {}
          if (rpc?.method === "initialize") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "single-src-hub", version: "1" } },
            }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc?.id ?? 1,
            result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
          }));
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", () => resolve()));
    const hubPort = (hub.address() as AddressInfo).port;

    const runScenario = async (opts: {
      name: string;
      model: string;
      configEnv: Record<string, unknown>;
      procEnv: Record<string, string>;
      setupNodeDir?: (nodeDir: string, nodeId: string, netId: string) => void;
      assertLive: (info: { serveEnv: string; scriptText: string; tuiEnv: string }) => void;
    }) => {
      const nodeDir = join(rootDir, `node-${opts.name}`);
      mkdirSync(join(nodeDir, ".config", "opencode"), { recursive: true, mode: 0o700 });
      const nodeId = `n_ss_${opts.name}_${randomBytes(3).toString("hex")}`;
      const netId = "net_single_src";
      const configPath = join(nodeDir, "config.json");
      writeFileSync(configPath, JSON.stringify({
        id: nodeId,
        alias: nodeId,
        node_id: nodeId,
        network_id: netId,
        hub: `http://127.0.0.1:${hubPort}`,
        token: `ntok_ss_${randomBytes(6).toString("hex")}`,
        runtime: "opencode-cli",
        opencodeMode: "copresence",
        opencodeGeneration: "v2",
        model: opts.model,
        flags: { opencodeUnsafeTools: true },
        env: opts.configEnv,
      }), { mode: 0o600 });
      opts.setupNodeDir?.(nodeDir, nodeId, netId);

      const healthFile = join(nodeDir, "opencode-launch-health.json");
      const scriptPath = join(nodeDir, "opencode-attach.sh");
      const attachRec = join(nodeDir, "opencode-attach.json");
      rmSync(attachReadyFile, { force: true });

      let logs = "";
      const nodeProc = spawn(process.execPath, [agentNodeEntry, "--config", configPath, "--no-sse"], {
        cwd: projectDir,
        env: {
          PATH: `${join(pkgRoot, "bin")}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
          HOME: rootDir,
          TMPDIR: customTmp,
          TERM: "xterm-256color",
          NO_PROXY: "127.0.0.1,localhost",
          ANET_OPENCODE_SAFE_BASE: rootDir,
          ANET_OPENCODE_MODE: "copresence",
          ANET_OPENCODE_BIN: fakeBin,
          ANET_OPENCODE_VERSION: "2.0.22",
          ANET_PRESTART_VAULT_SYNC_TIMEOUT_MS: "1500",
          ...opts.procEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      nodeProc.stdout?.on("data", (d) => { logs += String(d); });
      nodeProc.stderr?.on("data", (d) => { logs += String(d); });

      let tuiProc: ReturnType<typeof spawn> | undefined;
      let servePid = 0;
      try {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline && nodeProc.exitCode === null) {
          if (existsSync(healthFile) && existsSync(scriptPath)) {
            try {
              const parsed = JSON.parse(readFileSync(healthFile, "utf8"));
              if (parsed?.bridge?.pid === nodeProc.pid && Number.isSafeInteger(parsed?.serve?.pid)) {
                servePid = parsed.serve.pid;
                break;
              }
            } catch {}
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        if (!servePid) {
          throw new Error(`scenario ${opts.name} failed to boot (exit=${nodeProc.exitCode}):\n${logs.slice(-2000)}`);
        }
        const serveEnv = readFileSync(`/proc/${servePid}/environ`, "utf8");
        const scriptText = readFileSync(scriptPath, "utf8");

        // Spawn opencode-attach.sh with a clean minimal caller env so any positive-control
        // allowlisted var present in /proc/<tuiPid>/environ MUST have come from opencode-attach.sh.
        tuiProc = spawn("bash", [scriptPath], {
          stdio: "ignore",
          env: {
            PATH: "/usr/bin:/bin",
            TERM: "xterm-256color",
          },
        });
        const tuiDeadline = Date.now() + 8_000;
        while ((!existsSync(attachReadyFile) || !existsSync(attachRec)) && Date.now() < tuiDeadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(existsSync(attachReadyFile)).toBe(true);
        expect(Number(readFileSync(attachReadyFile, "utf8").trim())).toBe(tuiProc.pid!);
        const tuiEnv = readFileSync(`/proc/${tuiProc.pid!}/environ`, "utf8");

        opts.assertLive({ serveEnv, scriptText, tuiEnv });
      } finally {
        if (tuiProc) {
          try { tuiProc.kill("SIGKILL"); } catch {}
          await new Promise((r) => tuiProc!.once("exit", () => r(undefined)));
        }
        try { nodeProc.kill("SIGTERM"); } catch {}
        await Promise.race([
          new Promise((r) => nodeProc.once("exit", () => r(undefined))),
          new Promise((r) => setTimeout(r, 3_000)),
        ]);
        if (nodeProc.exitCode === null) {
          try { nodeProc.kill("SIGKILL"); } catch {}
          await new Promise((r) => nodeProc.once("exit", () => r(undefined)));
        }
        if (servePid > 1) {
          try { process.kill(-servePid, "SIGKILL"); } catch {}
          try { process.kill(servePid, "SIGKILL"); } catch {}
        }
      }
    };

    try {
      await fn(runScenario);
    } finally {
      await new Promise<void>((resolve) => hub.close(() => resolve()));
      try { chmodSync(rootDir, 0o700); } catch {}
      rmSync(rootDir, { recursive: true, force: true });
    }
  }

  linuxOnly("Case (a) provider.env only: allowlisted XDG_CACHE_HOME (value from startup env, not in vault/node-secrets) has 0 hits in opencode-attach.sh & attach /proc environ, with positive controls", async () => {
    await withSingleSourceHarness(async (runScenario) => {
      // `wireOpenCodeV2NativeProviders` requires every `providers.*.env` key to exist in `config.json env`.
      // Using a plain non-secret placeholder for `XDG_CACHE_HOME` in `config.json env` means
      // `collectConfigEnvAttachExclusions` skips it, so ONLY `runtime.ts` (`wired.declaredCredentialEnvNames`)
      // excludes it — deleting that line immediately leaks `provSecret` into opencode-attach.sh & attach environ.
      const provSecret = `sk_prov_only_xdg_${randomBytes(8).toString("hex")}`;
      const posColor = `truecolor_pos_a_${randomBytes(4).toString("hex")}`;
      await runScenario({
        name: "case-a-provider-only",
        model: "provonly/m1",
        configEnv: { XDG_CACHE_HOME: "/tmp/plain-xdg-placeholder" },
        procEnv: {
          XDG_CACHE_HOME: provSecret,
          COLORTERM: posColor,
          TZ: "Asia/Tokyo",
        },
        setupNodeDir(nodeDir) {
          writeFileSync(join(nodeDir, ".config", "opencode", "opencode.json"), JSON.stringify({
            providers: {
              provonly: {
                package: "@opencode/ai/providers/openai-compatible",
                env: ["XDG_CACHE_HOME"],
                settings: { baseURL: "http://127.0.0.1:19999/v1" },
                models: { m1: {} },
              },
            },
          }), { mode: 0o600 });
        },
        assertLive({ serveEnv, scriptText, tuiEnv }) {
          expect(serveEnv).toContain(`XDG_CACHE_HOME=${provSecret}`);
          expect(scriptText).not.toContain(provSecret);
          expect(tuiEnv).not.toContain(provSecret);
          expect(scriptText).toContain(posColor);
          expect(scriptText).toContain("Asia/Tokyo");
          expect(tuiEnv).toContain(`COLORTERM=${posColor}`);
          expect(tuiEnv).toContain("TZ=Asia/Tokyo");
        },
      });
    });
  }, 30_000);

  linuxOnly("Case (b) node secrets only (secrets.env + node-secrets.json, no provider.env/config.env/vault): allowlisted COLORTERM/TZ have 0 hits in opencode-attach.sh & attach /proc environ, with positive controls", async () => {
    await withSingleSourceHarness(async (runScenario) => {
      // (b1) secrets.env ONLY -> deleting `cli.ts` `collectAllSecretKeyNames(dir)` leaks immediately.
      {
        const secretsEnvVal = `sk_secrets_env_only_${randomBytes(8).toString("hex")}`;
        await runScenario({
          name: "case-b1-secrets-env-only",
          model: "openai/gpt-4o",
          configEnv: {},
          procEnv: { TZ: "Asia/Tokyo" },
          setupNodeDir(nodeDir) {
            writeFileSync(join(nodeDir, "secrets.env"), `COLORTERM=${secretsEnvVal}\n`, { mode: 0o600 });
          },
          assertLive({ serveEnv, scriptText, tuiEnv }) {
            expect(serveEnv).toContain(`COLORTERM=${secretsEnvVal}`);
            expect(scriptText).not.toContain(secretsEnvVal);
            expect(tuiEnv).not.toContain(secretsEnvVal);
            expect(scriptText).toContain("Asia/Tokyo");
            expect(tuiEnv).toContain("TZ=Asia/Tokyo");
          },
        });
      }

      // (b2) node-secrets.json ONLY (pure unshadowed)
      {
        const nodeSecPure = `sk_node_sec_pure_${randomBytes(8).toString("hex")}`;
        const posColor = `truecolor_pos_b2_${randomBytes(4).toString("hex")}`;
        await runScenario({
          name: "case-b2-node-secrets-pure",
          model: "openai/gpt-4o",
          configEnv: {},
          procEnv: { COLORTERM: posColor },
          setupNodeDir(nodeDir, nodeId, netId) {
            writeFileSync(join(nodeDir, "node-secrets.json"), JSON.stringify({
              schema: 1,
              node_id: nodeId,
              network_id: netId,
              revision: 1,
              values: { TZ: nodeSecPure },
            }), { mode: 0o600 });
          },
          assertLive({ serveEnv, scriptText, tuiEnv }) {
            expect(serveEnv).toContain(`TZ=${nodeSecPure}`);
            expect(scriptText).not.toContain(nodeSecPure);
            expect(tuiEnv).not.toContain(nodeSecPure);
            expect(scriptText).toContain(posColor);
            expect(tuiEnv).toContain(`COLORTERM=${posColor}`);
          },
        });
      }

      // (b3) node-secrets.json ONLY (pre-injected in startup env so bootShadowedSecretKeys skips
      // initialManagedSecretKeys -> deleting `cli.ts` `collectAllSecretKeyNames(dir)` leaks immediately)
      {
        const nodeSecPre = `sk_node_sec_preinj_${randomBytes(8).toString("hex")}`;
        const posColor = `truecolor_pos_b3_${randomBytes(4).toString("hex")}`;
        await runScenario({
          name: "case-b3-node-secrets-preinj",
          model: "openai/gpt-4o",
          configEnv: {},
          procEnv: { TZ: nodeSecPre, COLORTERM: posColor },
          setupNodeDir(nodeDir, nodeId, netId) {
            writeFileSync(join(nodeDir, "node-secrets.json"), JSON.stringify({
              schema: 1,
              node_id: nodeId,
              network_id: netId,
              revision: 1,
              values: { TZ: nodeSecPre },
            }), { mode: 0o600 });
          },
          assertLive({ serveEnv, scriptText, tuiEnv }) {
            expect(serveEnv).toContain(`TZ=${nodeSecPre}`);
            expect(scriptText).not.toContain(nodeSecPre);
            expect(tuiEnv).not.toContain(nodeSecPre);
            expect(scriptText).toContain(posColor);
            expect(tuiEnv).toContain(`COLORTERM=${posColor}`);
          },
        });
      }
    });
  }, 45_000);
});
