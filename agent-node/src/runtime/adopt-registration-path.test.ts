import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeRegistrationPath, proveRegistrationPath, registrationPathInRoots } from "./adopt-registration-path.js";

test("Windows normalizes drive, case comparison and separators without allowing sibling prefixes", () => {
  expect(normalizeRegistrationPath("e:/anet-nodes/神鸽/", "win32")).toBe("E:\\anet-nodes\\神鸽");
  expect(registrationPathInRoots("e:/ANET-nodes/神鸽", ["E:\\anet-nodes"], "win32")).toBe(true);
  expect(registrationPathInRoots("E:\\anet-nodes-other\\child", ["E:\\anet-nodes"], "win32")).toBe(false);
  expect(registrationPathInRoots("F:\\anet-nodes\\child", ["E:\\anet-nodes"], "win32")).toBe(false);
});

test("Windows rejects ambiguous path syntax and absent or malformed roots", () => {
  for (const value of ["child", "E:child", "\\child", "\\\\host\\share\\child", "\\\\?\\E:\\child", "E:\\nodes\\..\\child", "E:\\nodes\\child.", "E:\\nodes\\child:stream", "E:\\nodes\\NUL.txt"]) {
    expect(normalizeRegistrationPath(value, "win32")).toBeNull();
  }
  expect(registrationPathInRoots("E:\\nodes\\child", [], "win32")).toBe(false);
  expect(registrationPathInRoots("E:\\nodes\\child", ["E:\\nodes", "relative"], "win32")).toBe(false);
});

test("macOS uses case-sensitive lexical containment; filesystem proof is a separate gate", () => {
  expect(registrationPathInRoots("/Users/fixture/nodes/child", ["/Users/fixture/nodes/"], "darwin")).toBe(true);
  expect(registrationPathInRoots("/Users/fixture/nodes/../child", ["/Users/fixture/nodes"], "darwin")).toBe(false);
  expect(registrationPathInRoots("/Users/fixture/NODES/child", ["/Users/fixture/nodes"], "darwin")).toBe(false);
  expect(registrationPathInRoots("nodes/child", ["/Users/fixture"], "darwin")).toBe(false);
});

test.skipIf(process.platform !== "win32" && process.platform !== "darwin")("native proof rejects an actual junction or symlink even when it points inside the roots", () => {
  const root = mkdtempSync(join(realpathSync.native(homedir()), ".anet-adopt-proof-"));
  try {
    const actual = join(root, "real"), alias = join(root, "alias");
    mkdirSync(actual, { mode: 0o700 });
    expect(proveRegistrationPath(actual, true)).toBe(realpathSync.native(actual));
    symlinkSync(actual, alias, process.platform === "win32" ? "junction" : "dir");
    expect(() => proveRegistrationPath(alias, true)).toThrow("adopt_path_not_regular");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);
