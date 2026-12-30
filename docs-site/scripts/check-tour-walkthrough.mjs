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
    page.setDefaultTimeout(6000)
    const consoleErrors = []
    const unexpected = []
    page.on('request', req => {
      const url = new URL(req.url())
      if (req.method() !== 'GET' || (url.pathname.startsWith('/api/') && url.pathname !== '/api/desktop-downloads')
        || (url.protocol.startsWith('http') && url.origin !== ORIGIN)) unexpected.push(req.resourceType())
    })
    page.on('websocket', () => unexpected.push('ws'))
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => consoleErrors.push(String(err)))

    const resp = await page.goto(ORIGIN + sc.route, { waitUntil: 'networkidle' })
    if (!resp || !resp.ok()) throw new Error(`${sc.name}: HTTP ${resp?.status()}`)

    const target = name => page.locator(`[data-tour-target="${name}"]`)
    // Check the guide against the real target after layout and the transition settle.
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
        const zones = document.querySelectorAll('.stage-outer, .guide-bar, .create-pane, .create-form, .menu-card, .roster, .chat-stream, .composer, .starter-help, .convert-panel, .os-switcher')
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

    const zh = sc.route === '/tour'
    const name = target('node-name')
    const input = target('composer')
    const send = target('send-task')
    const next = page.locator('.guide-bar .is-primary')
    const alias = zh ? '发布助手' : 'LaunchAssistant'
    const row = agent => page.locator('[data-agent="' + agent + '"]')
    const replies = page.locator('.agent-text')
    const prompts = page.locator('.user-bubble p')
    const openList = async () => { if (sc.mobile) await target('back-list').click() }
    const waitForStage = stage => page.locator('[data-waiting="' + stage + '"]').first().waitFor()

    // Desktop opens quick create. Phone goes through the server picker and wizard.
    await expectRing('add-employee')
    const addRingGap = await page.evaluate(() => {
      const ring = document.querySelector('.spotlight:not([hidden])')?.getBoundingClientRect()
      const filters = document.querySelector('.roster-filters')?.getBoundingClientRect()
      return ring && filters ? filters.top - ring.bottom : -1
    })
    assert(addRingGap >= 6, `${sc.name}: + spotlight ring too close to filter row (gap=${addRingGap}px)`)
    if (sc.mobile) {
      const smallControls = await page.evaluate(() => {
        return [...document.querySelectorAll('.seg-btn, .guide-bar-actions .ctrl-btn')]
          .filter(el => el.getBoundingClientRect().width > 0)
          .map(el => ({ text: el.textContent?.trim(), h: Math.round(el.getBoundingClientRect().height) }))
          .filter(item => item.h < 44)
      })
      assert.deepEqual(smallControls, [], `${sc.name}: mobile controls below 44px: ${JSON.stringify(smallControls)}`)
    }
    const nav = page.locator('.navigation [data-tour-target]')
    assert.deepEqual(await nav.evaluateAll(els => els.map(e => e.dataset.tourTarget.slice(4))),
      sc.mobile ? ['agents', 'tasks', 'org', 'scheduled', 'settings']
        : ['agents', 'tasks', 'scheduled', 'messages', 'server', 'org', 'studio', 'settings'])
    assert(await row('Architect').locator('img').evaluate(img => img.complete && img.naturalWidth > 0))
    // Compare rendered client landmarks, not just labels or route names.
    const frame = await page.locator('.stage-outer').boundingBox()
    assert(frame.y + frame.height <= sc.height + 1, sc.name + ': simulator cut off before the bottom navigation')
    const navBox = await page.locator('.navigation').boundingBox()
    const roster = await page.locator('.roster').boundingBox()
    assert.equal(sc.mobile ? navBox.height : navBox.width, sc.mobile ? 60 : 64)
    if (!sc.mobile) assert.equal(roster.width, 310)
    assert(await target('nav-agents').locator('use').evaluate(el => el.getBBox().width > 0))
    const groups = page.locator('.group-head')
    assert.deepEqual(await groups.locator('strong').allTextContents(), ['Ar', 'QA', 'Release'])
    await groups.first().press('Enter')
    assert.equal(await row('Architect').count(), 0)
    await groups.first().click()
    const groupBy = page.locator('.group-by select')
    await groupBy.selectOption('server')
    assert.deepEqual(await groups.locator('strong').allTextContents(), ['dev-linux', 'Mac mini'])
    await groupBy.selectOption('flat')
    assert.equal(await groups.count(), 0)
    assert.equal(await page.locator('.emp-row').count(), 3)
    await groupBy.selectOption('name')
    if (sc.mobile) {
      await page.locator('.steps-toggle').click()
      assert.equal(await page.locator('.act-step:visible').count(), 4)
      await page.locator('.steps-toggle').click()
      await expectRing('add-employee')
    }
    // The client task guide can create editable checklists locally without a provider.
    await target('add-employee').click()
    await page.locator('.launch-guide').click()
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('.create-form').count(), 1)
    await page.locator('.launch-guide').click()
    const plan = page.locator('dialog.planner[open]')
    const advancePlan = plan.locator('.primary')
    await advancePlan.click()
    assert(await advancePlan.isDisabled())
    assert.equal(await plan.locator('.recipe').count(), 4)
    await plan.locator('.recipe').first().click()
    await advancePlan.click()
    await plan.locator('input').fill('Demo plan')
    await plan.locator('textarea').first().fill('Confirm topic')
    await shot('template', null)
    await advancePlan.click()
    const task = page.locator('.template-task')
    assert.equal(await task.locator('b').textContent(), 'Demo plan')
    assert.equal(await task.locator('label').first().textContent(), 'Confirm topic')
    await task.getByRole('checkbox').first().check()
    await target('nav-agents').click()
    await target('nav-tasks').click()
    assert(await task.getByRole('checkbox').first().isChecked())
    await target('nav-agents').click()
    await target('nav-tasks').click()
    assert.equal(await page.locator('.board strong').count(), 4)
    await expectRing('nav-agents')
    await target('nav-agents').click()
    await target('add-employee').click()
    assert.equal(await row('Architect').count(), sc.mobile ? 0 : 1)
    if (sc.mobile) {
      await expectRing('pick-server')
      await shot('servers')
      await target('pick-server').click()
      assert.equal(await name.inputValue(), '')
      assert(await target('next-create').isDisabled())
    } else {
      assert.equal(await name.inputValue(), 'Codex助手1')
      const radio = page.locator('[data-runtime="codex"]')
      await radio.press('ArrowDown')
      assert.equal(await name.inputValue(), 'Claude助手1')
      await page.keyboard.press('ArrowUp')
      assert.equal(await name.inputValue(), 'Codex助手1')
      assert.equal(await page.locator('.permissions button').first().getAttribute('aria-pressed'), 'true')
      await target('switch-host').click()
      await target('other-server').click()
      assert.equal(await page.locator('[data-runtime="claude"]').count(), 0)
      await target('switch-host').click()
      await target('pick-server').click()
    }
    const submit = target(sc.mobile ? 'next-create' : 'confirm-create')
    for (const invalid of [' ', '-bad', 'a b', 'a/b', '测'.repeat(65), 'ARCHITECT']) {
      await name.fill(invalid)
      assert(await submit.isDisabled(), 'Invalid name must not submit')
    }
    await name.fill(alias)
    if (sc.mobile) {
      await target('next-create').click()
      assert.equal(await page.locator('.steps li').count(), 3)
      assert.equal(await page.locator('.create-pane').evaluate(el => el.scrollTop), 0)
      const searchAI = page.locator('.runtime-query')
      await searchAI.fill('claude')
      assert.equal(await page.locator('[data-runtime]').count(), 1)
      await searchAI.clear()
      await shot('runtime')
      assert(await page.locator('.toggle input').isChecked())
      await page.locator('.toggle input').uncheck()
      await target('next-create').click()
      assert.match(await page.locator('.create-form dl dd').last().innerText(), /关闭|Off/)
      await target('edit-name').click()
      assert.equal(await name.inputValue(), alias)
      await target('next-create').click()
      assert(!(await page.locator('.toggle input').isChecked()))
      await target('next-create').click()
      assert(await target('confirm-create').evaluate(() => {
        const pane = document.querySelector('.create-pane').getBoundingClientRect()
        const button = document.querySelector('[data-tour-target="confirm-create"]').getBoundingClientRect()
        return pane.bottom - button.bottom < 18
      }), 'Phone actions should be at the bottom')
    } else {
      await page.locator('[data-runtime="claude"]').click()
      assert.equal(await name.inputValue(), alias)
      await page.locator('[data-runtime="codex"]').click()
    }
    await expectRing('confirm-create')
    await shot('create')
    await target('confirm-create').click()
    await page.locator('.result').waitFor()
    if (sc.mobile) {
      await target('finish-create').click()
      await expectRing('open-agent')
      assert.equal(await input.count(), 0)
      await row(alias).click()
    }
    await target('readonly-check').waitFor()
    await expectRing('starter-chip')
    assert.equal(await page.locator('.chat-meta strong').innerText(), alias)
    assert.deepEqual(await page.locator('.starter-chip strong').allTextContents(),
      zh ? ['拆解任务', '写公众号'] : ['Plan a project', 'Draft a post'])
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
    await shot('starter')

    // Examples fill drafts. Neither editing, switching chats nor opening help sends them.
    assert(await send.isDisabled())
    await input.fill('  ')
    assert(await send.isDisabled())
    if (!sc.mobile) {
      await input.fill('line')
      await input.press('Shift+Enter')
      await input.press('Control+Enter')
      assert.equal(await input.inputValue(), 'line\n\n')
      assert.equal(await prompts.count(), 0)
      await input.fill('')
    }
    await target('starter-chip').click()
    assert(await input.evaluate(e => document.activeElement === e))
    const draft = await input.inputValue()
    assert.match(draft, /产品发布会|product launch/)
    assert.equal(await page.locator('.starter-chip, .user-bubble, [data-tour-target="readonly-check"]').count(), 0)
    await input.fill(draft + ' +')
    await expectRing('send-task')
    await target('starter-help').click()
    const help = page.locator('dialog[open]')
    await help.waitFor()
    await page.keyboard.press('Tab')
    assert(await help.evaluate(e => e.contains(document.activeElement)))
    await shot('help', null)
    await page.keyboard.press('Escape')
    await help.waitFor({ state: 'hidden' })
    assert(await target('starter-help').evaluate(e => document.activeElement === e))
    await openList()
    await row('QA-Design').click()
    assert.equal(await input.inputValue(), '')
    await openList()
    await row(alias).click()
    assert.equal(await input.inputValue(), draft + ' +')
    assert.equal(await prompts.count(), 0)
    await input.fill(draft)
    await shot('draft')
    await send.click()
    await waitForStage('delivered')
    assert(await send.isDisabled())
    assert.equal(await page.locator('[data-waiting="queued"]').count(), 0)
    await waitForStage('starting')
    await waitForStage('thinking')
    await replies.waitFor()
    assert.equal(await prompts.textContent(), draft)
    assert.equal(await page.locator('[data-waiting]').count(), 0)
    const reply = await replies.textContent()
    assert.match(reply, /^1\..*\n2\..*\n3\./)
    await expectRing('reply-menu')
    assert.equal(await page.locator('.quote').textContent(), 'tester: ' + draft)
    assert(await page.locator('.message-list').evaluate(el => {
      const box = sel => el.querySelector(sel).getBoundingClientRect()
      const own = box('.user-bubble .avatar'), agent = box('.agent-card .avatar')
      const prompt = box('.user-bubble p'), reply = box('.agent-text')
      return own.width === 36 && agent.width === 36 && own.left >= prompt.right && agent.right <= reply.left
        && own.bottom > prompt.top && agent.bottom > reply.top
    }), sc.name + ': message avatars must sit beside their own bubbles')
    assert(await page.locator('.model-chip .glyph-codex use').evaluate(el => el.getBBox().width > 0))
    await shot('reply')

    // Exercise the real gesture, not just the coach. Forwarding sends the original
    // text to a different agent. Its reply appears only in that agent's conversation.
    if (sc.mobile) {
      const session = await ctx.newCDPSession(page)
      const longPressAt = async (x, y, label) => {
        await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
        await target('forward').waitFor()
        await page.waitForTimeout(80)
        await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await page.waitForTimeout(180)
        assert(await target('forward').isVisible(), `${sc.name}: menu closed on release after long-press (${label})`)
      }
      const box = await replies.boundingBox()
      const dismissBackdrop = async () => {
        const ov = await page.locator('.menu-overlay').boundingBox()
        const tap = { x: ov.x + 18, y: ov.y + 18 }
        await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tap] })
        await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await page.locator('.menu-overlay').waitFor({ state: 'hidden' })
      }
      await longPressAt(box.x + 12, box.y + 10, 'top-left')
      await dismissBackdrop()
      await longPressAt(box.x + box.width / 2, box.y + box.height - 8, 'bottom-edge')
      await dismissBackdrop()
      await longPressAt(box.x + box.width / 2, box.y + box.height / 2, 'center')
      await session.detach()
    } else {
      await replies.click({ button: 'right' })
    }
    await expectRing('forward')
    await target('forward').click()
    await expectRing('forward-target')
    assert.equal(await page.locator('[data-recipient="' + alias + '"]').count(), 0)
    const search = page.locator('.menu-card input')
    await search.fill('no-matches')
    assert.equal(await page.locator('[data-recipient]').count(), 0)
    await next.click()
    assert.equal(await search.inputValue(), '')
    await search.fill('architect')
    assert.equal(await target('forward-target').getAttribute('data-recipient'), 'Architect')
    await search.fill('qa-')
    await shot('forward')
    await target('forward-target').click()
    assert.equal(await replies.count(), 1)
    await openList()
    await row('QA-Design').locator('.unread').waitFor()
    await target('filter-unread').click()
    assert.equal(await page.locator('.roster .emp-row').count(), 1)
    await row('QA-Design').click()
    assert.equal(await prompts.count(), 1, `${sc.name}: forward must execute once`)
    assert.equal(await replies.count(), 1, `${sc.name}: forwarded reply must appear once`)
    assert.equal(await prompts.textContent(), reply)
    assert.match(await replies.textContent(), /已核对转发方案|Reviewed the forwarded plan/)
    assert.equal(await page.locator('.unread').count(), 0)
    await shot('recipient')
    await next.click()

    // The download link remains usable without a desktop manifest.
    const convert = target('act4-download')
    await page.locator('.convert-panel.is-highlighted').waitFor()
    await shot('convert', '#tour-convert')
    await convert.locator('[data-os="ios"]').click()
    assert.equal(await convert.locator('.cta-main').getAttribute('href'), 'https://apps.apple.com/app/id6785448946')
    assert.match(await convert.innerText(), /TestFlight/)
    for (const os of ['ios', 'android']) {
      await convert.locator('[data-os="' + os + '"]').click()
      assert.equal(await convert.locator('.copy-btn').count(), 0)
      assert.equal(await convert.locator('.cta-links a').first().getAttribute('href'),
        (zh ? '' : '/en') + '/guide/getting-started#connect-client')
    }
    await convert.locator('[data-os="linux"]').click()
    assert.equal(await convert.locator('.copy-btn').count(), 1)

    // A second node has its own conversation and OpenCode model selection.
    await page.locator('[data-tour-mode="sandbox"]').click()
    await openList()
    await target('filter-all').click()
    await target('add-employee').click()
    if (sc.mobile) await target('pick-server').click()
    await name.fill('Demo-2')
    if (sc.mobile) await target('next-create').click()
    await target('runtime-guide').click()
    assert.match(await target('preset-ready').innerText(), /OpenCode 免费预设 · 无需密钥|free OpenCode preset · No key/)
    await target('preset-ready').click()
    assert.equal(await page.locator('[data-runtime="opencode"]').getAttribute('aria-checked'), 'true')
    if (sc.mobile) {
      assert.equal(await page.locator('.steps li').count(), 4)
      await target('next-create').click()
    } else {
      await page.locator('.create-form summary').click()
      await target('workdir').selectOption('~/projects/demo')
    }
    const model = (await target('choose-model').selectOption({ index: 1 }))[0]
    if (sc.mobile) await target('next-create').click()
    await target('confirm-create').click()
    if (sc.mobile) {
      await target('finish-create').click()
      await row('Demo-2').click()
    }
    await target('readonly-check').waitFor()
    await target('chat-info').click()
    assert((await page.locator('dialog[open] .details').innerText()).includes(model))
    await page.keyboard.press('Escape')
    await target('chat-model').selectOption({ index: 0 })
    await target('chat-model').selectOption(model)
    await target('readonly-check').click()
    await replies.waitFor()
    assert.match(await prompts.textContent(), /只读验证|Read-only check/)
    assert((await replies.textContent()).includes(model))
    if (!sc.mobile) assert.match(await replies.textContent(), /~\/projects\/demo/)
    assert.equal(await page.locator('.starter-chip, [data-waiting], .delivery-card, .tool-pill').count(), 0)
    await shot('check')
    await openList()
    await row(alias).click()
    assert.equal(await replies.textContent(), reply)

    // Custom messages cannot produce the scripted response for either example.
    await input.fill('Custom check')
    for (const frame of sc.mobile ? ['desktop', 'mobile'] : ['mobile', 'desktop']) {
      await page.locator('[data-tour-frame="' + frame + '"]').click()
      assert.equal(await input.inputValue(), 'Custom check')
      assert.equal(await page.locator('.chat-meta strong').innerText(), alias)
    }
    await send.click()
    await input.fill('Follow-up')
    await send.click()
    await waitForStage('queued')
    await replies.nth(2).waitFor()
    assert.deepEqual((await prompts.allTextContents()).slice(-2), ['Custom check', 'Follow-up'])
    assert.match(await replies.nth(1).innerText(), /未调用 AI|No AI was called/)
    assert.equal(await page.locator('[data-waiting]').count(), 0)
    if (!sc.mobile) {
      const tasks = page.locator('[data-tool="tasks"]')
      await tasks.click()
      assert.equal(await page.locator('.panel article').count(), 3)
      await page.locator('.panel .tool-tabs button').last().click()
      assert.equal(await page.locator('.panel article').count(), 0)
      await tasks.click()
    }

    // Reset with a reply in flight. No reply, unread count or draft may leak into a fresh tour.
    await page.clock.install()
    await input.fill('Cancelled by replay')
    await send.click()
    await page.locator('[data-tour-mode="guided"]').click()
    await page.locator('.guide-bar-actions button').last().click()
    await expectRing('add-employee')
    assert.equal(await row(alias).count(), 0)
    assert.equal(await page.locator('[data-agent]').count(), 3)
    await target('nav-tasks').click()
    assert.equal(await task.count(), 0)
    await target('nav-agents').click()
    await row('QA-Design').click()
    await target('readonly-check').waitFor()
    assert.equal(await prompts.count(), 0)
    await page.clock.fastForward(3000)
    assert.equal(await page.locator('.unread, .user-bubble, [data-waiting]').count(), 0)

    if (sc.name === 'en-mobile') {
      await page.setViewportSize({ width: 320, height: 650 })
      await openList()
      await target('add-employee').click()
      await target('other-server').click()
      const longName = 'A'.repeat(64)
      await name.fill(longName)
      await target('next-create').click()
      await target('next-create').click()
      await target('confirm-create').click()
      await target('finish-create').click()
      await row(longName).click()
      await expectRing('starter-chip')
      assert(await target('starter-chip').evaluate(button => {
        const pane = button.closest('.chat-stream').getBoundingClientRect()
        const rect = button.getBoundingClientRect()
        return rect.top >= pane.top && rect.bottom <= pane.bottom && document.documentElement.scrollWidth === 320
      }), 'The first example must fit even with a 64-character name')
      await target('chat-info').click()
      assert((await page.locator('dialog[open]').innerText()).includes(longName))
      await page.keyboard.press('Escape')
      await page.setViewportSize({ width: sc.width, height: sc.height })
    }

    // Home and /tour use the same interaction model. Exercise the second starter and
    // the matching vault entry without accessing a real key or accepting credentials.
    await page.goto(ORIGIN + (zh ? '/' : '/en/'), { waitUntil: 'networkidle' })
    const hintText = await page.locator('.pitch .tour-hint').textContent()
    assert.equal(hintText?.trim(), zh ? '免登录 · 4 步发出第一条任务' : 'No sign-in · Send your first task in 4 steps')
    await page.locator('#workspace summary').first().click()
    assert.equal(await page.locator('#workspace .guide-bar a').getAttribute('href'), sc.route)
    assert.equal(await page.locator('.spotlight:visible').count(), 0)
    if (sc.mobile) await row('QA-Design').click()
    await page.locator('[data-example="write"]').click()
    assert.equal(await prompts.count(), 0)
    const post = await input.inputValue()
    assert.match(post, /写一段公众号|Draft a post/)
    await shot('home')
    if (sc.mobile) await send.click()
    else await input.press('Enter')
    await replies.waitFor()
    assert.equal(await prompts.textContent(), post)
    assert.match(await replies.textContent(), /^(草稿|Draft)\n/)
    await openList()
    await row('Release-Ops').click()
    assert.equal(await page.locator('.vault-card input').count(), 0)
    await page.locator('.vault-card button').click()
    await page.locator('.grant').waitFor()
    assert.deepEqual(unexpected, [], 'Simulator sent a request outside the static site')
    if (consoleErrors.length) throw new Error(sc.name + ': console errors: ' + consoleErrors.join(' | '))
    console.log('PASS ' + sc.name + ' — create, draft, forward, download, read-only, queue, replay, home, vault and overflow')
    await ctx.close()
  }
} finally {
  await browser.close()
  server.close()
}
