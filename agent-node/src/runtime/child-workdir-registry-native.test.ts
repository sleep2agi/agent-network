import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
// Runs on the native Windows, macOS and Linux CI jobs: real files, no platform injection
// except where a test says so.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptedChild, readWorkdirRegistry, writeAdoptedChild } from "./adopt-registry";
import { childWorkDirFor, forgetChildWorkdir, recordChildWorkdir } from "./child-workdir";

function withRoot(run: (root: string, file: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "child-registry-"));
  mkdirSync(join(root, ".anet"), { mode: 0o700 });
  try { run(root, join(root, ".anet", "child-workdirs.json")); }
  finally { rmSync(root, { recursive: true, force: true }); }
}
const ADOPTED = { adopted: true as const, request_id: "r", node_id: "n", workdir: "/w", nodeDir: "/w/n", launch_mode: "bare" as const };

test("a second child, then start/stop/delete lookups, work on this platform", () => withRoot((root, file) => {
  const first = join(root, "first"), second = join(root, "second");
  mkdirSync(first); mkdirSync(second);
  recordChildWorkdir(root, "first", first);
  recordChildWorkdir(root, "second", second); // reads what the first call wrote
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ first, second });
  expect(adoptedChild(root, "first")).toBeNull(); // start-daemon and stop-daemon ask this first
  expect(childWorkDirFor(root, "second")).toBe(second);
  forgetChildWorkdir(root, "first");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ second });
}));

test("a registry that is not a regular file is refused", () => withRoot((root, file) => {
  mkdirSync(file);
  expect(() => readWorkdirRegistry(root)).toThrow("adopt_registry_unsafe");
}));

test("without an owner check, adopted entries are refused", () => withRoot((root, file) => {
  writeFileSync(file, JSON.stringify({ plain: "/w" }), { mode: 0o600 });
  expect(readWorkdirRegistry(root, "win32").plain).toBe("/w");
  for (const entry of [ADOPTED, null, 1, ["/w"]]) {
    writeFileSync(file, JSON.stringify({ plain: "/w", other: entry }), { mode: 0o600 });
    expect(() => readWorkdirRegistry(root, "win32")).toThrow("adopt_registry_unsafe");
  }
}));

test.skipIf(process.platform !== "win32")("Windows still refuses to write an adopted child", () => withRoot((root) => {
  expect(() => writeAdoptedChild(root, "a", ADOPTED)).toThrow("adopt_registry_unsafe");
}));

test.skipIf(process.platform === "win32")("POSIX keeps the mode, symlink and adopted-entry rules", () => withRoot((root, file) => {
  writeAdoptedChild(root, "a", ADOPTED);
  expect(adoptedChild(root, "a")?.node_id).toBe("n");
  for (const mode of [0o620, 0o602, 0o666]) {
    chmodSync(file, mode);
    expect(() => readWorkdirRegistry(root)).toThrow("adopt_registry_unsafe");
  }
  rmSync(file);
  writeFileSync(join(root, "elsewhere.json"), "{}", { mode: 0o600 });
  symlinkSync(join(root, "elsewhere.json"), file);
  expect(() => readWorkdirRegistry(root)).toThrow("adopt_registry_unsafe");
}));

// #3828. Exercise the actual native filesystem and process table with a private child registry.
async function waitReady(child: ChildProcess) {
  const ready = await Promise.race([
    once(child.stdout!, "data").then(([text]) => text.toString().trim()),
    once(child, "exit").then(() => "exited"),
  ]);
  expect(ready).toBe("ready");
}

