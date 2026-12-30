import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

async function checkHeadline(page, english) {
  const heading = page.locator('.pitch h1')
  const text = (await heading.innerText()).replace(/\s+/g, ' ').trim()
  assert.equal(text, await heading.getAttribute('aria-label'))
  assert((await page.title()).includes(text))
  for (const selector of ['meta[property="og:title"]', 'meta[name="twitter:title"]']) {
    assert.equal(await page.locator(selector).getAttribute('content'), 'Agent Network — ' + text)
  }
  const accent = heading.locator('span')
  assert.equal(await accent.textContent(), english ? 'Multi-Agent' : 'Agent')
  assert(await accent.evaluate(el => {
    const style = getComputedStyle(el)
    const blue = document.createElement('span').style
    blue.color = style.getPropertyValue('--blue').trim()
    return style.fontStyle === 'italic' && style.color === blue.color
  }), 'missing blue italic emphasis')
  const lines = await heading.evaluate(el => Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)))
  assert.equal(lines, 2, text)
}

// Exercise the actual handoff before following the first-run link. Both the
// compact and wide drawings need to end at the selected runtime's control.
async function checkHandoff(page, mobile) {
  await page.locator('[data-copy="hub"]').waitFor() // hydrated
  await page.evaluate(() => document.fonts.ready)
  const buttons = page.locator('.map button[data-runtime]')
  assert.equal(await buttons.count(), 5)
  const height = await page.locator('.launch').evaluate(el => el.clientHeight)
  for (const button of await buttons.all()) {
    await button.click()
    const name = await button.getAttribute('data-runtime')
    assert.equal(await button.getAttribute('aria-pressed'), 'true')
    assert.equal(await page.locator('.receipt strong').textContent(), name)
    const gap = await button.evaluate((el, compact) => {
      const path = document.querySelector('.routing svg' + (compact ? '.compact' : '.wide') + ' .trace.lit')
      const tip = path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM())
      const box = el.getBoundingClientRect()
      return Math.hypot(tip.x - box.left - (compact ? box.width / 2 : 0),
        tip.y - box.top - (compact ? 0 : box.height / 2))
    }, mobile)
    assert(gap < 2, name + ' connector misses its button by ' + gap + 'px')
    assert.equal(await page.locator('.launch').evaluate(el => el.clientHeight), height)
  }
  await page.locator('.player button').first().press('Enter')
  assert.equal(await buttons.first().getAttribute('aria-pressed'), 'true')
}

