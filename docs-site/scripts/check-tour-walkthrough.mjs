#!/usr/bin/env node
// Playwright 4-act interactive walkthrough & overflow gate for /tour and /en/tour.
// Usage:
//   node scripts/check-tour-walkthrough.mjs [--dist DIR] [--shots DIR] [--dark] [--reduce-motion]

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt
}

const DIST = path.resolve(opt('dist', path.join(here, '..', 'docs', '.vitepress', 'dist')))
const SHOTS = opt('shots', '')

if (!existsSync(path.join(DIST, 'tour.html'))) {
  console.error(`FAIL(env): ${DIST}/tour.html not found — run npm run build first`)
  process.exit(2)
}

let chromium
try {
  ;({ chromium } = await import('playwright'))
} catch {
  console.error('FAIL(env): playwright not installed')
  process.exit(2)
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
}

async function resolveFile(urlPath) {
  let clean
  try { clean = decodeURIComponent(urlPath.split('?')[0]) } catch { return null }
  const base = path.join(DIST, path.normalize(clean).replace(/^([/\\])+/, ''))
  if (!(base === DIST || base.startsWith(DIST + path.sep))) return null
  const candidates = base === DIST ? [] : [base, `${base}.html`]
  for (const c of [...candidates, path.join(base, 'index.html')]) {
    try {
      if ((await stat(c)).isFile()) return c
    } catch {}
  }
  return null
}

