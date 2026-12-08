import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_READINESS_CACHE_TTL_MS, checkAgyReadiness, clearAgyReadinessCache } from "./readiness";

// 2026-11-22 — agy 的自动升级关不掉，版本只能当「建议」用：
// 既不能因为版本不匹配把节点打死（那是以前的行为），
// 也要留一个显式的严格开关给回归基线用。
//
// 用 stub 二进制跑真实 spawn，覆盖的是 checkAgyReadiness 的判定本身，
// 不是 parseAgyVersion 这种纯函数。

const isWindows = process.platform === "win32";

function writeStub(dir: string, opts: { version: string | null; acp: boolean }): string {
  const bin = join(dir, "agy-stub.sh");
  const versionLine = opts.version ? `echo "${opts.version}"` : `echo "not a version"`;
  const acpLine = opts.acp ? `echo "Agent Client Protocol"` : `echo "unknown subcommand"; exit 1`;
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then ${versionLine}; exit 0; fi
if [ "$1" = "acp" ]; then ${acpLine}; fi
exit 0
`,
    { mode: 0o755 },
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe.skipIf(isWindows)("agy readiness — version is advisory", () => {
  let dir: string;
  const originalStrict = process.env.AGY_STRICT_VERSION;
  const originalAccepted = process.env.AGY_ACCEPTED_VERSION;

  beforeEach(() => {
    clearAgyReadinessCache();
    dir = mkdtempSync(join(tmpdir(), "agy-ready-"));
    delete process.env.AGY_STRICT_VERSION;
    delete process.env.AGY_ACCEPTED_VERSION;
  });

  afterEach(() => {
    clearAgyReadinessCache();
    rmSync(dir, { recursive: true, force: true });
    if (originalStrict === undefined) delete process.env.AGY_STRICT_VERSION;
    else process.env.AGY_STRICT_VERSION = originalStrict;
    if (originalAccepted === undefined) delete process.env.AGY_ACCEPTED_VERSION;
    else process.env.AGY_ACCEPTED_VERSION = originalAccepted;
  });

  it("a newer version warns but does not block", () => {
    const bin = writeStub(dir, { version: "1.5.14", acp: true });
    const r = checkAgyReadiness(bin);
    expect(r.state).toBe("newer");
    expect(r.ok).toBe(true);
    expect(r.message).toContain("不阻断");
  });

  it("an older version warns but does not block", () => {
    const bin = writeStub(dir, { version: "1.5.12", acp: true });
    const r = checkAgyReadiness(bin);
    expect(r.state).toBe("older");
    expect(r.ok).toBe(true);
  });

  it("AGY_STRICT_VERSION=1 still blocks a newer version", () => {
    const bin = writeStub(dir, { version: "1.5.14", acp: true });
    process.env.AGY_STRICT_VERSION = "1";
    const r = checkAgyReadiness(bin);
    expect(r.state).toBe("newer");
    expect(r.ok).toBe(false);
    expect(r.message).toContain("AGY_STRICT_VERSION=1");
  });

  it("AGY_ACCEPTED_VERSION moves the baseline instead of accepting anything", () => {
    const bin = writeStub(dir, { version: "1.5.14", acp: true });
    process.env.AGY_ACCEPTED_VERSION = "1.5.14";
    const r = checkAgyReadiness(bin);
    expect(r.state).toBe("pinned");
    expect(r.ok).toBe(true);
  });

  it("still hard-fails when the build has no acp subcommand (and reports version too low)", () => {
    const bin = writeStub(dir, { version: "1.5.12", acp: false });
    const r = checkAgyReadiness(bin);
    expect(r.hasAcp).toBe(false);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("1.5.12");
    expect(r.message).toContain("没有 acp 子命令");
    expect(r.userReplyText).toBe("这台机器上的 Antigravity 版本过低（当前 1.5.12，需要 1.5.13 及以上）。请升级后再发一次。");
    expect(r.userReplyText).not.toContain("PATH");
    expect(r.userReplyText).not.toContain("AGY_BIN");
  });

  it("still hard-fails when the version cannot be read — never contradicts itself with 'no acp subcommand'", () => {
    const bin = writeStub(dir, { version: null, acp: false });
    const r = checkAgyReadiness(bin);
    expect(r.state).toBe("unknown");
    expect(r.ok).toBe(false);
    expect(r.message).toContain("没读到 Antigravity CLI 的版本");
    expect(r.message).not.toContain("没有 acp 子命令");
    expect(r.userReplyText).toBe("这台机器上的 Antigravity 程序没正常响应，读不到版本号。请确认它能正常启动，再发一次。");
    expect(r.userReplyText).not.toContain("找不到");
    expect(r.userReplyText).not.toContain("PATH");
    expect(r.userReplyText).not.toContain("AGY_BIN");
    expect(r.userReplyText).not.toContain("acp");
  });

  it("missing binary (ENOENT) gives plain userReplyText without PATH/AGY_BIN/acp while keeping log detail", () => {
    const r = checkAgyReadiness(join(dir, "does-not-exist-agy"));
    expect(r.ok).toBe(false);
    expect(r.missingBinary).toBe(true);
    expect(r.message).toContain("ENOENT");
    expect(r.message).not.toContain("没有 acp 子命令");
    expect(r.userReplyText).toBe("这台机器上找不到 Antigravity 程序。请确认已安装，再发一次。");
  });

  it("#6005 caches successful readiness within TTL, re-probes on env/TTL change, and never caches failures", () => {
    const countFile = join(dir, "probe-count.txt");
    const bin = join(dir, "agy-counting.sh");
    writeFileSync(
      bin,
      `#!/bin/sh
echo "1" >> "${countFile}"
if [ "$1" = "--version" ]; then echo "1.5.14"; exit 0; fi
if [ "$1" = "acp" ]; then echo "Agent Client Protocol"; exit 0; fi
exit 0
`,
      { mode: 0o755 },
    );
    chmodSync(bin, 0o755);

    const probes = () => {
      try {
        return readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    };

    let clock = 10_000;
    const r1 = checkAgyReadiness(bin, { now: () => clock });
    expect(r1.ok).toBe(true);
    expect(probes()).toBe(2); // --version + acp --help

    // Second call within TTL hits cache (0 new spawns)
    clock += 60_000;
    const r2 = checkAgyReadiness(bin, { now: () => clock });
    expect(r2.ok).toBe(true);
    expect(probes()).toBe(2);

    // Changing AGY_ACCEPTED_VERSION misses cache and re-probes
    process.env.AGY_ACCEPTED_VERSION = "1.5.14";
    const r3 = checkAgyReadiness(bin, { now: () => clock });
    expect(r3.state).toBe("pinned");
    expect(probes()).toBe(4);

    // Advancing past TTL re-probes
    clock += AGY_READINESS_CACHE_TTL_MS + 1;
    const r4 = checkAgyReadiness(bin, { now: () => clock });
    expect(r4.ok).toBe(true);
    expect(probes()).toBe(6);

    // Failed probe is NEVER cached: fixing a missing binary succeeds immediately
    const missingBin = join(dir, "agy-later-installed.sh");
    const fail1 = checkAgyReadiness(missingBin, { now: () => clock });
    expect(fail1.ok).toBe(false);
    writeFileSync(
      missingBin,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.14"; exit 0; fi
if [ "$1" = "acp" ]; then echo "Agent Client Protocol"; exit 0; fi
exit 0
`,
      { mode: 0o755 },
    );
    chmodSync(missingBin, 0o755);
    const fixed = checkAgyReadiness(missingBin, { now: () => clock });
    expect(fixed.ok).toBe(true);
  });
});