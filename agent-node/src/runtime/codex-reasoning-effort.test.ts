import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveNodeCodexHome } from "../codex-home-enforce.js";
import { syncReasoningEffortToCodexHome } from "./codex-reasoning-effort.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("#7027 syncReasoningEffortToCodexHome", () => {
  test("skips without throwing or touching shared ~/.codex/config.toml when codexHome is null", () => {
    const root = makeTempDir("anet-7027-null-");
    const nodeDir = join(root, "node");
    const sharedCodexDir = join(root, ".codex");
    mkdirSync(nodeDir, { recursive: true });
    mkdirSync(sharedCodexDir, { recursive: true });
    const sharedToml = join(sharedCodexDir, "config.toml");
    writeFileSync(sharedToml, 'model = "gpt-5.4"\n', "utf8");

    const { codexHome, source } = resolveNodeCodexHome({
      nodeDir,
      config: { runtime: "codex-app-server", flags: { modelReasoningEffort: "persistent" } },
      exists: existsSync,
    });
    expect(codexHome).toBeNull();
    expect(source).toBe("none");

    let writeCalled = false;
    const res = syncReasoningEffortToCodexHome(codexHome, "persistent", () => {
      writeCalled = true;
    });
    expect(res).toEqual({ written: false, reason: "no_codex_home" });
    expect(writeCalled).toBe(false);
    expect(syncReasoningEffortToCodexHome(null, "high")).toEqual({
      written: false,
      reason: "no_codex_home",
    });
    expect(syncReasoningEffortToCodexHome("   ", "high")).toEqual({
      written: false,
      reason: "no_codex_home",
    });
    expect(readFileSync(sharedToml, "utf8")).toBe('model = "gpt-5.4"\n');
    expect(existsSync(join(nodeDir, "config.toml"))).toBe(false);
  });

  test("writes model_reasoning_effort into dedicated <codexHome>/config.toml when codexHome is non-empty", () => {
    const root = makeTempDir("anet-7027-own-");
    const nodeDir = join(root, "node");
    const dedicatedHome = join(root, "custom-codex-home");
    mkdirSync(nodeDir, { recursive: true });
    mkdirSync(dedicatedHome, { recursive: true });
    const tomlPath = join(dedicatedHome, "config.toml");
    writeFileSync(tomlPath, 'model = "gpt-5.4"\n\n[mcp_servers.commhub]\nurl = "http://127.0.0.1:41234/mcp"\n', "utf8");

    const { codexHome, source } = resolveNodeCodexHome({
      nodeDir,
      config: { runtime: "codex-app-server", codexHome: dedicatedHome, flags: { modelReasoningEffort: "high" } },
      exists: existsSync,
    });
    expect(codexHome).toBe(dedicatedHome);
    expect(source).toBe("config.codexHome");

    const res = syncReasoningEffortToCodexHome(codexHome, "high");
    expect(res).toEqual({ written: true, path: tomlPath });
    const content = readFileSync(tomlPath, "utf8");
    expect(content).toContain('model_reasoning_effort = "high"');
    expect(content).toContain('[mcp_servers.commhub]');

    expect(syncReasoningEffortToCodexHome(codexHome, "persistent")).toEqual({ written: true, path: tomlPath });
    expect(readFileSync(tomlPath, "utf8")).toContain('model_reasoning_effort = "persistent"');
  });

  test("skips writing when effort is not a valid reasoning effort value", () => {
    const dedicatedHome = makeTempDir("anet-7027-invalid-");
    expect(syncReasoningEffortToCodexHome(dedicatedHome, "not-a-tier")).toEqual({
      written: false,
      reason: "invalid_effort",
    });
    expect(existsSync(join(dedicatedHome, "config.toml"))).toBe(false);
  });

  test("cli.ts routes processConfigUpdate codex-app-server effort sync through syncReasoningEffortToCodexHome", () => {
    const cliSource = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");
    expect(cliSource).toContain("syncReasoningEffortToCodexHome(codexHome, effort)");
    expect(cliSource).not.toContain("applyReasoningEffortToCodexHome(codexHome, effort)");
  });
});