const server = createServer(async (req, res) => {
  if ((req.url || '').startsWith('/api/desktop-downloads')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end('{}')
    return
  }
  const f = await resolveFile(req.url || '/')
  if (!f) {
    res.writeHead(404)
    res.end('404')
    return
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' })
  res.end(await readFile(f))
})

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const ORIGIN = `http://127.0.0.1:${server.address().port}`

const scenarios = [
  { name: 'zh-desktop', route: '/tour', width: 1440, height: 900, mobile: false },
  { name: 'zh-mobile', route: '/tour', width: 390, height: 844, mobile: true },
  { name: 'en-desktop', route: '/en/tour', width: 1440, height: 900, mobile: false },
  { name: 'en-mobile', route: '/en/tour', width: 390, height: 844, mobile: true },
]

const browser = await chromium.launch()
try {
  if (SHOTS) await mkdir(SHOTS, { recursive: true })

  for (const sc of scenarios) {
    const ctx = await browser.newContext({
      viewport: { width: sc.width, height: sc.height },
      isMobile: sc.mobile,
      hasTouch: sc.mobile,
      colorScheme: args.includes('--dark') ? 'dark' : 'light',
      reducedMotion: args.includes('--reduce-motion') ? 'reduce' : 'no-preference',
      locale: sc.route.startsWith('/en') ? 'en-US' : 'zh-CN',
    })
    const page = await ctx.newPage()
    const consoleErrors = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => consoleErrors.push(String(err)))

    const resp = await page.goto(ORIGIN + sc.route, { waitUntil: 'networkidle' })
    if (!resp || !resp.ok()) throw new Error(`${sc.name}: HTTP ${resp?.status()}`)

    const target = name => page.locator(`[data-tour-target="${name}"]`)
    // A centered example moves when the online-only shortcut appears. Check the final ring, too.
    const expectRing = async name => {
      await page.waitForFunction(key => {
        const button = document.querySelector('[data-tour-target="' + key + '"].is-hotspot')
        const ring = document.querySelector('.spotlight:not([hidden])')
        if (!button || !ring) return false
        const a = button.getBoundingClientRect()
        const b = ring.getBoundingClientRect()
        return Math.abs(a.x - b.x - 3) <= 1 && Math.abs(a.y - b.y - 3) <= 1
          && Math.abs(a.width - b.width + 6) <= 1 && Math.abs(a.height - b.height + 6) <= 1
      }, name, { timeout: 3000 })
    }
    const shot = async (label, selector = '.stage-outer') => {
      const metrics = await page.evaluate(() => {
        const zones = document.querySelectorAll('.stage-outer, .guide-bar, .modal-card, .modal-head, .role-option, .chat-stream, .composer, .starter-help, .convert-panel, .os-switcher')
        return [document.documentElement, ...zones].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className || 'document')
      })
      assert.deepEqual(metrics, [], `${sc.name} [${label}] overflow in ${metrics.join(', ')}`)
      assert.equal(await page.evaluate(() => window.innerWidth), sc.width)
      if (!SHOTS) return
      if (selector) await page.locator(selector).evaluate(e => e.scrollIntoView({ block: 'center', behavior: 'instant' }))
      await page.evaluate(() => document.fonts.ready)
      await page.waitForTimeout(230) // Let the client-style focus ring finish moving.
      await page.screenshot({ path: path.join(SHOTS, `${sc.name}-${label}.png`) })
    }
    await shot('initial', null)

    // Act 1. The preset is bundled, not a global Hub credential.
    await target('add-employee').click()
    assert.match(await target('preset-ready').innerText(), /OpenCode 免费预设 · 无需密钥|Free OpenCode preset · No API key/)
    await expectRing('preset-ready')
    await target('preset-ready').click()
    await shot('act1-modal')
    await target('confirm-create').click()
    await target('readonly-check').waitFor()
    await expectRing('starter-chip')
    assert(await target('readonly-check').evaluate(button => {
      const pane = button.closest('.chat-stream').getBoundingClientRect()
      return button.getBoundingClientRect().bottom <= pane.bottom + 1
    }), sc.name + ': read-only action clipped by composer')
    const style = await target('starter-chip').evaluate(e => {
      const chip = getComputedStyle(e)
      const ring = getComputedStyle(document.querySelector('.spotlight'))
      const help = document.querySelector('.help-toggle')
      return {
        radius: chip.borderRadius, surface: chip.backgroundColor,
        transition: ring.transitionDuration.split(',')[0], help: [help.offsetWidth, help.offsetHeight],
      }
    })
    assert.deepEqual(style, {
      radius: '18px 18px 4px', surface: args.includes('--dark') ? 'rgb(28, 25, 22)' : 'rgb(255, 255, 255)',
      transition: args.includes('--reduce-motion') ? '0s' : '0.2s', help: [44, 44],
    })
    await shot('act1-created')

    // Act 2. The example is a draft. Editing, opening help and closing it cannot send.
    const input = target('composer')
    const send = target('send-task')
    assert(await send.isDisabled())
    await input.fill('  ')
    assert(await send.isDisabled())
    await target('starter-chip').click()
    assert(await input.evaluate(e => document.activeElement === e))
    const draft = await input.inputValue()
    assert(draft.trim())
    assert.equal(await page.locator('.starter-chip, .user-bubble, [data-tour-target="readonly-check"]').count(), 0)
    assert(await send.evaluate(e => e.classList.contains('is-hotspot')))
    const edited = draft + (sc.route === '/tour' ? ' 请附测试结果。' : ' Include the test results.')
    await input.fill(edited)
    await expectRing('send-task')
    await shot('act2-draft')
    await target('starter-help').click()
    const help = page.locator('dialog[open]')
    await help.waitFor()
    await page.keyboard.press('Tab')
    assert(await help.evaluate(e => e.contains(document.activeElement)))
    await shot('act2-help', null)
    await page.keyboard.press('Escape')
    await help.waitFor({ state: 'hidden' })
    assert(await target('starter-help').evaluate(e => document.activeElement === e))
    assert.equal(await input.inputValue(), edited)
    assert.equal(await page.locator('.user-bubble').count(), 0)
    await send.click()
    await page.locator('[data-waiting="queued"]').waitFor()
    assert(await send.isDisabled())
    await page.locator('[data-waiting="starting"]').waitFor()
    await page.locator('.live-pill').waitFor()
    await shot('act2-progress')
    await target('delivery-card').waitFor({ timeout: 6000 })
    assert.equal(await page.locator('.user-bubble p').textContent(), edited)
    assert.equal(await page.locator('[data-waiting]').count(), 0)
    assert.equal(await page.locator('.tool-pill').count(), 3)
    await expectRing('delivery-card')
    await shot('act2-stream')
    await target('delivery-card').click()

    // Act 3. Wait for the receipt, not the timer duration.
    await target('nav-warroom').click()
    await target('dispatch-handoff').click()
    await page.locator('.handoff-btn.is-done').waitFor()
    await shot('act3-warroom')
    await target('dispatch-handoff').click()
    assert.match(await page.locator('.system-receipt').innerText(), /PR #128/)

    // Act 4. iOS goes to the store even if no desktop manifest was fetched.
    const convert = target('act4-download')
    await page.locator('.convert-panel.is-highlighted').waitFor()
    await shot('act4-convert', '#tour-convert')
    await convert.locator('[data-os="ios"]').click()
    assert.equal(await convert.locator('.cta-main').getAttribute('href'), 'https://apps.apple.com/app/id6785448946')
    assert.match(await convert.innerText(), /TestFlight/)
    await shot('act4-ios', '#tour-convert')

    // A read-only check is a separate, direct action. Never show a patch for it.
    await page.locator('[data-tour-mode="sandbox"]').click()
    await page.locator('.act-step').nth(1).click()
    await target('readonly-check').click()
    const status = page.locator(sc.mobile ? '.mobile-top-left small' : '.head-status')
    await page.locator('[data-waiting="queued"]').waitFor()
    assert.match(await status.innerText(), /排队中|Queued/)
    await page.locator('[data-waiting="starting"]').waitFor()
    assert.match(await status.innerText(), /启动中|Starting/)
    await page.locator('.agent-text').waitFor()
    assert.match(await status.innerText(), /在线|Online/)
    assert.match(await page.locator('.user-bubble p').textContent(), /只读验证|Read-only check/)
    assert.equal(await page.locator('[data-waiting], .delivery-card, .tool-pill').count(), 0)
    await shot('sandbox')
    await target('starter-chip').click()
    assert((await input.inputValue()).trim())
    assert.equal(await page.locator('.user-bubble').count(), 1)

    if (consoleErrors.length) {
      throw new Error(`${sc.name}: console errors: ${consoleErrors.join(' | ')}`)
    }
    console.log(`PASS ${sc.name} (${sc.width}x${sc.height}) — 4 acts + sandbox, 0 overflow, 0 console errors`)
    await ctx.close()
  }
} finally {
  await browser.close()
  server.close()
}
