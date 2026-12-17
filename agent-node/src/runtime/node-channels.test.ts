// #6387 (parent #6378, PR3) — Deterministic unit & subprocess integration tests for
// unified `channels` resolution, startup log formatting, and Hub status reporting.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  formatChannelsStartupLog,
  isExternalChannelSpec,
  parseChannelSpec,
  resolveNodeChannels,
} from "./node-channels";

const tempDirs: string[] = [];
const openServers: Server[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "anet-channels-6387-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length) {
    const s = openServers.pop()!;
    await new Promise<void>((done) => s.close(() => done()));
  }
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("#6387 node channels resolution & formatting", () => {
  test("1) config.json with ['server:commhub'] stays consistent across runtime, startup log, and Hub report", () => {
    const resolved = resolveNodeChannels({ configChannels: ["server:commhub"] });
    expect(resolved).toEqual({
      source: "config",
      effectiveChannels: ["server:commhub"],
      externalChannels: ["server:commhub"],
      bridgeChannelSpecs: [],
    });

    const logText = formatChannelsStartupLog({
      externalChannels: resolved.externalChannels,
      telegramDirs: [],
      feishuDirs: [],
    });
    expect(logText).toBe("server:commhub");
    expect(logText).not.toContain("(none)");
    expect(JSON.stringify(resolved.effectiveChannels)).toBe('["server:commhub"]');
  });

  test("2) multi-channel config preserves external specs and splits local IM bridges cleanly", () => {
    const resolved = resolveNodeChannels({
      configChannels: [
        "server:commhub",
        "plugin:telegram@claude-plugins-official",
        "telegram:/opt/bots/tg",
        "feishu:/opt/bots/fs",
        "server:commhub", // duplicate ignored
        "  ", // blank ignored
      ],
    });
    expect(resolved.source).toBe("config");
    expect(resolved.effectiveChannels).toEqual([
      "server:commhub",
      "plugin:telegram@claude-plugins-official",
      "telegram:/opt/bots/tg",
      "feishu:/opt/bots/fs",
    ]);
    expect(resolved.externalChannels).toEqual([
      "server:commhub",
      "plugin:telegram@claude-plugins-official",
    ]);
    expect(resolved.bridgeChannelSpecs).toEqual([
      "telegram:/opt/bots/tg",
      "feishu:/opt/bots/fs",
    ]);

    const logText = formatChannelsStartupLog({
      externalChannels: resolved.externalChannels,
      telegramDirs: ["/opt/bots/tg"],
      feishuDirs: ["/opt/bots/fs"],
    });
    expect(logText).toBe(
      "server:commhub, plugin:telegram@claude-plugins-official, telegram(/opt/bots/tg), feishu(/opt/bots/fs)",
    );
  });

  test("3) unconfigured, null, non-array, and empty array yield empty list and '(none)' log", () => {
    for (const raw of [undefined, null, [], "server:commhub", 123, ["", "   ", 42]]) {
      const resolved = resolveNodeChannels({ configChannels: raw });
      expect(resolved).toEqual({
        source: "none",
        effectiveChannels: [],
        externalChannels: [],
        bridgeChannelSpecs: [],
      });
      expect(formatChannelsStartupLog({ externalChannels: resolved.externalChannels })).toBe("(none)");
      expect(JSON.stringify(resolved.effectiveChannels)).toBe("[]");
    }
  });

  test("4) CLI (--channel) > ENV (ANET_CHANNELS) > config.json override precedence", () => {
    // ENV overrides config.json
    const envWin = resolveNodeChannels({
      configChannels: ["feishu:/opt/fs"],
      envChannels: "server:commhub, plugin:foo@bar, server:commhub",
    });
    expect(envWin).toEqual({
      source: "env",
      effectiveChannels: ["server:commhub", "plugin:foo@bar"],
      externalChannels: ["server:commhub", "plugin:foo@bar"],
      bridgeChannelSpecs: [],
    });

    // Empty ANET_CHANNELS explicitly clears config.json channels
    const envClear = resolveNodeChannels({
      configChannels: ["server:commhub"],
      envChannels: "   ",
    });
    expect(envClear).toEqual({
      source: "env",
      effectiveChannels: [],
      externalChannels: [],
      bridgeChannelSpecs: [],
    });

    // CLI overrides both ENV and config.json (including external server:* specs)
    const cliWin = resolveNodeChannels({
      configChannels: ["feishu:/opt/fs"],
      envChannels: "telegram:/opt/tg",
      cliChannels: ["server:commhub", "telegram:/opt/override"],
    });
    expect(cliWin).toEqual({
      source: "cli",
      effectiveChannels: ["server:commhub", "telegram:/opt/override"],
      externalChannels: ["server:commhub"],
      bridgeChannelSpecs: ["telegram:/opt/override"],
    });
  });

  test("5) parseChannelSpec validates external and local channel specs cleanly", () => {
    expect(isExternalChannelSpec("server:commhub")).toBe(true);
    expect(isExternalChannelSpec("plugin:telegram@official")).toBe(true);
    expect(isExternalChannelSpec("telegram:/opt/tg")).toBe(false);

    expect(parseChannelSpec("server:commhub")).toEqual({
      type: "server",
      path: "commhub",
      raw: "server:commhub",
    });
    expect(parseChannelSpec("telegram:~/tg", (p) => p.replace(/^~/, "/home/testuser"))).toEqual({
      type: "telegram",
      path: "/home/testuser/tg",
      raw: "telegram:~/tg",
    });
    expect(parseChannelSpec("feishu")).toEqual({ type: "feishu", raw: "feishu" });

    for (const bad of ["", "   ", "server:", "plugin:", ":commhub", "telegram:"]) {
      expect(() => parseChannelSpec(bad)).toThrow(/invalid channel spec/);
    }
  });

  test("6) real agent-node boot prints 'channels: server:commhub' and reports identical channels to Hub (plus CLI/ENV overrides)", async () => {
    if (process.platform === "win32") return;

    const reportedPayloads: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        try {
          const parsed = raw ? JSON.parse(raw) : {};
          if (req.url?.includes("/api/register") || req.url?.includes("/api/status")) {
            reportedPayloads.push(parsed);
          } else if (parsed?.method === "tools/call" && parsed?.params?.name === "report_status") {
            reportedPayloads.push(parsed.params.arguments ?? {});
          }
        } catch {}
        if (req.url?.includes("/api/auth/me")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, network_id: "net_test" }));
          return;
        }
        if (req.url?.includes("/api/events")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(": ok\n\n");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, id: "mock", tasks: [], messages: [] }));
      });
    });
    openServers.push(server);
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind mock hub");
    const hubUrl = `http://127.0.0.1:${addr.port}`;

    const cliPath = resolve(import.meta.dir, "../cli.ts");

    async function bootAndCapture(params: {
      configChannels?: unknown;
      env?: Record<string, string>;
      extraArgs?: string[];
    }): Promise<{ stdout: string; stderr: string; reportedChannels: string | undefined }> {
      reportedPayloads.length = 0;
      const dir = makeTmpDir();
      const nodeDir = join(dir, ".anet", "nodes", "ch-test");
      const cfgPath = join(nodeDir, "config.json");
      const logDir = join(nodeDir, "logs");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(nodeDir, { recursive: true });
      const cfg: Record<string, unknown> = {
        alias: "ch-test",
        runtime: "claude-agent-sdk",
        hub: hubUrl,
        token: "ntok_00000000000000000000000000000000",
        ...(params.configChannels !== undefined ? { channels: params.configChannels } : {}),
      };
      writeFileSync(cfgPath, JSON.stringify(cfg), "utf8");

      const child = Bun.spawn(
        [
          process.execPath,
          cliPath,
          "--config", cfgPath,
          "--hub", hubUrl,
          "--log-dir", logDir,
          ...(params.extraArgs ?? []),
        ],
        {
          cwd: dir,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: dir,
            ANET_DISABLE_INSTANCE_LOCK: "1",
            ...(params.env ?? {}),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      let stdout = "";
      let stderr = "";
      const decoder = new TextDecoder();
      const readLoop = async (stream: ReadableStream<Uint8Array>, target: "out" | "err") => {
        const reader = stream.getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            const text = decoder.decode(value, { stream: true });
            if (target === "out") stdout += text;
            else stderr += text;
          }
        } catch {}
      };
      const outPromise = readLoop(child.stdout, "out");
      const errPromise = readLoop(child.stderr, "err");

      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        if (stdout.includes("  channels:") && reportedPayloads.some((p) => typeof p.channels === "string")) {
          break;
        }
        await Bun.sleep(50);
      }
      child.kill("SIGTERM");
      await Promise.race([child.exited, Bun.sleep(2_000)]);
      try { child.kill("SIGKILL"); } catch {}
      await Promise.allSettled([outPromise, errPromise]);

      const reported = reportedPayloads.find((p) => typeof p.channels === "string")?.channels as string | undefined;
      return { stdout, stderr, reportedChannels: reported };
    }

    // 6a: config.json with ["server:commhub"] -> startup log shows "channels: server:commhub", Hub gets '["server:commhub"]'
    const caseA = await bootAndCapture({ configChannels: ["server:commhub"] });
    expect(caseA.stdout).toContain("  channels: server:commhub");
    expect(caseA.stdout).not.toContain("channels: (none)");
    expect(caseA.reportedChannels).toBe('["server:commhub"]');

    // 6b: ANET_CHANNELS overrides config.json
    const caseB = await bootAndCapture({
      configChannels: ["server:commhub"],
      env: { ANET_CHANNELS: "server:commhub,plugin:demo@v1" },
    });
    expect(caseB.stdout).toContain("  channels: server:commhub, plugin:demo@v1");
    expect(caseB.reportedChannels).toBe('["server:commhub","plugin:demo@v1"]');

    // 6c: CLI --channel overrides both ANET_CHANNELS and config.json (without crashing on server:commhub!)
    const caseC = await bootAndCapture({
      configChannels: ["plugin:old@v1"],
      env: { ANET_CHANNELS: "plugin:env@v1" },
      extraArgs: ["--channel", "server:commhub"],
    });
    expect(caseC.stdout).toContain("  channels: server:commhub");
    expect(caseC.reportedChannels).toBe('["server:commhub"]');

    // 6d: Empty config channels -> startup log shows "channels: (none)", Hub gets "[]"
    const caseD = await bootAndCapture({ configChannels: [] });
    expect(caseD.stdout).toContain("  channels: (none)");
    expect(caseD.reportedChannels).toBe("[]");

    // Static check: cli.ts uses resolveNodeChannels & formatChannelsStartupLog
    const cliSrc = readFileSync(cliPath, "utf8");
    expect(cliSrc).toContain("resolveNodeChannels(");
    expect(cliSrc).toContain("formatChannelsStartupLog(");
  }, 30_000);
});
