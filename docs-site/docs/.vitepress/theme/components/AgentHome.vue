<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useData } from 'vitepress'
import secretsArt from '../art/home-secrets.svg?inline'
import skillsArt from '../art/home-skills.svg?inline'
import rulesArt from '../art/home-rules.svg?inline'
import plansArt from '../art/home-plans.svg?inline'
import claudeCode from '../marks/claudecode-color.svg?inline'
import codex from '../marks/codex-color.svg?inline'
import openCodeLight from '../marks/opencode-light.svg?inline'
import openCodeDark from '../marks/opencode-dark.svg?inline'
import grok from '../marks/grok.svg?inline'
import antigravity from '../marks/antigravity-color.svg?inline'
import hubZh from '../../../guide/ai-driver/hub-zh.txt?raw'
import hubEn from '../../../guide/ai-driver/hub-en.txt?raw'
import nodeZh from '../../../guide/ai-driver/node-zh.txt?raw'
import nodeEn from '../../../guide/ai-driver/node-en.txt?raw'

// Keep both placements in sync. CSS selects the OpenCode mark before hydration.
const runtimeLogos = {
  'Claude Code': [claudeCode],
  Codex: [codex],
  OpenCode: [openCodeLight, openCodeDark],
  Grok: [grok],
  Antigravity: [antigravity],
}

const { frontmatter, lang, isDark } = useData()
const en = computed(() => lang.value.startsWith('en'))
const tr = (zh: string, english: string) => en.value ? english : zh
const url = (path: string) => tr('', '/en') + path
const repo = 'https://github.com/sleep2agi/agent-network'
const title = computed(() => {
  const text: string = frontmatter.value.hero.text
  const cut = text.indexOf(tr('协作网络', 'multi-agent'))
  return cut < 0 ? [text, ''] : [text.slice(0, cut), text.slice(cut)]
})
const capabilities = computed(() => [
  {
    kind: 'secrets', art: secretsArt, name: tr('Hub 密钥管理', 'Hub secrets'), url: '/guide/agent-node#hub-secrets',
    text: tr('给 Codex、AGY 等节点\n分发密钥，随时轮换或撤销。', 'Grant keys to specific nodes. Rotate or revoke them from the Hub.'),
  },
  {
    kind: 'skills', art: skillsArt, name: 'Skills Hub', url: '/skillhub/',
    text: tr('把评审和测试做成技能，\n团队成员都能直接复用。', 'Share code review and testing workflows as reusable skills.'),
  },
  {
    kind: 'rules', art: rulesArt, name: tr('规则管理', 'Team rules'), url: '/guide/agent-node#team-rules',
    text: tr('在 Hub 统一维护团队规则，\n各节点按需启用。', 'Apply team rules to selected nodes and keep project instructions.'),
  },
  {
    kind: 'plans', art: plansArt, name: tr('复用订阅额度', 'Use your subscription'), url: '/guide/agent-node#subscriptions',
    text: tr('登录 Codex、Claude Code\n或 AGY，沿用已有订阅。', 'Use your Codex, Claude Code or Antigravity plan on the node.'),
  },
] as const)
const tasks = computed(() => [
  {
    key: 'hub', title: 'Hub', link: '#deploy-hub', prompt: tr(hubZh, hubEn),
    icon: 'M7 19a5 5 0 0 1-1-9.9A7 7 0 0 1 19.5 11 4 4 0 0 1 19 19H7Z',
    text: tr('建议在阿里云等云平台部署一个 Hub。客户端和节点都连到这里，由 Hub 转发任务和回复。', 'Host a Hub on Alibaba Cloud or another cloud provider. Connect your clients and nodes to it to route tasks and replies.'),
    action: tr('复制部署 Hub 的任务', 'Copy Hub deployment task'),
  },
  {
    key: 'node', title: tr('节点 Runtime', 'Node runtimes'), link: '#connect-node', prompt: tr(nodeZh, nodeEn),
    icon: 'M3 4h18v16H3z M7 9l3 3-3 3m6 0h4',
    text: tr('在电脑或服务器上运行节点。Codex、反重力（AGY）和 Claude Code 都能沿用你的订阅额度。', 'Run nodes on your computers and servers. Use your own Codex, Antigravity (AGY) or Claude Code subscription.'),
    action: tr('复制创建节点的任务', 'Copy node setup task'),
  },
])
const copied = ref('')
const preview = ref('')
let resetCopy: number | undefined
async function copyTask(key: string, prompt: string) {
  window.clearTimeout(resetCopy)
  copied.value = ''
  try {
    await navigator.clipboard.writeText(prompt.trim())
    copied.value = key
    resetCopy = window.setTimeout(() => { copied.value = '' }, 2600)
  } catch {
    preview.value = key
  }
}
onUnmounted(() => window.clearTimeout(resetCopy))
const localHub = ref(false)
const hostTitle = computed(() => tr('让 Agent 在自己的机器上运行', 'Your team runs on your machines'))
const hostCopy = computed(() => localHub.value ? {
  text: tr('在桌面端打开「本地工作区」，用内置 Hub 连接这台电脑上的节点。只用一台电脑就能开始。', 'Choose Local Workspace in the desktop app. Its built-in Hub connects to a node on the same machine, so you can get started with one computer.'),
  detail: tr('桌面应用通过内置 Hub 连接本机上的 Claude Code 节点', 'Desktop app, built-in Hub and a Claude Code node on one computer'),
  action: tr('打开本地工作区', 'Start on desktop'), link: '/guide/getting-started#local-workspace',
} : {
  text: tr('把 Hub 部署在阿里云等平台，就能从手机派任务。让 Claude Code 在笔记本上改代码，让 Codex 在服务器上跑测试。', 'Host the Hub on a cloud server. Send work from your phone, let Claude Code edit files on your laptop and have Codex run tests on your server.'),
  detail: tr('电脑、手机和命令行通过云端 Hub 连接笔记本上的 Claude Code 和服务器上的 Codex', 'Desktop, mobile and CLI clients connect through a cloud Hub to Claude Code on a laptop and Codex on a server'),
  action: tr('让 Agent 部署 Hub', 'Deploy with an agent'), link: '/guide/getting-started#deploy-hub',
})
const step = ref(0)
const runtimeGuides = {
  'Claude Code': '/guide/runtimes#claude-code-cli',
  Codex: '/guide/runtimes#codex-sdk',
  OpenCode: '/guide/opencode',
  Grok: '/guide/grok',
  Antigravity: '/guide/agent-node#subscriptions',
}
const playing = ref(false)
let playback: number | undefined
function stop() {
  window.clearInterval(playback)
  playing.value = false
}
function select(i: number) {
  stop()
  step.value = i
}
function togglePlayback() {
  if (playing.value) return stop()
  if (step.value === handoff.value.length - 1) step.value = 0
  playing.value = true
  playback = window.setInterval(() => {
    if (document.hidden) return stop()
    if (++step.value === handoff.value.length - 1) stop()
  }, 3500)
}
onUnmounted(stop)
const tab = ref(0)
const workspace = ref<HTMLDetailsElement>()
const handoff = computed(() => [
  { name: 'Codex', host: 'Linux', color: 'var(--codex)', task: tr('定位问题', 'Diagnose'),
    result: tr('发现重试次数过多，已把日志交给 Claude Code。', 'Found too many retries. Sent the logs to Claude Code.') },
  { name: 'Claude Code', host: 'Mac mini', color: 'var(--claude)', task: tr('修复代码', 'Patch'),
    result: tr('已限制重试次数，请 AGY 检查登录页面。', 'Capped the retries and asked AGY to check the sign-in page.') },
  { name: 'Antigravity', host: 'MacBook', color: 'var(--agy)', task: tr('检查页面', 'Review UI'),
    result: tr('登录页面恢复正常，请 OpenCode 跑回归测试。', 'Sign-in works in the browser. Passed the fix to OpenCode for testing.') },
  { name: 'OpenCode', host: 'Windows', color: 'var(--opencode)', task: tr('回归测试', 'Test'),
    result: tr('登录测试全部通过，已将结果发给 Grok。', 'All login tests passed. Sent the results to Grok.') },
  { name: 'Grok', host: 'Linux', color: 'var(--vp-c-text-1)', task: tr('整理报告', 'Report'),
    result: tr('已汇总改动和测试结果，修复分支等你审阅。', 'The patch and test report are ready for your review.') },
] as const)
const lastStep = computed(() => step.value === handoff.value.length - 1)
const shots = computed(() => [
  { id: 'chat', label: tr('对话', 'Chat'), title: tr('在对话里分派任务', 'Assign tasks in a conversation'),
    text: tr('发一句需求，附上报错截图。Agent 可以把任务交给另一台机器上的队友，带着结果回到对话里。', 'Share a bug report and a screenshot. Your agent can ask a teammate on another machine for help and bring the result back to the conversation.') },
  { id: 'tasks', label: tr('任务看板', 'Tasks'), title: tr('查看所有任务的进度', 'Track every task at a glance'),
    text: tr('谁在改代码，谁在跑测试，哪项任务等你确认？看板把每个任务的负责人、状态和讨论放在一起。', 'See who is writing code, who is testing it and what needs your review. Each task keeps its owner, status and discussion together.') },
  { id: 'files', label: tr('文件', 'Files'), title: tr('直接打开队友交回的文件', 'Inspect the work itself'),
    text: tr('在会话旁查看项目目录，打开代码和测试报告，结合上下文继续追问。', 'Browse the project files beside the conversation. Read a diff or a test report and ask a follow-up without switching windows.') },
  { id: 'providers', label: tr('模型配置', 'Models'), title: tr('沿用你已有的模型服务', 'Use the providers you already pay for'),
    text: tr('为 OpenCode V2 选择模型服务商，按任务切换模型。也可以接入自己的推理服务。', 'Configure a provider for OpenCode V2, switch models for different tasks or connect your own inference service.') },
])
const shot = computed(() => shots.value[tab.value])
// SSR cannot see the saved appearance. Bind these URLs after hydration so
// Vue also patches them on a direct visit with dark mode already enabled.
const mounted = ref(false)
onMounted(() => { mounted.value = true })
const mode = computed(() => mounted.value && isDark.value ? 'dark' : 'light')
const shotUrl = computed(() => `/network/${shot.value.id}-${mode.value}.webp`)
function tryDemo() {
  if (!workspace.value) return
  workspace.value.open = true
  workspace.value.scrollIntoView({ block: 'start' })
}
</script>

