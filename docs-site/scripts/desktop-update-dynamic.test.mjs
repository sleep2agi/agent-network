import assert from 'node:assert/strict';
import fs from 'node:fs';
import handler, {
  DESKTOP_UPDATE_MIRROR_URL,
  applyVerifiedMirrorUrls,
  compareDesktopVersions,
  resolveDesktopUpdate,
  selectDesktopRelease,
  selectUpdateRoute,
} from '../api/desktop-update-latest.mjs';

const release = (tag, { draft = false, asset = true } = {}) => ({
  tag_name: tag,
  draft,
  // `url` mirrors the GitHub *asset API* URL the updater used to translate, and it
  // keeps the real file name as its last segment so that
  // `validManifest()` (which resolves every platform to an asset of the release) and
  // `useBrowserDownloadUrls()` (which maps asset URL → browser download URL) can both
  // be exercised by the same fixture.
  assets: asset ? [{
    name: 'latest.json',
    url: `https://asset.test/${tag}/latest.json`,
    browser_download_url: `https://download.test/${tag}/latest.json`,
  }, {
    name: 'mac.tar.gz',
    url: `https://asset.test/${tag}/mac.tar.gz`,
    browser_download_url: `https://download.test/${tag}/mac.tar.gz`,
  }, {
    name: 'win.exe',
    url: `https://asset.test/${tag}/win.exe`,
    browser_download_url: `https://download.test/${tag}/win.exe`,
  }, {
    name: 'linux.deb',
    url: `https://asset.test/${tag}/linux.deb`,
    browser_download_url: `https://download.test/${tag}/linux.deb`,
  }] : [],
});
// The fixture must look like a manifest the release workflow actually publishes:
// every platform URL ends with the *file name* of an asset on that release, because
// `validManifest()` resolves each platform to a real asset before the endpoint is
// allowed to serve it. Keeping placeholder names here (mac/win/linux) made the
// fixture describe a manifest that points at files the release does not have — the
// route correctly rejected it and the whole check went red against a healthy route.
const manifest = (version) => ({
  version,
  platforms: {
    'darwin-aarch64': { signature: 'mac', url: `https://asset.test/desktop-v${version}/mac.tar.gz` },
    'windows-x86_64': { signature: 'win', url: `https://asset.test/desktop-v${version}/win.exe` },
    'linux-x86_64': { signature: 'linux', url: `https://asset.test/desktop-v${version}/linux.deb` },
    'linux-x86_64-deb': { signature: 'linux', url: `https://asset.test/desktop-v${version}/linux.deb` },
  },
});

assert.ok(compareDesktopVersions(
  { core: [0, 2, 33], pre: ['3'] },
  { core: [0, 2, 33], pre: ['2'] },
) > 0);
assert.equal(selectDesktopRelease([
  release('desktop-v0.2.32'),
  release('desktop-v0.2.33-2'),
  release('desktop-v0.2.33-3'),
])?.release.tag_name, 'desktop-v0.2.33-3');
assert.equal(selectDesktopRelease([
  release('desktop-v0.2.34', { draft: true }),
  release('mobile-v9.0.0'),
  release('desktop-v0.2.33-3'),
])?.release.tag_name, 'desktop-v0.2.33-3');

const calls = [];
const dynamicFetch = async (url) => {
  calls.push(url);
  if (url.includes('/releases?')) return { ok: true, json: async () => [release('desktop-v0.2.33-3')] };
  return { ok: true, json: async () => manifest('0.2.33-3') };
};
const dynamic = await resolveDesktopUpdate(dynamicFetch);
assert.equal(dynamic.source, 'desktop-v0.2.33-3');
assert.equal(dynamic.manifest.version, '0.2.33-3');
assert.equal(dynamic.manifest.platforms['darwin-aarch64'].url, 'https://download.test/desktop-v0.2.33-3/mac.tar.gz');
assert.equal(dynamic.manifest.platforms['windows-x86_64'].url, 'https://download.test/desktop-v0.2.33-3/win.exe');
assert.deepEqual(dynamic.manifest.platforms['linux-x86_64'], {
  signature: 'linux',
  url: 'https://download.test/desktop-v0.2.33-3/linux.deb',
});
assert.deepEqual(dynamic.manifest.platforms['linux-x86_64-deb'], {
  signature: 'linux',
  url: 'https://download.test/desktop-v0.2.33-3/linux.deb',
});
assert.equal(calls.length, 2);

// 0.2.287 published normalized manifests: the platform URLs are already public
// `releases/download/<tag>/<file>` links, so there is nothing to translate. Before the
// pass-through, every platform threw "no browser download URL" and the endpoint fell
// back to the static 0.2.286 manifest while 0.2.287 was live.
const publicManifest = (version) => ({
  version,
  platforms: {
    'darwin-aarch64': { signature: 'mac', url: `https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v${version}/mac.tar.gz` },
    'windows-x86_64': { signature: 'win', url: `https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v${version}/win.exe` },
  },
});
const publicFetch = async (url) => {
  if (url.includes('/releases?')) return { ok: true, json: async () => [release('desktop-v0.2.33-3')] };
  return { ok: true, json: async () => publicManifest('0.2.33-3') };
};
const publicResult = await resolveDesktopUpdate(publicFetch);
assert.equal(publicResult.source, 'desktop-v0.2.33-3');
assert.equal(publicResult.manifest.platforms['darwin-aarch64'].url,
  'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.33-3/mac.tar.gz');
