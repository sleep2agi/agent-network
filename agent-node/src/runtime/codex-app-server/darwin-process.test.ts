import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readManagedChildIdentity, reclaimOrphanManagedChildren, registerManagedChild, type ManagedChildRecord,
} from "../managed-child-registry";
import { darwinCodexListener, noteDarwinCodexShutdown, verifyDarwinCodexOrphan } from "./darwin-process";

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "anet-codex-")));
  const locks = join(dir, "codex-home", "thread-writer-locks");
  mkdirSync(locks, { recursive: true });
  return { dir, lock: join(locks, "fixture.lock") };
}

test("Darwin requires the recorded owner, orphaned Codex identity and this node's open file", () => {
  const { dir, lock } = fixture();
  const rec: ManagedChildRecord = {
    kind: "codex-app-server", pid: 123, pgrp: 42, startTicks: "T", detached: false,
    ownerBootId: "old", ownerPid: 42, ownerStartTicks: "O", hostBootId: "host", nodeId: "self", recordedAt: 1,
  };
  try {
    const argv = "/bin/codex app-server --listen ws://127.0.0.1:27345";
    const ps = `1 ${process.getuid?.()} ${argv}`;
    const files = `p123\nccodex\nn${lock}\n`;
    const check = (row = ps, open = files, record = rec) => verifyDarwinCodexOrphan(
      record, dir, "self", "host", (file, args) => {
        expect(args.includes("eww")).toBe(false);
        return file === "/bin/ps" ? row : open;
      },
    ).ok;
    expect(check()).toBe(true);
    expect(check(ps.replace(/^1 /, "44 "))).toBe(false);
    expect(check("1 999999 " + argv)).toBe(false);
    expect(check(ps.replace("127.0.0.1", "0.0.0.0"))).toBe(false);
    expect(check(ps.replace("app-server", "exec"))).toBe(false);
    expect(check(ps, files.replace("ccodex", "cnode"))).toBe(false);
    expect(check(ps, files.replace(dir, dir + "-other"))).toBe(false);
    expect(check(ps, "", rec)).toBe(false);
    expect(check(ps, files, { ...rec, nodeId: "other" })).toBe(false);
    expect(check(ps, files, { ...rec, hostBootId: "new" })).toBe(false);
    expect(check(ps, files, { ...rec, detached: true })).toBe(false);
    expect(check(ps, files, { ...rec, kind: "codex-sdk-child" })).toBe(false);
    const listener = (ppid: number, ports = "p456") => darwinCodexListener(123, 27345,
      file => file === "/bin/ps" ? ps.replace(/^1 /, ppid + " ") : ports);
    expect(listener(123)).toBe(456);
    expect(listener(42)).toBeUndefined();
    expect(listener(123, "p456\np567")).toBeUndefined();
    // Normal teardown can close all files before the wrapper exits. Only
    // a fresh proof for this exact native process may be used once.
    const note = (open = files) => noteDarwinCodexShutdown(rec, dir, 42, 27345,
      (file, args) => file === "/bin/ps" ? ps.replace(/^1 /, "42 ") : args.includes("-Fp") ? "p123" : open);
    note("");
    expect(check(ps, "")).toBe(false);
    note();
    expect(check(ps.replace("27345", "27346"), "")).toBe(false);
    note();
    expect(check(ps, "", { ...rec })).toBe(false);
    expect(check(ps, "")).toBe(true);
    expect(check(ps, "")).toBe(false);
    // A previous boot can leave both processes alive. No evidence from a
    // wrapper associated with another owner may authorize this listener.
    const pair = (ownerBootId: string) => verifyDarwinCodexOrphan(
      { ...rec, pid: 456, ownerBootId }, dir, "self", "host", (file, args) => {
        if (file === "/bin/ps") return args.includes("456")
          ? ps.replace("/bin/codex", "/bin/node /bin/codex.js") : ps.replace(/^1 /, "456 ");
        return args.includes("-Fp") ? "p123" : files;
      }, [rec],
    );
    expect(pair("foreign").ok).toBe(true);
    expect(check(ps, "")).toBe(false);
    expect(pair(rec.ownerBootId).ok).toBe(true);
    expect(check(ps, "")).toBe(true);
    expect(check(ps, "")).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Run on the existing macOS runner. A real, disposable writer is orphaned
// by its short-lived parent. It ignores TERM, so only KILL releases flock.
// A hard alarm bounds its lifetime even if the test process is interrupted.
describe.skipIf(process.platform !== "darwin")("macOS native Codex writer", () => {
  test("a verified orphan releases its lock on startup without unlinking the file", async () => {
    const { dir, lock } = fixture();
    try {
      const binary = join(dir, "codex");
      writeFileSync(join(dir, "writer.c"), `
        #include <fcntl.h>
        #include <signal.h>
        #include <sys/file.h>
        #include <unistd.h>
        #include <stdio.h>
        int main(int argc, char **argv) {
          int fd = open(argv[2], O_CREAT | O_RDWR, 0600);
          if (fd < 0 || flock(fd, LOCK_EX | LOCK_NB)) return 2;
          if (argc == 3) return 0;
          signal(SIGTERM, SIG_IGN);
          alarm(20);
          printf("%d\\n", getpid()); fflush(stdout); close(1); close(2);
          for (;;) pause();
        }
      `);
      execFileSync("/usr/bin/cc", ["writer.c", "-o", binary], { cwd: dir, timeout: 15000 });
      const launch = `const {spawn}=require("node:child_process");
        const child=spawn(process.argv[1], ["app-server",process.argv[2],"--listen","ws://127.0.0.1:27123"],
          {stdio:["ignore","pipe","ignore"]});
        // Wait for flock before returning the PID from the immediate child.
        // Bun on macOS can close an inherited pipe when the launcher exits.
        child.stdout.once("data", () => {
          process.stdout.write(String(child.pid));
          child.unref();
        });`;
      const pid = Number(execFileSync("node", ["-e", launch, binary, lock], { encoding: "utf8", timeout: 5000 }).trim());
      expect(pid).toBeGreaterThan(1);
      expect(readManagedChildIdentity(pid)).toBeDefined();
      const record = registerManagedChild(dir, {
        pid, kind: "codex-app-server", detached: false, ownerBootId: "prior",
        ownerPid: 2147483646, ownerStartTicks: "previous", nodeId: "fixture",
      });
      expect(record).not.toBeNull();
      const inode = statSync(lock).ino;
      expect(() => execFileSync(binary, ["check", lock])).toThrow();
      const result = await reclaimOrphanManagedChildren(dir, { nodeId: "fixture", graceMs: 400, warn: console.warn });
      expect(result.reclaimed.map(r => r.pid)).toEqual([pid]);
      expect(result.stillAlive).toHaveLength(0);
      expect(readManagedChildIdentity(pid)).toBeUndefined();
      expect(statSync(lock).ino).toEqual(inode);
      execFileSync(binary, ["check", lock]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
});
