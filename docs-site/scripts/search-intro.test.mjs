import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createMarkdownRenderer, resolveConfig } from 'vitepress'

const docs = fileURLToPath(new URL('../docs/', import.meta.url))
const config = await resolveConfig(docs, 'build', 'production')
const render = config.site.themeConfig.search.options._render
const md = await createMarkdownRenderer(docs)

test('search indexes Markdown introductions and honors excluded pages', () => {
  const text = render('---\nsearchIntro: "**Intro**"\n---\nBody', {}, md)
  assert.match(text, /<strong>Intro<\/strong>[\s\S]*Body/)
  assert.equal(render('---\nsearch: false\nsearchIntro: Intro\n---\nBody', {}, md), '')
})

test('non-text YAML metadata leaves the searchable page body intact', () => {
  const body = render('Body', {}, md)
  assert.match(body, /Body/)
  for (const value of ['true', '23', '{}', '[one, two]']) {
    assert.equal(render(`---\nsearchIntro: ${value}\n---\nBody`, {}, md), body)
  }
})
