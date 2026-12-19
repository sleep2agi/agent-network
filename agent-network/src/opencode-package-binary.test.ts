import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import {
  discoverOpencodeForbiddenRoots,
  isolatedV2Retry,
  opencodeVerifierSupportsPlatform,
  resolveAcceptedOpencodePackageBinaryFromPath,
  resolveOpencodePackageBinaryFromPath,
  validateOpencodePackageBinary,
} from "./opencode-package-binary";
import { OPENCODE_V2_PIN } from "./opencode-versions";
import { OPENCODE_BUILTIN_PIN, acceptedOpencodeVersions } from "./opencode-pin";

const PIN = OPENCODE_BUILTIN_PIN;

const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function safeTestBase(): string {
  if (process.platform !== "linux" || process.getuid === undefined) {
    throw new Error("OpenCode package identity tests require Linux uid semantics");
  }
  const userRoot = `/run/user/${process.getuid()}`;
  mkdirSync(userRoot, { recursive: true, mode: 0o700 });
  chmodSync(userRoot, 0o700);
  const base = mkdtempSync(join(userRoot, "anet-opencode-package-test-"));
  cleanup.push(base);
  return base;
}

function makePackage(parent: string, overrides: Record<string, unknown> = {}): {
  root: string;
  binary: string;
  packageJson: string;
} {
  const root = join(parent, "node_modules", "opencode-ai");
  const bin = join(root, "bin");
  const binary = join(bin, "opencode.exe");
  const packageJson = join(root, "package.json");
  mkdirSync(bin, { recursive: true, mode: 0o755 });
  const version = typeof overrides.version === "string" ? overrides.version : PIN;
  writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' ${version}\n`, { mode: 0o755 });
  writeFileSync(packageJson, JSON.stringify({
    name: "opencode-ai",
    version: PIN,
    // The 1.18.1/1.18.34 tarballs spell this with `./`; registry metadata may display
    // the normalized form. The verifier accepts only these equivalent bytes.
    bin: { opencode: "./bin/opencode.exe" },
    ...overrides,
  }), { mode: 0o644 });
  return { root, binary, packageJson };
}

