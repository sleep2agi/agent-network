import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(path, "utf8");
const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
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
  check(text.split("\n").length <= limit, `${name} exceeds ${limit} lines`);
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
const mutation = { ...pages, zhIntro: `${pages.zhIntro}\n企业级多 AI Agent\n` };
check(validateClaims(mutation).length === 1, "witnessed-red claim mutation was not detected exactly once");
check(validateClaims(pages).length === 0, `unsupported claim remains: ${validateClaims(pages).join("; ")}`);

// The introduction links to the canonical install instructions instead of
// maintaining a second copy of the npm command and runtime requirements.
for (const [lang, prefix] of [["zh", ""], ["en", "/en"]]) {
  const intro = pages[`${lang}Intro`];
  const guide = `${prefix}/guide`;
  const install = read(`docs-site/docs${guide}/install.md`);
  const start = read(`docs-site/docs${guide}/getting-started.md`);
  for (const [target, page, anchor] of [
    ["install", install, "prerequisites"],
    ["getting-started", start, "first-message"],
  ]) {
    check(intro.includes(`href="${guide}/${target}#${anchor}"`), `${lang}: missing shortcut to ${target}`);
    check(page.includes(`{#${anchor}}`), `${lang}: missing destination #${anchor}`);
  }
  const command = "npm install -g bun @sleep2agi/agent-network @sleep2agi/agent-node";
  check(install.includes(command) && !intro.includes(command), `${lang}: keep the install command in the install guide`);
  check(/Node\.js[^\n]*≥ 22\.13/.test(install) && install.includes("`latest`"), `${lang}: missing Node.js minimum or stable channel`);
  check(start.includes("127.0.0.1:9200") && start.includes(`${guide}/install`), `${lang}: missing local Hub address or install link`);
}

const config = read("docs-site/docs/.vitepress/config.ts");
const zhSidebar = config.slice(config.indexOf("sidebar:"), config.indexOf("    en: {"));
const enSidebar = config.slice(config.indexOf("sidebar:", config.indexOf("    en: {")), config.lastIndexOf("\n  themeConfig:"));
check((zhSidebar.match(/link:/g) ?? []).length <= 30, "Chinese sidebar still has more than 30 links");
check((enSidebar.match(/link:/g) ?? []).length <= 30, "English sidebar still has more than 30 links");

const externalUrls = [
  "https://github.com/sleep2agi/agent-network",
  "https://paperscope.ai",
  "https://ai-insight.org",
  "https://github.com/sleep2agi/agent-network/discussions",
  "https://github.com/sleep2agi/agent-network/issues",
];
for (const url of externalUrls) {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
      headers: { "user-agent": "anet-doc-audit" },
    });
    check(response.ok, `${url} returned HTTP ${response.status}`);
  } catch (error) {
    failures.push(`${url} failed: ${error.message}`);
  }
}

if (failures.length) {
  console.error(`FAIL (${failures.length})`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("PASS: four bilingual core pages stay concise");
console.log("PASS: unsupported marketing claims are absent and witnessed-red works");
console.log("PASS: intro shortcuts and linked install, version, and loopback facts");
console.log("PASS: sidebars stay below 30 links per language");
console.log("PASS: ecosystem and community destinations are reachable");

execFileSync("npm", ["run", "build"], {
  cwd: "/workspace/docs-site",
  stdio: "inherit",
});
console.log("PASS: VitePress production build");