<template>
  <main class="network" :class="{ english: en }">
    <section class="launch">
      <div class="wrap opening">
        <div class="pitch">
          <a class="signature" :href="repo"><span></span>{{ tr('开源 · 自托管', 'Open source · Self-hosted') }} <i/> GitHub ↗</a>
          <h1 :aria-label="frontmatter.hero.text">{{ title[0] }}<em>{{ title[1] }}</em></h1>
          <p>{{ frontmatter.hero.tagline }}</p>
          <div class="choices">
            <a class="solid" :href="url('/download')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>{{ tr('下载客户端', 'Download app') }}</a>
            <a class="outline" :href="url('/tour')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4 20 12 6 20Z"/></svg>{{ tr('在线模拟体验', 'Interactive Tour') }}</a>
          </div>
          <div class="more"><a :href="url('/guide/getting-started')">{{ tr('第一次用？从这里开始', 'New here? Start here') }} →</a><a :href="url('/enterprise')">{{ tr('企业私有化', 'Enterprise') }} →</a></div>
        </div>
        <div class="scenario">
          <div class="map" role="group" :aria-label="tr('手机和电脑通过 Hub 连接各个节点，选择节点查看示例', 'Phone and desktop connect to agent nodes through the Hub. Select a node to see its step.')">
            <svg class="fabric wide" viewBox="0 0 640 410" fill="none" aria-hidden="true">
              <path d="M173 205H212m-7-7 7 7-7 7" class="request"/>
              <g v-for="(a,i) in handoff" :key="a.name" :style="{color:a.color}">
                <path :id="'branch-'+i" :d="'M324 205 C394 205 365 '+(41+i*82)+' 449 '+(41+i*82)" :class="{active:step===i}"/>
                <use v-if="i===step" :href="'#branch-'+i" class="signal"/>
              </g>
            </svg>
            <svg class="fabric compact" viewBox="0 0 360 290" fill="none" aria-hidden="true">
              <path d="M144 81H202m-7-7 7 7-7 7" class="request"/>
              <g v-for="(a,i) in handoff" :key="a.name" :style="{color:a.color}">
                <path :d="'M266 155V166Q266 179 253 179H'+(36+72*i)+'V210'" :class="{active:step===i}"/>
              </g>
            </svg>
            <div class="operator">
              <img src="/network/client.webp" width="480" height="480" alt="" fetchpriority="high">
              <b>{{ tr('手机 · 电脑', 'Phone · Desktop') }}</b>
            </div>
            <div class="hub">
              <svg viewBox="185 99 270 240" fill="none" aria-hidden="true">
              <defs>
                <linearGradient id="glass" x2=".8" y2="1">
                  <stop stop-color="#99efff"/><stop offset=".32" stop-color="#458dff"/><stop offset=".65" stop-color="#2852e6"/><stop offset="1" stop-color="#666eff"/>
                </linearGradient>
                <linearGradient id="rim">
                  <stop stop-color="#69beff"/><stop offset=".24" stop-color="#b7f6ff"/><stop offset=".53" stop-color="white"/><stop offset="1" stop-color="#75fff3"/>
                </linearGradient>
                <linearGradient id="metal">
                  <stop stop-color="#315de9"/><stop offset=".05" stop-color="#173788"/><stop offset=".42" stop-color="#2645b9"/>
                  <stop offset=".5" stop-color="#5f9eff"/><stop offset=".59" stop-color="#10227b"/><stop offset=".96" stop-color="#1c55e0"/><stop offset="1" stop-color="#80dfff"/>
                </linearGradient>
                <linearGradient id="ceramic" x2="0" y2="1">
                  <stop stop-color="var(--plate)"/><stop offset="1" stop-color="var(--trim)"/>
                </linearGradient>
                <path id="tile" d="M297 118Q320 106 343 118L429 164Q458 180 429 196L343 243Q320 255 297 243L211 196Q182 180 211 164Z"/>
                <path id="bevel" d="M196.5 180V198Q196.5 206 211 214L297 261Q320 273 343 261L429 214Q443.5 206 443.5 198V180L320 227Z"/>
                <g id="plate" stroke-linejoin="round">
                  <use href="#bevel" fill="url(#metal)" stroke="#548afe"/>
                  <use href="#tile" fill="url(#ceramic)" stroke="#75c9ff" stroke-width="1.5"/>
                  <path d="M198 196Q199 202 212 209L297 256Q320 268 343 256L428 209Q441 202 442 196" stroke="#60dfff" stroke-width="2"/>
                  <path d="m355 248 36-20m6-3 4-2m6-3 4-2" stroke="#a8fff8" stroke-width="3" stroke-linecap="round"/>
                </g>
              </defs>
              <g id="hub-stack" class="chip">
                <use href="#tile" transform="translate(0 74)" fill="#378bff" class="bloom"/>
                <use href="#plate" y="52"/>
                <use href="#plate" y="26"/>
                <use href="#bevel" fill="url(#metal)" stroke="#93d2ff"/>
                <use href="#tile" fill="url(#glass)" stroke="url(#rim)" stroke-width="2.5"/>
                <use href="#tile" transform="translate(25.6 14.4) scale(.92)" stroke="#c4f5ff" opacity=".62"/>
                <path d="M211 164 297 118Q320 106 343 118L397 147 247 213 211 195Q185 180 211 164" fill="white" opacity=".09"/>
                <g transform="matrix(1.34 0 -.15 1.02 267 139)">
                  <path d="M9 72 28 9 47 72V9L79 72V9" stroke="url(#rim)" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
                  <circle cx="9" cy="72" r="6.5" fill="#b9edff"/><circle cx="79" cy="9" r="6.5" fill="#90fff6"/>
                </g>
                <path d="m213 206 4 2m6 3 4 2m6 3 4 2" stroke="#bcfaff" stroke-width="3" stroke-linecap="round"/>
              </g>
              </svg>
              <b>ANet Hub</b>
            </div>
            <button v-for="(a,i) in handoff" :key="a.name" class="node runtime" :data-runtime="a.name"
              :style="{'--agent':a.color, '--index':i}" :aria-pressed="step===i" @click="select(i)">
              <img v-for="src in runtimeLogos[a.name]" :key="src" :src="src" alt="">
              <span><b>{{ a.name === 'Antigravity' ? 'AGY' : a.name }}</b><small><span class="host">{{ a.host }} · </span>{{ a.task }}</small></span>
            </button>
          </div>
          <div class="receipt">
            <div class="story">
              <small>{{ tr('任务示例', 'Example') }}</small>
              <b>{{ tr('修复登录超时', 'Fix the login timeout') }}</b>
              <span class="progress" aria-hidden="true">
                <i v-for="(a,i) in handoff" :key="a.name" :style="{background:i<=step ? a.color : undefined}"/>
              </span>
            </div>
            <p aria-live="polite" aria-atomic="true"><strong :style="{color:handoff[step].color}">{{ handoff[step].name }}</strong> {{ handoff[step].result }}</p>
            <div class="player">
              <button :aria-label="lastStep ? tr('回到第一步','First step') : tr('查看下一步','Next step')" @click="select((step+1)%handoff.length)">
                <svg aria-hidden="true" viewBox="0 0 24 24"><path :d="lastStep ? 'M4 10a8 8 0 1 1 2 8M4 4v6h6' : 'M4 12h16m-7-7 7 7-7 7'"/></svg>
              </button>
              <button class="play" :aria-label="playing ? tr('暂停','Pause') : tr('播放任务示例','Play example')" @click="togglePlayback">
                <svg aria-hidden="true" viewBox="0 0 24 24"><path :d="playing ? 'M7 5h3v14H7zM14 5h3v14h-3z' : 'M7 4 20 12 7 20Z'" fill="currentColor"/></svg>
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
    <section class="wrap connect" id="ai-driver" aria-labelledby="connect-title">
      <div class="driver">
        <h2 id="connect-title"><span>AI Driver</span>{{ tr('让 Agent 帮你搭建', 'Set up with an agent') }}</h2>
        <a :href="url('/guide/getting-started#ai-driver')">{{ tr('查看部署步骤', 'View setup steps') }} →</a>
      </div>
      <p>{{ tr('把下面两段任务交给任意能操作目标机器的 Agent。已有 Hub？直接复制创建节点的任务。', 'Give these two tasks to any agent with access to the target machines. Already have a Hub? Start with the node task.') }}</p>
      <div class="parts">
        <article>
          <h3><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 17H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v1M6 20h4v-3M14 10h8v11h-8z M17.5 18.5h1"/></svg>{{ tr('客户端', 'Clients') }}</h3>
          <p>{{ tr('在手机或电脑上登录同一个 Hub。出门用手机派任务，回到电脑继续对话、查看代码和测试结果。', 'Sign in to the same Hub on your phone and desktop. Assign work on the go, then review the code and test results at your desk.') }}</p>
          <a :href="url('/download')">{{ tr('下载手机和电脑客户端', 'Download the apps') }} →</a>
        </article>
        <article v-for="task in tasks" :key="task.key">
          <h3><svg viewBox="0 0 24 24" aria-hidden="true"><path :d="task.icon"/></svg>{{ task.title }}</h3>
          <p>{{ task.text }}</p>
          <div class="prompt-actions">
            <button v-if="mounted" :data-copy="task.key" @click="copyTask(task.key,task.prompt)">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="copied===task.key ? 'M5 12l4 4 10-10' : 'M8 8h12v13H8zM5 16H3V3h12v2'"/></svg>
              <span aria-live="polite">{{ copied===task.key ? tr('已复制，粘贴给 Agent', 'Copied. Paste it into your agent.') : task.action }}</span>
            </button>
            <button v-if="mounted" class="show-task" :aria-expanded="preview===task.key" :aria-controls="'task-'+task.key" @click="preview = preview===task.key ? '' : task.key">
              {{ preview===task.key ? tr('收起', 'Hide') : tr('查看', 'View') }}
            </button>
            <a v-else :href="url('/guide/getting-started'+task.link)">{{ task.action }} →</a>
          </div>
          <p v-show="preview===task.key" :id="'task-'+task.key" class="preview" tabindex="0" role="status">{{ task.prompt }}</p>
        </article>
      </div>
    </section>
    <nav class="wrap engines" :aria-label="tr('运行时指南','Runtime guides')">
        <a class="supported" :href="url('/guide/support-matrix')">{{ tr('支持的运行时','Supported runtimes') }} ↗</a>
        <a v-for="(logos, name) in runtimeLogos" :href="url(runtimeGuides[name])" :key="name" class="runtime" :data-runtime="name">
          <img v-for="src in logos" :key="src" :src="src" alt="">
          {{ name }}
        </a>
    </nav>
    <section class="wrap capabilities" :aria-label="tr('团队管理', 'For teams')">
      <a v-for="item in capabilities" :key="item.kind" :href="url(item.url)" :class="item.kind">
        <img class="art" :src="item.art" width="80" height="64" alt="">
        <h2>{{ item.name }}</h2>
        <p>{{ item.text }}</p>
        <svg class="go" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
          <path d="M3 10h14m-6-6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </a>
    </section>
    <section class="wrap tour">
      <div class="tourHead">
        <div><small>{{ tr('桌面工作台','Workspace') }}</small><h2>{{ shot.title }}</h2></div>
        <div class="tabs"><button v-for="(item,i) in shots" :key="item.id" :title="item.title" :aria-pressed="tab===i" @click="tab=i">{{ item.label }}</button></div>
      </div>
      <p aria-live="polite">{{ shot.text }}</p>
      <a :href="shotUrl" class="screen" target="_blank" rel="noopener">
        <img v-for="theme in ['light', 'dark']" :key="theme" :class="theme + '-shot'"
          :src="`/network/${shot.id}-${theme}.webp`" :alt="shot.title" width="2880" height="1800" loading="lazy"/>
      </a>
      <details ref="workspace" id="workspace"><summary>{{ tr('打开交互演示，试试派活和审批', 'Try assigning and approving tasks') }}</summary>
        <HeroInteractiveDemo :lang="en ? 'en' : 'zh'"/>
      </details>
    </section>
    <section class="control" id="self-hosted">
      <div class="wrap split">
        <div class="ownership">
          <small>{{ tr('自托管','Self-hosted') }}</small>
          <h2 :aria-label="hostTitle">{{ tr('让 Agent','Your team runs') }}<em>{{ tr('在自己的机器上运行','on your machines') }}</em></h2>
          <div class="host-modes" role="group" :aria-label="tr('Hub 部署方式', 'Hub hosting')">
            <button :aria-pressed="!localHub" @click="localHub=false">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="tasks[0].icon"/></svg>{{ tr('云端 Hub','Cloud Hub') }}
            </button>
            <button :aria-pressed="localHub" @click="localHub=true">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h18v13H3zM8 21h8m-4-4v4"/></svg>{{ tr('桌面内置 Hub','Built-in Hub') }}
            </button>
          </div>
          <p aria-live="polite">{{ hostCopy.text }}</p>
          <div class="host-links">
            <a :href="url(hostCopy.link)">{{ hostCopy.action }} →</a>
            <a :href="url('/guide/architecture')">{{ tr('查看系统架构', 'Architecture') }} ↗</a>
          </div>
        </div>
        <div class="diagram" role="img" :aria-label="hostCopy.detail">
          <svg aria-hidden="true" viewBox="0 0 680 440" fill="none" stroke-linejoin="round" stroke-linecap="round">
            <defs>
              <linearGradient id="display" x2=".9" y2="1">
                <stop stop-color="#87cdff"/><stop offset=".48" stop-color="#427bf5"/><stop offset="1" stop-color="#3443af"/>
              </linearGradient>
              <linearGradient id="shell" x2=".2" y2="1">
                <stop stop-color="#edf7ff"/><stop offset=".45" stop-color="#c7d9f6"/><stop offset="1" stop-color="#7192c9"/>
              </linearGradient>
              <linearGradient id="server" x2="1" y2=".5">
                <stop stop-color="#4d66b1"/><stop offset="1" stop-color="#13265b"/>
              </linearGradient>
              <path id="from-client" d="M130 202H335"/>
              <path id="to-node" d="M335 202H526"/>
              <path id="to-cloud" d="M134 62C220 62 186 202 288 202"/>
              <path id="to-machine" d="M378 202C465 202 438 104 520 104"/>
              <g id="drawer">
                <rect x="-52" y="-14" width="104" height="25" rx="6" fill="url(#server)" stroke="#789bdb" stroke-width="1.7"/>
                <path d="M-42-2h14" stroke="#7cecf0" stroke-width="4"/>
                <path d="M14-2h.1m9 0h.1m9 0h.1m9 0h.1" stroke="#9fc8ff" stroke-width="4"/>
              </g>
            </defs>
            <g class="rings">
              <circle cx="335" cy="202" r="96"/>
              <circle cx="335" cy="202" r="132" stroke-dasharray="3 9"/>
              <circle cx="335" cy="202" r="159"/>
            </g>
            <g class="links">
              <g stroke="var(--headline)">
                <use href="#from-client"/>
                <template v-if="!localHub">
                  <use href="#to-cloud"/>
                  <use href="#to-cloud" transform="translate(0 404) scale(1 -1)"/>
                </template>
              </g>
              <g stroke="var(--teal)">
                <use v-if="localHub" href="#to-node"/>
                <template v-else>
                  <use href="#to-machine"/>
                  <use href="#to-machine" transform="translate(0 414) scale(1 -1)"/>
                </template>
              </g>
            </g>
            <g class="devices">
              <g :transform="localHub ? 'translate(80 202)' : 'translate(80 62)'">
                <path d="M-9 23h18l4 14h-26zM-20 37h40" fill="url(#shell)" stroke="#80a1d0" stroke-width="2.5"/>
                <rect x="-48" y="-33" width="96" height="60" rx="7" fill="url(#display)" stroke="url(#shell)" stroke-width="4"/>
                <path d="M-16 8h22l7 6v-6h3a5 5 0 0 0 5-5v-13a5 5 0 0 0-5-5h-32a5 5 0 0 0-5 5V3a5 5 0 0 0 5 5Z" fill="white"/>
                <path d="M-10-4h.1M0-4h.1M10-4h.1" stroke="#457df1" stroke-width="5"/>
                <text y="65">{{ tr('桌面应用','Desktop') }}</text>
              </g>
              <g v-if="!localHub">
                <rect x="56" y="160" width="48" height="84" rx="10" fill="url(#display)" stroke="url(#shell)" stroke-width="4"/>
                <path d="M73 168h14" stroke="#153579" stroke-width="5"/>
                <path d="m65 202 29-12-8 25-7-10-14-3 29-12-15 15" fill="white" stroke="#e4f7ff" stroke-width="1.5"/>
                <path d="M72 236h16" stroke="white" stroke-width="3"/>
                <text x="80" y="274">{{ tr('手机','Mobile') }}</text>
                <rect x="34" y="315" width="92" height="60" rx="9" fill="#192c5a" stroke="url(#shell)" stroke-width="3"/>
                <path d="M45 325h.1m8 0h.1m8 0h.1" stroke="#9fbfff" stroke-width="4"/>
                <path d="m54 339 12 10-12 10m22 0h18" stroke="#64e4d1" stroke-width="4"/>
                <text x="80" y="405">{{ tr('命令行','CLI') }}</text>
              </g>
              <g :transform="localHub ? 'translate(578 202)' : 'translate(578 104)'">
                <rect x="-55" y="-38" width="110" height="76" rx="8" fill="var(--surface)" stroke="url(#shell)" stroke-width="5"/>
                <image :href="claudeCode" x="-29" y="-29" width="58" height="58"/>
                <path d="M-68 36H68L62 44H-62Z" fill="url(#shell)" stroke="#8eabd6" stroke-width="1.3"/>
                <text y="76">{{ localHub ? tr('本机','This computer') : tr('笔记本','Laptop') }}</text>
                <text class="machine-name" y="102">Claude Code</text>
              </g>
              <g v-if="!localHub" transform="translate(578 310)">
                <use href="#drawer" y="-30"/><use href="#drawer"/><use href="#drawer" y="30"/>
                <image :href="codex" x="26" y="4" width="47" height="47"/>
                <text y="78">{{ tr('服务器','Server') }}</text>
                <text class="machine-name" y="104">Codex</text>
              </g>
            </g>
            <use class="hub-core" href="#hub-stack" transform="translate(115 54) scale(.6875)"/>
            <text class="hub-name" x="335" y="318">{{ localHub ? tr('内置 Hub','Built-in Hub') : tr('云端 Hub','Cloud Hub') }}</text>
          </svg>
        </div>
      </div>
    </section>
    <section class="wrap split start">
      <div><small>{{ tr('开始使用','Get started') }}</small><h2>{{ tr('从第一个 Agent 开始','Connect your first agent') }}</h2>
        <p>{{ tr('在桌面端登录已有的模型服务，或者使用 CLI 把开发机接入网络。','Sign in to your existing provider on desktop or use the CLI to connect a development server.') }}</p>
        <div class="choices"><a class="solid" :href="url('/download')">{{ tr('下载客户端','Download app') }} ↓</a><a :href="url('/guide/install')">{{ tr('安装 CLI','Install CLI') }} →</a></div>
        <div class="more"><a :href="repo">GitHub ↗</a><a :href="url('/changelog')">{{ tr('更新日志','Changelog') }}</a><a :href="url('/community')">{{ tr('社区','Community') }}</a><a :href="url('/privacy')">{{ tr('隐私政策','Privacy') }}</a></div>
      </div>
      <figure><video controls playsinline preload="none" :poster="mounted ? `/network/chat-${mode}.webp` : undefined" :aria-label="tr('产品介绍','Product tour')" src="/intro/anet-intro-v6.mp4"/>
        <figcaption>{{ tr('48 秒产品介绍 · 片中数据截至 2026 年 11 月 15 日','48-second tour · Figures as of November 15, 2026') }}</figcaption></figure>
    </section>
  </main>
