import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// #893. The puppeteer-core upgrade removed the browser installer's ZIP
// and FTP chains. Fail on reintroduction, including nested copies, even if
// the renderer still points to a system browser.
interface LockedPackage {
  name?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const LOCK = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "package-lock.json"), "utf-8"),
) as { packages?: Record<string, LockedPackage> };

describe("#893 browser dependency reachability", () => {
  it("reads the browser dependency graph from the CLI lockfile", () => {
    const pkgs = LOCK.packages ?? {};
    expect(Object.keys(pkgs).length).toBeGreaterThan(100);
    expect(pkgs["node_modules/puppeteer-core"]).toBeDefined();
    expect(pkgs["node_modules/@puppeteer/browsers"]).toBeDefined();
  });

  for (const name of ["extract-zip", "basic-ftp"]) {
    it("has no direct, nested or optional dependency on " + name, () => {
      const pkgs = LOCK.packages ?? {};
      const hits = Object.keys(pkgs).filter(path => {
        const entry = pkgs[path];
        return path.endsWith("node_modules/" + name) || entry.name === name ||
          name in (entry.dependencies ?? {}) || name in (entry.optionalDependencies ?? {});
      });
      expect(hits).toEqual([]);
    });
  }

  it("@puppeteer/browsers 仍然只经 puppeteer-core 进来", () => {
    const pkgs = LOCK.packages ?? {};
    const viaBrowsers = Object.keys(pkgs)
      .filter(k => "@puppeteer/browsers" in (pkgs[k]?.dependencies ?? {}))
      .sort();
    expect(viaBrowsers).toEqual(["node_modules/puppeteer-core"]);
  });

  it("飞书渲染器直接指定浏览器路径，未引入安装器", () => {
    const renderer = readFileSync(
      join(import.meta.dir, "im", "feishu", "markdown-image-renderer.ts"),
      "utf-8",
    );
    expect(renderer).not.toContain("@puppeteer/browsers");
    // 选 puppeteer-core + 系统浏览器是**有意**的，不是巧合 —— 钉住这个意图。
    expect(renderer).toContain("executablePath");
  });
});