test.skipIf(!["darwin", "linux"].includes(process.platform))(
  "registered child workdir resolves a real bridge, serve and TUI launch on this host",
  async () => {
    const { inspectLaunchHealth, LAUNCH_HEALTH_FILE, liveLaunchResidue } = await import("./opencode-copresence/launcher-health");
    const { renderAttachRecordShell } = await import("./opencode-copresence/attach-tui");
    const root = mkdtempSync(join(tmpdir(), "child-launch-"));
    const dir = join(root, "anet 节点");
    const path = join(dir, "config.json"), attach = join(dir, "opencode-attach.json");
    const script = join(dir, "attach.sh"), worker = join(dir, "worker.ts");
    const q = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    const generation = "ses_3828";
    const launchedAt = Date.now();
    const children: ChildProcess[] = [];
    const start = (bin: string, args: string[]) => {
      const child = spawn(bin, args, { stdio: ["pipe", "pipe", "inherit"] });
      children.push(child);
      return child;
    };
    try {
      mkdirSync(join(root, ".anet"), { mode: 0o700 });
      mkdirSync(dir, { mode: 0o700 });
      recordChildWorkdir(root, "test3828", dir);
      const registered = childWorkDirFor(root, "test3828");
      expect(registered).toBe(dir);
      writeFileSync(path, "{}", { mode: 0o600 });
      writeFileSync(worker, [
        'import { publishLaunchHealth } from ' + JSON.stringify(join(import.meta.dir, "opencode-copresence/launcher-health.ts")) + ';',
        'if (process.argv.includes("--config")) {',
        '  const child = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore" });',
        '  publishLaunchHealth(import.meta.dir, "ses_3828", child.pid);',
        '}',
        'console.log("ready"); process.stdin.resume();',
      ].join("\n"));
      const bridge = start(process.execPath, [worker, "--config", path]);
      await waitReady(bridge);
      writeFileSync(script, ["set -eu", ...renderAttachRecordShell(attach, generation),
        "exec " + q(process.execPath) + " " + q(worker) + " --server http://127.0.0.1:2222 --session " + generation,
      ].join("\n"));
      const tui = start("/bin/bash", [script]);
      await waitReady(tui);
      expect(inspectLaunchHealth(registered, path, launchedAt)).toEqual({ ok: true, bridgePid: bridge.pid! });
      const healthPath = join(dir, LAUNCH_HEALTH_FILE);
      const record = JSON.parse(readFileSync(healthPath, "utf8"));
      expect(Object.keys(record.bridge).sort()).toEqual(["parent", "pid", "state", "ticks"]);
      expect(liveLaunchResidue(registered, path).alive.map(e => e.role)).toEqual(["bridge", "serve", "tui"]);
      writeFileSync(healthPath, JSON.stringify({ ...record, serveOwnership: "shared" }));
      expect(inspectLaunchHealth(registered, path, launchedAt).ok).toBe(true);
      expect(liveLaunchResidue(registered, path).alive.map(e => e.role)).toEqual(["bridge", "tui"]);
      const ui = JSON.parse(readFileSync(attach, "utf8"));
      writeFileSync(attach, JSON.stringify({ ...ui, startTicks: Number(ui.startTicks) + 1 }));
      expect(inspectLaunchHealth(registered, path, launchedAt).ok).toBe(false);
      expect(liveLaunchResidue(registered, path).alive.map(e => e.role)).toEqual(["bridge"]);
    } finally {
      for (const child of children) {
        if (child.exitCode === null && !child.signalCode) {
          const exited = once(child, "exit");
          child.kill("SIGKILL");
          await exited;
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 10000,
);

// #3828: verify real Darwin socket and executable metadata independently
// of the mocked provider. Only the package authority is a fixture here.
test.skipIf(process.platform !== "darwin")("macOS binds only the pinned executable behind a private child listener", async () => {
  const { execFileSync } = await import("node:child_process");
  const { statSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const { observeHostSharedServe } = await import("./opencode-host-shared-observer");
  const { darwinExecutable } = await import("./opencode-host-shared-darwin");
  const { bindHostSharedServeGeneration } = await import("./opencode-host-shared-generation");
  const { OPENCODE_V2_PIN } = await import("./opencode-versions");
  const root = mkdtempSync(join(tmpdir(), "registered child-"));
  const binary = join(root, "opencode");
  let child: ChildProcess | undefined;
  try {
    execFileSync("/usr/bin/clang", ["-x", "c", "-", "-o", binary], {
      timeout: 15000, input: [
        "#include <netinet/in.h>", "#include <unistd.h>", "#include <stdio.h>",
        "int main(void) {",
        "  struct sockaddr_in addr = {0}; socklen_t len = sizeof(addr);",
        "  addr.sin_family = AF_INET; addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);",
        "  int fd = socket(AF_INET, SOCK_STREAM, 0);",
        "  if (fd < 0 || bind(fd, (void*)&addr, len) || listen(fd, 1) || getsockname(fd, (void*)&addr, &len)) return 2;",
        '  printf("%d\\n", ntohs(addr.sin_port)); fflush(stdout);',
        "  getchar(); return 0;",
        "}",
      ].join("\n"),
    });
    child = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"] });
    const port = await Promise.race([once(child.stdout!, "data").then(([data]) => Number(data)), once(child, "exit").then(() => 0)]);
    expect(port).toBeGreaterThan(0);
    const o = observeHostSharedServe("http://127.0.0.1:" + port);
    if (!o.ok) throw new Error("listener refused: " + o.reason);
    const evidence = o.processEvidence;
    expect(evidence.pid).toBe(child.pid!);
    expect(evidence.uid).toBe(process.getuid!());
    const st = statSync(binary, { bigint: true });
    const identity = { dev: String(st.dev), ino: String(st.ino), size: String(st.size) };
    expect(darwinExecutable(evidence.pid)).toMatchObject(identity);
    const digest = () => createHash("sha256").update(readFileSync(binary)).digest("hex");
    const binaryFile = { ...identity, size: Number(st.size), sha256: digest() };
    const pinned = { binary, binaryFile, generation: "v2" as const, expectedVersion: OPENCODE_V2_PIN };
    const trust = { attest: () => pinned, revalidate: () => expect(digest()).toBe(binaryFile.sha256) };
    const result = bindHostSharedServeGeneration(evidence, "v2", trust);
    if (!result.ok) throw new Error("binding refused: " + result.reason);
    expect(result.proof).toMatchObject(identity);
    expect(bindHostSharedServeGeneration({ ...evidence, listenInode: "stale" }, "v2", trust))
      .toEqual({ ok: false, reason: "observation_drift" });
    const exited = once(child, "exit");
    child.stdin!.end();
    await exited;
    expect(observeHostSharedServe(evidence.url).ok).toBe(false);
  } finally {
    if (child && child.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