describe("validateOpencodePackageBinary", () => {
  test("accepts only the canonical exact npm package entrypoint", () => {
    const base = safeTestBase();
    const fixture = makePackage(base);
    expect(validateOpencodePackageBinary(fixture.binary, {
      expectedVersion: PIN,
    })).toBe(fixture.binary);
  });

  test("rejects a same-version package impersonator inside the project", () => {
    const project = join(safeTestBase(), "project");
    mkdirSync(project, { mode: 0o700 });
    const fixture = makePackage(project);
    expect(() => validateOpencodePackageBinary(fixture.binary, {
      expectedVersion: PIN,
      forbiddenRoots: [project],
    })).toThrow("project/node-local");
  });

  test("skips a same-version project shim and selects a later trusted package", () => {
    const base = safeTestBase();
    const project = join(base, "project");
    const localBin = join(project, "node_modules", ".bin");
    mkdirSync(localBin, { recursive: true, mode: 0o700 });
    const local = makePackage(join(project, "local-payload"));
    symlinkSync(local.binary, join(localBin, "opencode"));

    const global = makePackage(join(base, "global"));
    const globalBin = join(base, "global", "bin");
    mkdirSync(globalBin, { recursive: true, mode: 0o755 });
    symlinkSync(global.binary, join(globalBin, "opencode"));

    expect(resolveOpencodePackageBinaryFromPath(
      `${localBin}:${globalBin}`,
      { expectedVersion: PIN, forbiddenRoots: [project] },
    )).toBe(global.binary);
  });

  test("rejects a monorepo-root package when invoked from a nested app", () => {
    const base = safeTestBase();
    const repo = join(base, "repo");
    const app = join(repo, "packages", "app");
    const localBin = join(repo, "node_modules", ".bin");
    mkdirSync(repo, { recursive: true, mode: 0o700 });
    writeFileSync(join(repo, "package.json"), JSON.stringify({
      private: true,
      workspaces: ["packages/*"],
    }), { mode: 0o664 });
    mkdirSync(app, { recursive: true, mode: 0o700 });
    mkdirSync(localBin, { recursive: true, mode: 0o700 });
    const local = makePackage(repo);
    symlinkSync(local.binary, join(localBin, "opencode"));

    const global = makePackage(join(base, "global"));
    const globalBin = join(base, "global", "bin");
    mkdirSync(globalBin, { recursive: true, mode: 0o755 });
    symlinkSync(global.binary, join(globalBin, "opencode"));

    const forbiddenRoots = discoverOpencodeForbiddenRoots(app);
    expect(forbiddenRoots).toContain(repo);
    expect(resolveOpencodePackageBinaryFromPath(
      `${localBin}:${globalBin}`,
      { expectedVersion: PIN, forbiddenRoots },
    )).toBe(global.binary);
  });

  test("ordinary 0664 checkout package.json does not abort boundary discovery", () => {
    const project = join(safeTestBase(), "plain-project");
    mkdirSync(project, { mode: 0o700 });
    writeFileSync(join(project, "package.json"), JSON.stringify({
      name: "plain-project",
      private: true,
    }), { mode: 0o664 });
    chmodSync(join(project, "package.json"), 0o664);
    expect(discoverOpencodeForbiddenRoots(project)).toEqual([project]);
  });

  test("accepts both exact registry spellings of bin.opencode", () => {
    const dotted = makePackage(safeTestBase());
    expect(validateOpencodePackageBinary(dotted.binary, {
      expectedVersion: PIN,
    })).toBe(dotted.binary);

    const plain = makePackage(safeTestBase(), { bin: { opencode: "bin/opencode.exe" } });
    expect(validateOpencodePackageBinary(plain.binary, {
      expectedVersion: PIN,
    })).toBe(plain.binary);
  });

  test("rejects forged name, version, and bin metadata", () => {
    for (const override of [
      { name: "attacker-opencode" },
      { version: "1.18.0" },
      { bin: { opencode: "bin/other" } },
    ]) {
      const parent = safeTestBase();
      const fixture = makePackage(parent, override);
      expect(() => validateOpencodePackageBinary(fixture.binary, {
        expectedVersion: PIN,
      })).toThrow("package identity");
    }
  });

  test("rejects world-writable files and package ancestors", () => {
    const first = makePackage(safeTestBase());
    chmodSync(first.binary, 0o777);
    expect(() => validateOpencodePackageBinary(first.binary, {
      expectedVersion: PIN,
    })).toThrow("unsafe file ownership or mode");

    const writableBin = makePackage(safeTestBase());
    chmodSync(join(writableBin.root, "bin"), 0o777);
    expect(() => validateOpencodePackageBinary(writableBin.binary, {
      expectedVersion: PIN,
    })).toThrow("unsafe directory ownership or mode");

    const writableParent = join(safeTestBase(), "writable-parent");
    mkdirSync(writableParent, { mode: 0o777 });
    chmodSync(writableParent, 0o777);
    const second = makePackage(writableParent);
    expect(() => validateOpencodePackageBinary(second.binary, {
      expectedVersion: PIN,
    })).toThrow("unsafe directory ownership or mode");
  });

  test("rejects a symlinked package.json even when its contents are exact", () => {
    const fixture = makePackage(safeTestBase());
    const target = `${fixture.packageJson}.target`;
    renameSync(fixture.packageJson, target);
    symlinkSync(target, fixture.packageJson);
    expect(() => validateOpencodePackageBinary(fixture.binary, {
      expectedVersion: PIN,
    })).toThrow("unsafe file ownership or mode");
  });
});

