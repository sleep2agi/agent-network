// #5152 —— 默认浏览器能力：skill 目录 + wrapper（平台差异 / 先关 daemon）
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_USE_SKILL_MD, browserUseWrapperScript, installBrowserUseSkill, repairBrowserUseFrontmatter } from "./browser-use-skill.js";

describe("#5152 browser-use skill", () => {
  test("四种 runtime 的通集都铺到：.agents/skills 与 .claude/skills 各一份", () => {
    const dir = mkdtempSync(join(tmpdir(), "bu-skill-"));
    try {
      const written = installBrowserUseSkill(dir, { platform: "linux" });
      const skill = join(dir, ".agents/skills/browser-use/SKILL.md");
      const claude = join(dir, ".claude/skills/browser-use/SKILL.md");
      expect(written).toContain(skill);
      expect(written).toContain(claude);
      expect(BROWSER_USE_SKILL_MD).toMatch(/^---\nname: browser-use\ndescription: [^\n]+\n---\n\n# browser-use/);
      expect(readFileSync(skill, "utf8")).toBe(BROWSER_USE_SKILL_MD);
      expect(readFileSync(claude, "utf8")).toBe(BROWSER_USE_SKILL_MD);
      // wrapper 可执行
      const wrapper = join(dir, ".anet/bin/browser-use");
      expect(statSync(wrapper).mode & 0o777).toBe(0o755);
      expect(readFileSync(wrapper, "utf8")).toContain("--no-sandbox");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("upgrade repairs only unchanged legacy files without reinstalling wrappers or following links", () => {
    const dir = mkdtempSync(join(tmpdir(), "browser-upgrade-"));
    try {
      const [skill, claude, wrapper] = installBrowserUseSkill(dir);
      const old = BROWSER_USE_SKILL_MD.slice(BROWSER_USE_SKILL_MD.indexOf("# browser-use"));
      writeFileSync(skill, old);
      writeFileSync(claude, old.replace("用浏览器", "新浏览器"));
      writeFileSync(wrapper, "my wrapper");
      expect(repairBrowserUseFrontmatter(dir)).toBe(1);
      expect(readFileSync(skill, "utf8")).toBe(BROWSER_USE_SKILL_MD);
      expect(readFileSync(claude, "utf8")).toContain("新浏览器");
      expect(readFileSync(wrapper, "utf8")).toBe("my wrapper");
      expect(repairBrowserUseFrontmatter(dir)).toBe(0);
      if (process.platform !== "win32") {
        rmSync(skill);
        writeFileSync(wrapper, old);
        symlinkSync(wrapper, skill);
        expect(repairBrowserUseFrontmatter(dir)).toBe(0);
        expect(readFileSync(wrapper, "utf8")).toBe(old);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("Linux 每条命令都带 --args（参数在子命令前）；macOS 不带；不主动 close", () => {
    const linux = browserUseWrapperScript("linux");
    expect(linux).toContain('exec npx -y agent-browser --args "--no-sandbox" "$@"');
    expect(linux).not.toContain("agent-browser close >/dev/null");
    const mac = browserUseWrapperScript("darwin");
    const macExec = mac.split("\n").filter(l => l.trim().startsWith("exec")).join("\n");
    expect(macExec).not.toContain("--no-sandbox");
    expect(macExec).toBe('exec npx -y agent-browser "$@"');
  });

  test("Windows 用 .cmd 形状（不写 sh 语法），且不带 linux 专属参数", () => {
    const win = browserUseWrapperScript("win32");
    expect(win.startsWith("@echo off")).toBe(true);
    expect(win).not.toContain("#!/bin/sh");
    expect(win).not.toContain("--no-sandbox");
    expect(win).toContain("%*");
  });

  test("SKILL.md 明确「只走 wrapper、不直调 agent-browser」", () => {
    expect(BROWSER_USE_SKILL_MD).toContain("不要直接调 `agent-browser`");
    expect(BROWSER_USE_SKILL_MD).toContain("browser-use");
  });
});
