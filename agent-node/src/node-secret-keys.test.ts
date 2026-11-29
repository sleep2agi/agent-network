// #1474 — the node reports KEY NAMES only. The load-bearing assertion is that
// no value can escape: every fixture value here is a sentinel, and the test
// fails if any returned string contains it.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectSecretKeys,
  createSecretKeysHintTracker,
  formatConfiguredSecretKeysGuidance,
  prependConfiguredSecretKeysHint,
  SECRET_KEYS_MAX,
} from "./node-secret-keys.js";

const dirs: string[] = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), "anet-secretkeys-")); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch {} } });

test("missing file → no keys, no throw", () => {
  expect(collectSecretKeys(mk())).toEqual([]);
});

test("no node dir → no keys", () => {
  expect(collectSecretKeys(undefined)).toEqual([]);
  expect(collectSecretKeys(null)).toEqual([]);
  expect(collectSecretKeys("")).toEqual([]);
});

test("returns sorted key names, and never a value", () => {
  const d = mk();
  const SENTINEL = "sentinel-value-DO-NOT-REPORT-7c1f";
  writeFileSync(join(d, "secrets.env"), [
    `ZULU_KEY=${SENTINEL}`,
    `ALPHA_KEY=${SENTINEL}`,
    "# a comment",
    `MID_KEY=${SENTINEL}`,
  ].join("\n"));
  const keys = collectSecretKeys(d);
  expect(keys).toEqual(["ALPHA_KEY", "MID_KEY", "ZULU_KEY"]);
  for (const k of keys) expect(k).not.toContain(SENTINEL);
  // Strong form: serialising the whole result must not contain the value.
  expect(JSON.stringify(keys)).not.toContain(SENTINEL);
});

test("reserved keys are skipped (they are not secrets)", () => {
  const d = mk();
  writeFileSync(join(d, "secrets.env"), ["PATH=/usr/bin", "LD_PRELOAD=/x.so", "REAL_SECRET=v"].join("\n"));
  expect(collectSecretKeys(d)).toEqual(["REAL_SECRET"]);
});

test("malformed names are skipped rather than reported", () => {
  const d = mk();
  writeFileSync(join(d, "secrets.env"), ["lower_case=v", "WITH-DASH=v", "OK_KEY=v"].join("\n"));
  expect(collectSecretKeys(d)).toEqual(["OK_KEY"]);
});

test("a symlinked secrets.env is not followed", () => {
  const d = mk();
  const target = mk();
  writeFileSync(join(target, "secrets.env"), "SECRET_KEY=v");
  symlinkSync(join(target, "secrets.env"), join(d, "secrets.env"));
  expect(collectSecretKeys(d)).toEqual([]);
});

test("the list is capped", () => {
  const d = mk();
  const lines: string[] = [];
  for (let i = 0; i < SECRET_KEYS_MAX + 10; i++) lines.push(`KEY_${String(i).padStart(3, "0")}=v`);
  writeFileSync(join(d, "secrets.env"), lines.join("\n"));
  const keys = collectSecretKeys(d);
  expect(keys).toHaveLength(SECRET_KEYS_MAX);
  expect(keys[0]).toBe("KEY_000");
});

test("collects key names from node-secrets.json and merges with secrets.env without leaking values (#5505)", () => {
  const d = mk();
  const SENTINEL = "ghp_sentinel_NEVER_REPORT_9981";
  writeFileSync(join(d, "secrets.env"), `LEGACY_KEY=${SENTINEL}\n`);
  writeFileSync(join(d, "node-secrets.json"), JSON.stringify({
    schema: 1,
    node_id: "n_test",
    network_id: "net_test",
    revision: 1,
    values: {
      GITHUB_TOKEN: SENTINEL,
      PATH: "/evil",
      lower_bad: SENTINEL,
      EMPTY_VAL: "",
      LEGACY_KEY: SENTINEL,
    },
  }));
  const keys = collectSecretKeys(d);
  expect(keys).toEqual(["GITHUB_TOKEN", "LEGACY_KEY"]);
  expect(JSON.stringify(keys)).not.toContain(SENTINEL);
});

test("a symlinked node-secrets.json is not followed", () => {
  const d = mk();
  const target = mk();
  writeFileSync(join(target, "node-secrets.json"), JSON.stringify({ schema: 1, values: { GITHUB_TOKEN: "secret" } }));
  symlinkSync(join(target, "node-secrets.json"), join(d, "node-secrets.json"));
  expect(collectSecretKeys(d)).toEqual([]);
});