// #739 — cwd 参与信任判定,而这一点此前没有任何测试覆盖。
//
// 🔴 本 describe 里带「缺陷现状」标记的断言记录的是**当前行为,不是期望行为**。
//    修 #739 时它们应当转红 —— 那正是它们存在的意义:让修复有一个红→绿的信号,
//    而不是靠人回来重读 issue。
//
// 实测复现(同一容器镜像,只改 cwd,包/版本/PATH/二进制路径全部相同):
//   cwd=/            ❌ project/node-local opencode-ai package payload is not trusted
//   cwd=/usr/local   ❌ 同上
//   cwd=/tmp         ✅ smoke passed
//   cwd=/root        ✅ smoke passed
describe("#739 cwd 参与信任判定", () => {
  test("缺陷现状:cwd 为文件系统根时,禁止根含 / —— 与任何包路径都重叠", () => {
    // 机制层面的事实:discoverOpencodeForbiddenRoots 无条件把 cwd 本身放进结果集。
    expect(discoverOpencodeForbiddenRoots("/")).toContain("/");
  });

  test("缺陷现状:cwd=/ 时,一个各方面都合法的包也会被拒", () => {
    const fixture = makePackage(safeTestBase());

    // 基线对照 —— 先证明这个 fixture 本身是可信的,否则下面的红是无意义的:
    // 如果它本来就不合法,再怎么改 forbiddenRoots 都会失败,断言就成了同义反复。
    expect(validateOpencodePackageBinary(fixture.binary, {
      expectedVersion: PIN,
    })).toBe(fixture.binary);

    // 只多传一个 forbiddenRoots: ["/"],同一个 fixture 就被拒了。
    // 变量只有这一个,所以拒因确实来自 cwd,不是来自包本身。
    expect(() => validateOpencodePackageBinary(fixture.binary, {
      expectedVersion: PIN,
      forbiddenRoots: ["/"],
    })).toThrow("project/node-local");
  });

  test("缺陷现状:cwd 是全局安装前缀的祖先时,全局安装的包被判成项目本地", () => {
    // 复刻 `npm i -g` 的形状:<prefix>/lib/node_modules/opencode-ai,
    // 而用户恰好在 <prefix> 或其祖先下执行 anet(容器里 cwd=/usr/local 就是这种)。
    const prefix = join(safeTestBase(), "usr-local");
    mkdirSync(join(prefix, "lib"), { recursive: true, mode: 0o755 });
    const fixture = makePackage(join(prefix, "lib"));

    expect(validateOpencodePackageBinary(fixture.binary, {
      expectedVersion: PIN,
    })).toBe(fixture.binary);

    expect(() => validateOpencodePackageBinary(fixture.binary, {
      expectedVersion: PIN,
      forbiddenRoots: [prefix],
    })).toThrow("project/node-local");
  });

  test("这条守卫要防的东西必须继续被防住(修 #739 时不许放宽它)", () => {
    // 这一条**不是**缺陷现状,是必须永远为真的安全属性:
    // checkout 里放一个同版本的 opencode-ai 冒充者,必须被拒。
    // 任何针对 #739 的放宽如果让这条转绿→红,那个修法就是错的。
    const project = join(safeTestBase(), "project");
    mkdirSync(project, { mode: 0o700 });
    const impostor = makePackage(project);
    expect(() => validateOpencodePackageBinary(impostor.binary, {
      expectedVersion: PIN,
      forbiddenRoots: [project],
    })).toThrow("project/node-local");
  });
});

