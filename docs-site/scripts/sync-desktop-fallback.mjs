// Rebuild the static updater fallback from the latest published desktop release.
//
// The dynamic route (/desktop/update/latest.json) resolves the release itself, but
// fallback.json is a checked-in file: when the dynamic endpoint cannot parse the
// release (rate limit, timeout) clients fall back to whatever this file says. It
// does not move on its own, and forgetting it ships an older version with the wrong
// platform list — 0.2.289's fallback still said 0.2.288 and had no Linux entry at all.
//
// usage: node docs-site/scripts/sync-desktop-fallback.mjs [version]
//   prints "up-to-date" and exits 0 when nothing needs to change.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLATFORM_ORDER,
  installerDigest,
  classifyInstallAsset,
  kindRank,
  publicGithubDownloadUrl,
} from '../api/desktop-downloads.mjs';

const REPO = 'sleep2agi/agent-network-app';
const FILE = new URL('../docs/public/desktop/update/fallback.json', import.meta.url);

// #5956 —— 从真实 release.assets 里收集实际存在的安装包，绝不凭空拼文件名。
// platforms 仍原样保留 Tauri updater 需要的 .app.tar.gz 与签名，downloads 供 /api/desktop-downloads
// 在 fallback 路径还原 macOS DMG 等安装入口。
export const extractFallbackDownloads = (release) => {
  const seen = new Set();
  const entries = [];
  for (const asset of release?.assets ?? []) {
    const name = typeof asset?.name === 'string' ? asset.name.split('/').pop() : '';
    if (!name || seen.has(name) || !classifyInstallAsset(name)) continue;
    const url = publicGithubDownloadUrl(asset?.browser_download_url);
    if (!url) continue;
    const urlName = decodeURIComponent(url.split('/').pop() ?? '');
    if (urlName && urlName !== name) continue;
    seen.add(name);
    const entry = { name, url };
    if (typeof asset.size === 'number' && asset.size >= 0) entry.size = asset.size;
    const digest = installerDigest(asset, release.tag_name);
    if (digest) entry.digest = digest;
    entries.push(entry);
  }
  return entries.sort((left, right) => {
    const lc = classifyInstallAsset(left.name);
    const rc = classifyInstallAsset(right.name);
    return (
      PLATFORM_ORDER.indexOf(lc.platform) - PLATFORM_ORDER.indexOf(rc.platform)
      || (kindRank[lc.kind] ?? 9) - (kindRank[rc.kind] ?? 9)
      || left.name.localeCompare(right.name)
    );
  });
};

export const buildNextFallback = (current, release, manifest) => {
  const notes = typeof manifest.notes === 'string' && manifest.notes.trim() ? manifest.notes : (current.notes ?? null);
  const downloads = extractFallbackDownloads(release);
  const sameVersion = current.version === manifest.version;
  const samePlatforms = JSON.stringify(Object.keys(current.platforms ?? {}).sort()) === JSON.stringify(Object.keys(manifest.platforms).sort());
  // notes 也参与「是否已经一致」的判定：只比版本号会让同版本的重复跑永远修不好旧文案。
  const sameNotes = (current.notes ?? '') === (notes ?? '');
  // downloads 也参与幂等比对：同版本补齐或更新安装包条目时必须重写 fallback.json。
  const sameDownloads = JSON.stringify(current.downloads ?? []) === JSON.stringify(downloads);
  const next = { version: manifest.version, pub_date: release.published_at, platforms: manifest.platforms };
  if (notes) next.notes = notes;
  if (downloads.length > 0) next.downloads = downloads;
  return {
    changed: !(sameVersion && samePlatforms && sameNotes && sameDownloads),
    next,
    downloads,
  };
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const wanted = process.argv[2];
  const releaseUrl = wanted
    ? `https://api.github.com/repos/${REPO}/releases/tags/desktop-v${wanted.replace(/^v/, '')}`
    : `https://api.github.com/repos/${REPO}/releases/latest`;
  const headers = { 'User-Agent': 'anet-fallback-sync', Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

  const release = await (await fetch(releaseUrl, { headers })).json();
  if (!release?.tag_name || !Array.isArray(release.assets)) {
    console.error(`could not read the release (${releaseUrl}): ${release?.message ?? 'no assets'}`);
    process.exit(1);
  }
  const asset = release.assets.find(a => a.name === 'latest.json');
  if (!asset) {
    console.error(`release ${release.tag_name} has no latest.json yet`);
    process.exit(1);
  }
  const manifest = await (await fetch(asset.browser_download_url, { headers })).json();

  // #4399 —— notes 要跟着这一版走，不能继承上一版。
  //
  // 原来这里写的是 `if (current.notes) next.notes = current.notes`，于是版本号在动、文案永远停在
  // 第一次写进来的那一版：2026-11-10 实测 fallback.json 的 version 已是 0.2.498，而 notes 里
  // 写的还是「What's new in 0.2.288」。走静态兜底的客户端（动态端点被限流/超时）就会看到
  // 0.2.288 的更新内容配 0.2.498 的包。
  //
  // latest.json 里的 notes 就是这一版的 releaseBody（tauri-action 原样写入），所以优先用它；
  // 只有它缺失时才退回现有文案 —— 那至少不会比现在更糟。
  const current = JSON.parse(await readFile(FILE, 'utf8'));
  const { changed, next, downloads } = buildNextFallback(current, release, manifest);
  if (!changed) {
    console.log(`up-to-date: ${manifest.version}, ${Object.keys(manifest.platforms).length} platforms, ${downloads.length} downloads`);
    process.exit(0);
  }

  await writeFile(FILE, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`fallback ${current.version} -> ${manifest.version} (${Object.keys(manifest.platforms).length} platforms, ${downloads.length} downloads)`);
}
