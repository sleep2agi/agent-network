#!/usr/bin/env node
// Offline checks run in the normal repo checkout. To compare a client release directly,
// run ANET_APP_DIR=/path/to/agent-network-app npm run test:tour from docs-site.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../../', import.meta.url))
async function loadModule(entry) {
  const { outputFiles } = await build({
    entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'node', packages: 'external',
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
}

const tour = await loadModule(path.join(root, 'docs-site/docs/.vitepress/theme/components/tour/tourData.ts'))
const { NODE_NAME_CASES } = await loadModule(path.join(root, 'server/src/shared/node-name.ts'))
const zh = cn => cn
const agents = tour.exampleAgents('zh')
for (const { input, ok } of NODE_NAME_CASES) {
  assert.equal(!tour.nameError(input, [], zh), ok, 'Hub name validation for ' + JSON.stringify(input))
}
assert(tour.nameError(' architect ', agents, zh))
assert.equal(tour.suggestName('codex', [{ alias: 'Codex助手1' }]), 'Codex助手2')
for (const lang of ['zh', 'en']) {
  const templates = tour.taskTemplates((zh, en) => lang === 'zh' ? zh : en)
  assert.equal(templates.length, 4)
  for (const { title, goal, steps } of templates) {
    assert(title.trim() && goal.trim() && steps.length === 3 && steps.every(text => text.trim()))
  }
  const [plan, write] = tour.STARTERS[lang]
  const planReply = tour.sampleReply(lang, agents[0], plan.text)
  assert.match(planReply, /^1\..*\n2\..*\n3\./)
  assert.match(tour.sampleReply(lang, agents[0], write.text), /^(草稿|Draft)\n/)
  assert.match(tour.sampleReply(lang, agents[0], plan.text + '?'), /未调用 AI|No AI was called/)
  assert.match(tour.sampleReply(lang, agents[0], tour.READ_ONLY_CHECK[lang]), /dev-linux · Codex/)
  assert.match(tour.sampleReply(lang, agents[1], planReply, true), /已核对转发方案|Reviewed the forwarded plan/)
  assert.match(tour.sampleReply(lang, agents[1], 'custom', true), /已核对转发内容|Reviewed the forwarded content/)
}
console.log('PASS tour data, both languages and ' + NODE_NAME_CASES.length + ' Hub name cases')

if (process.env.ANET_APP_DIR) {
  const loadClient = file => loadModule(path.resolve(process.env.ANET_APP_DIR, 'src', file + '.ts'))
  const clientTemplates = await readFile(path.join(process.env.ANET_APP_DIR, 'src/i18n-guided-setup.ts'), 'utf8')
  const options = tour.taskTemplates((zh, en) => [zh, en])
  for (const [i, recipe] of ['publish', 'dev', 'research', 'organize'].entries()) {
    const { title, goal, steps } = options[i]
    for (const [j, field] of ['', '.goal', '.1', '.2', '.3'].entries()) {
      const pair = [title, goal, ...steps][j]
      const key = 'setup.' + recipe + field
      const source = clientTemplates.split('\n').find(line => line.includes("'" + key + "':"))
      assert(source && pair.every(text => source.includes(text)), 'Client task template changed: ' + key)
    }
  }
  const { starterTaskForLanguage } = await loadClient('first-chat-starter')
  const { wizardSteps } = await loadClient('create-node-steps')
  const { suggestedModels } = await loadClient('runtime-catalog')
  const { suggestDefaultNodeName, DEFAULT_QUICK_CREATE_CODEX_PERMISSION } = await loadClient('local-quick-create')
  assert.equal(DEFAULT_QUICK_CREATE_CODEX_PERMISSION, 'safe')
  // The navigation arrays live in React Native screens, not pure importable modules.
  const screenKeys = async (screen, name) => {
    const source = await readFile(path.join(process.env.ANET_APP_DIR, screen), 'utf8')
    const declaration = source.split('const ' + name)[1]?.split('= [')[1]?.split('\n]')[0]
    assert(declaration, 'Missing ' + name + ' in ' + screen)
    return [...declaration.matchAll(/\{\s*key:\s*['"]([a-z]+)['"]/g)].map(match => match[1])
  }
  assert.deepEqual(tour.DESKTOP_TABS, await screenKeys('App.tsx', 'DESKTOP_TABS'))
  assert.deepEqual(tour.MOBILE_TABS, await screenKeys('App.tsx', 'MOBILE_TABS'))
  assert.deepEqual(tour.CHAT_TOOLS, await screenKeys('src/ChatToolRail.tsx', 'TOOLS'))
  const { POOL_FILENAMES, poolFileNameForAlias } = await loadClient('lib/avatar-resolve')
  for (const alias of [...agents.map(a => a.alias), '发布助手', '𠮷野家', 'LaunchAssistant']) {
    assert.equal(tour.avatarFile(alias), poolFileNameForAlias(alias))
  }
  for (const file of POOL_FILENAMES) {
    const site = await readFile(path.join(root, 'docs-site/docs/public/network/avatars', file))
    const app = await readFile(path.join(process.env.ANET_APP_DIR, 'assets/avatars', file))
    assert(site.equals(app), 'Client avatar changed: ' + file)
  }
  for (const lang of ['zh', 'en']) {
    const client = starterTaskForLanguage(lang, 'Demo')
    assert.deepEqual(tour.STARTERS[lang], client.examples)
    assert.equal(tour.READ_ONLY_CHECK[lang], client.prompt)
  }
  const runtimes = { codex: 'codex-app-server', claude: 'claude-code-cli', opencode: 'opencode-cli', agy: 'antigravity-acp' }
  for (const [key, runtime] of Object.entries(runtimes)) {
    const models = suggestedModels(runtime)
    for (const model of tour.TOOLS[key].models) assert(models.includes(model), 'Not in the client catalog: ' + model)
    assert.deepEqual(tour.wizardSteps(key), wizardSteps(runtime, models))
    assert.equal(tour.suggestName(key, agents), suggestDefaultNodeName(runtime, agents.map(agent => agent.alias)))
  }
  console.log('PASS agent-network-app starter copy, read-only requests, runtime choices, wizard routes, navigation, default names and avatars')
}
