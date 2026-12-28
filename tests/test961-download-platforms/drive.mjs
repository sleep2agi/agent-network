import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { chromium } from '/browser/node_modules/playwright/index.mjs';

const root = '/site/docs/.vitepress/dist';
const asset = (platform, kind, architecture, name, extra = {}) => ({ platform, kind, architecture,
  name, role: 'install', bytes: 123456, version: '99.2.245',
  url: `https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v99.2.245/${name}`,
  mirrorUrl: `https://modelscope.cn/desktop/99.2.245/${name}`, ...extra });
const sample = Buffer.from('windows-installer-fixture');
const catalog = { version: '99.2.245', tag: 'desktop-v99.2.245', source: 'desktop-v99.2.245',
  releaseUrl: 'https://github.com/sleep2agi/agent-network-app/releases/tag/desktop-v99.2.245',
  publishedAt: '2026-10-11T19:59:10Z', platforms: [
    { id: 'macos', assets: [asset('macos', 'dmg', 'arm64', 'ANet_99.2.245_aarch64.dmg')] },
    { id: 'windows', assets: [asset('windows', 'nsis', 'x64', 'ANet_99.2.245_x64-setup.exe', {
      bytes: sample.length, digest: 'sha256:' + createHash('sha256').update(sample).digest('hex'),
    })] },
    { id: 'android', assets: [asset('android', 'apk', 'universal', 'agent-network-99.2.245.apk', { url: null,
      mirrorUrl: 'https://modelscope.cn/android/agent-network-99.2.245.apk',
      checksumUrl: 'https://modelscope.cn/android/agent-network-99.2.245.apk.sha256' })] },
    { id: 'linux', assets: [] }, { id: 'ios', assets: [] },
  ] };
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.html': 'text/html' };
const server = createServer(async (req, res) => {
  if (req.url === '/api/desktop-downloads') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(catalog)); return; }
  const path = req.url.split('?')[0];
  for (const suffix of ['', '.html', '/index.html']) {
    const filename = root + path + suffix;
    try {
      if (!(await stat(filename)).isFile()) continue;
      const ext = filename.slice(filename.lastIndexOf('.'));
      res.setHeader('content-type', mime[ext] || 'application/octet-stream');
      res.end(await readFile(filename)); return;
    } catch {}
  }
  res.writeHead(404); res.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
let passed = 0;
try {
  for (const [platform, ua, width] of [
    ['macos', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 1280],
    ['windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 1280],
    ['android', 'Mozilla/5.0 (Linux; Android 14)', 390],
  ]) for (const language of ['zh', 'en']) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, userAgent: ua });
    // Delay the live response until we've exercised the actual first paint.
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/desktop-downloads', async route => {
      await held;
      await route.continue();
    });
    await page.goto(origin + (language === 'zh' ? '/download' : '/en/download'));
    const action = page.locator('.download-recommendation a');
    await action.waitFor({ timeout: 2500 });
    const initial = await action.getAttribute('href');
    assert.equal(initial, await page.locator('#' + platform + ' .get').getAttribute('href'));
    assert.match(initial, /^https:\/\/.+\.(?:dmg|exe|apk)$/i);
    assert.equal(await page.locator('.skeleton, .waiting').count(), 0);
    release();
    await page.waitForFunction(href => document.querySelector('.download-recommendation a')?.href !== href, initial);
    assert.ok((await page.locator('.download-recommendation a').getAttribute('href')).includes(platform === 'android' ? '/android/' : '99.2.245/'));
    assert.ok((await page.locator('.download-recommendation').innerText()).includes(platform === 'macos' ? (language === 'zh' ? 'Apple 芯片' : 'Apple Silicon') : platform === 'windows' ? 'x64' : '99.2.245'));
    // 中文页默认国内镜像，英文页默认 GitHub（安卓只有镜像）。
    assert.ok((await page.locator('.download-recommendation a').getAttribute('href')).startsWith(language === 'zh' || platform === 'android' ? 'https://modelscope.cn/' : 'https://github.com/'));
    assert.equal(await page.locator('#linux a').count(), 0);
    assert.equal(await page.locator('#android a[href*="github.com"]').count(), 0);
    assert.equal(await page.locator('.download-cli a').count(), 1);
    if (platform === 'android') {
      const apk = catalog.platforms.find(p => p.id === 'android').assets[0];
      assert.equal(await page.locator('time').count(), 0);
      assert.equal((await page.locator('#download .release').innerText()).trim().replace(/\s+/g, ' '), `Android v${apk.version}`);
    } else {
      assert.ok(await page.locator('time').textContent() === '2026-10-11');
    }
    if (platform === 'windows') {
      const open = page.locator('.download-recommendation .verify-file');
      await open.click();
      const check = page.locator('#download dialog[open]');
      await check.waitFor({ timeout: 2500 });
      const uploads = [];
      page.on('request', r => { if (r.method() !== 'GET') uploads.push(r.method()); });
      for (const [file, state] of [[Buffer.alloc(sample.length), 'mismatch'], [sample, 'match']]) {
        await check.locator('input[type=file]').setInputFiles({
          name: 'download (1).exe', mimeType: 'application/octet-stream', buffer: file,
        });
        await check.locator('[data-check=' + state + ']').waitFor({ timeout: 2500 });
      }
      assert.equal(uploads.length, 0);
      await page.keyboard.press('Escape');
      await check.waitFor({ state: 'hidden' });
      assert.ok(await open.evaluate(el => el === document.activeElement));
    }
    // The selected computer affects setup instructions, never the package recommendation.
    const tools = page.locator('#local-runtimes');
    const currentOs = tools.locator('input:checked');
    const recommended = await action.getAttribute('href');
    assert.equal(await currentOs.inputValue(), platform === 'windows' ? 'windows' : 'macos');
    assert.equal(await tools.locator('details[open]').count(), 0);
    for (const os of ['windows', 'linux', 'macos']) {
      await tools.getByText({ macos: 'macOS', windows: 'Windows', linux: 'Linux' }[os], { exact: true }).click();
      assert.equal(await currentOs.inputValue(), os);
      assert.equal(await tools.locator('details[open]').count(), 0);
      const summaries = tools.locator('summary');
      assert.equal(await summaries.count(), 3);
      if (os === 'windows') {
        assert.match(await summaries.nth(0).innerText(), /共存|Shared terminal/);
        assert.match(await summaries.nth(1).innerText(), /已有服务|Existing server/);
      }
      await summaries.first().focus();
      await page.keyboard.press('Enter');
      assert.equal(await tools.locator('details[open] dd:visible').count(), 3);
      await summaries.nth(1).click();
      assert.equal(await tools.locator('details[open]').count(), 1);
      const prefix = language === 'zh' ? '' : '/en';
      assert.equal(await tools.locator('details[open] a').first().getAttribute('href'), prefix + '/guide/opencode');
      assert.equal(await action.getAttribute('href'), recommended);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    }
    await tools.locator('details[open] summary').click();
    await page.evaluate(() => window.scrollTo(0, 0));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    if (process.env.EVIDENCE_DIR && language === 'zh' && platform !== 'windows') {
      await page.screenshot({ path: `${process.env.EVIDENCE_DIR}/${platform}.png`, fullPage: true });
    }
    console.log(`PASS ${platform}/${language}/${width}px: recommendation, architecture, no fake package, CLI, date, no overflow`);
    passed++; await page.close();
  }
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
assert.equal(passed, 6);
console.log('6/6 browser cases passed; fixture API, no live installation or account activity');
