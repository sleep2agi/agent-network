import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectOpenCodeDeliverableSecretKeys } from "./opencode-deliverable-secrets";

const FAKE_V2 = join(import.meta.dir, "opencode-copresence", "fixtures", "fake-opencode-v2.ts");
const AGENT_NODE_ENTRY = join(import.meta.dir, "..", "cli.ts");

function writeOpencodeJson(dir: string, body: unknown, mode = 0o600): string {
  const cfgDir = join(dir, ".config", "opencode");
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  const p = join(cfgDir, "opencode.json");
  writeFileSync(p, JSON.stringify(body), { mode });
  chmodSync(p, mode);
  return p;
}

describe("collectOpenCodeDeliverableSecretKeys (P1 ②)", () => {
  const dirs: string[] = [];
  const procs: ChildProcess[] = [];

  afterEach(async () => {
    for (const p of procs.splice(0)) {
      try { p.kill("SIGKILL"); } catch {}
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("OpenCode V1 always returns empty []", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-deliv-v1-"));
    dirs.push(dir);
    writeOpencodeJson(dir, { providers: { stub: { env: ["V2_API_KEY"] } } });
    expect(collectOpenCodeDeliverableSecretKeys({
      generation: "v1",
      workDir: dir,
      configEnv: { V2_API_KEY: { _envRef: "V2_API_KEY" } },
    })).toEqual([]);
  });

  test("OpenCode V2 returns only provider-declared keys backed by config.json env (including cross-name _envRef)", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-deliv-v2-"));
    dirs.push(dir);
    writeOpencodeJson(dir, {
      providers: {
        direct: { env: ["DIRECT_LLM_KEY", "NOT_IN_CONFIG_ENV", "PLAIN_SHADOWED_KEY"] },
        aliased: { env: ["OPENAI_API_KEY"] },
      },
    });
    expect(collectOpenCodeDeliverableSecretKeys({
      generation: "v2",
      workDir: dir,
      configEnv: {
        DIRECT_LLM_KEY: { _envRef: "DIRECT_LLM_KEY" },
        OPENAI_API_KEY: { _envRef: "TEAM_OPENAI_KEY" },
        PLAIN_SHADOWED_KEY: "sk-hardcoded-plain",
        GITHUB_TOKEN: { _envRef: "GITHUB_TOKEN" },
      },
    })).toEqual(["DIRECT_LLM_KEY", "TEAM_OPENAI_KEY"]);
  });

  test("returns undefined (omit field, Repro KA) on missing, half-written, symlink, or non-0600 opencode.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-deliv-sec-"));
    dirs.push(dir);
    const configEnv = { V2_API_KEY: { _envRef: "V2_API_KEY" } };

    // Missing file for a moment
    expect(collectOpenCodeDeliverableSecretKeys({
      generation: "v2",
      workDir: dir,
      configEnv,
    })).toBeUndefined();

    // Non-0600 permissions (0644)
    const p = writeOpencodeJson(dir, { providers: { stub: { env: ["V2_API_KEY"] } } }, 0o644);
    expect(collectOpenCodeDeliverableSecretKeys({
      generation: "v2",
      workDir: dir,
      configEnv,
    })).toBeUndefined();

    // Half-written / truncated JSON (0600)
    writeFileSync(p, '{"providers":{"stub":', { mode: 0o600 });
    chmodSync(p, 0o600);
    expect(collectOpenCodeDeliverableSecretKeys({
      generation: "v2",
      workDir: dir,
      configEnv,
    })).toBeUndefined();

    // Valid complete 0600 JSON with zero providers -> explicit []
    writeOpencodeJson(dir, { providers: {} }, 0o600);
    expect(collectOpenCodeDeliverableSecretKeys({
      generation: "v2",
      workDir: dir,
      configEnv,
    })).toEqual([]);

    // Symlink -> undefined
    const dir2 = mkdtempSync(join(tmpdir(), "oc-deliv-sym-"));
    dirs.push(dir2);
    const outside = join(dir2, "outside.json");
    writeFileSync(outside, JSON.stringify({ providers: { stub: { env: ["V2_API_KEY"] } } }), { mode: 0o600 });
    mkdirSync(join(dir2, ".config", "opencode"), { recursive: true, mode: 0o700 });
    symlinkSync(outside, join(dir2, ".config", "opencode", "opencode.json"));
    expect(collectOpenCodeDeliverableSecretKeys({
      generation: "v2",
      workDir: dir2,
      configEnv,
    })).toBeUndefined();
  });

  test("real-process: OpenCode V2 agent-node reports secret_grants_deliverable_keys in report_status", async () => {
    if (process.platform !== "linux" || typeof process.getuid !== "function") return;
    const userRoot = `/run/user/${process.getuid()}`;
    mkdirSync(userRoot, { recursive: true, mode: 0o700 });
    const root = mkdtempSync(join(userRoot, "oc-deliv-real-"));
    chmodSync(root, 0o700);
    dirs.push(root);

    const nodeDir = join(root, "node");
    const projectDir = join(root, "project");
    const pkgRoot = join(root, "node_modules", "@opencode", "cli");
    mkdirSync(join(nodeDir, ".config", "opencode"), { recursive: true, mode: 0o700 });
    mkdirSync(projectDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(pkgRoot, "bin"), { recursive: true, mode: 0o700 });
    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({
      name: "@opencode/cli",
      version: "2.0.22",
      bin: { opencode: "./bin/opencode.exe", opencode2: "./bin/opencode.exe" },
    }), { mode: 0o600 });
    const fakeBin = join(pkgRoot, "bin", "opencode.exe");
    copyFileSync(FAKE_V2, fakeBin);
    chmodSync(fakeBin, 0o700);

    writeOpencodeJson(nodeDir, {
      providers: {
        stub: {
          name: "Stub",
          package: "@opencode/ai/providers/openai-compatible",
          env: ["P2_PROVIDER_KEY"],
          models: { "stub-model": { name: "stub-model" } },
        },
      },
    });

    const reportedSnapshots: Array<Record<string, unknown>> = [];
    const BunGlobal: any = (globalThis as any).Bun;
    const hub = BunGlobal.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req: Request) {
        const url = new URL(req.url);
        if (url.pathname === "/mcp" && req.method === "POST") {
          const body: any = await req.json();
          if (body?.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake-hub", version: "1" } },
            });
          }
          if (body?.method === "tools/call") {
            const name = body.params?.name;
            const args = body.params?.arguments ?? {};
            if (name === "report_status" && args.config_snapshot) {
              reportedSnapshots.push(args.config_snapshot);
            }
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
            });
          }
          return Response.json({ jsonrpc: "2.0", id: body?.id ?? 1, result: {} });
        }
        if (url.pathname === "/events") {
          return new Response("event: ping\ndata: {}\n\n", {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return Response.json({ ok: true });
      },
    });

    try {
      const configPath = join(nodeDir, "config.json");
      writeFileSync(configPath, JSON.stringify({
        node_id: "node_p2_deliv_1",
        network_id: "net_p2_deliv_1",
        alias: "p2-deliv-node",
        runtime: "opencode-cli",
        model: "stub/stub-model",
        opencodeGeneration: "v2",
        hub: `http://127.0.0.1:${hub.port}`,
        token: "ntok_fake_p2",
        flags: { opencodeUnsafeTools: true },
        env: {
          P2_PROVIDER_KEY: { _envRef: "P2_PROVIDER_KEY" },
          UNDECLARED_GITHUB_TOKEN: { _envRef: "UNDECLARED_GITHUB_TOKEN" },
        },
      }), { mode: 0o600 });

      const child = spawn(process.execPath, [AGENT_NODE_ENTRY, "--config", configPath, "--alias", "p2-deliv-node", "--runtime", "opencode-cli"], {
        cwd: projectDir,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          ANET_OPENCODE_BIN: fakeBin,
          ANET_OPENCODE_VERSION: "2.0.22",
          ANET_OPENCODE_MODE: "copresence",
          ANET_OPENCODE_GENERATION: "v2",
          ANET_SCOPED_SECRETS_DELEGATED: "node_p2_deliv_1",
          P2_PROVIDER_KEY: "sk-p2-live-key",
          UNDECLARED_GITHUB_TOKEN: "ghp_should_not_be_deliverable",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      procs.push(child);
      let logs = "";
      child.stdout?.on("data", (d) => { logs += String(d); });
      child.stderr?.on("data", (d) => { logs += String(d); });

      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && reportedSnapshots.length === 0 && child.exitCode === null) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (reportedSnapshots.length === 0) {
        throw new Error(`no report_status received (exit=${child.exitCode}); logs:\n${logs}`);
      }
      const snap = reportedSnapshots[0];
      expect(snap.secret_grants_capable).toBe(true);
      expect(snap.secret_grants_deliverable_keys).toEqual(["P2_PROVIDER_KEY"]);

      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 400));
    } finally {
      hub.stop(true);
    }
  }, 25_000);
});
