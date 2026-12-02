import assert from 'node:assert/strict';
import fs from 'node:fs';
import { compareDesktopVersions, resolveDesktopUpdate, selectDesktopRelease } from '../api/desktop-update-latest.mjs';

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

console.log('desktop updater dynamic route: 16 checks passed');