assert.equal(publicResult.manifest.platforms['windows-x86_64'].url,
  'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.33-3/win.exe');

const fallbackFetch = async (url) => {
  if (url.includes('/releases?')) return { ok: false, status: 502 };
  assert.match(url, /fallback\.json$/);
  return {
    ok: true,
    json: async () => ({
      ...manifest('0.2.33-3'),
      pub_date: '2026-12-02T02:39:19Z',
      notes: 'release notes',
      downloads: [
        {
          name: 'ANet_0.2.33-3_aarch64.dmg',
          url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.33-3/ANet_0.2.33-3_aarch64.dmg',
          size: 35891098,
        },
      ],
    }),
  };
};
const fallbackResult = await resolveDesktopUpdate(fallbackFetch);
assert.equal(fallbackResult.source, 'fallback');
assert.deepEqual(
  Object.keys(fallbackResult.manifest).sort(),
  ['notes', 'platforms', 'pub_date', 'version'],
);
assert.equal('downloads' in fallbackResult.manifest, false);

const mismatchFetch = async (url) => {
  if (url.includes('/releases?')) return { ok: true, json: async () => [release('desktop-v0.2.33-3')] };
  if (url.includes('asset.test')) return { ok: true, json: async () => manifest('0.2.33-2') };
  return { ok: true, json: async () => manifest('0.2.33-3') };
};
assert.equal((await resolveDesktopUpdate(mismatchFetch)).source, 'fallback');

const handlerSource = fs.readFileSync(new URL('../api/desktop-update-latest.mjs', import.meta.url), 'utf8');
const vercelConfig = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
assert.match(handlerSource, /setHeader\('Cache-Control', 'no-store, max-age=0'\)/);
assert.equal(vercelConfig.headers[0].headers[0].value, 'no-store, max-age=0');

// #6736: CN IP auto-routing to signature-verified ModelScope mirror & explicit query overrides
assert.equal(selectUpdateRoute({ headers: { 'x-vercel-ip-country': 'CN' } }), 'mirror');
assert.equal(selectUpdateRoute({ headers: { 'X-Vercel-IP-Country': 'cn' } }), 'mirror');
assert.equal(selectUpdateRoute({ headers: { 'x-vercel-ip-country': 'US' } }), 'github');
assert.equal(selectUpdateRoute({ headers: {} }), 'github');
assert.equal(selectUpdateRoute({ url: '/desktop/update/latest.json?route=mirror', headers: { 'x-vercel-ip-country': 'US' } }), 'mirror');
assert.equal(selectUpdateRoute({ url: '/desktop/update/latest.json?route=github', headers: { 'x-vercel-ip-country': 'CN' } }), 'github');
assert.equal(selectUpdateRoute({ query: { route: 'mirror' }, headers: {} }), 'mirror');
assert.equal(selectUpdateRoute({ query: { route: 'github' }, headers: { 'x-vercel-ip-country': 'CN' } }), 'github');

const mirrorBase = publicManifest('0.2.33-3');
const mirrorGood = {
  version: '0.2.33-3',
  platforms: {
    'darwin-aarch64': { signature: 'mac', url: 'https://modelscope.cn/datasets/SmartFlowAI/agent-network-releases/resolve/master/desktop/latest/mac.tar.gz' },
    'windows-x86_64': { signature: 'win', url: 'https://cdn.modelscope.cn/datasets/SmartFlowAI/agent-network-releases/resolve/master/desktop/latest/win.exe' },
  },
};

// Lagging mirror version -> keep GitHub URLs untouched
const lagging = applyVerifiedMirrorUrls(mirrorBase, { ...mirrorGood, version: '0.2.33-2' });
assert.equal(lagging.route, 'github');
assert.equal(lagging.manifest.platforms['darwin-aarch64'].url, mirrorBase.platforms['darwin-aarch64'].url);

// Signature mismatch / untrusted host / HTTP scheme / filename mismatch -> reject replacement
const badEntries = applyVerifiedMirrorUrls(mirrorBase, {
  version: '0.2.33-3',
  platforms: {
    'darwin-aarch64': { signature: 'tampered', url: mirrorGood.platforms['darwin-aarch64'].url },
    'windows-x86_64': { signature: 'win', url: 'https://evilmodelscope.cn/desktop/latest/win.exe' },
  },
});
assert.equal(badEntries.route, 'github');
assert.deepEqual(badEntries.manifest, mirrorBase);