// #1845 层① —— 平台门:linux / darwin 放行,win32 仍拦。用注入的 platform 在 Linux CI 上测三种分支;
// 平台门在扫 PATH 之前,所以 win32 的拒绝与 PATH 内容无关(空 PATH 也拒的是平台,不是「没找到」)。
describe("#1845 platform gate", () => {
  test("linux and darwin are accepted, win32 is not", () => {
    expect(opencodeVerifierSupportsPlatform("linux")).toBe(true);
    expect(opencodeVerifierSupportsPlatform("darwin")).toBe(true);
    expect(opencodeVerifierSupportsPlatform("win32")).toBe(false);
  });
  test("win32 is refused before PATH is scanned, naming the platform", () => {
    expect(() => resolveOpencodePackageBinaryFromPath("", { expectedVersion: PIN }, "win32"))
      .toThrow(/requires Linux or macOS \(got win32\)/);
  });
  test("darwin reaches the PATH scan (empty PATH → not-found, not a platform error)", () => {
    expect(() => resolveOpencodePackageBinaryFromPath("", { expectedVersion: PIN }, "darwin"))
      .toThrow(/no trusted exact opencode-ai package entrypoint found on PATH/);
  });
});

// Board #541 — pin moved 1.18.1 → 1.18.34; the previous exact install keeps
// resolving for one transition window, the release pin wins when both exist,
// and every other version is still refused with release-pin diagnostics.
describe("resolveAcceptedOpencodePackageBinaryFromPath (#541 transition)", () => {
  function globalInstall(base: string, label: string, version: string) {
    const pkg = makePackage(join(base, label), { version });
    const bin = join(base, label, "bin");
    mkdirSync(bin, { recursive: true, mode: 0o755 });
    symlinkSync(pkg.binary, join(bin, "opencode"));
    return { ...pkg, bin };
  }

  test("a host still on the previous pin 1.18.1 resolves and reports 1.18.1", () => {
    const base = safeTestBase();
    const legacy = globalInstall(base, "legacy", "1.18.1");
    expect(resolveAcceptedOpencodePackageBinaryFromPath(legacy.bin, {
      acceptedVersions: acceptedOpencodeVersions(),
    })).toEqual({ binary: legacy.binary, version: "1.18.1" });
  });

  test("the release pin wins even when the transition version is earlier on PATH", () => {
    const base = safeTestBase();
    const legacy = globalInstall(base, "legacy", "1.18.1");
    const current = globalInstall(base, "current", PIN);
    expect(resolveAcceptedOpencodePackageBinaryFromPath(`${legacy.bin}:${current.bin}`, {
      acceptedVersions: acceptedOpencodeVersions(),
    })).toEqual({ binary: current.binary, version: PIN });
  });

  test("an unvetted version is refused with the release-pin error", () => {
    const base = safeTestBase();
    const other = globalInstall(base, "other", "1.18.2");
    expect(() => resolveAcceptedOpencodePackageBinaryFromPath(other.bin, {
      acceptedVersions: acceptedOpencodeVersions(),
    })).toThrow(`not exact opencode-ai@${PIN} package identity`);
  });

  test("the transition version still goes through the project-local identity gate", () => {
    const base = safeTestBase();
    const project = join(base, "project");
    mkdirSync(project, { mode: 0o700 });
    const local = globalInstall(project, "payload", "1.18.1");
    expect(() => resolveAcceptedOpencodePackageBinaryFromPath(local.bin, {
      acceptedVersions: acceptedOpencodeVersions(),
      forbiddenRoots: [project],
    })).toThrow("no trusted exact opencode-ai package entrypoint found on PATH");
  });

  test("an empty accepted set is a configuration error, not a silent pass", () => {
    expect(() => resolveAcceptedOpencodePackageBinaryFromPath("", { acceptedVersions: [] }))
      .toThrow("no accepted opencode versions configured");
  });
});

