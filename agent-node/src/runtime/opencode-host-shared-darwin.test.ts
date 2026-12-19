import { expect, test } from "bun:test";
import { darwinExecutable, darwinListener } from "./opencode-host-shared-darwin.js";
import { observeHostSharedServe } from "./opencode-host-shared-observer.js";

const url = "http://127.0.0.1:4096";
const owner = "p777\0u" + (process.getuid?.() ?? 501) + "\0\n";
const socket = "f7\0tIPv4\0d0xa45670000000abcd\0n127.0.0.1:4096\0\n";
const listener = owner + socket;
const cmd = "p777\0copencode\0\n";
const text = "ftxt\0tREG\0D0x1000004\0s7777\0i9007199254740993\0n/Apps with spaces/opencode\0\n";

test("Darwin observation requires a unique exact listener and a stable opaque device identifier", () => {
  const r = darwinListener(4096, () => listener);
  expect(r).toMatchObject({ ok: true, pid: 777, uid: process.getuid?.() ?? 501 });
  expect(JSON.stringify(r)).not.toContain("a45670000000abcd");
  expect(darwinListener(4096, () => listener + socket)).toEqual({ ok: false, reason: "ambiguous_listener" });
  for (const bad of ["", listener + listener, listener.replace("127.0.0.1", "*"),
    listener.replace("4096", "4097"), listener.replace("IPv4", "IPv6"), listener.replace(/0x\w+/, "0x0"),
    listener.replace("f7", "f7\0f8"), listener.replace("p777", "p1"), listener.slice(0, -1)]) {
    expect(darwinListener(4096, () => bad).ok).toBe(false);
  }
  expect(darwinListener(4096, () => { throw new Error("private diagnostic"); }).ok).toBe(false);
});

test("Darwin executable evidence is the first text mapping with exact integer fields, never any later match", () => {
  expect(darwinExecutable(777, () => cmd + text)).toEqual({
    path: "/Apps with spaces/opencode", dev: "16777220", ino: "9007199254740993", size: "7777",
  });
  for (const bad of [cmd + text.replace("D0x1000004", "D?"), cmd + text.replace("s7777", "s0"),
    cmd + text.replace("/opencode", "/node") + text, cmd + text.replace("REG", "DIR"),
    cmd + text.replace("ftxt", "f1"), cmd.replace("777", "778") + text, cmd + text.replace("n/", "nrelative/")]) {
    expect(darwinExecutable(777, () => bad)).toBeUndefined();
  }
});

test.skipIf(!process.getuid)("Darwin process observation refuses UID, socket, PID and time drift without using procfs", () => {
  function observe(second: string, ticks = "900") {
    let n = 0;
    return observeHostSharedServe(url, {
      platform: "darwin",
      observeDarwinListener: p => darwinListener(p, () => ++n === 1 ? listener : second),
      liveProcess: pid => ({ pid, ticks: n === 1 ? "900" : ticks, state: "R" }),
      readProcFile: () => { throw new Error("no procfs"); },
    });
  }
  expect(observe(listener)).toMatchObject({
    ok: true, processEvidence: { pid: 777, startTicks: 900, diagnostics: { argvContract: "none", argvTail: [] } },
  });
  for (const other of [listener.replace("abcd", "def0"), listener.replace("p777", "p779"),
    listener.replace(/u\d+/, "u" + (process.getuid!() + 1))]) expect(observe(other).ok).toBe(false);
  expect(observe(listener, "901").ok).toBe(false);
});
