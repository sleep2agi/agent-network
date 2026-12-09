import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { verifyAdoptionLocalIdentity, verifyAdoptionProcess } from "./adopt-local-identity.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "adopt-local-test-")); roots.push(root);
  const home = join(root, "home");
  const workdir = join(home, "project");
  const nodeDir = join(workdir, ".anet/nodes/local-id");
  mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
  const req = { node_id: "n_fixture", alias: "演示节点", network_id: "net_fixture", workdir };
  const configPath = join(nodeDir, "config.json");
  const cfg = { node_id: req.node_id, alias: req.alias, hub: "http://127.0.0.1:9999", network_id: req.network_id };
  const save = (extra = {}) => writeFileSync(configPath, JSON.stringify({ ...cfg, ...extra }), { mode: 0o600 });
  save();
  const opts = { home, hubUrl: cfg.hub, networkId: req.network_id, adoptRoots: [home], uid: process.getuid!(), daemonEnv: {} };
  return { root, home, req, opts, nodeDir, configPath, save };
}
test("default empty adopt_roots refuses", () => {
  const f = fixture();
  expect(() => verifyAdoptionLocalIdentity(f.req, { ...f.opts, adoptRoots: [] })).toThrow("adopt_roots_not_configured");
});
test("exact CJK alias and n_ identity accepted without modifying config", () => {
  const f = fixture();
  expect(verifyAdoptionLocalIdentity(f.req, f.opts).configPath).toBe(f.configPath);
});
test("allowlist escape and marker-carrying daemon refuse", () => {
  const f = fixture();
  expect(() => verifyAdoptionLocalIdentity(f.req, { ...f.opts, adoptRoots: [f.nodeDir] })).toThrow("adopt_workdir_outside_roots");
  expect(() => verifyAdoptionLocalIdentity(f.req, { ...f.opts, daemonEnv: { ANET_NODE_MARKER: "" } })).toThrow("daemon_has_node_marker");
});
test("symlink and group writable config refuse", () => {
  const f = fixture(); chmodSync(f.configPath, 0o660);
  expect(() => verifyAdoptionLocalIdentity(f.req, f.opts)).toThrow("adopt_path_writable_by_others");
  rmSync(f.configPath); symlinkSync(join(f.root, "untrusted"), f.configPath);
  expect(() => verifyAdoptionLocalIdentity(f.req, f.opts)).toThrow("adopt_identity_not_found");
});
test("wrong alias/network/hub and co-presence refuse", () => {
  const f = fixture();
  for (const [extra, error] of [
    [{ alias: "other" }, "adopt_alias_mismatch"],
    [{ network_id: "net_other" }, "adopt_config_network_mismatch"],
    [{ hub: "http://127.0.0.1:9998" }, "adopt_hub_mismatch"],
    [{ codexCopresence: true }, "copresence_adopt_v2"],
    [{ opencodeMode: "copresence" }, "copresence_adopt_v2"],
  ] as const) { f.save(extra); expect(() => verifyAdoptionLocalIdentity(f.req, f.opts)).toThrow(error); }
});
test("process exact config/alias/home and reproducible environment", () => {
  const f = fixture(); const identity = verifyAdoptionLocalIdentity(f.req, f.opts);
  const env = { HOME: f.home, PATH: "/bin", API_KEY: "fixture-only-value" };
  const evidence = { uid: f.opts.uid, cwd: f.req.workdir, argv: ["/usr/bin/agent-node", "--alias", f.req.alias, "--config", f.configPath], env };
  const opts = { uid: f.opts.uid, home: f.home, defaultTmuxSocket: "/tmp/tmux-fixture/default", reproducibleEnv: env };
  expect(verifyAdoptionProcess(identity, evidence, opts)).toBe("bare");
  expect(verifyAdoptionProcess(identity, { ...evidence, env: { ...env, TMUX: `${opts.defaultTmuxSocket},12,0` } }, opts)).toBe("tmux");
  expect(() => verifyAdoptionProcess(identity, { ...evidence, argv: ["node", "unrelated.js", ...evidence.argv.slice(1)] }, opts)).toThrow("adopt_process_argv_mismatch");
  expect(() => verifyAdoptionProcess(identity, { ...evidence, env: { ...env, HOME: "/other" } }, opts)).toThrow("adopt_process_home_mismatch");
  expect(() => verifyAdoptionProcess(identity, { ...evidence, env: { ...env, TMUX: "/other/socket,12,0" } }, opts)).toThrow("adopt_tmux_socket_mismatch");
  expect(() => verifyAdoptionProcess(identity, evidence, { ...opts, reproducibleEnv: { HOME: env.HOME, PATH: env.PATH } })).toThrow("adopt_env_not_reproducible:API_KEY");
});
test("a node started through the CLI carries the CLI's version stamp and is still verified", () => {
  const f = fixture(); const identity = verifyAdoptionLocalIdentity(f.req, f.opts);
  const env = { HOME: f.home, PATH: "/bin" };
  const argv = ["/usr/bin/agent-node", "--alias", f.req.alias, "--config", f.configPath];
  const opts = { uid: f.opts.uid, home: f.home, defaultTmuxSocket: "/tmp/tmux-fixture/default", reproducibleEnv: env };
  const withStamp = (value: string) => ({ uid: f.opts.uid, cwd: f.req.workdir, argv, env: { ...env, ANET_LAUNCHED_BY_CLI_VERSION: value } });
  for (const version of ["2.3.0", "2.3.0-preview.260"]) expect(verifyAdoptionProcess(identity, withStamp(version), opts)).toBe("bare");
  // Only a plain version string is waved through; anything else under that name is still a mismatch.
  for (const bad of ["", "latest", "2.3.0; rm -rf /", "x".repeat(80)]) {
    expect(() => verifyAdoptionProcess(identity, withStamp(bad), opts)).toThrow("adopt_env_not_reproducible:ANET_LAUNCHED_BY_CLI_VERSION");
  }
  // It does not hide another variable that cannot be reproduced.
  expect(() => verifyAdoptionProcess(identity, { ...withStamp("2.3.0"), env: { ...env, ANET_LAUNCHED_BY_CLI_VERSION: "2.3.0", API_KEY: "fixture-only-value" } }, opts))
    .toThrow("adopt_env_not_reproducible:API_KEY");
});
test("a node started through the CLI carries ANET_SCOPED_SECRETS_DELEGATED bound to its own node_id", () => {
  const f = fixture(); const identity = verifyAdoptionLocalIdentity(f.req, f.opts);
  const env = { HOME: f.home, PATH: "/bin" };
  const argv = ["/usr/bin/agent-node", "--alias", f.req.alias, "--config", f.configPath];
  const opts = { uid: f.opts.uid, home: f.home, defaultTmuxSocket: "/tmp/tmux-fixture/default", reproducibleEnv: env };
  const withDelegation = (value: string) => ({ uid: f.opts.uid, cwd: f.req.workdir, argv, env: { ...env, ANET_SCOPED_SECRETS_DELEGATED: value } });
  // Exact node_id binding from `anet node start` is accepted (persists in Linux /proc/<pid>/environ).
  expect(verifyAdoptionProcess(identity, withDelegation(identity.nodeId), opts)).toBe("bare");
  // Polluted or cross-node values still fail closed.
  for (const bad of ["", "1", "n_other_fixture", `${identity.nodeId} `]) {
    expect(() => verifyAdoptionProcess(identity, withDelegation(bad), opts)).toThrow("adopt_env_not_reproducible:ANET_SCOPED_SECRETS_DELEGATED");
  }
  // Never hides another irreproducible variable.
  expect(() => verifyAdoptionProcess(identity, { ...withDelegation(identity.nodeId), env: { ...env, ANET_SCOPED_SECRETS_DELEGATED: identity.nodeId, API_KEY: "fixture-only-value" } }, opts))
    .toThrow("adopt_env_not_reproducible:API_KEY");
});
// Bun 1.3 fs.chmodSync drops setgid/sticky bits, so use the real chmod(1).
const chmodBits = (path: string, mode: number) => { if (spawnSync("chmod", [mode.toString(8), path]).status !== 0) throw new Error("chmod failed"); };
test("#747 sticky group-writable workdir accepted only for the workdir itself", () => {
  const f = fixture(); const anet = join(f.req.workdir, ".anet");
  chmodBits(f.req.workdir, 0o3775);
  expect(verifyAdoptionLocalIdentity(f.req, f.opts).configPath).toBe(f.configPath);
  chmodBits(f.req.workdir, 0o2775);
  expect(() => verifyAdoptionLocalIdentity(f.req, f.opts)).toThrow("adopt_path_writable_by_others");
  chmodBits(f.req.workdir, 0o3775);
  for (const [path, ok] of [[anet, 0o700], [join(anet, "nodes"), 0o700], [f.nodeDir, 0o700], [f.configPath, 0o600]] as const) {
    chmodBits(path, path === f.configPath ? 0o1660 : 0o3775);
    expect(() => verifyAdoptionLocalIdentity(f.req, f.opts)).toThrow("adopt_path_writable_by_others");
    chmodBits(path, ok);
  }
  expect(verifyAdoptionLocalIdentity(f.req, f.opts).configPath).toBe(f.configPath);
  expect(() => verifyAdoptionLocalIdentity(f.req, { ...f.opts, uid: f.opts.uid + 1 })).toThrow("adopt_path_owner_mismatch");
});

