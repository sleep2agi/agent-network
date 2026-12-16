import assert from 'node:assert/strict';

// The store listing must survive both a failed desktop request and a refresh with a review-only IPA.
const store = 'https://apps.apple.com/app/id6785448946';
const catalog = {
  version: '99.2.245', tag: 'desktop-v99.2.245',
  platforms: [
    { id: 'android', assets: [{ name: 'example.apk', kind: 'apk', role: 'install', url: '/example.apk' }] },
    { id: 'ios', assets: [{ name: 'review.ipa', kind: 'ipa', role: 'audit', url: '/review.ipa' }] },
  ],
};

export async function checkIosDownload(browser, origin) {
  for (const path of ['/download', '/en/download']) {
    for (const [device, width, userAgent] of [
      ['iphone', 320, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'],
      ['ipad', 820, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'],
    ]) {
      // iPadOS in desktop mode sends a Mac UA with touch support.
      const page = await browser.newPage({ viewport: { width, height: 900 }, userAgent, hasTouch: true, isMobile: true });
      const offline = device === 'iphone';
      await page.route('**/api/desktop-downloads', r => offline ? r.abort() : r.fulfill({ json: catalog }));
      const response = await page.goto(origin + path);
      const html = await response.text();
      assert.ok(html.includes(`href="${store}"`), 'Missing App Store link before hydration');
      assert.doesNotMatch(html, /TestFlight/);
      await page.locator(offline ? '.missing[role=status]' : '#android a[href="/example.apk"]').waitFor({ timeout: 5000 });
      assert.equal(await page.locator('.download-recommendation a').getAttribute('href'), store);
      assert.equal(await page.locator('#ios a').getAttribute('href'), store);
      assert.equal(await page.locator('.missing #ios, a[href$=".ipa"], .pitch time, .pitch a[href$="#desktop"]').count(), 0);
      assert.ok(await page.locator('.pitch a[href$="#connect-client"]').isVisible());
      assert.doesNotMatch(await page.locator('#ios').innerText(), /99\.2\.245/);
      assert.match(await page.locator('#ios').innerText(), path === '/download' ? /中国大陆区/ : /mainland China/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.close();
      console.log(`PASS ${device} ${path} ${width}px · App Store link independent of desktop releases`);
    }
  }
}