const badSchemeAndFilename = applyVerifiedMirrorUrls(mirrorBase, {
  version: '0.2.33-3',
  platforms: {
    'darwin-aarch64': { signature: 'mac', url: 'http://modelscope.cn/desktop/latest/mac.tar.gz' },
    'windows-x86_64': { signature: 'win', url: 'https://modelscope.cn/desktop/latest/other.exe' },
  },
});
assert.equal(badSchemeAndFilename.route, 'github');
assert.deepEqual(badSchemeAndFilename.manifest, mirrorBase);

// Partial valid platform replaces only the verified platform and keeps GitHub on rejected platform
const partialMirror = applyVerifiedMirrorUrls(mirrorBase, {
  version: '0.2.33-3',
  platforms: {
    'darwin-aarch64': mirrorGood.platforms['darwin-aarch64'],
    'windows-x86_64': { signature: 'wrong', url: mirrorGood.platforms['windows-x86_64'].url },
  },
});
assert.equal(partialMirror.route, 'mirror');
assert.equal(partialMirror.manifest.platforms['darwin-aarch64'].url, mirrorGood.platforms['darwin-aarch64'].url);
assert.equal(partialMirror.manifest.platforms['windows-x86_64'].url, mirrorBase.platforms['windows-x86_64'].url);

// Mirror HTTP 500 & timeout fall back cleanly to GitHub without throwing
const mirror500Fetch = async (url) => {
  if (url === DESKTOP_UPDATE_MIRROR_URL) return { ok: false, status: 500 };
  return publicFetch(url);
};
const res500 = await resolveDesktopUpdate(mirror500Fetch, { routePreference: 'mirror' });
assert.equal(res500.route, 'github');
assert.equal(res500.manifest.platforms['darwin-aarch64'].url, mirrorBase.platforms['darwin-aarch64'].url);

const mirrorTimeoutFetch = async (url) => {
  if (url === DESKTOP_UPDATE_MIRROR_URL) return new Promise(() => {});
  return publicFetch(url);
};
const resTimeout = await resolveDesktopUpdate(mirrorTimeoutFetch, { routePreference: 'mirror', mirrorTimeoutMs: 25 });
assert.equal(resTimeout.route, 'github');
assert.equal(resTimeout.manifest.platforms['darwin-aarch64'].url, mirrorBase.platforms['darwin-aarch64'].url);

// Handler end-to-end assertions for Vary, X-Anet-Update-Route, Cache-Control, X-Anet-Update-Source
const mockResponse = () => {
  const headers = {};
  let statusCode = 0;
  let body = null;
  return {
    headers,
    get statusCode() { return statusCode; },
    get body() { return body; },
    setHeader(name, value) { headers[name] = value; },
    status(code) { statusCode = code; return this; },
    json(payload) { body = payload; return this; },
    end() { return this; },
  };
};
const mirrorOkFetch = async (url) => (
  url === DESKTOP_UPDATE_MIRROR_URL ? { ok: true, json: async () => mirrorGood } : publicFetch(url)
);

const cnRes = mockResponse();
await handler({ method: 'GET', url: '/desktop/update/latest.json', headers: { 'x-vercel-ip-country': 'CN' } }, cnRes, mirrorOkFetch);
assert.equal(cnRes.statusCode, 200);
assert.equal(cnRes.headers['Cache-Control'], 'no-store, max-age=0');
assert.equal(cnRes.headers.Vary, 'x-vercel-ip-country');
assert.equal(cnRes.headers['X-Anet-Update-Source'], 'desktop-v0.2.33-3');
assert.equal(cnRes.headers['X-Anet-Update-Route'], 'mirror');
assert.equal(cnRes.body.platforms['darwin-aarch64'].url, mirrorGood.platforms['darwin-aarch64'].url);
assert.equal(cnRes.body.platforms['windows-x86_64'].url, mirrorGood.platforms['windows-x86_64'].url);

const usRes = mockResponse();
await handler({ method: 'GET', url: '/desktop/update/latest.json', headers: { 'x-vercel-ip-country': 'US' } }, usRes, mirrorOkFetch);
assert.equal(usRes.statusCode, 200);
assert.equal(usRes.headers.Vary, 'x-vercel-ip-country');
assert.equal(usRes.headers['X-Anet-Update-Route'], 'github');
assert.equal(usRes.body.platforms['darwin-aarch64'].url, mirrorBase.platforms['darwin-aarch64'].url);

const forceMirrorRes = mockResponse();
await handler({ method: 'GET', url: '/desktop/update/latest.json?route=mirror', headers: { 'x-vercel-ip-country': 'US' } }, forceMirrorRes, mirrorOkFetch);
assert.equal(forceMirrorRes.headers['X-Anet-Update-Route'], 'mirror');

const forceGithubRes = mockResponse();
await handler({ method: 'GET', url: '/desktop/update/latest.json?route=github', headers: { 'x-vercel-ip-country': 'CN' } }, forceGithubRes, mirrorOkFetch);
assert.equal(forceGithubRes.headers['X-Anet-Update-Route'], 'github');

console.log('desktop updater dynamic route: all checks passed');
