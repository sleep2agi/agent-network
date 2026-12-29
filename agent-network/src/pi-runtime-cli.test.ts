import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeRuntime, normalizeRuntimeStrict, reusedLoginFor, SUPPORTED_RUNTIME_NAMES } from "./normalize-runtime";
import {
  isAgentNodeLaunchRuntime,
  parsePiCliVersion,
  PI_CLI_INSTALL_CMD,
  piMissingCliWarningLines,
  probePiCli,
} from "./pi-runtime-cli";

const CLI_PATH = new URL("../bin/cli.ts", import.meta.url).pathname;
const temps: string[] = [];

function makeTempDir(prefix = "anet-pi-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function writeFakePi(dir: string, versionText: string): string {
  const bin = join(dir, "fake-pi.mjs");
  writeFileSync(bin, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(versionText)});\n`, { mode: 0o755 });
  chmodSync(bin, 0o755);
  return bin;
}

async function runCli(argv: string[], opts: { home: string; cwd?: string; env?: Record<string, string> }) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(ANET_|COMMHUB_|PI_BIN$|MINIMAX_|ANTHROPIC_|OPENAI_|DEBUG$)/.test(k)) continue;
    env[k] = v;
  }
  Object.assign(
    env,
    { HOME: opts.home, USERPROFILE: opts.home, NO_COLOR: "1", ANET_NO_UPDATE_CHECK: "1" },
    opts.env ?? {},
  );
  const proc = Bun.spawn(["bun", CLI_PATH, ...argv], {
    env,
    cwd: opts.cwd ?? opts.home,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code, all: stdout + stderr };
}

afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe("pi-cli runtime normalization & helpers", () => {
  test("SUPPORTED_RUNTIME_NAMES includes pi-cli and aliases normalize strictly", () => {
    expect(SUPPORTED_RUNTIME_NAMES).toContain("pi-cli");
    expect(normalizeRuntime("pi-cli")).toBe("pi-cli");
    expect(normalizeRuntime("pi")).toBe("pi-cli");
    expect(normalizeRuntime("pi-coding-agent")).toBe("pi-cli");
    expect(normalizeRuntimeStrict("pi-cli")).toBe("pi-cli");
    expect(normalizeRuntimeStrict("pi")).toBe("pi-cli");
    expect(normalizeRuntimeStrict("pi-coding-agent")).toBe("pi-cli");
    expect(reusedLoginFor("pi-cli")).toBeUndefined();
    expect(isAgentNodeLaunchRuntime("pi-cli")).toBe(true);
    expect(isAgentNodeLaunchRuntime("claude-code-cli")).toBe(false);
  });

  test("probePiCli detects version via PI_BIN and gives install guidance when absent", () => {
    const dir = makeTempDir("anet-pi-probe-");
    const fakeBin = writeFakePi(dir, "0.73.1");

    expect(parsePiCliVersion("0.73.1\n")).toBe("0.73.1");
    expect(parsePiCliVersion("pi v0.73.1-rc.1")).toBe("0.73.1-rc.1");

    const ok = probePiCli({ env: { PI_BIN: fakeBin } });
    expect(ok.installed).toBe(true);
    expect(ok.version).toBe("0.73.1");
    expect(ok.detail).toBe("v0.73.1");

    const missing = probePiCli({ env: { PI_BIN: join(dir, "no-such-pi") } });
    expect(missing.installed).toBe(false);
    expect(missing.version).toBeNull();
    expect(missing.detail).toContain(PI_CLI_INSTALL_CMD);

    const warnLines = piMissingCliWarningLines("pi").join("\n");
    expect(warnLines).toContain(PI_CLI_INSTALL_CMD);
  });
});

describe("anet CLI pi-cli end-to-end (help, doctor, node create)", () => {
  test("anet node create --help documents pi-cli and its aliases", async () => {
    const home = makeTempDir("anet-pi-help-");
    const res = await runCli(["node", "create", "--help"], { home });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("pi-cli");
    expect(res.stdout).toContain("pi/pi-coding-agent = pi-cli");
  });

  test("anet doctor probes Pi CLI version and shows install guidance when missing", async () => {
    const home = makeTempDir("anet-pi-doc-");
    const fakeBin = writeFakePi(home, "0.73.1");

    const present = await runCli(["doctor"], { home, env: { PI_BIN: fakeBin } });
    expect(present.stdout).toContain("Pi CLI (v0.73.1)");

    const absent = await runCli(["doctor"], { home, env: { PI_BIN: join(home, "missing-pi") } });
    expect(absent.stdout).toContain("Pi CLI");
    expect(absent.stdout).toContain(PI_CLI_INSTALL_CMD);
  });

  test("anet node create <name> --runtime pi persists canonical pi-cli runtime", async () => {
    const fakeHub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/health") return Response.json({ ok: true, version: "0.9.22" });
        if (url.pathname === "/api/auth/me") {
          return Response.json({
            ok: true,
            user: { user_id: "usr_1", username: "dev", role: "admin" },
            networks: [{ network_id: "net_1", network_name: "default" }],
          });
        }
        if (url.pathname === "/api/networks") {
          return Response.json({
            ok: true,
            networks: [{ network_id: "net_1", network_name: "default", member_role: "owner" }],
          });
        }
        if (url.pathname === "/api/auth/node-token" && req.method === "POST") {
          return Response.json({ ok: true, token: "ntok_TESTpiNodeToken0123456789abcdefgh" });
        }
        return Response.json({ ok: true });
      },
    });

    try {
      const home = makeTempDir("anet-pi-create-");
      const work = makeTempDir("anet-pi-work-");
      mkdirSync(join(home, ".anet"), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(home, ".anet", "config.json"),
        JSON.stringify({
          hub: `http://127.0.0.1:${fakeHub.port}`,
          token: "utok_TESTpiUserToken0123456789abcdefgh",
          network_id: "net_1",
          network_name: "default",
          user: { user_id: "usr_1", username: "dev", role: "admin" },
        }),
        { mode: 0o600 },
      );

      const res = await runCli(
        ["node", "create", "my-pi", "--runtime", "pi", "--model", "anthropic/claude-sonnet-4-5"],
        { home, cwd: work, env: { PI_BIN: join(home, "missing-pi") } },
      );
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('Created node "my-pi" (pi-cli)');
      expect(res.stderr).toContain(PI_CLI_INSTALL_CMD);

      const cfgPath = join(work, ".anet", "nodes", "my-pi", "config.json");
      expect(existsSync(cfgPath)).toBe(true);
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(cfg.runtime).toBe("pi-cli");
      expect(cfg.model).toBe("anthropic/claude-sonnet-4-5");
    } finally {
      fakeHub.stop(true);
    }
  });
});
