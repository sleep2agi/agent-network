import {
  DESKTOP_RELEASES_URL,
  DESKTOP_UPDATE_FALLBACK_URL,
  GITHUB_JSON_HEADERS,
  selectDesktopRelease,
} from './desktop-update-latest.mjs';

// Same release the desktop updater would ship: newest non-draft `desktop-v*`
// tag that carries `latest.json`. Installers are the other assets on that
// release. A platform with no matching file is omitted rather than pointed at
// an older filename.

const MIRROR_ROOT = 'https://modelscope.cn/datasets/SmartFlowAI/agent-network-releases/resolve/master/desktop';

// harmony = HarmonyOS NEXT(鸿蒙 5/6,不能装 .apk)。admin 2026-11-26:官网要留鸿蒙下载位;发布里有 .hap 才出按钮。
export const PLATFORM_ORDER = ['macos', 'windows', 'android', 'harmony', 'linux', 'ios'];
export const ANDROID_ROOT = 'https://modelscope.cn/datasets/SmartFlowAI/agent-network-releases/resolve/master/android';

export const assetArchitecture = (name) => {
  if (/android-universal|\.apk$/i.test(name)) return 'universal';
  if (/\.hap$/i.test(name)) return 'arm64';
  if (/(?:aarch64|arm64)/i.test(name)) return 'arm64';
  if (/(?:x64|x86_64|amd64)/i.test(name)) return 'x64';
  return null;
};

const VERSION_TEXT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const SAFE_FILENAME = /^[\w.+-]+$/;

export const classifyInstallAsset = (name) => {
  const file = String(name ?? '').split('/').pop() ?? '';
  if (!file || file.endsWith('.sig') || file === 'latest.json' || file === 'SHA256SUMS.txt') return null;
  const lower = file.toLowerCase();
  if (lower.endsWith('.app.tar.gz') || lower.endsWith('.tar.gz')) return null;
  if (lower.endsWith('.dmg')) return { platform: 'macos', kind: 'dmg', role: 'install' };
  if (lower.endsWith('.msi')) return { platform: 'windows', kind: 'msi', role: 'install' };
  if (lower.endsWith('.exe')) return { platform: 'windows', kind: 'nsis', role: 'install' };
  if (lower.endsWith('.deb')) return { platform: 'linux', kind: 'deb', role: 'install' };
  if (lower.endsWith('.appimage')) return { platform: 'linux', kind: 'appimage', role: 'install' };
  if (lower.endsWith('.apk')) return { platform: 'android', kind: 'apk', role: 'install' };
  // 2026-11-27:目前发布里的 .hap 是开发签名内测包,只有签名里登记过 UDID 的设备能装。
  // 归成 devtest:不当成普通安装包出大按钮、也不进「推荐下载」,页面只给开发者一个小链接。
  // 将来上架 / 公开签名的包换个文件名约定(如 _harmony-release.hap)再归 install。
  if (lower.endsWith('-release.hap') || lower.endsWith('_harmony-release.hap')) return { platform: 'harmony', kind: 'hap', role: 'install' };
  if (lower.endsWith('.hap')) return { platform: 'harmony', kind: 'hap', role: 'devtest' };
  if (lower.endsWith('.ipa')) return { platform: 'ios', kind: 'ipa', role: 'audit' };
  return null;
};

export const publicGithubDownloadUrl = (url) => {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return null;
  if (!parsed.pathname.includes('/releases/download/')) return null;
  return parsed.toString();
};

export const modelscopeMirrorUrl = (version, filename) => {
  if (!VERSION_TEXT.test(version) || !SAFE_FILENAME.test(filename)) return null;
  return `${MIRROR_ROOT}/${version}/${filename}`;
};

// Only carry published digests. A guessed URL has no integrity metadata.
export const installerDigest = (asset, tag) => {
  if (typeof asset?.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/i.test(asset.digest)) return null;
  const kind = classifyInstallAsset(asset.name)?.kind;
  if (kind === 'apk') return asset.digest.toLowerCase();
  if (!['nsis', 'msi'].includes(kind) || !SAFE_FILENAME.test(asset.name)
    || typeof tag !== 'string' || !tag.startsWith('desktop-v') || !VERSION_TEXT.test(tag.slice(9))
    || !Number.isSafeInteger(asset.size) || asset.size < 1
    || asset.browser_download_url !== `https://github.com/sleep2agi/agent-network-app/releases/download/${tag}/${asset.name}`) return null;
  return asset.digest.toLowerCase();
};

