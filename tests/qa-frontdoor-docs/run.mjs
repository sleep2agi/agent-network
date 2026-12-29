// SHA 绑定。🔴 本套件入口是 run.mjs（Node），不是 shell —— 断言要用 JS 写，
// 照抄 bash 版的 [[ ]] 在这里根本不会执行。
const __sc = process.env.SOURCE_COMMIT ?? "";
if (!/^[0-9a-f]{40}$/.test(__sc)) {
  console.error("FAIL: SOURCE_COMMIT must be one full lowercase Git SHA");
  process.exit(1);
}
console.log(`source_commit=${__sc}`);

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const read = (path) => readFileSync(path, "utf8");
const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

for (const path of ["README.md", "README.en.md", "README.zh-CN.md"]) {
  check(existsSync(path), `${path} is missing`);
  if (existsSync(path)) {
    check(read(path).split("\n").length <= 320, `${path} exceeds 320 lines`);
  }
}
for (const path of ["docs-site/docs/index.md", "docs-site/docs/en/index.md"]) {
  check(read(path).split("\n").length <= 100, `${path} exceeds 100 lines`);
}

const layout = read("docs-site/docs/.vitepress/theme/Layout.vue");
for (const staleLayer of ["FeatureGrid", "HeroBadges", "HeroNotice", "HeroVideo", "InstallCommand"]) {
  check(!layout.includes(staleLayer), `homepage still injects the duplicate ${staleLayer} layer`);
}
for (const removedComponent of [
  "FeatureGrid.vue",
  "HeroBadges.vue",
  "HeroNotice.vue",
  "HeroVideo.vue",
  "InstallCommand.vue",
]) {
  check(!existsSync(`docs-site/docs/.vitepress/theme/components/${removedComponent}`), `stale component remains: ${removedComponent}`);
}

const customCss = read("docs-site/docs/.vitepress/theme/custom.css");
const hidesDefaultFeatures = (css) => /\.VPFeatures\s*\{[^}]*display\s*:\s*none\b/is.test(css);
check(
  hidesDefaultFeatures(`${customCss}\n.VPFeatures { display: none !important; }`),
  "witnessed-red homepage-visibility mutation was not detected",
);
check(!hidesDefaultFeatures(customCss), "default homepage feature cards are hidden by custom CSS");

const promotedInstallerClaims = [
  "`setup-anet.sh` 在一台空 Ubuntu/Debian 上一行命令起",
  "`setup-anet.sh` spins up hub + dashboard",
  "一键安装（实验性）",
  "One-shot install (experimental)",
  "[一键安装与起步](/guide/one-shot-install)",
  "[One-shot install](/en/guide/one-shot-install) — first",
  "[一键安装](/guide/one-shot-install) — 最快路径",
  "[One-shot install](/en/guide/one-shot-install) — fastest path",
];
const activeDocs = [
  "docs-site/docs/guide/getting-started.md",
  "docs-site/docs/en/guide/getting-started.md",
  "docs-site/docs/guide/install.md",
  "docs-site/docs/en/guide/install.md",
  "docs-site/docs/guide/multi-model.md",
  "docs-site/docs/en/guide/multi-model.md",
  "docs-site/docs/guide/account-system.md",
  "docs-site/docs/en/guide/account-system.md",
  "docs-site/docs/community.md",
  "docs-site/docs/en/community.md",
];

const validateActiveDocs = (documents) => {
  const errors = [];
  for (const [path, text] of documents) {
    for (const claim of promotedInstallerClaims) {
      if (text.includes(claim)) errors.push(`${path}: ${claim}`);
    }
  }
  return errors;
};

const documents = activeDocs.map((path) => [path, read(path)]);
const mutation = documents.map(([path, text]) => [path, text]);
mutation[0] = [mutation[0][0], `${mutation[0][1]}\n一键安装（实验性）\n`];
check(validateActiveDocs(mutation).length === 1, "witnessed-red mutation was not detected exactly once");
check(validateActiveDocs(documents).length === 0, `stale installer claim remains: ${validateActiveDocs(documents).join("; ")}`);