async function checkStudio(panel) {
  const members = panel.locator('.members button')
  const receipt = panel.locator('#task-receipt')
  assert.equal(await members.count(), 3)
  assert.equal(await members.first().getAttribute('aria-pressed'), 'true')
  const files = ['Welcome.fig', 'Setup.tsx', 'Sign-in.md']
  const assignments = new Set(), replies = new Set()
  const height = await panel.evaluate(el => el.clientHeight)
  for (const [i, member] of (await members.all()).entries()) {
    if (i === 1) await member.press('Enter')
    else await member.click()
    assert.equal(await member.getAttribute('aria-pressed'), 'true')
    assert.equal(await panel.locator('.members [aria-pressed=true]').count(), 1)
    await member.locator('img').evaluate(img => img.decode())
    const name = await receipt.locator('b').textContent()
    assert(name && (await member.innerText()).includes(name))
    assert((await member.getAttribute('aria-label')).includes(await receipt.locator('.author span').innerText()))
    assert.equal(await receipt.locator('.work-sample svg').count(), 1)
    assert.equal(await receipt.locator('.filename').innerText(), files[i])
    const assignment = await receipt.locator('strong').innerText()
    const reply = (await receipt.locator('p').innerText()).replace(name, '').trim()
    assert(assignment && reply)
    assignments.add(assignment)
    replies.add(reply)
    const offsets = await panel.evaluate(el => {
      const route = el.querySelector('.chosen-route')
      const point = n => route.getPointAtLength(n).matrixTransform(route.getScreenCTM())
      const avatar = el.querySelector('[aria-pressed=true] img').getBoundingClientRect()
      const card = el.querySelector('#task-receipt').getBoundingClientRect()
      const end = point(route.getTotalLength())
      return [point(0).x - avatar.x - avatar.width / 2, end.x - card.x - card.width / 2, end.y - card.y]
    })
    assert(offsets.every(n => Math.abs(n) < 2), 'Studio connector drifted by ' + offsets)
    assert.equal(await panel.evaluate(el => el.clientHeight), height, 'switching teammates moves the page')
  }
  assert.equal(assignments.size, 3)
  assert.equal(replies.size, 3)
  // Keep one active owner and matching work sample when navigating without a mouse.
  for (const [key, index] of [['ArrowRight', 0], ['ArrowLeft', 2], ['Home', 0], ['End', 2]]) {
    await panel.locator('.members [aria-pressed=true]').press(key)
    assert(await members.nth(index).evaluate(button => button.matches(':focus[aria-pressed=true]')))
    assert.equal(await receipt.locator('.filename').innerText(), files[index])
  }
  const toggle = panel.locator('.studio-bar button')
  const y = () => toggle.evaluate(button => button.getBoundingClientRect().y + scrollY)
  const originalY = await y()
  await toggle.press('Space')
  assert(Math.abs(await y() - originalY) < 2, 'screenshot toggle moved')
  assert.equal(await members.count(), 0)
  // Leave the three original crops visible for the same image/link checks as the other tabs.
}

async function checkLegion(panel) {
  const teams = panel.locator('.legion-map button')
  const summary = panel.locator('#department-summary')
  const stage = panel.locator('.stage')
  const height = await stage.evaluate(el => el.clientHeight)
  const summaryHeight = await summary.evaluate(el => el.clientHeight)
  assert.equal(await teams.count(), 6)
  assert.equal(await teams.first().getAttribute('aria-pressed'), 'true')
  // A collapsed map stacks the department buttons even if the page itself doesn't overflow.
  assert(await panel.locator('.legion-map').evaluate(map => {
    const { top, bottom, left, right } = map.getBoundingClientRect()
    const boxes = [...map.querySelectorAll('button')].map(el => el.getBoundingClientRect())
    return boxes.every((b, i) => b.height >= 44 && b.width >= 44 && b.left >= left && b.right <= right
      && b.top >= top && b.bottom <= bottom && boxes.slice(i + 1).every(c =>
        b.right <= c.left || b.left >= c.right || b.bottom <= c.top || b.top >= c.bottom))
  }), 'Legion departments overlap or leave the map')
  for (const [index, team] of (await teams.all()).entries()) {
    if (index % 2) await team.press('Enter')
    else await team.click()
    assert.equal(await team.getAttribute('aria-pressed'), 'true')
    assert.equal(await panel.locator('.legion-map [aria-pressed=true]').count(), 1)
    assert.equal(await summary.locator('strong').innerText(), (await team.innerText()).trim())
    const running = [10, 6, 6, 6, 10, 2][index]
    assert.equal(await summary.locator('.legion-meter .on').count(), running)
    assert.equal(parseInt(await summary.locator('.legion-running').innerText(), 10), running)
    assert.equal(await summary.locator('img').count(), 4)
    await summary.locator('img').evaluateAll(images => Promise.all(images.map(img => img.decode())))
    assert(await team.evaluate(button => {
      const path = button.parentElement.querySelector('.signal')
      const tip = path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM())
      const b = button.getBoundingClientRect()
      return Math.abs(tip.x - b.x - b.width / 2) < 2 && Math.abs(tip.y - b.y - b.height / 2) < 3
    }), 'Legion link missed the selected department')
    assert.equal(await summary.evaluate(el => el.clientHeight), summaryHeight, 'team label moved the map')
    assert.equal(await stage.evaluate(el => el.clientHeight), height, 'team change resized the preview')
  }
  const toggle = panel.locator('.studio-bar button[aria-controls=legion-view]')
  const y = () => toggle.evaluate(button => button.getBoundingClientRect().y + scrollY)
  const originalY = await y()
  await toggle.press('Space')
  assert(Math.abs(await y() - originalY) < 2, 'Legion screenshot toggle moved')
  assert(await summary.isHidden())
  assert.equal(await stage.evaluate(el => el.clientHeight), height, 'Legion capture resized the preview')
  assert.equal(await panel.locator('.original img').evaluate(img => getComputedStyle(img).objectFit), 'contain')
}

