import { expect, test } from "bun:test";
import { darwinHealthProbe, parseDarwinLaunchRow } from "./darwin-health";
import { mkdtempSync, readFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logLaunchFailure, validateLaunchHealth } from "./launcher-health";

const stamp = "Mon Jan  2 03:04:05 2023";
const config = "/private/tmp/节点 A/config.json";
const line = (pid: number, parent: number, command: string) =>
  " " + pid + " " + parent + " 501 S+ " + stamp + "  " + command + "\n";

test("Darwin launch checks bind owner, start stamp, full config and post-exec session", () => {
  const bridge = line(41, 1, "node bridge.js --config " + config + " --run");
  const serve = line(42, 41, "opencode serve --port 2222");
  const tui = line(43, 1, "opencode --server http://127.0.0.1:2222 --session ses_abc");
  const ticks = String(Date.UTC(2023, 0, 2, 3, 4, 5) / 1000);
  const record = { version: 1 as const, generation: "ses_abc", writtenAt: 10,
    bridge: { pid: 41, parent: 1, ticks, state: "S" },
    serve: { pid: 42, parent: 41, ticks, state: "S" } };
  const attach = { gen: "ses_abc", pid: 43, startTicks: Number(ticks) };
  function inspect(b = bridge, s = serve, t = tui) {
    const probe = darwinHealthProbe(config, pid =>
      parseDarwinLaunchRow(pid === 41 ? b : pid === 42 ? s : t, pid), 501);
    return validateLaunchHealth(record, attach, config, 9, probe);
  }
  expect(inspect()).toEqual({ ok: true, bridgePid: 41 });
  expect(inspect(bridge.replace("501", "502")).ok).toBe(false);
  expect(inspect(bridge.replace(" S+", " Z")).ok).toBe(false);
  expect(inspect(bridge.replace("41 ", "51 ")).ok).toBe(false);
  expect(inspect(bridge.replace("03:04:05", "03:04:06")).ok).toBe(false);
  expect(inspect(bridge.replace(config, config + ".bak")).ok).toBe(false);
  expect(inspect(bridge.replace(config, config + " --config /different")).ok).toBe(false);
  expect(inspect(bridge + bridge).ok).toBe(false);
  expect(inspect(undefined, serve.replace("42 41", "42 45")).ok).toBe(false);
  for (const other of ["bash /tmp/script", "sh -c " + tui, tui.replace("ses_abc", "ses_abcd"), tui.replace("--session ", "--session=")]) {
    expect(inspect(undefined, undefined, other).ok).toBe(false);
  }
});

test("an unsuccessful launch explains the cleanup in the existing node log", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-failed-"));
  try {
    const path = join(dir, "logs", "spawn.log");
    expect(() => logLaunchFailure(dir, "missing log")).not.toThrow();
    mkdirSync(join(dir, "logs"));
    writeFileSync(path, "startup", { mode: 0o600 });
    logLaunchFailure(dir, "bridge config mismatch");
    const log = readFileSync(path, "utf8");
    expect(log.startsWith("startup")).toBe(true);
    expect(log).toContain("before cleanup: bridge config mismatch");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
