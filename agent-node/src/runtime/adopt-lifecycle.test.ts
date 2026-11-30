import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeAdoptedChild, adoptedChild, forgetAdoptedChild, refreshAdoptedChild } from "./adopt-registry.js";
import { handleAdoptedLifecycle } from "./adopt-lifecycle.js";
import { privateSocket } from "./adopt-launch-evidence.js";
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
function fixture(bound = true) {
  const home = mkdtempSync(join(tmpdir(), "adopt-lifecycle-")); roots.push(home);
  const workdir = join(home, "manual"), workDir = join(home, "daemon"), nodeDir = join(workdir, ".anet/nodes/fixture");
  mkdirSync(nodeDir, { recursive: true, mode: 0o700 }); mkdirSync(workDir);
  writeFileSync(join(nodeDir, "config.json"), JSON.stringify({ node_id: "n_fixture", alias: "fixture", network_id: "net_fixture", hub: "http://127.0.0.1:9999" }), { mode: 0o600 });
  writeAdoptedChild(workDir, "fixture", { adopted: true, request_id: "adopt_fixture", node_id: "n_fixture", workdir, nodeDir, launch_mode: "tmux" });
  const calls: any[] = [];
  const deps = { home, workDir, hubUrl: "http://127.0.0.1:9999", networkId: "net_fixture", adoptRoots: [home], uid: process.getuid!(), daemonEnv: {}, warn: () => {},
    callCommHub: async (name: string, args: any) => { calls.push({ name, args }); return name === "list_my_children" ? { ok: true, children: bound ? [{ managed: "adopted", child_node_id: "n_fixture", alias: "fixture" }] : [] } : { ok: true }; } };
  return { deps, calls };
}
test("local registry without active Hub binding cannot stop", async () => {
  const f = fixture(false);
  expect(await handleAdoptedLifecycle({ request_id: "stop_fixture", child_node_id: "n_fixture", child_alias: "fixture", action: "stop" }, f.deps)).toBe(true);
  expect(f.calls.at(-1).args).toEqual({ request_id: "stop_fixture", status: "stop_failed", error: "adopt_active_binding_required" });
});
test("inferred tmux launch_mode without live evidence cannot start", async () => {
  const f = fixture();
  await handleAdoptedLifecycle({ request_id: "start_fixture", child_node_id: "n_fixture", child_alias: "fixture", action: "start" }, f.deps);
  expect(f.calls.at(-1).args.error).toBe("adopt_start_evidence_missing");
});
test("registration-only entries never reach process control", async () => {
  const f = fixture();
  const { launch_mode, ...entry } = adoptedChild(f.deps.workDir, "fixture")!;
  expect(launch_mode).toBe("tmux");
  writeFileSync(join(f.deps.workDir, ".anet", "child-workdirs.json"), JSON.stringify({ fixture: {
    ...entry, binding_mode: "registration_only", configPath: join(entry.nodeDir, "config.json"),
  } }));
  for (const action of ["start", "stop"] as const) {
    expect(await handleAdoptedLifecycle({ request_id: `${action}_fixture`, child_node_id: "n_fixture", child_alias: "fixture", action }, f.deps)).toBe(true);
    expect(f.calls.at(-1)).toEqual({ name: `ack_${action}_request`, args: {
      request_id: `${action}_fixture`, status: `${action}_failed`, error: "adopt_registration_only",
    } });
  }
});
test("default tmux socket is refused before any command", () => {
  expect(() => privateSocket(`/tmp/tmux-${process.getuid!()}/default`, process.getuid!())).toThrow("adopt_explicit_private_socket_required");
});
test("late startup evidence cannot resurrect revocation or replace a new request", () => {
  const f = fixture(), old = adoptedChild(f.deps.workDir, "fixture")!;
  forgetAdoptedChild(f.deps.workDir, "fixture", old.request_id);
  expect(() => refreshAdoptedChild(f.deps.workDir, "fixture", old)).toThrow("adopt_binding_revoked_during_start");
  expect(adoptedChild(f.deps.workDir, "fixture")).toBeNull();
  writeAdoptedChild(f.deps.workDir, "fixture", { ...old, request_id: "replacement" });
  expect(() => refreshAdoptedChild(f.deps.workDir, "fixture", old)).toThrow("adopt_binding_revoked_during_start");
  expect(adoptedChild(f.deps.workDir, "fixture")?.request_id).toBe("replacement");
});

test("the Hub is told which variable could not be reproduced, never a path or an OS error", async () => {
  const { lifecycleError } = await import("./adopt-lifecycle.js");
  expect(lifecycleError(Error("adopt_env_not_reproducible:ANET_LAUNCHED_BY_CLI_VERSION"))).toBe("adopt_env_not_reproducible:ANET_LAUNCHED_BY_CLI_VERSION");
  expect(lifecycleError(Error("adopt_start_timeout"))).toBe("adopt_start_timeout");
  expect(lifecycleError(Error("adopted_node_delete_unsupported"))).toBe("adopted_node_delete_unsupported");
  expect(lifecycleError(Error("ENOENT: no such file or directory, open '/home/someone/.anet/x'"))).toBe("adopt_lifecycle_verification_failed");
  expect(lifecycleError(undefined)).toBe("adopt_lifecycle_verification_failed");
  expect(lifecycleError(Error("adopt_local_verification_failed"))).toBe("adopt_lifecycle_verification_failed");
});