describe("#543 — scoped V2 package identity (@opencode/cli)", () => {
  function makeV2Package(parent: string, version = "2.0.22") {
    const root = join(parent, "node_modules", "@opencode", "cli");
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true, mode: 0o755 });
    const binary = join(bin, "opencode.exe");
    writeFileSync(binary, `#!/bin/sh\nprintf 'opencode v%s\\n' ${version}\n`, { mode: 0o755 });
    writeFileSync(join(root, "package.json"), JSON.stringify({
      name: "@opencode/cli",
      version,
      bin: { opencode: "./bin/opencode.exe", opencode2: "./bin/opencode.exe" },
    }), { mode: 0o644 });
    return { root, binary };
  }

  test("V2 package admitted only when the caller names @opencode/cli", () => {
    const fixture = makeV2Package(safeTestBase());
    expect(validateOpencodePackageBinary(fixture.binary, { expectedVersion: "2.0.22", packageName: "@opencode/cli" }))
      .toBe(fixture.binary);
    // Default (V1) gate: never admits the V2 package.
    expect(() => validateOpencodePackageBinary(fixture.binary, { expectedVersion: "2.0.22" }))
      .toThrow("not inside a node_modules/opencode-ai wrapper");
  });

  test("the V2 gate refuses opencode-ai and a manifest/version mismatch", () => {
    const v1 = makePackage(safeTestBase());
    expect(() => validateOpencodePackageBinary(v1.binary, { expectedVersion: PIN, packageName: "@opencode/cli" }))
      .toThrow("not inside a node_modules/@opencode/cli wrapper");
    const v2 = makeV2Package(safeTestBase(), "2.0.21");
    expect(() => validateOpencodePackageBinary(v2.binary, { expectedVersion: "2.0.22", packageName: "@opencode/cli" }))
      .toThrow("not exact @opencode/cli@2.0.22 package identity");
  });

  test("PATH resolution with packageName finds the V2 entrypoint through npm's bin symlink", () => {
    const base = safeTestBase();
    const fixture = makeV2Package(base);
    const pathBin = join(base, "bin");
    mkdirSync(pathBin, { mode: 0o755 });
    symlinkSync(fixture.binary, join(pathBin, "opencode"));
    expect(resolveAcceptedOpencodePackageBinaryFromPath(pathBin, {
      acceptedVersions: ["2.0.22"],
      packageName: "@opencode/cli",
    }, "linux")).toEqual({ binary: fixture.binary, version: "2.0.22" });
    expect(() => resolveAcceptedOpencodePackageBinaryFromPath(pathBin, { acceptedVersions: acceptedOpencodeVersions() }, "linux"))
      .toThrow("no trusted exact opencode-ai package entrypoint found on PATH");
  });

  function makeV2(globalPrefix = false, version = OPENCODE_V2_PIN) {
    const home = safeTestBase();
    const prefix = join(home, ".anet", "oe-v2-prefix");
    const { binary: payload } = makeV2Package(globalPrefix ? join(prefix, "lib") : prefix, version);
    const bin = join(prefix, globalPrefix ? "bin" : "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    symlinkSync(payload, join(bin, "opencode"));
    return { home, bin, payload };
  }

  test("#3849 verified prefix gives a directly usable, quoted one-shot command and never changes PATH", () => {
    const { home, bin } = makeV2();
    const prior = process.env.PATH;
    const hint = isolatedV2Retry(home, "/usr/nonexistent", [], "团队'a");
    expect(hint).toContain(`@opencode/cli@${OPENCODE_V2_PIN}`);
    expect(hint).toContain("node_modules/.bin\" anet node start '团队'\\''a'");
    expect(hint).not.toContain(home);
    expect(process.env.PATH).toBe(prior);
    expect(isolatedV2Retry(home, bin, [], "aa")).toBeUndefined();
    expect(isolatedV2Retry(home, "", [], "a\nother")).not.toContain("other");
  });

  test("#3849 trusted npm global prefix works, project roots and wrong or writable payloads do not", () => {
    const { home, payload } = makeV2(true);
    expect(isolatedV2Retry(home, "", [], "my-node")).toContain("oe-v2-prefix/bin");
    expect(isolatedV2Retry(home, "", [home])).toBeUndefined();
    chmodSync(payload, 0o777);
    expect(isolatedV2Retry(home, "", [])).toBeUndefined();
    expect(isolatedV2Retry(makeV2(false, "0.0.1").home, "", [])).toBeUndefined();
  });
});
