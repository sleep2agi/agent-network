import assert from 'node:assert/strict';
import fs from 'node:fs';
import { extractFallbackDownloads } from './sync-desktop-fallback.mjs';
import {
  catalogFromRelease,
  catalogFromManifest,
  catalogFromUrls,
  checkDownloadMirrors,
  classifyInstallAsset,
  modelscopeMirrorUrl,
  publicGithubDownloadUrl,
  resolveDesktopDownloads,
  resolveAndroidDownload,
  assetArchitecture,
} from '../api/desktop-downloads.mjs';

assert.equal(classifyInstallAsset('Agent.Network_0.2.228_aarch64.app.tar.gz'), null);
assert.equal(classifyInstallAsset('Agent.Network_0.2.228_aarch64.app.tar.gz.sig'), null);
assert.equal(classifyInstallAsset('latest.json'), null);
assert.equal(classifyInstallAsset('569210828'), null);
assert.equal(classifyInstallAsset('Agent.Network_0.2.228_aarch64.dmg')?.kind, 'dmg');
assert.equal(classifyInstallAsset('Agent.Network_0.2.228_x64-setup.exe')?.kind, 'nsis');
assert.equal(classifyInstallAsset('Agent.Network_0.2.228_x64_en-US.msi')?.kind, 'msi');
assert.equal(classifyInstallAsset('ANet_0.2.228_amd64.deb')?.platform, 'linux');
assert.equal(classifyInstallAsset('Agent.Network_0.2.228_amd64.AppImage')?.kind, 'appimage');
assert.equal(classifyInstallAsset('Agent.Network_0.2.228_android-universal.apk')?.platform, 'android');
assert.equal(classifyInstallAsset('Agent.Network_0.2.41_ios.ipa')?.role, 'audit');
// 鸿蒙 NEXT 的 .hap(admin 2026-11-26 官网鸿蒙下载位):归 harmony 平台、安装包、arm64。
// 2026-11-27:开发签名内测包(只在登记过 UDID 的设备上能装)不当普通安装包,不出大按钮、不进推荐。
assert.deepEqual(classifyInstallAsset('ANet_0.2.626_harmony.hap'), { platform: 'harmony', kind: 'hap', role: 'devtest' });
// 将来公开签名的包按约定命名后才当安装包。
assert.deepEqual(classifyInstallAsset('ANet_0.2.700_harmony-release.hap'), { platform: 'harmony', kind: 'hap', role: 'install' });
assert.equal(assetArchitecture('Agent.Network_0.2.623_harmony.hap'), 'arm64');

assert.equal(publicGithubDownloadUrl('https://api.github.com/repos/sleep2agi/agent-network-app/releases/assets/569210828'), null);
assert.equal(publicGithubDownloadUrl('javascript:alert(1)'), null);
assert.match(
  publicGithubDownloadUrl('https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.228/Agent.Network_0.2.228_amd64.deb'),
  /\/download\/desktop-v0\.2\.228\/Agent\.Network_0\.2\.228_amd64\.deb$/,
);
assert.equal(modelscopeMirrorUrl('0.2.228', '../secret'), null);
assert.equal(
  modelscopeMirrorUrl('0.2.228', 'Agent.Network_0.2.228_aarch64.dmg'),
  'https://modelscope.cn/datasets/SmartFlowAI/agent-network-releases/resolve/master/desktop/0.2.228/Agent.Network_0.2.228_aarch64.dmg',
);

const release = (tag, names, { draft = false } = {}) => ({
  tag_name: tag,
  draft,
  html_url: `https://github.com/sleep2agi/agent-network-app/releases/tag/${tag}`,
  assets: [
    {
      name: 'latest.json',
      url: `https://api.github.com/repos/sleep2agi/agent-network-app/releases/assets/1`,
      browser_download_url: `https://github.com/sleep2agi/agent-network-app/releases/download/${tag}/latest.json`,
    },
    ...names.map((name, index) => ({
      name,
      size: (index + 1) * 1024 * 1024,
      url: `https://api.github.com/repos/sleep2agi/agent-network-app/releases/assets/${9000 + index}`,
      browser_download_url: `https://github.com/sleep2agi/agent-network-app/releases/download/${tag}/${name}`,
    })),
  ],
});

const published = release('desktop-v0.2.226', [
  'Agent.Network_0.2.226_aarch64.app.tar.gz',
  'Agent.Network_0.2.226_aarch64.dmg',
  'Agent.Network_0.2.226_x64-setup.exe',
  'Agent.Network_0.2.226_x64_en-US.msi',
  'Agent.Network_0.2.226_android-universal.apk',
]);
const draft = release('desktop-v0.2.228', [
  'Agent.Network_0.2.228_aarch64.dmg',
  'Agent.Network_0.2.228_amd64.deb',
  'Agent.Network_0.2.228_amd64.AppImage',
], { draft: true });