// The retirement notice now lives on the install page (docs slimming, 2026-09-25); /guide/one-shot-install redirects there.
check(read("docs-site/docs/guide/install.md").includes("一键安装脚本已退役"), "Chinese retirement notice missing from install page");
check(read("docs-site/docs/en/guide/install.md").includes("One-shot installer retired"), "English retirement notice missing from install page");
check(read("docs-site/docs/public/setup-anet.sh").includes("已退役"), "public compatibility stub is not retired");
// PR2613 moved this historical input into docs/archive; keep the original disclaimer assertion.
check(read("docs/archive/upgrade-v2.md").includes("本文中的旧版本号只描述当时迁移背景"), "historical upgrade note still presents a stale current version");
for (const path of ["docs-site/docs/public/upgrade.sh", "docs-site/docs/public/upgrade-preview.sh"]) {
  const script = read(path);
  check(script.includes('ANET_DASHBOARD_HOST:-${ANET_HUB_IP:-127.0.0.1}'), `${path} does not default the dashboard to loopback`);
  check(!script.includes("Dashboard:  http://$LAN_IP:3000   (admin / anethub)"), `${path} still prints stale credentials`);
  check(script.includes("upgrade does not reset them"), `${path} does not preserve existing-account semantics`);
}

for (const route of [
  "docs-site/docs/guide/install.md",
  "docs-site/docs/en/guide/install.md",
  "docs-site/docs/guide/getting-started.md",
  "docs-site/docs/en/guide/getting-started.md",
  "docs-site/docs/deploy/clean-server.md",
  "docs-site/docs/en/deploy/clean-server.md",
  "docs-site/docs/deploy/production.md",
  "docs-site/docs/en/deploy/production.md",
]) {
  check(existsSync(route), `linked route missing: ${route}`);
}

