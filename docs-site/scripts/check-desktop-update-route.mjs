import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { classifyInstallAsset } from '../api/desktop-downloads.mjs';

const config = JSON.parse(
  await readFile(new URL('../vercel.json', import.meta.url), 'utf8'),
);
const fallback = JSON.parse(
  await readFile(new URL('../docs/public/desktop/update/fallback.json', import.meta.url), 'utf8'),
);

const route = config.rewrites?.find(
  (entry) => entry.source === '/desktop/update/latest.json',
);

assert.equal(route?.destination, '/api/desktop-update-latest');
// Windows MSI accepts a numeric-only prerelease identifier (for example
// 0.2.33-1), but rejects identifiers such as 0.2.33-beta.1.
assert.match(fallback.version, /^\d+\.\d+\.\d+(?:-\d+)?$/);
assert.ok(fallback.platforms?.['darwin-aarch64']?.signature);
assert.ok(fallback.platforms?.['windows-x86_64']?.signature);

// 🔴 A fallback.json can be structurally perfect and still ship links nobody can
//    download. The release's own latest.json addresses assets by **numeric id**
//    (…/releases/download/desktop-vX/569210828); the sync recipe has to map those
//    ids back to filenames, and twice now a sync nearly shipped the id form —
//    this checker passed both times, because it only ever looked at route shape
//    and signatures. It could not see the defect it was standing next to.
//
//    Judge the URL itself: every platform URL must end in a real asset filename
//    that carries this exact version. No network needed, so it cannot flake in
//    CI — and a HEAD request would only prove the file exists *today*, while the
//    shape rule also catches "correct file, wrong version", which is the other
//    way this file goes stale.
const assetName = (url) => url.split('/').pop() ?? '';
// Shared with the loop below. A Linux fallback entry ends in .deb; a bare
// release asset id (digits only) must still fail this pattern.
const DOWNLOADABLE_ASSET = /\.(tar\.gz|dmg|exe|msi|deb)$/;
assert.match('ANet_0.2.223_amd64.deb', DOWNLOADABLE_ASSET);
assert.doesNotMatch('569210828', DOWNLOADABLE_ASSET);
for (const [platform, entry] of Object.entries(fallback.platforms ?? {})) {
  const url = entry?.url ?? '';
  const name = assetName(url);
  assert.ok(
    /^https:\/\/github\.com\//.test(url),
    `${platform}: url must be a public github.com download link, got ${url || '(empty)'}`,
  );
  assert.ok(
    !/^\d+$/.test(name),
    `${platform}: url ends in an asset id (${name}) — map release asset ids back to filenames; this link 404s for users`,
  );
  assert.ok(
    DOWNLOADABLE_ASSET.test(name),
    `${platform}: url must end in a downloadable asset filename, got ${name || '(empty)'}`,
  );
  assert.ok(
    name.includes(fallback.version),
    `${platform}: asset ${name} does not carry version ${fallback.version}`,
  );
  assert.ok(
    url.includes(`/download/desktop-v${fallback.version}/`),
    `${platform}: url must point at the desktop-v${fallback.version} release, got ${url}`,
  );
}

// #5956: fallback.json must also list real release installers in `downloads` so
// /api/desktop-downloads keeps macOS DMG when falling back from GitHub API.
assert.ok(
  Array.isArray(fallback.downloads) && fallback.downloads.length > 0,
  'fallback.json must include a non-empty downloads array',
);
const seenDownloads = new Set();
for (const entry of fallback.downloads) {
  const name = entry?.name ?? '';
  const url = entry?.url ?? '';
  const urlFile = assetName(url);
  assert.ok(
    typeof name === 'string' && name.length > 0,
    `downloads entry must have a non-empty name, got ${JSON.stringify(entry)}`,
  );
  assert.ok(!seenDownloads.has(name), `downloads contains duplicate asset ${name}`);
  seenDownloads.add(name);
  assert.ok(
    !/^\d+$/.test(name) && !/^\d+$/.test(urlFile),
    `downloads[${name}]: must not use a numeric release asset id (${url})`,
  );
  assert.ok(
    !/\.app\.tar\.gz$/i.test(name) && !/\.tar\.gz$/i.test(name),
    `downloads[${name}]: must not list updater archive (.tar.gz)`,
  );
  assert.ok(
    classifyInstallAsset(name) !== null,
    `downloads[${name}]: must be a recognized installable asset`,
  );
  assert.ok(
    /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//.test(url),
    `downloads[${name}]: url must be a public github.com download link, got ${url || '(empty)'}`,
  );
  assert.ok(
    url.endsWith(`/releases/download/desktop-v${fallback.version}/${name}`),
    `downloads[${name}]: url must point at desktop-v${fallback.version}/${name}, got ${url}`,
  );
  assert.ok(
    name.includes(fallback.version),
    `downloads[${name}]: filename does not carry version ${fallback.version}`,
  );
  if (entry.size !== undefined) {
    assert.ok(
      typeof entry.size === 'number' && entry.size > 0,
      `downloads[${name}]: size must be a positive number, got ${entry.size}`,
    );
  }
}
assert.ok(
  fallback.downloads.some((entry) => classifyInstallAsset(entry?.name)?.platform === 'macos' && /\.dmg$/i.test(entry?.name ?? '')),
  `fallback.json downloads must include a macOS .dmg installer for ${fallback.version}`,
);

await import('./desktop-update-dynamic.test.mjs');
console.log(`desktop updater dynamic route with ${fallback.version} fallback ok`);