const assetRecord = (releaseTag, version, asset) => {
  const classified = classifyInstallAsset(asset?.name);
  if (!classified) return null;
  const filename = String(asset.name).split('/').pop();
  const attached = publicGithubDownloadUrl(asset.browser_download_url);
  const digest = attached && installerDigest(asset, releaseTag);
  const direct = attached
    || publicGithubDownloadUrl(
      `https://github.com/sleep2agi/agent-network-app/releases/download/${releaseTag}/${filename}`,
    );
  if (!direct) return null;
  return {
    platform: classified.platform,
    kind: classified.kind,
    role: classified.role,
    name: filename,
    architecture: assetArchitecture(filename),
    version,
    bytes: typeof asset.size === 'number' && asset.size >= 0 ? asset.size : null,
    ...(digest ? { digest } : {}),
    url: direct,
    mirrorUrl: classified.role === 'install' ? modelscopeMirrorUrl(version, filename) : null,
  };
};

export const kindRank = { dmg: 0, nsis: 0, deb: 0, apk: 0, hap: 0, ipa: 0, msi: 1, appimage: 1 };

const sortInstallAssets = (assets) => assets.sort((left, right) => (
  PLATFORM_ORDER.indexOf(left.platform) - PLATFORM_ORDER.indexOf(right.platform)
  || (kindRank[left.kind] ?? 9) - (kindRank[right.kind] ?? 9)
  || left.name.localeCompare(right.name)
));

export const catalogFromRelease = (release, version) => sortInstallAssets((release?.assets ?? [])
  .map((asset) => assetRecord(release.tag_name, version, asset))
  .filter(Boolean));

export const catalogFromFallbackDownloads = (downloads, version) => {
  if (!Array.isArray(downloads)) return [];
  const seen = new Set();
  const assets = [];
  for (const entry of downloads) {
    const direct = publicGithubDownloadUrl(entry?.url);
    if (!direct) continue;
    const urlName = decodeURIComponent(direct.split('/').pop() ?? '');
    const name = typeof entry?.name === 'string' && entry.name.trim()
      ? entry.name.split('/').pop()
      : urlName;
    if (!name || seen.has(name)) continue;
    if (urlName && urlName !== name) continue;
    const record = assetRecord(`desktop-v${version}`, version, {
      name,
      size: entry?.size,
      digest: entry?.digest,
      browser_download_url: direct,
    });
    if (!record) continue;
    seen.add(name);
    assets.push(record);
  }
  return sortInstallAssets(assets);
};

export const catalogFromUrls = (urls, version) => {
  const seen = new Set();
  const assets = [];
  for (const url of urls) {
    const direct = publicGithubDownloadUrl(url);
    if (!direct) continue;
    const filename = direct.split('/').pop();
    if (!filename || seen.has(filename)) continue;
    const record = assetRecord(`desktop-v${version}`, version, {
      name: decodeURIComponent(filename),
      browser_download_url: direct,
    });
    if (!record) continue;
    seen.add(filename);
    assets.push(record);
  }
  return sortInstallAssets(assets);
};

export const groupPlatforms = (assets) => PLATFORM_ORDER.map((id) => ({
  id,
  assets: assets.filter((asset) => asset.platform === id),
}));

const fetchJson = async (fetchImpl, url, headers = {}) => {
  const response = await fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response.json();
};

// VitePress also uses this to render usable links before any client requests.
// Keep release notes, updater archives and signatures out of the page data.
export const catalogFromManifest = (manifest) => {
  const version = manifest?.version;
  if (!VERSION_TEXT.test(version)) throw new Error('invalid desktop release version');
  const downloads = catalogFromFallbackDownloads(manifest.downloads, version);
  const assets = downloads.length ? downloads : catalogFromUrls(
    Object.values(manifest.platforms ?? {}).map((entry) => entry?.url), version,
  );
  if (!assets.some((file) => file.role === 'install')) throw new Error('no public installers');
  return {
    version, tag: `desktop-v${version}`, source: 'fallback',
    releaseUrl: `https://github.com/sleep2agi/agent-network-app/releases/tag/desktop-v${version}`,
    publishedAt: typeof manifest.pub_date === 'string' ? manifest.pub_date : null,
    platforms: groupPlatforms(assets),
  };
};