if (failures.length) {
  console.error(`FAIL (${failures.length})`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("PASS: front doors remain concise");
console.log("PASS: stale setup-anet promotions removed from active bilingual docs");
console.log("PASS: witnessed-red validator catches a reintroduced promotion");
console.log("PASS: retirement and replacement routes exist");

execFileSync("npm", ["run", "build"], {
  cwd: "/workspace/docs-site",
  stdio: "inherit",
});
console.log("PASS: VitePress production build");

const renderedHomepages = [
  ["Chinese", read("docs-site/docs/.vitepress/dist/index.html")],
  ["English", read("docs-site/docs/.vitepress/dist/en/index.html")],
];
const preloadsDiagrams = html => /<link\b[^>]*href="[^"]*\/(?:Mermaid\.|katex\.|\w+Diagram-)/.test(html);
const retiredHomepageMarkers = [
  "fg-title",
  "hero-badges",
  "hero-notice",
  "install-cmd",
  "hero-video-card",
  "一行装完",
  "三种 Runtime",
  "一键 Demo",
  "自动迁移",
  "Install in one command",
  "Three runtimes",
  "One-command demo",
  "Automatic migration",
];
for (const [language, html] of renderedHomepages) {
  check(!preloadsDiagrams(html), `${language} homepage preloads unused diagram scripts`);
  for (const marker of retiredHomepageMarkers) {
    check(!html.includes(marker), `${language} rendered homepage still contains ${marker}`);
  }
  // 首页不再把某一个 desktop-v 写死在 HTML 里。那样每次发版都要改首页,
  // 漏改一次就继续提供过期安装包。安装包改由 /download 在打开时读取最新已发布
  // release。首页只负责把人送过去,并且不能再夹一张旧的直链。
  const downloadHref = language === "Chinese" ? 'href="/download' : 'href="/en/download';
  check(html.includes(downloadHref), `${language} rendered homepage lost the link to /download`);
  check(!/desktop-v\d+\.\d+\.\d+/.test(html), `${language} rendered homepage still pins a desktop release tag`);
  check(!/Agent\.Network_\d+\.\d+\.\d+_/.test(html), `${language} rendered homepage still pins an installer filename`);
}
const catalog = read("docs-site/docs/.vitepress/theme/components/DownloadCatalog.vue");
const published = JSON.parse(read("docs-site/docs/public/desktop/update/fallback.json"));
const installers = published.downloads.filter(a => /\.(?:dmg|exe|msi|apk|deb|appimage)$/i.test(a.name));
check(installers.length > 0, "published snapshot has no public installers");
check(!/desktop-v\d+\.\d+\.\d+|(?:Agent\.Network|ANet)_\d+\.\d+\.\d+_/.test(catalog), "component pins a release");
check(catalog.includes("/api/desktop-downloads"), "download page no longer asks the live catalog");
// 2026-12-03 下载页重做：不再并排「线路一 / 线路二」两个按钮，主按钮走默认线路，另一条是小字备用链接。
check(catalog.includes("换 GitHub 下载"), "Chinese download catalog lost the GitHub backup link");
check(catalog.includes("China mirror"), "English download catalog lost the China mirror backup link");
for (const [language, path] of [
  ["Chinese", "docs-site/docs/.vitepress/dist/download.html"],
  ["English", "docs-site/docs/.vitepress/dist/en/download.html"],
]) {
  check(existsSync(path), `${language} download page was not rendered at ${path}`);
  const html = existsSync(path) ? read(path) : "";
  check(html.includes("data-download-catalog"), `${language} download page lost the catalog mount`);
  check(!preloadsDiagrams(html), `${language} downloads preload unused diagram scripts`);
  // Static links must follow the current release manifest, never a hand-pinned filename.
  const links = [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map(m => m[1])
    .filter(url => /\.(?:dmg|exe|msi|apk|deb|appimage)$/i.test(url));
  for (const asset of installers) {
    check(links.some(href => href.endsWith('/' + asset.name)), `${language} first paint misses ${asset.name}`);
  }
  for (const href of links) {
    check(installers.some(a => href === a.url || href ===
      `https://modelscope.cn/datasets/SmartFlowAI/agent-network-releases/resolve/master/desktop/${published.version}/${a.name}`),
      `${language} first paint links to an unpublished installer: ${href}`);
  }
}

for (const [i, title] of ["企业级多 Agent 多人类协作框架", "Enterprise Multi-Agent &amp; Multi-Human Framework"].entries()) {
  const [language, html] = renderedHomepages[i];
  const heading = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)?.[1].replace(/<[^>]*>/g, "");
  check(heading === title, `${language} rendered homepage lost the visible slogan`);
  check(html.includes(`Agent Network — ${title}`), `${language} social preview lost the slogan`);
  const tagline = html.match(/<\/h1>\s*<p\b[^>]*>([^<]+)<\/p>/)?.[1] ?? "";
  const handoff = i === 0 ? /设计师.*开发.*Agent.*测试.*原对话/ : /designer.*developer.*agent.*tests.*same chat/i;
  check(handoff.test(tagline) && !/Codex|Claude Code|AGY|OpenCode/.test(tagline), `${language} hero lost the team handoff`);
  check(html.includes(`property="og:description" content="${tagline}"`), `${language} social preview lost the handoff`);
  for (const marker of ["Skills Hub", "Antigravity", "AGY", "#hub-secrets", "#team-rules", "#subscriptions"]) {
    check(html.includes(marker), `${language} rendered homepage lost ${marker}`);
  }
}
for (const marker of ["Hub 密钥管理", "规则管理", "复用订阅额度", "在对话里分派任务", "查看所有任务的进度", "让 Agent 在自己的机器上运行"]) {
  check(renderedHomepages[0][1].includes(marker), `Chinese rendered homepage lost feature card: ${marker}`);
}
for (const marker of ["Hub secrets", "Team rules", "Use your subscription", "Assign tasks in a conversation", "Track every task at a glance", "Your team runs on your machines"]) {
  check(renderedHomepages[1][1].includes(marker), `English rendered homepage lost feature card: ${marker}`);
}

if (failures.length) {
  console.error(`FAIL (${failures.length})`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log("PASS: rendered bilingual homepages contain only the concise front door");
