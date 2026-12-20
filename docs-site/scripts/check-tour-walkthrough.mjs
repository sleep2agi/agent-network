#!/usr/bin/env node
// Playwright 4-act interactive walkthrough & overflow gate for /tour and /en/tour.
// Usage:
//   node scripts/check-tour-walkthrough.mjs [--dist DIR] [--shots DIR]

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
  const clean = decodeURIComponent(urlPath.split('?')[0])
  const base = path.join(DIST, path.normalize(clean).replace(/^([/\\])+/, ''))
  if (!base.startsWith(DIST)) return null
  for (const c of [base, `${base}.html`, path.join(base, 'index.html')]) {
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

    const assertNoOverflow = async (label) => {
      const m = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }))
      if (m.scrollWidth > sc.width + 1) {
        throw new Error(`${sc.name} [${label}]: horizontal overflow scrollWidth=${m.scrollWidth} > ${sc.width}`)
      }
    }

    await assertNoOverflow('initial')

    // Act 1: Open Create Modal -> Pick Preset -> Create & Go Online
    await page.locator('[data-tour-target="add-employee"]').click()
    await page.locator('[data-tour-target="preset-ready"]').click()
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${sc.name}-act1-modal.png`) })
    await page.locator('[data-tour-target="confirm-create"]').click()
    await page.waitForTimeout(650)
    await assertNoOverflow('act1-created')

    // Act 2: Click starter task chip -> stream Thinking + Tools + Delivery card
    await page.locator('[data-tour-target="starter-chip"]').click()
    await page.locator('[data-tour-target="delivery-card"]').waitFor({ state: 'visible', timeout: 3000 })
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${sc.name}-act2-stream.png`) })
    await assertNoOverflow('act2-delivery')
    await page.locator('[data-tour-target="delivery-card"]').click()

    // Act 3: Switch to War Room -> Relay handoff to QA-Design
    await page.locator('[data-tour-target="nav-warroom"]').click()
    await page.locator('[data-tour-target="dispatch-handoff"]').click()
    await page.waitForTimeout(900)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${sc.name}-act3-warroom.png`) })
    await assertNoOverflow('act3-warroom')

    // Act 4: Verify conversion section highlighted & visible
    const convert = page.locator('[data-tour-target="act4-download"]')
    await convert.scrollIntoViewIfNeeded()
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${sc.name}-act4-convert.png`) })
    await assertNoOverflow('act4-convert')

    // Verify Free Sandbox toggle works without errors
    await page.locator('[data-tour-mode="sandbox"]').click()
    await assertNoOverflow('sandbox')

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