test("collects key names inherited from daemon scoped-secrets.json without ever leaking values", () => {
  const root = mk();
  const daemonDir = join(root, "daemon");
  const nodeDir = join(root, "node");
  mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
  mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
  chmodSync(daemonDir, 0o700);
  const SENTINEL_DEFAULT = "sk-daemon-default-NEVER-LEAK-111";
  const SENTINEL_NODE = "ghp_node_override_NEVER_LEAK_222";
  const SENTINEL_OWN = "pat_own_NEVER_LEAK_333";

  writeFileSync(join(daemonDir, "config.json"), JSON.stringify({
    role: "host_supervisor",
    node_id: "n_daemon",
    network_id: "net_1",
  }), { mode: 0o600 });
  writeFileSync(join(daemonDir, "scoped-secrets.json"), JSON.stringify({
    schema: 1,
    daemon_node_id: "n_daemon",
    network_id: "net_1",
    revision: 1,
    defaults: { DAEMON_SHARED_KEY: SENTINEL_DEFAULT },
    nodes: { n_child: { DAEMON_PER_NODE_PAT: SENTINEL_NODE } },
  }), { mode: 0o600 });
  writeFileSync(join(nodeDir, "config.json"), JSON.stringify({
    node_id: "n_child",
    network_id: "net_1",
  }), { mode: 0o600 });
  writeFileSync(join(nodeDir, "secrets-source.json"), JSON.stringify({
    schema: 1,
    daemon_dir: daemonDir,
    daemon_node_id: "n_daemon",
    node_id: "n_child",
    network_id: "net_1",
  }), { mode: 0o600 });
  writeFileSync(join(nodeDir, "node-secrets.json"), JSON.stringify({
    schema: 1,
    node_id: "n_child",
    network_id: "net_1",
    revision: 1,
    values: { S2AGI_GITHUB_PAT: SENTINEL_OWN },
  }), { mode: 0o600 });

  const keys = collectSecretKeys(nodeDir);
  expect(keys).toEqual(["DAEMON_PER_NODE_PAT", "DAEMON_SHARED_KEY", "S2AGI_GITHUB_PAT"]);
  const serialized = JSON.stringify(keys);
  expect(serialized).not.toContain(SENTINEL_DEFAULT);
  expect(serialized).not.toContain(SENTINEL_NODE);
  expect(serialized).not.toContain(SENTINEL_OWN);
});

test("formatConfiguredSecretKeysGuidance returns empty string for no keys and prominent key-only notice otherwise", () => {
  expect(formatConfiguredSecretKeysGuidance([])).toBe("");
  expect(formatConfiguredSecretKeysGuidance(["PATH", "bad-key"])).toBe("");
  const msg = formatConfiguredSecretKeysGuidance(["S2AGI_GITHUB_PAT", "DASHSCOPE_API_KEY", "S2AGI_GITHUB_PAT"]);
  expect(msg).toContain("`DASHSCOPE_API_KEY`、`S2AGI_GITHUB_PAT`");
  expect(msg).toContain("严禁打印");
  expect(msg).toContain("request_secret");
});

test("createSecretKeysHintTracker surfaces once per session, stays silent on unchanged turns, and re-announces on hot changes", () => {
  let liveKeys: string[] = [];
  const tracker = createSecretKeysHintTracker(() => liveKeys);
  // Initially empty → silent
  expect(tracker.nextHint()).toBe("");
  expect(prependConfiguredSecretKeysHint("hello", tracker.nextHint())).toBe("hello");

  // Hot-added secret → announced on next turn
  liveKeys = ["S2AGI_GITHUB_PAT"];
  const h1 = tracker.nextHint();
  expect(h1).toContain("`S2AGI_GITHUB_PAT`");
  expect(prependConfiguredSecretKeysHint("push pr", h1)).toContain("\n\npush pr");

  // Unchanged next turn → 0 bytes overhead
  expect(tracker.nextHint()).toBe("");

  // Another secret hot-added → re-announced with updated list
  liveKeys = ["S2AGI_GITHUB_PAT", "TMAI_API_KEY"];
  const h2 = tracker.nextHint();
  expect(h2).toContain("`S2AGI_GITHUB_PAT`、`TMAI_API_KEY`");

  // All secrets removed → explicit clear notice once, then silent
  liveKeys = [];
  expect(tracker.nextHint()).toContain("已清空");
  expect(tracker.nextHint()).toBe("");
});

test("cli.ts wires secret key name guidance into all runtime prompt paths", () => {
  const cliSrc = readFileSync(new URL("./cli.ts", import.meta.url), "utf8");
  expect(cliSrc).toContain("collectSecretKeys(nodeSecretsDir || NODE_DIR)");
  expect(cliSrc).toContain("currentNodeSecretKeysGuidance()");
  expect(cliSrc).toContain("prependConfiguredSecretKeysHint(task, persistentSecretKeysHint.nextHint())");
  expect(cliSrc).toContain("prependConfiguredSecretKeysHint(task, codexSecretKeysHint.nextHint())");
});
