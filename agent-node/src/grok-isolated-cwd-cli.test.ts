import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prepareGrokIsolatedCwd, requireGrokIsolatedCwd } from "./grok-isolated-cwd";
import { runGrokAcpTurn } from "./runtime/grok-build-acp/runtime";
import { runtimeErrorReplyText } from "./runtime/unverified-reply-text";

// Exercise the actual CLI gate without starting the daemon or contacting a Hub.
// Keep both the real filesystem helper and ACP transport. Only the binary is fake.
const cli = readFileSync(join(import.meta.dir, "cli.ts"), "utf8");
const start = cli.indexOf("async function processWithGrok(");
const gate = cli.indexOf("const isolatedResult = prepareGrokIsolatedCwd(", start);
const end = cli.indexOf("\n\n", cli.indexOf("const grokCwd =", gate));
const launch = cli.indexOf("await runGrokAcpTurn(", start);
const body = new Bun.Transpiler({ loader: "ts" }).transformSync(
  "function dispatch() {\n" + cli.slice(gate, end) + "\nreturn grokCwd;\n}",
);
const dispatch = new Function("prepareGrokIsolatedCwd", "requireGrokIsolatedCwd", "process",
  "NODE_ID", "ALIAS", "warn", "log", body + "\nreturn dispatch();");

describe("#53 Grok ACP cwd gate", () => {
  let root: string, home: string, project: string, mirror: string, binary: string, marker: string;
  let warnings: string[];
  let calls: number;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "grok-gate-"));
    home = join(root, "home");
    project = join(root, "project");
    mirror = join(home, ".anet", "nodes", "node", "grok-cwd");
    binary = join(root, "fake-grok");
    marker = join(root, "spawns");
    warnings = [];
    calls = 0;
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(project, { mode: 0o700 });
    writeFileSync(join(project, ".mcp.json"), "private project config");
    writeFileSync(join(project, "note"), "keep");
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const marker = __dirname + "/spawns";
fs.writeFileSync(marker + ".spawn-cwd", process.cwd());
fs.appendFileSync(marker, "spawn\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { method, params, id } = JSON.parse(line);
  if (method === "session/new") fs.writeFileSync(marker + ".cwd", params.cwd);
  const result = method === "initialize" ? { authMethods: [{ id: "cached_token" }] }
    : method === "session/new" ? { sessionId: "isolated" }
    : method === "session/prompt" ? { stopReason: "end_turn" } : {};
  if (id != null) console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
`, { mode: 0o755 });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function makeMirror(parentOnly = false) {
    let dir = home;
    for (const part of [".anet", "nodes", "node"]) {
      dir = join(dir, part);
      mkdirSync(dir, { mode: 0o700 });
    }
    if (!parentOnly) mkdirSync(mirror, { mode: 0o700 });
  }

  async function run(nodeId = "node") {
    const cwd = dispatch(
      (opts: Parameters<typeof prepareGrokIsolatedCwd>[0]) => prepareGrokIsolatedCwd({ ...opts, home }),
      requireGrokIsolatedCwd, { cwd: () => project }, nodeId, "alias",
      (msg: string) => warnings.push(msg), () => {},
    );
    calls++;
    return runGrokAcpTurn({ binary, cwd, prompt: "check", drainMs: 0, handshakeTimeoutMs: 2000 });
  }

  async function blocked(failure: string, hint: string, nodeId?: string) {
    const error = await run(nodeId).then(() => null, e => e);
    expect(calls).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(error).toMatchObject({ code: "GROK_CWD_ISOLATION_FAILED", failure });
    const reply = runtimeErrorReplyText("grok", error);
    expect(reply).toContain("未启动 ACP");
    expect(reply).toContain(hint);
    expect(reply).toContain("重试");
    if (failure === "untrusted root") expect(reply).toContain("同组及其他用户不可写（如 chmod 700）");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("[grok] #53 isolated cwd failed (" + failure + "): " + failure + " failed:");
    expect(reply).not.toContain(root);
    expect(reply).not.toMatch(/EACCES|EPERM|unsafe directory|mirror contains|invalid node key/);
  }

  function intact() {
    expect(readFileSync(join(project, ".mcp.json"), "utf8")).toBe("private project config");
    expect(readFileSync(join(project, "note"), "utf8")).toBe("keep");
  }

  test("gate precedes the first ACP call and provides its only cwd", () => {
    expect(start).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(start);
    expect(launch).toBeGreaterThan(end);
    expect(cli.slice(launch, cli.indexOf("onSwitch:", launch))).toContain("cwd: grokCwd,");
  });

  test("even a legacy result with a nonempty fallback path must fail closed", () => {
    for (const result of [
      { cwd: project, isolated: false },
      { cwd: project, isolated: true, failure: "mkdir" },
    ]) {
      expect(() => requireGrokIsolatedCwd(result as unknown as ReturnType<typeof prepareGrokIsolatedCwd>))
        .toThrow("未启动 ACP");
    }
  });

  test("substituted root", async () => {
    makeMirror(true);
    symlinkSync(project, mirror, "dir");
    await blocked("untrusted root", "软链");
    expect(warnings[0]).toEndWith("unsafe directory: " + mirror);
    expect(lstatSync(mirror).isSymbolicLink()).toBe(true);
    intact();
  });

  for (const key of [".", ".."]) {
    test("unsafe node key " + key, async () => {
      await blocked("untrusted root", "节点标识", key);
      expect(warnings[0]).toContain("invalid node key");
      expect(existsSync(join(home, ".anet"))).toBe(false);
      intact();
    });
  }

  test("pre-existing MCP file is never removed or replaced", async () => {
    makeMirror();
    const file = join(mirror, ".mcp.json");
    writeFileSync(file, "local config");
    await blocked("untrusted root", ".mcp.json");
    expect(warnings[0]).toContain("mirror contains .mcp.json");
    expect(readFileSync(file, "utf8")).toBe("local config");
    intact();
  });

  for (const failure of ["mkdir", "readdir userCwd", "readdir isolatedCwd"]) {
    test(failure + " denied", async () => {
      const dir = failure === "mkdir" ? home : failure === "readdir userCwd" ? project : mirror;
      if (dir === mirror) makeMirror();
      chmodSync(dir, failure === "mkdir" ? 0o500 : 0o300);
      try {
        await blocked(failure, failure === "mkdir" ? "写入权限" : "读取");
        expect(warnings[0]).toMatch(/EACCES|EPERM/);
      } finally {
        chmodSync(dir, 0o700);
      }
      intact();
    });
  }

  for (const collision of [false, true]) {
    test("successful isolation, real entry collision=" + collision, async () => {
      if (collision) {
        makeMirror();
        writeFileSync(join(mirror, "note"), "local");
      }
      expect((await run()).stopReason).toBe("end_turn");
      expect(calls).toBe(1);
      expect(readFileSync(marker, "utf8")).toBe("spawn\n");
      expect(readFileSync(marker + ".spawn-cwd", "utf8")).toBe(realpathSync(mirror));
      expect(readFileSync(marker + ".cwd", "utf8")).toBe(mirror);
      expect(existsSync(join(mirror, ".mcp.json"))).toBe(false);
      expect(readFileSync(join(mirror, "note"), "utf8")).toBe(collision ? "local" : "keep");
      expect(warnings).toHaveLength(collision ? 1 : 0);
      intact();
    });
  }
});
