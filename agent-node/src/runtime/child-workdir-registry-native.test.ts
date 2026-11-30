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
