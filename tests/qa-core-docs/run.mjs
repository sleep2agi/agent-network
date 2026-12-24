import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// A direct invocation still runs the network audit. Only the deterministic
// Docker gate explicitly selects --offline and makes no reachability claim.
const mode = process.argv[2] ?? "--live";
if (process.argv.length > 3 || !["--offline", "--live"].includes(mode)) {
  throw new Error("usage: run.mjs [--offline|--live]");
}
const read = (path) => readFileSync(path, "utf8");
const check = (condition, label) => {
  if (!condition) {
    console.error("FAIL: " + label);
    process.exit(1);
  }
  console.log("PASS " + label);
};

const pages = {
  zhIntro: read("docs-site/docs/guide/introduction.md"),
  enIntro: read("docs-site/docs/en/guide/introduction.md"),
  zhCommunity: read("docs-site/docs/community.md"),
  enCommunity: read("docs-site/docs/en/community.md"),
};

for (const [name, text] of Object.entries(pages)) {
  // community.md absorbed ecosystem.md (docs slimming, 2026-09-25): 30 + the ecosystem table.
  const limit = name.includes("Intro") ? 70 : 40;
  check(text.trim() && text.split("\n").length <= limit, `${name} within ${limit} lines`);
}

const unsupportedClaims = [
  "企业级多 AI Agent",
  "enterprise-grade multi-AI-agent",
  "一行命令启动",
  "one command to start",
  "约 40 个 MCP Tools",
  "~40 MCP Tools",
  "根据任务类型自动分配",
  "automatically assigning the best model",
  "每个任务只需几分钱",
  "Each task costs just a few cents",
  "100 个 AI Agent",
  "100 AI agents",
];
const validateClaims = (documents) => {
  const errors = [];
  for (const [name, text] of Object.entries(documents)) {
    for (const claim of unsupportedClaims) {
      if (text.includes(claim)) errors.push(`${name}: ${claim}`);
    }
  }
  return errors;
};
check(validateClaims(pages).length === 0, "no unsupported claims");
const mutation = { ...pages, zhIntro: `${pages.zhIntro}\n企业级多 AI Agent\n` };
check(validateClaims(mutation).length === 1, "one injected claim detected exactly once");

const externalUrls = [
  "https://github.com/sleep2agi/agent-network",
  "https://paperscope.ai",
  "https://ai-insight.org",
  "https://github.com/sleep2agi/agent-network/discussions",
  "https://github.com/sleep2agi/agent-network/issues",
];
const languages = [["zh", ""], ["en", "/en"]];
const command = "npm install -g bun @sleep2agi/agent-network @sleep2agi/agent-node";
const shortcuts = [["install", "prerequisites"], ["getting-started", "first-message"]];
for (const [lang, prefix] of languages) {
  const intro = pages[`${lang}Intro`];
  const guide = `${prefix}/guide`;
  const install = read(`docs-site/docs${guide}/install.md`);
  const start = read(`docs-site/docs${guide}/getting-started.md`);
  for (const [target, anchor] of shortcuts) {
    const page = target === "install" ? install : start;
    check(intro.includes(`href="${guide}/${target}#${anchor}"`), `${lang} shortcut to ${target}`);
    check(page.includes(`{#${anchor}}`), `${lang} destination #${anchor}`);
  }
  check(install.includes(command) && !intro.includes(command), `${lang} install command only in install guide`);
  check(/Node\.js[^\n]*≥ 22\.13/.test(install) && install.includes("`latest`"), `${lang} Node minimum and stable channel`);
  check(start.includes("127.0.0.1:9200") && start.includes(`${guide}/install`), `${lang} local Hub and install link`);
  check(externalUrls.every(url => pages[`${lang}Community`].includes(`](${url})`)), `${lang} community destinations`);
}

const config = read("docs-site/docs/.vitepress/config.ts");
const zh = config.indexOf("sidebar:");
const locale = config.indexOf("    en: {");
const en = config.indexOf("sidebar:", locale);
const end = config.lastIndexOf("\n  themeConfig:");
check(zh >= 0 && zh < locale && locale < en && en < end, "both sidebar sections present");
for (const [lang, sidebar] of [["zh", config.slice(zh, locale)], ["en", config.slice(en, end)]]) {
  const count = (sidebar.match(/link:/g) ?? []).length;
  check(count > 0 && count <= 30, `${lang} sidebar within 30 links`);
}

if (mode === "--live") {
  const failures = [];
  for (const url of externalUrls) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(15_000),
        headers: { "user-agent": "anet-doc-audit" },
      });
      if (!response.ok) failures.push(`${url} returned HTTP ${response.status}`);
      await response.body?.cancel();
    } catch (error) {
      failures.push(`${url} failed: ${error.message}`);
    }
  }
  for (const failure of failures) console.error(failure);
  check(failures.length === 0, "external destinations reachable");
}

execFileSync("npm", ["run", "build"], { cwd: "docs-site" });
check(read("docs-site/docs/.vitepress/dist/index.html").includes("<html"), "VitePress production build");

// Check links inside the rendered article. Sidebar URLs, page data, comments
// and attributes such as data-href cannot stand in for a clickable shortcut.
function article(path) {
  const html = read(`docs-site/docs/.vitepress/dist${path}.html`);
  const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1] ?? "";
  const body = main.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>/g, "");
  return {
    text: body.replace(/<[^>]+>/g, ""),
    links: new Set(Array.from(body.matchAll(/<a\b[^>]*\shref="([^"]+)"/g), m => m[1])),
    headings: new Set(Array.from(body.matchAll(/<h[1-6]\b[^>]*\sid="([^"]+)"/g), m => m[1])),
  };
}

for (const [lang, prefix] of languages) {
  const guide = `${prefix}/guide`;
  const intro = article(guide + "/introduction");
  const install = article(guide + "/install");
  const start = article(guide + "/getting-started");
  const community = article(prefix + "/community");
  for (const [target, anchor] of shortcuts) {
    const page = target === "install" ? install : start;
    check(intro.links.has(`${guide}/${target}#${anchor}`) && page.headings.has(anchor),
      `${lang} rendered shortcut to ${target}`);
  }
  check(install.text.includes(command) && !intro.text.includes(command) &&
    /Node\.js[^\n]*≥ 22\.13/.test(install.text) && install.text.includes("latest"),
    `${lang} rendered install instructions`);
  check(start.text.includes("127.0.0.1:9200") && start.links.has(guide + "/install"),
    `${lang} rendered local Hub and install link`);
  check(externalUrls.every(url => community.links.has(url)), `${lang} rendered community destinations`);
}