const fromPublished = catalogFromRelease(published, '0.2.226');
assert.deepEqual(fromPublished.map((asset) => asset.kind), ['dmg', 'nsis', 'msi', 'apk']);
assert.equal(fromPublished[0].url, 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.226/Agent.Network_0.2.226_aarch64.dmg');
assert.equal(fromPublished.find((asset) => asset.platform === 'linux'), undefined);

const withLinux = catalogFromRelease(release('desktop-v0.2.228', [
  'Agent.Network_0.2.228_amd64.deb',
  'Agent.Network_0.2.228_amd64.AppImage',
  'Agent.Network_0.2.228_ios.ipa',
]), '0.2.228');
assert.deepEqual(withLinux.map((asset) => `${asset.platform}:${asset.kind}:${asset.role}`), [
  'linux:deb:install',
  'linux:appimage:install',
  'ios:ipa:audit',
]);
assert.equal(withLinux.find((asset) => asset.kind === 'ipa').mirrorUrl, null);
assert.ok(withLinux.find((asset) => asset.kind === 'deb').mirrorUrl?.endsWith('/0.2.228/Agent.Network_0.2.228_amd64.deb'));

const calls = [];
const dynamicFetch = async (url, options) => {
  calls.push(url);
  if (url.includes('/desktop/')) {
    assert.equal(options.method, 'HEAD');
    assert.ok(options.signal instanceof AbortSignal);
    if (url.endsWith('.dmg')) return new Response(null, { status: 404 });
    if (url.endsWith('.msi')) throw new DOMException('mirror timeout', 'TimeoutError');
    if (url.endsWith('.apk')) return new Response(null, { headers: { 'content-length': '1' } });
    return new Response(null, { headers: { 'content-length': String(published.assets[3].size) } });
  }
  return { ok: true, json: async () => [draft, published, release('mobile-v9.0.0', ['Agent.Network_9.0.0_aarch64.dmg'])] };
};
const dynamic = await resolveDesktopDownloads(dynamicFetch);
assert.equal(dynamic.source, 'desktop-v0.2.226');
assert.equal(dynamic.version, '0.2.226');
assert.equal(dynamic.platforms.find((platform) => platform.id === 'linux').assets.length, 0);
assert.equal(dynamic.platforms.find((platform) => platform.id === 'macos').assets[0].name, 'Agent.Network_0.2.226_aarch64.dmg');
assert.equal(calls.length, 6); // release + independent Android channel + four installer HEADs
const liveInstallers = dynamic.platforms.flatMap(p => p.assets);
assert.ok(liveInstallers.every(a => a.url.startsWith('https://github.com/')));
assert.deepEqual(liveInstallers.filter(a => a.mirrorUrl).map(a => a.kind), ['nsis']);
assert.equal(calls.some(url => url.endsWith('tar.gz')), false);

const legacyFallbackManifest = {
  version: '0.2.33-3',
  pub_date: '2026-01-01T00:00:00.000Z',
  platforms: {
    'windows-x86_64': { url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.33-3/win.exe' },
    'linux-x86_64': { url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.33-3/linux.deb' },
    'darwin-aarch64': { url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.33-3/mac.app.tar.gz' },
    'bogus': { url: 'https://api.github.com/repos/sleep2agi/agent-network-app/releases/assets/569210828' },
  },
};
assert.deepEqual(catalogFromUrls(Object.values(legacyFallbackManifest.platforms).map((entry) => entry.url), '0.2.33-3').map((asset) => asset.kind), ['nsis', 'deb']);

const legacyFallbackFetch = async (url) => {
  if (String(url).includes('/releases?')) return { ok: false, status: 502 };
  if (String(url).includes('/android/')) return { ok: false, status: 404 };
  assert.match(String(url), /fallback\.json$/);
  return { ok: true, json: async () => legacyFallbackManifest };
};
const legacyFallback = await resolveDesktopDownloads(legacyFallbackFetch);
assert.equal(legacyFallback.source, 'fallback');
assert.equal(legacyFallback.version, '0.2.33-3');
assert.deepEqual(legacyFallback.platforms.find((platform) => platform.id === 'macos').assets, []);
assert.equal(legacyFallback.platforms.find((platform) => platform.id === 'linux').assets[0].kind, 'deb');

// #5956: fallback.json carries real release installers in `downloads` so macOS DMG is preserved
// while `platforms` keeps `.app.tar.gz` for Tauri updater.
const fallbackManifestWithDownloads = {
  version: '0.2.654',
  pub_date: '2026-12-02T02:39:19Z',
  platforms: {
    'darwin-aarch64': {
      signature: 'mac-sig',
      url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_aarch64.app.tar.gz',
    },
    'windows-x86_64': {
      signature: 'win-sig',
      url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_x64-setup.exe',
    },
  },
  downloads: [
    {
      name: 'ANet_0.2.654_x64_en-US.msi',
      url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_x64_en-US.msi',
      size: 50565120,
    },
    {
      name: 'ANet_0.2.654_aarch64.dmg',
      url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_aarch64.dmg',
      size: 35891098,
    },
    {
      name: 'ANet_0.2.654_x64-setup.exe',
      url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_x64-setup.exe',
      size: 36631452,
    },
    // Non-installers / non-public URLs must still be ignored and never synthesized.
    {
      name: 'ANet_0.2.654_aarch64.app.tar.gz',
      url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_aarch64.app.tar.gz',
      size: 36520897,
    },
    {
      name: '569210828',
      url: 'https://api.github.com/repos/sleep2agi/agent-network-app/releases/assets/569210828',
      size: 123,
    },
  ],
};
const fallbackWithDownloadsFetch = async (url, options) => {
  if (String(url).includes('/desktop/0.2.654/')) {
    assert.equal(options.method, 'HEAD');
    const file = fallbackManifestWithDownloads.downloads.find(a => url.endsWith('/' + a.name));
    return new Response(null, { headers: { 'content-length': String(file.size) } });
  }
  if (String(url).includes('/releases?')) return { ok: false, status: 502 };
  if (String(url).includes('/android/')) return { ok: false, status: 404 };
  assert.match(String(url), /fallback\.json$/);
  return { ok: true, json: async () => fallbackManifestWithDownloads };
};
const fallbackWithDownloads = await resolveDesktopDownloads(fallbackWithDownloadsFetch);
assert.equal(fallbackWithDownloads.source, 'fallback');
assert.equal(fallbackWithDownloads.version, '0.2.654');
const fallbackMacAssets = fallbackWithDownloads.platforms.find((platform) => platform.id === 'macos').assets;
assert.equal(fallbackMacAssets.length, 1);
assert.deepEqual(fallbackMacAssets[0], {
  platform: 'macos',
  kind: 'dmg',
  role: 'install',
  name: 'ANet_0.2.654_aarch64.dmg',
  architecture: 'arm64',
  version: '0.2.654',
  bytes: 35891098,
  url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_aarch64.dmg',
  mirrorUrl: 'https://modelscope.cn/datasets/SmartFlowAI/agent-network-releases/resolve/master/desktop/0.2.654/ANet_0.2.654_aarch64.dmg',
});
const fallbackWinAssets = fallbackWithDownloads.platforms.find((platform) => platform.id === 'windows').assets;
assert.deepEqual(fallbackWinAssets.map((asset) => asset.kind), ['nsis', 'msi']);
assert.equal(fallbackWinAssets[0].bytes, 36631452);
assert.equal(fallbackWinAssets[1].bytes, 50565120);

// A static build without mirror access must still ship usable first-paint links.
const snapshot = catalogFromManifest(fallbackManifestWithDownloads);
const offline = await checkDownloadMirrors(snapshot, async () => { throw new Error('offline'); });
const links = offline.platforms.flatMap(p => p.assets);
assert.ok(links.length >= 3 && links.every(a => a.mirrorUrl === null && a.url.startsWith('https://github.com/')));
const recovered = await checkDownloadMirrors(snapshot, fallbackWithDownloadsFetch);
assert.deepEqual(recovered.platforms, fallbackWithDownloads.platforms);
const noSize = await checkDownloadMirrors(snapshot, async () => new Response(null));
assert.deepEqual(noSize, offline);
console.log('missing, late, mismatched and confirmed mirrors + offline snapshot: checks passed');

const handlerSource = fs.readFileSync(new URL('../api/desktop-downloads.mjs', import.meta.url), 'utf8');
assert.match(handlerSource, /selectDesktopRelease/);
assert.match(handlerSource, /setHeader\('Cache-Control', 'public, max-age=60, stale-while-revalidate=300'\)/);
assert.match(handlerSource, /desktop_downloads_unavailable/);

console.log('desktop downloads catalog: checks passed');

assert.equal(assetArchitecture('ANet_0.2.245_aarch64.dmg'), 'arm64');
assert.equal(assetArchitecture('ANet_0.2.245_x64-setup.exe'), 'x64');
assert.equal(assetArchitecture('unknown.dmg'), null);
const androidFetch = async (url, options) => {
  if (url.endsWith('/VERSION')) return { ok: true, text: async () => '0.2.245\n' };
  if (url.endsWith('.sha256')) return { ok: true, text: async () => `${'a'.repeat(64)}  agent-network-0.2.245.apk\n` };
  assert.equal(options.method, 'HEAD');
  return { ok: true };
};
const android = await resolveAndroidDownload(androidFetch);
assert.equal(android.version, '0.2.245');
assert.equal(android.url, null);
assert.match(android.mirrorUrl, /android\/agent-network-0\.2\.245\.apk$/);
assert.equal(await resolveAndroidDownload(async () => ({ ok: false })), null);
assert.equal(await resolveAndroidDownload(async (url) => ({ ok: true, text: async () => url.endsWith('/VERSION') ? '0.2.245' : `${'a'.repeat(64)}  wrong.apk` })), null);
const independent = await resolveDesktopDownloads(async (url, options) => String(url).includes('/releases?')
  ? { ok: true, json: async () => [published] } : androidFetch(url, options));
assert.equal(independent.platforms.find((platform) => platform.id === 'android').assets[0].version, '0.2.245');
const withChannel = async (candidate, fallback = false) => {
  const catalog = await resolveDesktopDownloads(async (url, options) => {
    if (String(url).includes('/releases?')) return { ok: !fallback, json: async () => [candidate] };
    if (String(url).endsWith('fallback.json')) return { ok: true, json: async () => ({
      version: '0.2.245', downloads: extractFallbackDownloads(candidate),
    }) };
    return androidFetch(url, options);
  });
  return catalog.platforms.find(p => p.id === 'android').assets[0];
};
const apkRelease = release('desktop-v0.2.245', ['Agent.Network_0.2.245_android-universal.apk']);
const apk = apkRelease.assets[1];
assert.equal((await withChannel(apkRelease)).url, null, 'a version alone is insufficient');
apk.digest = 'sha256:' + 'b'.repeat(64);
assert.equal((await withChannel(apkRelease)).url, null, 'different binaries stay separate');
apk.digest = 'sha256:' + 'A'.repeat(64);
for (const fallback of [false, true]) {
  const both = await withChannel(apkRelease, fallback);
  assert.equal(both.url, apk.browser_download_url);
  assert.equal(both.bytes, apk.size);
  assert.equal(both.mirrorUrl, android.mirrorUrl);
  assert.equal(both.checksumUrl, android.checksumUrl);
}
const older = release('desktop-v0.2.244', ['Agent.Network_0.2.244_android-universal.apk']);
older.assets[1].digest = apk.digest;
assert.equal((await withChannel(older)).url, null, 'a newer channel cannot point at an older release');
const newerApk = release('desktop-v0.2.246', ['Agent.Network_0.2.246_android-universal.apk']);
assert.equal((await withChannel(newerApk)).url, newerApk.assets[1].browser_download_url);
for (const url of [undefined, apk.browser_download_url.replace('sleep2agi', 'other')]) {
  const candidate = { ...apkRelease, assets: [apkRelease.assets[0], { ...apk, browser_download_url: url }] };
  assert.equal((await withChannel(candidate)).url, null, 'no inferred or foreign GitHub link');
}
console.log('matched Android APK, static fallback and independent channel isolation: checks passed');
console.log('independent Android channel + architecture: checks passed');

const win = release('desktop-v0.2.245', ['ANet_0.2.245_x64-setup.exe', 'ANet_0.2.245_x64_en-US.msi']);
for (const a of win.assets.slice(1)) a.digest = 'sha256:' + 'A'.repeat(64);
const winDigests = candidate => {
  const live = catalogFromRelease(candidate, '0.2.245');
  const snapshot = catalogFromManifest({ version: '0.2.245', downloads: extractFallbackDownloads(candidate) });
  return [live, snapshot.platforms.find(p => p.id === 'windows').assets].map(items => items.map(a => a.digest));
};
for (const values of winDigests(win)) assert.deepEqual(values, Array(2).fill('sha256:' + 'a'.repeat(64)));
for (const patch of [{ digest: undefined }, { digest: 'sha256:invalid' }, { size: 0 },
  { browser_download_url: win.assets[1].browser_download_url.replace('sleep2agi', 'other') },
  { browser_download_url: win.assets[1].browser_download_url.replace('desktop-v0.2.245', 'desktop-v0.2.244') }]) {
  const stale = { ...win, assets: [win.assets[0], { ...win.assets[1], ...patch }] };
  for (const values of winDigests(stale)) assert.deepEqual(values, [undefined]);
}
console.log('Windows installer digests for the matching GitHub release and fallback passed');