async function checkCases(page, english, mobile) {
  const cases = page.locator('.tour + #cases article')
  assert.equal(await cases.count(), 2)
  const path = (english ? '/en' : '') + '/cases'
  assert.equal(await page.locator('#cases-title a').getAttribute('href'), path)
  assert.deepEqual(await cases.locator('a').evaluateAll(links => links.map(a => a.getAttribute('href'))),
    [path + '#jizhiliu', path + '#internal-systems'])
  assert.match(await cases.first().innerText(), english ? /Jizhiliu[\s\S]*WeChat.*Channels/ : /机智流[\s\S]*公众号.*视频号.*日更/)
  assert.match(await cases.last().innerText(), english ? /listed company[\s\S]*internal systems/ : /某上市公司[\s\S]*内部系统/)
  const [a, b] = await cases.evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON()))
  assert(mobile ? a.bottom < b.top : a.right < b.left, 'case layout')
  if (english && !mobile) {
    const original = page.viewportSize()
    for (const width of [768, 900, 901]) {
      await page.setViewportSize({ ...original, width })
      await checkHeadline(page, english)
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'English homepage at ' + width)
    }
    await page.setViewportSize(original)
  }
}

async function checkGallery(page, width, mode) {
  const panel = page.locator('#gallery-panel')
  const tabs = page.getByRole('tablist', { name: /工作台|workspace/ }).getByRole('tab')
  const views = ['studio', 'legion', 'voice', 'chat', 'tasks', 'files', 'providers']
  const compact = width <= 620
  const more = page.locator('.tabs .more-views')
  const checkBar = async (expanded = false) => {
    const ids = await tabs.evaluateAll(items => items.map(item => item.id))
    assert.deepEqual(ids, views.slice(0, compact && !expanded ? 3 : views.length).map(id => 'view-' + id))
    assert.equal(await more.isVisible(), compact)
    if (compact) assert.equal(await more.getAttribute('aria-expanded'), String(expanded))
    const boxes = await page.locator('.tabs button:visible').evaluateAll(items => items.map(button => {
      const { top, width, height } = button.getBoundingClientRect()
      return { top, width, height }
    }))
    assert(boxes.every(box => box.width >= 44 && box.height >= 44), 'small workspace target at ' + width)
    if (!expanded) assert(boxes.every(box => box.top === boxes[0].top), 'workspace tabs wrapped at ' + width)
  }
  await checkBar()
  if (compact) {
    // The extra row can open just below the fold on a phone.
    await more.evaluate(el => el.scrollIntoView({ block: 'end' }))
    await more.press('Enter')
    await checkBar(true)
    assert(await tabs.nth(3).evaluate(el => el.matches(':focus') && el.getBoundingClientRect().bottom <= innerHeight))
    await page.keyboard.press('Escape')
    assert(await more.evaluate(el => el.matches(':focus')))
    await checkBar()
  }
  for (const [index, view] of views.entries()) {
    if (compact && index >= 3) {
      await more.click()
      await checkBar(true)
    }
    const tab = page.locator('#view-' + view)
    if (index === 0) await tab.scrollIntoViewIfNeeded() // Verify the initial Studio view before clicking.
    else await tab.click()
    if (compact && index >= 3) {
      await checkBar()
      assert.equal((await more.innerText()).trim(), (await tab.textContent()).trim())
    }
    assert.equal(await tab.getAttribute('aria-selected'), 'true')
    assert.equal(await panel.getAttribute('aria-labelledby'), await tab.getAttribute('id'))
    if (view === 'studio') await checkStudio(panel)
    if (view === 'legion') await checkLegion(panel)
    const images = panel.locator('a.screen img')
    assert.equal(await images.count(), view === 'studio' ? 3 : view === 'voice' ? 2 : 1)
    for (const image of await images.all()) {
      await image.scrollIntoViewIfNeeded()
      await image.evaluate(img => img.decode())
      assert(await image.evaluate((img, theme) => img.alt && img.src.endsWith('-' + theme + '.webp')
        && img.clientWidth > 0 && img.clientHeight > 0, mode), view + ' preview at ' + width)
    }
    for (const link of await panel.locator('a.screen').all()) {
      const full = view === 'voice' ? await link.locator('img').getAttribute('src') : `/network/${view}-${mode}.webp`
      assert.equal(await link.getAttribute('href'), full)
      assert.equal(await link.getAttribute('target'), '_blank')
    }
    if (view === 'studio' || view === 'legion') {
      await panel.locator('.studio-bar button').press('Enter')
      const group = view === 'studio' ? '.members' : '.legion-map'
      const last = panel.locator(group + ' button').last()
      assert(await last.isVisible())
      assert.equal(await last.getAttribute('aria-pressed'), 'true')
    }
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), view + ' overflows at ' + width)
  }
  if (compact) {
    await more.press('ArrowRight')
    assert(await tabs.first().evaluate(tab => tab.matches(':focus[aria-selected="true"]')))
    await page.keyboard.press('ArrowLeft')
    await checkBar(true)
    assert(await tabs.last().evaluate(tab => tab.matches(':focus[aria-selected="true"]')))
  }
  await tabs.last().press('ArrowRight')
  assert(await tabs.first().evaluate(tab => tab.matches(':focus[aria-selected="true"]')))
  await page.keyboard.press('ArrowLeft')
  assert(await tabs.last().evaluate(tab => tab.matches(':focus[aria-selected="true"]')))
  await page.keyboard.press('Home')
  assert.equal(await tabs.first().getAttribute('aria-selected'), 'true')
  await page.keyboard.press('ArrowRight')
  assert.equal(await panel.locator('.legion-map button').last().getAttribute('aria-pressed'), 'true')
  await page.keyboard.press('Home')
}