// admin 2026-11-10「本来就是同一个，别用链接判断」: same Hub at another URL is proven by the Hub, not by URL text.
import { proveSameHubByToken, withProvenHub } from "./adopt-local-identity.js";
const fakeFetch = (status: number, body: unknown, seen: string[] = []) =>
  (async (url: any, init: any) => { seen.push(`${url} ${init?.headers?.Authorization}`); return new Response(JSON.stringify(body), { status }); }) as unknown as typeof fetch;
test("node on another URL of the same Hub: located with ignoreHub, proven by its own token on the daemon's Hub", async () => {
  const f = fixture(); f.save({ hub: "http://hub.example:9300", token: "ntok_fixture" });
  expect(() => verifyAdoptionLocalIdentity(f.req, { ...f.opts, hubUrl: "https://hub.example" })).toThrow("adopt_hub_mismatch");
  const located = verifyAdoptionLocalIdentity(f.req, { ...f.opts, hubUrl: "https://hub.example", ignoreHub: true });
  const seen: string[] = [];
  const ok = { ok: true, credential: { kind: "node", network_id: f.req.network_id, node_alias: f.req.alias } };
  expect(await proveSameHubByToken(located, f.req, "https://hub.example", fakeFetch(200, ok, seen))).toBe("http://hub.example:9300");
  expect(seen).toEqual(["https://hub.example/api/auth/me Bearer ntok_fixture"]); // only ever the daemon's own Hub
  // once proven, every later check accepts it for this child
  const deps = withProvenHub({ ...f.opts, hubUrl: "https://hub.example" }, { proven_hub: "http://hub.example:9300" });
  expect(verifyAdoptionLocalIdentity(f.req, deps).configPath).toBe(f.configPath);
  expect(withProvenHub(f.opts, {})).toBe(f.opts);
});
test("proof refuses a different Hub, another node's credential, a human token, and an unreachable Hub", async () => {
  const f = fixture(); f.save({ hub: "http://other.example:9300", token: "ntok_fixture" });
  const located = verifyAdoptionLocalIdentity(f.req, { ...f.opts, ignoreHub: true });
  const cred = (c: object) => ({ ok: true, credential: { kind: "node", network_id: f.req.network_id, node_alias: f.req.alias, ...c } });
  await expect(proveSameHubByToken(located, f.req, "https://hub.example", fakeFetch(401, { ok: false }))).rejects.toThrow("adopt_hub_mismatch");
  await expect(proveSameHubByToken(located, f.req, "https://hub.example", fakeFetch(200, cred({ node_alias: "other" })))).rejects.toThrow("adopt_hub_mismatch");
  await expect(proveSameHubByToken(located, f.req, "https://hub.example", fakeFetch(200, cred({ network_id: "net_other" })))).rejects.toThrow("adopt_hub_mismatch");
  await expect(proveSameHubByToken(located, f.req, "https://hub.example", fakeFetch(200, { ok: true, credential: { kind: "user" } }))).rejects.toThrow("adopt_hub_mismatch");
  const down = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
  await expect(proveSameHubByToken(located, f.req, "https://hub.example", down)).rejects.toThrow("adopt_hub_unverifiable");
  f.save({ hub: "http://other.example:9300" }); // no token at all
  const bare = verifyAdoptionLocalIdentity(f.req, { ...f.opts, ignoreHub: true });
  await expect(proveSameHubByToken(bare, f.req, "https://hub.example", fakeFetch(200, cred({})))).rejects.toThrow("adopt_hub_mismatch");
});
test("operator hub_aliases accept a listed URL; invalid aliases are ignored, not fatal", () => {
  const f = fixture(); f.save({ hub: "http://hub.example:9300" });
  expect(verifyAdoptionLocalIdentity(f.req, { ...f.opts, hubUrl: "https://hub.example", hubAliases: ["not a url", 42, "http://hub.example:9300/"] }).configPath).toBe(f.configPath);
  expect(() => verifyAdoptionLocalIdentity(f.req, { ...f.opts, hubUrl: "https://hub.example", hubAliases: ["http://hub.example:9301"] })).toThrow("adopt_hub_mismatch");
});