</template>

<style scoped>
.network {
  --surface: #fff;
  --headline: #1557c6;
  --teal: #00776e;
  --claude: #aa4615;
  --codex: #1456b7;
  --opencode: #007163;
  --agy: #713eca;
  --track: #6696db;
  --halo: #8ecbff4d;
  --haze: #aaa6ff22;
  --glaze: #f9fcfff2;
  --plate: #6aa5ff;
  --trim: #d2f5ff;
  --glow: #2568ec66;
  --shine: white;
  --edge: #d4dfec;
  --shadow: #244c8b14;
  --dim: var(--vp-c-text-2);
  --wash: #edf4ff;
  color: var(--vp-c-text-1);
  background: var(--vp-c-bg);
  font-family: Inter, system-ui, sans-serif;
}
.dark .network {
  --surface: #121a28;
  --headline: #88b3ff;
  --teal: #62e6d0;
  --claude: #ffad7a;
  --codex: #8dc4ff;
  --opencode: #68e2cb;
  --agy: #c6a1ff;
  --track: #608ee4;
  --halo: #1140a44d;
  --haze: #4d34a12b;
  --glaze: #0a1224ee;
  --plate: #15256f;
  --trim: #284ed5;
  --glow: #235dff93;
  --shine: #ffffff0b;
  --edge: #293444;
  --shadow: #0003;
  --dim: #a8b5c7;
  --wash: #0d1727;
}
.network :is(a,button,summary):focus-visible { outline: 3px solid var(--vp-c-brand-1); outline-offset: 4px; }
.wrap{width:min(1200px,90%);margin:auto}
.launch {
  background: radial-gradient(ellipse 43% 68% at calc(50% + min(24vw,280px)) 38%, var(--halo), transparent),
    radial-gradient(ellipse 24% 60% at 89% 27%, var(--haze), transparent);
  overflow: hidden;
}
.control { border-block: 1px solid var(--vp-c-divider); scroll-margin-top: 64px; }
.opening,.split{display:grid;grid-template-columns:45% 55%;align-items:center}
.opening{padding:30px 0 43px}
.pitch{position:relative;z-index:1}
.signature,.more,.choices,.engines,.tourHead,.tabs,.story,.player{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.signature{padding:5px 13px;border:1px solid var(--edge);background:var(--glaze);border-radius:24px;font-size:13px;color:var(--dim);gap:10px;width:fit-content}
.signature i{height:12px;width:1px;background:var(--edge)}
.signature span{width:7px;height:7px;border-radius:50%;background:var(--teal);box-shadow:0 0 0 4px color-mix(in srgb,var(--teal) 11%,transparent)}
h1{margin:23px 0 22px;font-size:clamp(42px,4.83vw,73px);font-weight:760;letter-spacing:-.035em;line-height:1.16}
.network:not(.english) h1{-webkit-text-stroke:.008em}
.network:not(.english) h1 em{-webkit-text-stroke:0}
.english h1{font-size:clamp(39px,4.45vw,64px);letter-spacing:-.055em;line-height:1.06}
h1 em{display:block;width:fit-content;padding-bottom:.06em;font-style:normal;background:linear-gradient(112deg,var(--headline) 4%,var(--teal) 96%);background-clip:text;color:transparent}
.pitch p,.split p,.tour>p{font-size:17px;line-height:1.8;color:var(--dim);max-width:28em;text-wrap:pretty}
.pitch p,.control p{width:93%}
.choices{margin-top:29px;font-size:16px;font-weight:650;gap:14px}
.choices .solid,.outline{display:inline-flex;align-items:center;justify-content:center;gap:10px;min-height:51px;padding:0 23px;border-radius:12px;transition:transform .2s,box-shadow .2s}
.choices .solid{background:linear-gradient(120deg,#2469e7,#344fda);color:#fff;box-shadow:inset 0 1px 0 #ffffff5c,0 5px 20px -6px #1261df8a}
.choices svg,.player svg{width:19px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.outline{color:var(--vp-c-text-1);border:1px solid var(--edge);background:var(--glaze)}
.outline:hover{background:var(--vp-c-brand-soft);border-color:var(--vp-c-brand-1)}
.choices .solid:hover{transform:translateY(-2px);box-shadow:0 6px 24px -4px #1261dfad}
.more{gap:24px;margin-top:24px;font-size:14px;color:var(--dim)}
.network a:not(.solid, .outline):hover{text-decoration:underline;text-underline-offset:4px}
.pitch .more a:hover{color:var(--headline)}
.scenario{min-width:0;isolation:isolate}
.map {
  position: relative;
  aspect-ratio: 640 / 410;
  max-width: 640px;
  margin: 0 auto 16px;
  container-type: inline-size;
}
.map::before {
  content: "";
  position: absolute;
  inset: -10% -4%;
  background: radial-gradient(var(--track) 1px, transparent 1.4px) 50% / 20px 20px;
  mask-image: radial-gradient(ellipse at 48% 50%, #0005, transparent 72%);
}
.fabric { width: 100%; height: 100%; position: absolute; inset: 0; pointer-events: none; stroke-linecap: round; stroke-linejoin: round; }
.compact { display: none; }
.fabric path { stroke: var(--track); stroke-width: 1.8; opacity: .48; }
.fabric .request { stroke: var(--headline); stroke-width: 3; opacity: .96; }
.fabric .active { stroke: currentColor; stroke-width: 2.5; opacity: 1; }
.fabric .signal { stroke-dasharray: 13 250; animation: packet 2.2s linear 2; filter: drop-shadow(0 0 4px currentColor); }
@keyframes packet { to { stroke-dashoffset: -263 } }
.operator,.hub { position: absolute; bottom: 26%; text-align: center; white-space: nowrap; font-size: clamp(13px, 2.68cqw, 18px); }
.operator { left: -.6%; width: 28%; }
.operator img { width: 100%; height: auto; filter: drop-shadow(0 9px 10px var(--shadow)); }
.hub { left: 33%; width: 24%; color: var(--headline); }
.hub svg { width: 100%; overflow: visible; filter: drop-shadow(0 8px 14px var(--glow)); }
.operator b,.hub b { display: block; margin-top: 9px; line-height: 1.4; letter-spacing: -.015em; }
.hub b { font-size: 1.1em; }
.bloom { filter: blur(17px); opacity: .55; }
.runtime { display: flex; align-items: center; gap: .5em; white-space: nowrap; }
.runtime img { width: 1.68em; height: 1.68em; object-fit: contain; flex: none; }
.runtime[data-runtime="Claude Code"] img, .runtime[data-runtime="Codex"] img { transform: scale(1.16); }
.runtime[data-runtime="OpenCode"] img { transform: scale(.88); }
.runtime img + img, .dark .runtime[data-runtime="OpenCode"] img:first-child { display: none; }
.dark .runtime img + img { display: block; }
.dark .runtime[data-runtime="Grok"] img { filter: invert(1); }
.node,.receipt { background: linear-gradient(115deg,var(--surface),var(--glaze)); box-shadow: inset 0 1px 0 var(--shine),0 8px 22px var(--shadow); border: 1px solid var(--edge); border-radius: 15px; }
.node {
  position: absolute;
  top: calc(10% + var(--index) * 20%);
  right: 0;
  transform: translateY(-50%);
  width: 31%;
  height: 16.6%;
  font-size: clamp(13px, 2.55cqw, 17px);
  padding-inline: 2.4%;
  gap: .8em;
  text-align: left;
  line-height: 1.35;
  transition: border-color .25s, box-shadow .25s;
}
.node img { width: 2.06em; height: 2.06em; }
.node small { display: block; color: var(--dim); font-size: max(10.5px,.77em); margin-top: .17em; }
.node[data-runtime="Codex"] img { border-radius: 28%; }
.node[aria-pressed=true],.node:hover { border-color: var(--agent); box-shadow: 0 0 0 3px color-mix(in srgb,var(--agent) 11%,transparent),0 10px 36px color-mix(in srgb,var(--agent) 16%,transparent); }
.node[aria-pressed=true]::after { content: ""; width: 8px; height: 8px; position: absolute; left: -4px; top: calc(50% - 4px); background: var(--agent); border-radius: 50%; box-shadow: 0 0 10px var(--agent); }
.receipt{position:relative;padding:15px 20px;max-width:566px;margin:auto}
.receipt p { text-wrap: pretty; }
.story{gap:10px}
.story small{font-size:12px;padding:0 7px;color:var(--headline);background:var(--vp-c-brand-soft);border-radius:6px}
.progress{display:flex;gap:4px}
.progress i{width:13px;height:3px;border-radius:4px;background:var(--edge)}
.receipt p{color:var(--dim);font-size:14px;margin-top:8px}
.english .receipt p{min-height:2lh}
@media(max-width:1050px){.progress{display:none}.english .receipt p{min-height:3lh}}
.receipt strong{margin-right:6px}
.player{position:absolute;top:10px;right:12px;gap:4px}
.player button{display:grid;place-items:center;width:36px;height:36px;border-radius:50%;color:var(--dim)}
.player .play{color:var(--headline);background:var(--vp-c-brand-soft)}
.player svg{width:17px}
.player button:hover{color:var(--vp-c-text-1);background:var(--edge)}
.connect { scroll-margin-top: 88px; padding: clamp(24px,3vw,40px) 0; border-top: 1px solid var(--edge); }
.driver, .driver h2, .parts h3, .prompt-actions, .parts button { display: flex; align-items: center; gap: 10px; }
.driver { justify-content: space-between; flex-wrap: wrap; }
.driver h2 { margin: 0; font-size: clamp(21px,2.1vw,30px); letter-spacing: -.03em; gap: 14px; }
.driver h2 span { font-size: .64em; color: var(--headline); background: var(--vp-c-brand-soft); padding: 6px 10px; border-radius: 9px; letter-spacing: -.02em; }
.connect p { color: var(--dim); margin-top: 14px; line-height: 1.75; text-wrap: pretty; }
.parts { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); margin-top: 30px; }
.parts article { display: flex; flex-direction: column; align-items: start; padding-inline: clamp(20px,2.6vw,38px); }
.parts article + article { border-left: 1px solid var(--edge); }
.parts article:first-child { padding-left: 0; }
.parts article:last-child { padding-right: 0; }
.parts h3 { font-size: 20px; font-weight: 680; letter-spacing: -.025em; }
.parts svg { width: 26px; stroke-width: 1.75; stroke: var(--headline); fill: none; stroke-linecap: round; stroke-linejoin: round; flex-shrink: 0; }
.parts p { font-size: 15px; margin: 12px 0 16px; }
.driver a, .parts article > a, .parts button { font-size: 14px; font-weight: 620; color: var(--headline); }
.parts article > a, .prompt-actions { margin-top: auto; min-height: 40px; display: flex; align-items: center; }
.prompt-actions { flex-wrap: wrap; gap: 4px 16px; }
.parts button { min-height: 40px; gap: 7px; border-radius: 10px; background: var(--vp-c-brand-soft); padding: 7px 13px; text-align: left; line-height: 1.4; }
.parts [data-copy]:hover { box-shadow: inset 0 0 0 1px var(--track); }
.parts .show-task { background: none; color: var(--dim); padding-inline: 2px; font-weight: 500; }
.parts .show-task:hover { color: var(--headline); text-decoration: underline; }
.parts button svg { width: 17px; }
.prompt-actions a { font-size: 14px; color: var(--dim); padding-block: 8px; }
.parts .preview { user-select: all; overflow-wrap: anywhere; white-space: pre-line; font-size: 14px; border-radius: 12px; background: var(--vp-c-bg-soft); padding: 14px; }
.parts:has(.show-task[aria-expanded=true]) :is(article > a,.prompt-actions) { margin-top: 0; }
@media(max-width:840px) {
  .parts { grid-template-columns: 1fr; margin-top: 24px; gap: 24px; }
  .parts article { padding: 0; }
  .parts article + article { border-left: none; }
  .parts p { margin: 8px 0 10px; }
  .parts h3 { font-size: 18px; }
  .connect > p { font-size: 15px; }
  .driver h2 { gap: 9px; }
}
.engines{border-top:1px solid var(--edge);justify-content:space-between;padding:25px 0 29px;font-size:18px;font-weight:650;letter-spacing:-.025em}
.engines .supported{font-size:14px;font-weight:450;color:var(--dim)}
.engines .runtime{min-height:36px}
.network .engines .runtime:hover{text-decoration:none;color:var(--headline)}
.capabilities {
  font-family: Inter, "Noto Sans SC", system-ui, sans-serif;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: clamp(12px, 1.35vw, 18px);
}
.secrets { --light: #92ddff; --tone: #3484ff; --shade: #1543c5; }
.skills  { --light: #83f4dd; --tone: #06b6a3; --shade: #007367; }
.rules   { --light: #d8bbff; --tone: #9560ff; --shade: #6031cf; }
.plans   { --light: #ffdf88; --tone: #ff9b32; --shade: #be400f; }
.capabilities a {
  --accent: var(--shade);
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  grid-template-rows: auto auto 1fr;
  align-items: start;
  min-width: 0;
  padding: 18px clamp(18px, 1.65vw, 24px) 22px;
  background: radial-gradient(ellipse 82% 78% at 0 0, color-mix(in srgb, var(--tone) 11%, transparent), transparent), var(--surface);
  border: 1px solid color-mix(in srgb, var(--tone) 13%, var(--edge));
  border-radius: 20px;
  box-shadow: 0 3px 9px -5px var(--shadow);
}
.dark .capabilities a { --accent: var(--light); }
.capabilities .art {
  max-width: none;
  width: 72px;
  height: auto;
  margin-left: -7px;
  filter: drop-shadow(0 5px 5px color-mix(in srgb, var(--tone) 18%, transparent));
}
.capabilities .go {
  grid-area: 1 / 2;
  width: 20px;
  margin-top: 7px;
  color: var(--accent);
  opacity: .88;
}
.capabilities h2 {
  grid-column: 1 / -1;
  margin: 14px 0 7px;
  font-size: clamp(18px, 1.45vw, 21px);
  line-height: 1.3;
  letter-spacing: -.025em;
}
.capabilities p {
  grid-column: 1 / -1;
  margin: 0;
  font-size: 15px;
  line-height: 1.65;
  color: var(--dim);
  white-space: pre-line;
  text-wrap: pretty;
}
.network .capabilities a:is(:hover, :focus-visible) {
  text-decoration: none;
  border-color: color-mix(in srgb, var(--accent) 60%, var(--edge));
  box-shadow: 0 7px 18px -8px color-mix(in srgb, var(--tone) 27%, transparent);
}
.capabilities a:is(:hover, :focus-visible) h2 { color: var(--accent); }
@media (prefers-reduced-motion: no-preference) {
  .capabilities a { transition: border-color .18s, box-shadow .18s; }
  .capabilities .art, .capabilities .go { transition: transform .18s; }
  .capabilities a:is(:hover, :focus-visible) .art { transform: translateY(-3px); }
  .capabilities a:is(:hover, :focus-visible) .go { transform: translateX(3px); }
}
@media (max-width: 1040px) {
  .capabilities { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .capabilities a { padding: 14px 18px 17px; border-radius: 17px; }
  .capabilities .art { width: 62px; }
  .capabilities h2 { margin: 9px 0 5px; }
  .capabilities p { font-size: 14px; line-height: 1.6; }
}
@media (max-width: 560px) {
  .capabilities { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .capabilities a {
    grid-template: auto 1fr / auto minmax(0, 1fr) auto;
    gap: 4px 10px;
    padding: 15px 16px;
  }
  .capabilities .art { grid-area: 1 / 1 / 3 / 2; align-self: center; width: clamp(48px, 15vw, 65px); margin-left: -5px; }
  .capabilities h2 { grid-column: 2; margin: 0; font-size: 17px; }
  .capabilities .go { grid-area: 1 / 3; margin-top: 2px; width: 18px; }
  .capabilities p { grid-column: 2 / 4; }
}
.tour,.split{padding:clamp(60px,7vw,104px) 0}
.tourHead{justify-content:space-between;align-items:end}
.tourHead small,.split small{color:var(--vp-c-brand-1);font:600 14px monospace;letter-spacing:.12em;text-transform:uppercase}
h2{font-size:clamp(30px,3vw,44px);letter-spacing:-.045em;line-height:1.22;font-weight:720;margin:14px 0 0;text-wrap:balance}
.tabs{background:var(--vp-c-bg-mute);border-radius:12px;gap:2px;padding:4px}
.tabs button{border-radius:9px;font-size:15px;padding:9px 17px;color:var(--dim)}
.tabs [aria-pressed=true]{background:var(--vp-c-bg);box-shadow:0 2px 6px #101c3620;color:var(--vp-c-brand-1);font-weight:650}
.tour>p{margin:20px 0 32px;max-width:48em}
.screen{display:block;padding:clamp(12px,3vw,46px);border:1px solid var(--edge);background:linear-gradient(135deg,var(--wash),var(--vp-c-bg-soft),var(--wash));border-radius:24px}
.screen .dark-shot,.dark .screen .light-shot{display:none}
.dark .screen .dark-shot{display:block}
.screen img{border-radius:12px;box-shadow:0 14px 40px var(--shadow);width:100%;height:auto}
details{scroll-margin-top:88px;margin-top:28px}
summary{color:var(--vp-c-brand-1);font-weight:600;cursor:pointer;text-align:center;padding:12px}
.split{grid-template-columns: .85fr 1.15fr;gap:7%}
.split p{margin:20px 0 24px}.split a:not(.solid){color:var(--vp-c-brand-1);font-weight:600}
.control {
  background: radial-gradient(ellipse 35% 85% at calc(50% + 240px) 50%,var(--halo),transparent),var(--vp-c-bg-soft);
}
.control .split { grid-template-columns: 40% 58%; gap: 2%; padding-block: clamp(50px,5.5vw,80px); }
.ownership h2 { font-size: clamp(28px,3.3vw,46px); line-height: 1.25; }
.network:not(.english) .ownership h2 { -webkit-text-stroke: .012em; }
.ownership em { display: block; font-style: normal; color: var(--headline); }
.host-modes, .host-modes button, .host-links { display: flex; align-items: center; }
.host-modes { width: fit-content; padding: 4px; margin-top: 26px; background: var(--vp-c-bg-mute); border: 1px solid var(--edge); border-radius: 13px; }
.host-modes button { gap: 7px; padding: 8px 14px; color: var(--dim); font-size: 14px; font-weight: 600; border-radius: 9px; }
.host-modes [aria-pressed=true] { background: var(--surface); color: var(--headline); box-shadow: 0 2px 6px var(--shadow); }
.host-modes button:hover { color: var(--headline); }
.host-modes svg { width: 18px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; }
.ownership p { min-height: 3lh; text-wrap: pretty; }
.host-links { gap: 12px 24px; flex-wrap: wrap; font-size: 15px; }
.split .host-links a:last-child { color: var(--dim); font-weight: 500; }
.diagram {
  container-type: inline-size;
  position: relative;
  min-width: 0;
  color: var(--vp-c-text-1);
}
.diagram svg { display: block; width: 100%; overflow: visible; }
.diagram text { fill: currentColor; text-anchor: middle; font-size: 18px; font-weight: 630; }
.diagram .machine-name { fill: var(--dim); font-weight: 500; font-size: 16px; }
.diagram .hub-name { fill: var(--headline); font-size: 22px; font-weight: 700; }
.rings { stroke: var(--track); stroke-width: 1.2; opacity: .24; }
.rings circle:first-child { fill: var(--halo); }
.rings circle:last-child { opacity: .42; }
.diagram .links { stroke-width: 2.25; stroke-dasharray: 5 6; }
.diagram .devices { filter: drop-shadow(0 6px 8px var(--shadow)); }
.diagram .hub-core { filter: drop-shadow(0 8px 18px var(--glow)); }
@container (max-width: 520px) {
  .diagram text { font-size: 24px; }
  .diagram .machine-name { font-size: 21px; }
  .diagram .hub-name { font-size: 26px; }
  .diagram .links { stroke-width: 3; }
}
@media(max-width: 840px) {
  .control { background: radial-gradient(ellipse 55% 40% at 50% 75%,var(--halo),transparent),var(--vp-c-bg-soft); }
  .control .split { grid-template-columns: 1fr; gap: 36px; }
  .ownership h2 { font-size: clamp(28px,8.2vw,40px); }
  .ownership p { min-height: 0; width: 100%; }
  .host-modes button { font-size: 13px; padding-inline: 10px; }
  .host-links { font-size: 14px; gap: 10px 16px; }
}
.start video{width:100%;height:auto;border-radius:18px;border:1px solid var(--edge);aspect-ratio:16/9;background:var(--surface);display:block}figcaption{font-size:13px;color:var(--dim);margin-top:10px}
@media(max-width:1150px){
  .wrap{width:92%}.engines{font-size:16px}.receipt p{min-height:2lh}
}
@media(min-width:841px) and (max-width:1110px){
  .node .host{display:none}
  .node{width:32.5%;padding-inline:1.7%;gap:.58em;letter-spacing:-.025em}
  .pitch .choices{gap:9px}
  .pitch .choices :is(.solid,.outline){padding-inline:12px;font-size:14px;gap:6px}
}
@media(max-width:840px){
  .opening,.split{grid-template-columns:1fr;gap:30px}
  .opening{padding:40px 0 30px}.wrap{width:min(92%,620px)}.pitch{text-align:center}
  .pitch p,.signature,h1 em{margin-inline:auto}.pitch .choices,.more,.engines{justify-content:center}
  .engines{gap:10px 19px}.engines .supported{width:100%;text-align:center}.start .more{justify-content:start}
  .screen{border-radius:16px}.tabs button{font-size:14px;padding:8px 11px}
  .split p,.tour>p{max-width:none}.pitch p,.split p,.tour>p{font-size:16px}
  h1{font-size:clamp(40px,9vw,64px)}.english h1{font-size:clamp(40px,8vw,60px)}
}
@media(max-width:640px){
  .launch{background:radial-gradient(ellipse 65% 31% at 50% 54%,var(--halo),transparent)}
  .engines{display:grid;grid-template-columns:repeat(6,auto);gap:10px 8px;justify-content:center;padding:20px 0}
  .engines .supported{grid-column:1/-1}
  .engines .runtime{grid-column:span 2;justify-content:center}
  .engines .runtime:nth-child(5){grid-column:2/span 2}
  .map { aspect-ratio: 360 / 290; max-width: 440px; }
  .wide, .node small { display: none; }
  .compact { display: block; }
  .operator,.hub { bottom: 47.4%; font-size: clamp(13px,4.1cqw,17px); }
  .operator { left: 5%; width: 34%; }
  .hub { left: 56.4%; width: 35%; }
  .operator b,.hub b { margin-top: 5px; }
  .node {
    flex-direction: column;
    justify-content: center;
    align-items: center;
    transform: none;
    top: 71%;
    left: calc(var(--index) * 20% + .7%);
    width: 18.6%;
    height: 28%;
    padding: 0;
    border-radius: 12px;
    gap: .55em;
    font-size: clamp(10px,3.15cqw,13px);
    letter-spacing: -.035em;
    white-space: normal;
    text-align: center;
  }
  .node img { width: 2.5em; height: 2.5em; }
  .node b { display: block; min-height: 2.2em; line-height: 1.12; }
  .node[aria-pressed=true]::after { top: -4px; left: calc(50% - 4px); }
}
@media(max-width:520px){
  .opening{padding-top:30px;gap:23px}.signature{font-size:12px}
  h1{font-size:11vw;margin:17px 0 13px}.english h1{font-size:9.6vw}
  .pitch p{width:100%;font-size:15px}.choices{gap:10px;margin-top:20px}
  .choices .solid,.outline{font-size:14px;min-height:46px;padding:0 14px;gap:7px}
  .receipt{padding:13px 14px}.story{gap:6px;font-size:14px}.story small{font-size:11px}
  .receipt p{font-size:13px}.player{right:8px;top:7px;gap:1px}.progress i{width:9px}
  .tabs{flex-wrap:nowrap;width:100%;justify-content:space-between}.tabs button{font-size:13px;flex:auto;padding:8px 3px}
  .tourHead{gap:22px}.more{gap:16px;margin-top:15px}.engines{font-size:14px}.screen img{border-radius:6px}
}
@media(max-width:405px){
  .engines{font-size:13px;column-gap:4px}
  .choices .solid,.outline{padding:0 10px;gap:5px;font-size:13px}
  .english .signature{font-size:11px;gap:6px;justify-content:center}
  .progress{display:none}.english .story small{display:none}
}
@media(prefers-reduced-motion:reduce){.fabric .signal{animation:none}.choices .solid:hover{transform:none}}
</style>