export async function checkFirstRun(browser, origin, shots) {
  if (shots) await mkdir(shots, { recursive: true })
  for (const [lang, width, colorScheme] of [
    ['', 390, 'light'], ['/en', 320, 'dark'], ['/en', 510, 'light'],
    ['', 1440, 'dark'], ['/en', 1280, 'light'],
  ]) {
    const mobile = width < 600
    const page = await browser.newPage({
      viewport: { width, height: mobile ? 844 : 940 }, colorScheme, isMobile: mobile,
      ...(mobile ? { userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36' } : {}),
    })
    page.setDefaultTimeout(6500)
    const errors = [], leaked = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('request', req => {
      if ((req.url() + req.postData()).includes('192.168.20.15')) leaked.push(req.method())
    })
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copiedText = value } } })
    })
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
    const path = lang + '/guide/getting-started'
    const shot = async name => {
      const w = await page.evaluate(() => document.documentElement.scrollWidth)
      assert(w <= width + 1, name + ' overflows at ' + width + 'px: ' + w)
      if (shots) await page.screenshot({ path: join(shots, 'first-' + width + '-' + name + '.png'), animations: 'disabled' })
    }
    try {
      await page.goto(origin + lang + '/')
      await checkHandoff(page, mobile)
      await checkHeadline(page, !!lang)
      await checkGallery(page, width, colorScheme)
      await checkCases(page, !!lang, mobile)
      await page.locator('.cases a[href$="#jizhiliu"]').click()
      await page.waitForURL(origin + lang + '/cases#jizhiliu')
      for (const id of ['jizhiliu', 'internal-systems']) {
        await page.locator('.casebook nav a[href="#' + id + '"]').click()
        const section = page.locator('.casebook section#' + id)
        const options = section.getByRole('button')
        await options.last().click()
        assert.equal(await options.last().getAttribute('aria-pressed'), 'true')
        assert.equal(await section.locator(id === 'jizhiliu' ? '.scenes p' : '.system li').count(), 3)
        await shot(id)
        await options.first().press('Enter')
        assert.equal(await options.first().getAttribute('aria-pressed'), 'true')
      }
      await page.goto(origin + lang + '/')
      await page.locator('.pitch .more a[href="' + path + '"]').click()
      await page.locator('.start-paths[data-active="desktop"]').waitFor()
      await shot('desktop')
      const select = async id => {
        await page.locator('.start-paths a[href="#' + id + '"]').click()
        await page.locator('.start-paths[data-active="' + id + '"]').waitFor()
        assert.equal(await page.locator('[data-setup]:visible').count(), 1)
        assert.equal(await page.locator('.start-paths [aria-current]').getAttribute('href'), '#' + id)
      }
      for (const id of ['join', 'ai-driver', 'cli', 'connect-client']) await select(id)
      const tool = page.locator('[data-hub-helper]')
      const ip = tool.locator('input[name="lan-ip"]')
      const port = tool.locator('input[name="hub-port"]')
      for (const bad of ['127.0.0.1', '0.0.0.0', '10.30.400.1', '192.168.1.3:9200', '8.8.8.8', 'https://user@example.com']) {
        await ip.fill(bad)
        await tool.getByRole('alert').waitFor()
        assert.equal(await ip.getAttribute('aria-invalid'), 'true')
        assert.equal(await tool.locator('.copy-row').count(), 0)
      }
      await ip.fill('192.168.20.15')
      await port.fill('65536')
      await tool.getByRole('alert').waitFor()
      assert.equal(await port.getAttribute('aria-invalid'), 'true')
      assert.equal(await ip.getAttribute('aria-invalid'), 'false')
      await port.fill('9210')
      await tool.locator('.copy-row button').click()
      assert.equal(await page.evaluate(() => window.copiedText), 'http://192.168.20.15:9210')
      await tool.scrollIntoViewIfNeeded()
      await shot('phone')
      await tool.locator('.address-tabs button').last().press('Enter')
      assert.equal(await tool.locator('.copy-row input').inputValue(), 'http://10.0.2.2:9210')
      await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('denied') } })
      await tool.locator('.copy-row button').press('Enter')
      const url = tool.locator('.copy-row input')
      await page.waitForFunction(() => document.activeElement?.matches('.copy-row input'))
      assert.equal(await url.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), 'http://10.0.2.2:9210')
      await tool.locator('.address-tabs button').first().click()
      assert.equal(await ip.inputValue(), '192.168.20.15')
      assert.equal(await page.evaluate(() => JSON.stringify([location.href,localStorage,sessionStorage]).includes('192.168.20.15')), false)
      for (const [id, route] of [['local-workspace', 'desktop'], ['deploy-hub', 'ai-driver'], ['hub-address', 'connect-client']]) {
        await page.goto(origin + path + '#' + id)
        await page.locator('.start-paths[data-active="' + route + '"]').waitFor()
        assert(await page.locator('#' + id).isVisible())
      }
      await page.goto(origin + lang + '/download')
      await page.locator('.pitch a[href$="' + (mobile ? '#connect-client' : '#join') + '"]').first().waitFor()
      assert.deepEqual(leaked, [])
      assert.deepEqual(errors, [])
      console.log('PASS first run', path, width, colorScheme)
    } catch (e) {
      if (shots) await page.screenshot({ path: join(shots, 'failed-' + width + '.png') })
      throw e
    } finally { await page.close() }
  }
}