// A new GitHub release can precede the mirror upload. Check each candidate
// independently so a missing DMG does not disable a working Windows mirror.
// Run on the server and at static build time, never in the visitor's browser.
export const checkDownloadMirrors = async (catalog, fetchImpl = fetch) => {
  const signal = AbortSignal.timeout(2500);
  const checked = structuredClone(catalog);
  const assets = checked.platforms.flatMap(p => p.assets);
  await Promise.all(assets.map(async asset => {
    const url = asset.mirrorUrl;
    if (!url) return;
    asset.mirrorUrl = null;
    if (url !== modelscopeMirrorUrl(catalog.version, asset.name)
      || !Number.isSafeInteger(asset.bytes) || asset.bytes < 1) return;
    try {
      const response = await fetchImpl(url, { method: 'HEAD', signal });
      if (response.status === 200 && response.headers.get('content-length') === String(asset.bytes)) {
        asset.mirrorUrl = url;
      }
    } catch {
      // Keep the GitHub installer available on mirror timeout or network error.
    }
  }));
  return checked;
};

const resolveDesktopCatalog = async (fetchImpl = fetch) => {
  try {
    const releases = await fetchJson(fetchImpl, DESKTOP_RELEASES_URL, GITHUB_JSON_HEADERS);
    const selected = selectDesktopRelease(Array.isArray(releases) ? releases : []);
    if (!selected) throw new Error('no published desktop release has latest.json');
    const assets = catalogFromRelease(selected.release, selected.version.text);
    if (assets.length === 0) throw new Error('release has no installable assets');
    return {
      version: selected.version.text,
      tag: selected.release.tag_name,
      source: selected.release.tag_name,
      releaseUrl: selected.release.html_url
        || `https://github.com/sleep2agi/agent-network-app/releases/tag/${selected.release.tag_name}`,
      publishedAt: selected.release.published_at ?? null,
      platforms: groupPlatforms(assets),
    };
  } catch {
    return catalogFromManifest(await fetchJson(fetchImpl, DESKTOP_UPDATE_FALLBACK_URL));
  }
};

// Android is published independently, not necessarily attached to desktop-v*.
// Use the channel's own version and checksum; never invent a GitHub APK asset.
export const resolveAndroidDownload = async (fetchImpl = fetch) => {
  try {
    const response = await fetchImpl(`${ANDROID_ROOT}/latest/VERSION`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    const version = (await response.text()).trim();
    if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
    const name = `agent-network-${version}.apk`;
    const url = `${ANDROID_ROOT}/${name}`;
    const [sums, file] = await Promise.all([
      fetchImpl(`${url}.sha256`, { signal: AbortSignal.timeout(5000) }),
      fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(5000) }),
    ]);
    if (!sums.ok) return null;
    const match = /^([a-f0-9]{64})\s+(.+)$/i.exec((await sums.text()).trim());
    if (!match || match[2] !== name) return null;
    if (!file.ok) return null;
    return { platform: 'android', kind: 'apk', role: 'install', name, version,
      architecture: 'universal', bytes: null, url: null, mirrorUrl: url,
      digest: 'sha256:' + match[1].toLowerCase(),
      checksumUrl: `${url}.sha256`, notesUrl: `${ANDROID_ROOT}/${version}/notes.md`,
      source: 'android-channel' };
  } catch {
    return null;
  }
};

export const resolveDesktopDownloads = async (fetchImpl = fetch) => {
  const [catalog, android] = await Promise.all([
    resolveDesktopCatalog(fetchImpl).then(catalog => checkDownloadMirrors(catalog, fetchImpl)),
    resolveAndroidDownload(fetchImpl),
  ]);
  if (android) {
    const platform = catalog.platforms.find((entry) => entry.id === 'android');
    // Do not replace an attached APK with an older independent channel.
    const newer = android.version.split('.').map(Number);
    const current = catalog.version.split('.').map(Number);
    const delta = newer.map((part, index) => part - current[index]).find((part) => part !== 0) ?? 0;
    if (!platform.assets.length || delta >= 0) {
      const same = platform.assets.find(a => a.kind === 'apk' && a.version === android.version
        && a.digest === android.digest && SAFE_FILENAME.test(a.name)
        && a.url === `https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v${android.version}/${a.name}`);
      platform.assets = [same ? { ...android, url: same.url, bytes: same.bytes } : android];
    }
  }
  return catalog;
};

export default async function handler(_request, response) {
  try {
    const catalog = await resolveDesktopDownloads();
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    response.setHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=60, stale-while-revalidate=180');
    response.setHeader('X-Anet-Download-Source', catalog.source);
    response.status(200).json(catalog);
  } catch {
    response.setHeader('Cache-Control', 'no-store');
    response.status(503).json({ error: 'desktop_downloads_unavailable' });
  }
}
