<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useData } from 'vitepress'
import HomeRouting from './HomeRouting.vue'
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
import minimaxColor from '../marks/minimax-color.svg?inline'
import minimaxText from '../marks/minimax-text.svg?inline'
import hubZh from '../../../guide/ai-driver/hub-zh.txt?raw'
import hubEn from '../../../guide/ai-driver/hub-en.txt?raw'
import nodeZh from '../../../guide/ai-driver/node-zh.txt?raw'
import nodeEn from '../../../guide/ai-driver/node-en.txt?raw'

// Keep the runtime marks in sync across the homepage. CSS selects the OpenCode mark before hydration.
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
  const word = tr('Agent', 'Multi-Agent')
  const start = text.indexOf(word)
  return start < 0 ? [text, '', ''] : [text.slice(0, start), word, text.slice(start + word.length)]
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
const handoff = computed(() => [
  { name: 'Codex', host: 'Linux', task: tr('查日志', 'Check logs'),
    result: tr('从日志发现重试过多，已交给 Claude Code。', 'Logs show too many retries. Sent to Claude Code.') },
  { name: 'Claude Code', host: 'Mac mini', task: tr('修复代码', 'Patch'),
    result: tr('已限制重试次数，请 AGY 检查登录页面。', 'Capped retries. AGY will check the sign-in page.') },
  { name: 'Antigravity', host: 'MacBook', task: tr('检查页面', 'Review UI'),
    result: tr('已确认登录正常，请 OpenCode 跑回归测试。', 'Verified sign-in. Sent the fix to OpenCode for testing.') },
  { name: 'OpenCode', host: 'Windows', task: tr('回归测试', 'Test'),
    result: tr('登录测试全部通过，已将结果发给 Grok。', 'Login tests passed. Sent results to Grok.') },
  { name: 'Grok', host: 'Linux', task: tr('整理报告', 'Report'),
    result: tr('已把修复分支和测试报告发回原对话。', 'Posted the branch and test report in the original chat.') },
] as const)
const lastStep = computed(() => step.value === handoff.value.length - 1)
// Local examples only. Studio and Legion keep their own view when switching tabs.
const captures = ref<Record<string, boolean>>({})
const memberIndex = ref(0)
const studioTeam = computed(() => [
  { avatar: '12', name: tr('小雨', 'Mia'), role: tr('设计', 'Design'), runtime: 'Claude Code',
    task: tr('设计欢迎页', 'Welcome screen'), file: 'Welcome.fig',
    reply: tr('首屏只留了「开始使用」一个入口。设计稿已交给小安。', 'One clear entry point. I sent the layout to Ana.'),
    route: 'M100 0 C100 26 300 6 300 36' },
  { avatar: '08', name: tr('小安', 'Ana'), role: tr('开发', 'Dev'), runtime: 'Codex',
    task: tr('精简登录流程', 'Shorter setup'), file: 'Setup.tsx',
    reply: tr('登录从五步减到三步，已请阿泽在两端验证。', 'Setup is down to three steps. Leo will test sign-in.'),
    route: 'M300 0 V36' },
  { avatar: '13', name: tr('阿泽', 'Leo'), role: tr('测试', 'QA'), runtime: 'Antigravity',
    task: tr('验证首次登录', 'First sign-in'), file: 'Sign-in.md',
    reply: tr('iOS 和 Android 登录测试都通过了。报告已发回原对话。', 'Both platforms passed. The report is in the chat.'),
    route: 'M500 0 C500 26 300 6 300 36' },
] as const)
const assignee = computed(() => studioTeam.value[memberIndex.value])

// Illustrative portraits. Counts follow the public 6×4 demo in dashboard@8f5fe464,
// app/legion/3d/demo-data.ts. Positions and traces share a 100×100 coordinate space.
const departments = computed(() => [
  { name: tr('研发', 'R&D'), x: 82, y: 32, running: 10, members: ['08', '12', '13', '02'],
    icon: 'm7 7-5 5 5 5m10-10 5 5-5 5m-3-13-4 16' },
  { name: tr('设计', 'Design'), x: 82, y: 68, running: 6, members: ['01', '03', '14', '06'],
    icon: 'm14 5 5 5-3 8-12 2 2-12 8-3Zm0 0 3-3 5 5-3 3M4 20l6-6m3-1.5a2 2 0 1 1-4 0 2 2 0 1 1 4 0' },
  { name: tr('运营', 'Ops'), x: 50, y: 86, running: 6, members: ['04', '17', '10', '11'],
    icon: 'M4 19h16M6 15v-4m6 4V5m6 10V8' },
  { name: tr('市场', 'Marketing'), x: 18, y: 68, running: 6, members: ['18', '15', '05', '19'],
    icon: 'M8 8H5a3 3 0 0 0 0 6h3l11 5V3L8 8Zm0 0v6m-3 0 2 6h3l-2-6m13-5v4' },
  { name: tr('客服', 'Support'), x: 18, y: 32, running: 10, members: ['16', '20', '07', '09'],
    icon: 'M3 15v-4a9 9 0 0 1 18 0v6a4 4 0 0 1-4 4h-5M3 11h4v6H5a2 2 0 0 1-2-2m18-4h-4v6h4' },
  { name: tr('财务', 'Finance'), x: 50, y: 14, running: 2, members: ['06', '10', '03', '20'],
    icon: 'M20 8H5a2 2 0 0 1 0-4h12v4M3 6v12a2 2 0 0 0 2 2h15V8m0 4h-5v4h5' },
])
const departmentIndex = ref(0)
const department = computed(() => departments.value[departmentIndex.value])

// Static captures with sample data: app@4b5f4bc1 (studio-overview-6348,
// Collaboration view) and dashboard@8f5fe464 (/legion/3d?demo=1).
const shots = computed(() => [
  { id: 'studio', label: 'Studio 2D', icon: 'M3 4h7v6H3zM14 14h7v6h-7zM6.5 10v5a2 2 0 0 0 2 2H14M14 7h6m-3-3v6',
    entry: tr('桌面端 · 协同作战台', 'Desktop · Studio'),
    title: tr('选人、派活、看回执', 'From task to reply'),
    text: captures.value.studio
      ? tr('选中同事发起「对话派活」，在「最近协作」里看回执。', 'Use “Chat & assign”. See who accepted in Recent activity.')
      : tr('点选成员，查看首次登录的设计稿、代码改动和测试结果。', 'Choose a teammate to see their design, code changes or test report.') },
  { id: 'legion', label: tr('3D 军团', '3D Legion'), icon: 'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5m-9 5v10',
    entry: tr('网页 Dashboard · 军团 · 3D', 'Web Dashboard · Legion · 3D'),
    title: tr('按部门查看 Agent', 'Explore teams in 3D'),
    text: tr('6 个部门，24 位成员，60 个 Agent。', '6 departments, 24 people, 60 agents.') + '\n' + (captures.value.legion
      ? tr('打开原图，查看完整的军团实拍。', 'Open the full dashboard screenshot.')
      : tr('点选部门，查看成员和运行状态。', 'Pick a team to see its activity.')),
    alt: tr('Dashboard 军团示例：财务、客服和研发等部门围绕中心排列，外圈显示成员和 Agent。',
      'Dashboard Legion example: Finance, Support and Engineering branch out to members and agents.'),
    width: 2464, height: 1738 },
  { id: 'voice', label: tr('实时通话', 'Live Voice'), icon: 'M3 10v4m4.5-8v12M12 3v18m4.5-14v10M21 10v4',
    entry: tr('客户端 · 对话 · 语音通话', 'App · Chat · Voice call'),
    title: tr('随时插话，确认后发送', 'Review voice commands'),
    text: tr('通话前打开「发送前手动确认」。播报中点「插话」说出指令，展开字幕核对后再发送。',
      'Turn on “Confirm before sending” before the call. Tap “Talk” to interrupt a reply, then check the caption before you send the task.') },
  { id: 'chat', label: tr('对话', 'Chat'), icon: 'M20.5 12a8.5 8.5 0 0 1-12 7.7L3 21l1.3-5.5A8.5 8.5 0 1 1 20.5 12ZM8 10h8m-8 4h5',
    title: tr('在对话里分派任务', 'Assign tasks in a conversation'),
    text: tr('发一句需求，附上报错截图。Agent 可以找另一台机器上的队友帮忙，再把结果带回这段对话。', 'Share a bug report and a screenshot. Your agent can ask a teammate on another machine for help and bring the result back to the same chat.') },
  { id: 'tasks', label: tr('任务看板', 'Tasks'), icon: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 8v5m4-5v9m4-9v3',
    title: tr('查看所有任务的进度', 'Track every task at a glance'),
    text: tr('谁在改代码，谁在跑测试，哪项任务等你确认？看板把负责人、状态和讨论放在一起。', 'See who is writing code, who is testing it and what needs your review. Each task keeps its owner, status and discussion together.') },
  { id: 'files', label: tr('文件', 'Files'), icon: 'M3 9h18M3 18V6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
    title: tr('在对话旁查看文件', 'Review files alongside chat'),
    text: tr('打开队友交回的代码和测试报告，对照原来的需求继续追问。', 'Browse project files beside the conversation. Read a diff or a test report and ask a follow-up without switching windows.') },
  { id: 'providers', label: tr('模型配置', 'Models'), icon: 'M3 7h4m5 0h9M3 17h9m5 0h4M7 7a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0Zm5 10a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0Z',
    title: tr('沿用已有的模型服务', 'Use your own providers'),
    text: tr('为 OpenCode V2 选择模型服务商，按任务切换模型。也可以接入自己的推理服务。', 'Choose a provider for OpenCode V2, switch models for different tasks or connect your own inference service.') },
])
const shot = computed(() => shots.value[tab.value])
const isCapture = computed(() => captures.value[shot.value.id])
const viewId = computed(() => shot.value.id + '-view')
const primaryCount = 3
const moreOpen = ref(false)
const viewTabs = ref<HTMLElement>()
const moreButton = ref<HTMLButtonElement>()
const showCurrent = computed(() => tab.value >= primaryCount && !moreOpen.value)
const extraIds = computed(() => shots.value.slice(primaryCount).map(item => 'view-' + item.id).join(' '))
async function focusView(target: HTMLButtonElement) {
  // Arrow keys can also reach a folded tab. Reveal it before moving focus.
  if (!target.offsetWidth) {
    moreOpen.value = true
    await nextTick()
  }
  target.focus({ preventScroll: true })
  target.scrollIntoView({ block: 'nearest' })
}
function toggleMore() {
  if (moreOpen.value) return closeMore()
  const target = viewTabs.value?.querySelectorAll('button')[Math.max(tab.value, primaryCount)]
  if (target) focusView(target)
}
function closeMore() {
  if (!moreOpen.value) return
  moreOpen.value = false
  moreButton.value?.focus({ preventScroll: true })
}
function chooseView(index: number) {
  tab.value = index
  if (index >= primaryCount) closeMore()
  else moreOpen.value = false
}
function navigateGallery(event: KeyboardEvent) {
  if (!viewTabs.value) return
  const target = navigateButtons(event, viewTabs.value, tab)
  if (target) focusView(target)
}
function navigateTeam(event: KeyboardEvent) {
  const group = (event.currentTarget as HTMLElement).parentElement
  if (group) navigateButtons(event, group, memberIndex)?.focus()
}
function navigateButtons(event: KeyboardEvent, group: HTMLElement, current: typeof tab) {
  const buttons = Array.from(group.querySelectorAll('button'))
  const count = buttons.length
  if (event.metaKey || event.ctrlKey || event.altKey) return
  const focused = buttons.indexOf(event.target as HTMLButtonElement)
  const index = focused < 0 ? current.value : focused
  switch (event.key) {
    case 'ArrowLeft': current.value = (index + count - 1) % count; break
    case 'ArrowRight': current.value = (index + 1) % count; break
    case 'Home': current.value = 0; break
    case 'End': current.value = count - 1; break
    default: return
  }
  event.preventDefault()
  return buttons[current.value]
}
function revealDemo(event: Event) {
  const details = event.currentTarget as HTMLDetailsElement
  const demo = details.lastElementChild
  if (!details.open || !demo || demo.getBoundingClientRect().bottom <= window.innerHeight) return
  details.querySelector('summary')?.scrollIntoView({ block: 'start' })
}
// Three unaltered details from the same Studio frame, in reading order.
const studioDetails = computed(() => [
  { id: 'team', label: tr('选择同事', 'Pick an agent'), width: 738, height: 362, alt: tr('协作连线：设计 2 与值班同事', 'Design 2 and the on-call agent are connected') },
  { id: 'task', label: tr('分派任务', 'Assign a task'), width: 538, height: 116, alt: tr('跟进桌面端新用户引导 · 值班同事 · 进行中', 'Desktop onboarding · On-call agent · In progress') },
  { id: 'ack', label: tr('查看回执', 'See who accepted'), width: 656, height: 192, alt: tr('最近协作：值班同事已接收任务', 'Recent activity: the on-call agent accepted the task') },
])
// SSR cannot see the saved appearance. Bind these URLs after hydration so
// Vue also patches them on a direct visit with dark mode already enabled.
const mounted = ref(false)
onMounted(() => { mounted.value = true })
const mode = computed(() => mounted.value && isDark.value ? 'dark' : 'light')
const shotUrl = computed(() => `/network/${shot.value.id}-${mode.value}.webp`)
const zoomLabel = computed(() => tr('在新窗口查看完整截图', 'View the full screenshot in a new tab'))
// App@4b5f4bc1, full-screen call with the desktop-call test fixture.
// Capture the playback control and the expanded caption before sending.
const voiceSteps = computed(() => [
  {
    id: 'interrupt',
    title: tr('打断播报', 'Interrupt'),
    alt: tr('构建助手正在播报「构建失败，签名证书过期」，底部的「插话」按钮可用。',
      'Build Agent is speaking: “Build failed: the certificate expired.” The Talk button is available.'),
  },
  {
    id: 'caption',
    title: tr('核对字幕', 'Review'),
    alt: tr('通话对象为构建助手，展开的通话字幕显示「先检查签名证书，再重新构建」，指令尚未发送。',
      'The open call caption reads “Check the certificate, then rebuild.” The task for Build Agent is awaiting confirmation.'),
  },
].map(item => ({ ...item, src: `/network/voice-${item.id}-${en.value ? 'en' : 'zh'}-${mode.value}.webp` })))
</script>

<template>
  <main class="network" :class="{ english: en }">
    <section class="launch">
      <div class="wrap opening">
        <div class="pitch">
          <a class="signature" :href="repo"><span class="vpi-social-github" aria-hidden="true"></span>{{ tr('开源 · 自托管', 'Open source · Self-hosted') }} <i/> GitHub ↗</a>
          <h1 :aria-label="frontmatter.hero.text">{{ title[0] }}<span>{{ title[1] }}</span><em>{{ title[2] }}</em></h1>
          <p>{{ frontmatter.hero.tagline }}</p>
          <div class="choices">
            <a class="solid" :href="url('/tour')" aria-describedby="tour-cta-hint"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4 20 12 6 20Z"/></svg>{{ tr('免登录试派一单', 'Try a task') }}</a>
            <a class="outline" :href="url('/download')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>{{ tr('下载客户端', 'Download app') }}</a>
          </div>
          <p id="tour-cta-hint" class="tour-hint">{{ tr('免登录 · 4 步发出第一条任务', 'No sign-in · Send your first task in 4 steps') }}</p>
        </div>
        <div class="scenario">
          <div class="map" role="group" :aria-label="tr('手机和电脑通过 Hub 连接各个节点，选择节点查看示例', 'Phone and desktop connect to agent nodes through the Hub. Select a node to see its step.')">
            <HomeRouting :step="step"/>
            <span class="input-caption">{{ tr('手机 · 电脑', 'Phone · Desktop') }}</span>
            <span class="hub-caption">ANet Hub</span>
            <button v-for="(a,i) in handoff" :key="a.name" class="node runtime" :data-runtime="a.name"
              :aria-label="[a.name, a.host, a.task].join(' · ')" :aria-pressed="step===i" @click="select(i)">
              <img v-for="src in runtimeLogos[a.name]" :key="src" :src="src" alt="">
              <span><b>{{ a.name === 'Antigravity' ? 'AGY' : a.name }}</b><small><span class="host">{{ a.host }} · </span>{{ a.task }}</small></span>
            </button>
          </div>
          <div class="receipt">
            <div class="story">
              <small>{{ tr('任务示例', 'Example') }}</small>
              <b>{{ tr('修复登录超时', 'Fix the login timeout') }}</b>
            </div>
            <p aria-live="polite" aria-atomic="true">
              <strong>{{ handoff[step].name }}</strong> · {{ handoff[step].host }} · {{ handoff[step].task }}
              <span>{{ handoff[step].result }}</span>
            </p>
            <div class="player">
              <span class="progress" aria-hidden="true">{{ String(step+1).padStart(2,'0') }} <span>/ {{ String(handoff.length).padStart(2,'0') }}</span></span>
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
    <section class="wrap tour" :aria-label="tr('工作台预览', 'Workspace preview')">
      <div class="tabs" :class="{ expanded: moreOpen }" @keydown="navigateGallery" @keydown.esc="closeMore">
        <div ref="viewTabs" role="tablist" :aria-label="tr('切换工作台视图', 'Choose a workspace view')">
          <button v-for="(item,i) in shots" :key="item.id" :id="'view-'+item.id" :title="item.title" role="tab"
            :class="{ extra: i >= primaryCount }" aria-controls="gallery-panel"
            :aria-selected="tab===i" :tabindex="tab===i ? 0 : -1" @click="chooseView(i)">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="item.icon"/></svg>
            {{ item.label }}
          </button>
        </div>
        <button ref="moreButton" class="more-views" :class="{ current: showCurrent }"
          :aria-label="showCurrent ? tr('更多视图，当前为', 'More views, currently ') + shot.label : undefined"
          :aria-controls="extraIds" :aria-expanded="moreOpen" @click="toggleMore">
          {{ showCurrent ? shot.label : moreOpen ? tr('收起', 'Less') : tr('更多', 'More') }}
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>
        </button>
      </div>
      <div id="gallery-panel" role="tabpanel" :aria-labelledby="'view-'+shot.id" tabindex="0">
        <div class="tourHead">
          <small>{{ shot.entry || tr('桌面客户端', 'Desktop app') }}</small>
          <h2 v-if="shot.id==='studio'" id="gallery-title" class="studio-title">
            {{ tr('一项需求，', 'One task, ') }}<span>{{ tr('三人接力', 'three teammates') }}</span>
          </h2>
          <h2 v-else id="gallery-title">{{ shot.title }}</h2>
          <p>{{ shot.text }}</p>
          <p v-if="shot.id==='voice'" class="voice-note">{{ tr('还可开启「只识别本人声音」，端侧声纹有助于减少旁人插话误触发。',
            'The optional “Primary speaker only” setting uses an on-device voiceprint to help reduce interruptions from nearby voices.') }}</p>
        </div>
        <div v-if="shot.id==='voice'" class="stage voice">
          <a v-for="(item, i) in voiceSteps" :key="item.id" :href="item.src" class="screen" target="_blank" rel="noopener" :title="zoomLabel">
            <span class="step-name"><b>0{{ i + 1 }}</b>{{ item.title }}
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/></svg>
            </span>
            <img :src="item.src" :alt="item.alt" width="756" height="1306" loading="lazy"/>
          </a>
        </div>
        <div v-else-if="shot.id==='studio' || shot.id==='legion'" class="stage" :class="shot.id">
          <div class="studio-bar">
            <span>
              <svg v-if="shot.id==='legion'" viewBox="0 0 24 24" aria-hidden="true"><path :d="shot.icon"/></svg>
              <svg v-else viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="5" r="3"/><circle cx="5" cy="18" r="3"/><circle cx="19" cy="18" r="3"/>
                <path d="m10.5 8-4 7m7-7 4 7M8 18h8"/>
              </svg>
              <template v-if="shot.id==='legion'">
                {{ isCapture ? tr('网页实拍', 'Dashboard') : tr('军团示例', '3D example') }}
              </template>
              <template v-else>{{ isCapture ? tr('客户端实拍', 'Studio') : tr('协作示例', 'Example') }}</template>
            </span>
            <button type="button" :aria-controls="viewId" @click="captures[shot.id]=!isCapture">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path v-if="isCapture" d="M20 12H4m7-7-7 7 7 7"/>
                <path v-else d="M4 6.5h3l2-3h6l2 3h3a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8.5a2 2 0 0 1 2-2ZM16 13a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z"/>
              </svg>
              {{ isCapture ? tr('返回示例', 'Back to example') : tr('查看实拍', 'Screenshots') }}
            </button>
          </div>
          <div v-if="shot.id==='legion'" id="legion-view">
            <div v-if="!isCapture" class="legion-demo">
              <div class="legion-map" role="group" :aria-label="tr('选择部门', 'Select a department')">
                <svg class="orbit" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <g fill="none" stroke="var(--trace)">
                    <ellipse cx="50" cy="50" rx="43" ry="43" stroke-dasharray="1 7" stroke-linecap="round"/>
                    <ellipse cx="50" cy="50" rx="37" ry="36"/>
                    <path v-for="t in departments" :key="t.name" :d="`M50 50L${t.x} ${t.y}`" />
                    <path :key="departmentIndex" class="signal" :d="`M50 50L${department.x} ${department.y}`" pathLength="1" />
                  </g>
                </svg>
                <svg class="core" viewBox="-138 -108 276 216" aria-hidden="true">
                  <ellipse cy="30" rx="127" ry="65" fill="var(--base)" stroke="var(--trace)"/>
                  <ellipse cy="23" rx="127" ry="65" fill="var(--sheet)" stroke="var(--trace)"/>
                  <ellipse cy="23" rx="115" ry="58" fill="var(--base)" stroke="var(--trace)" stroke-dasharray="3 5"/>
                  <use href="#anet-stack" y="-6"/>
                </svg>
                <button v-for="(t, i) in departments" :key="t.name" type="button"
                  :style="{ left: t.x + '%', top: t.y + '%' }" :aria-pressed="departmentIndex === i"
                  aria-controls="department-summary" @click="departmentIndex = i">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="t.icon"/></svg>
                  {{ t.name }}
                </button>
              </div>
              <div id="department-summary" role="status" aria-atomic="true">
                <strong>{{ department.name }}</strong>
                <div class="legion-people">
                  <img v-for="id in department.members" :key="id" :src="`/network/avatars/avatar-${id}.webp`" alt="" width="32" height="32">
                </div>
                <span>{{ tr('4 位成员', '4 members') }}</span>
                <span class="legion-running">
                  <span class="legion-meter" aria-hidden="true">
                    <i v-for="i in 10" :key="i" :class="{ on: i <= department.running }"/>
                  </span>
                  {{ tr(`${department.running} / 10 个 Agent 运行中`, `${department.running} of 10 agents active`) }}
                </span>
              </div>
            </div>
            <a v-else class="screen original" :href="shotUrl" target="_blank" rel="noopener" :title="zoomLabel">
              <img :src="shotUrl" :alt="shot.alt" :width="shot.width" :height="shot.height" />
              <span class="zoom">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/></svg>
              </span>
            </a>
          </div>
          <div v-else id="studio-view">
            <div v-if="!isCapture" class="team-map">
              <div class="members" role="group" :aria-label="tr('选择同事查看回执', 'Select an agent to see their reply')">
                <button v-for="(person,i) in studioTeam" :key="person.avatar" type="button"
                  :aria-label="[person.name, person.role, person.runtime].join(' · ')" :title="person.runtime"
                  :tabindex="memberIndex===i ? 0 : -1" :aria-pressed="memberIndex===i" aria-controls="task-receipt"
                  @click="memberIndex=i" @keydown="navigateTeam">
                  <span class="portrait"><img :src="runtimeLogos[person.runtime][0]" width="64" height="64" alt="" loading="lazy"></span>
                  <span class="member-name">{{ person.name }}<span>{{ person.role }}</span></span>
                </button>
                <svg v-for="i in studioTeam.length - 1" :key="i" class="handover" :style="{ left: i * 100 / studioTeam.length + '%' }" viewBox="0 0 48 16" aria-hidden="true">
                  <path d="M2 8h43m-6-6 6 6-6 6"/>
                </svg>
              </div>
              <svg class="routes" viewBox="0 0 600 36" preserveAspectRatio="none" aria-hidden="true">
                <path :key="assignee.route" :d="assignee.route" class="chosen-route"/>
              </svg>
              <div id="task-receipt" role="status" aria-atomic="true">
                <div class="work-sample" :key="assignee.file" aria-hidden="true">
                  <svg v-if="memberIndex===0" class="welcome-art" viewBox="0 0 240 144">
                    <rect width="240" height="144" fill="#1646bc"/>
                    <g fill="none" stroke="#a6d7ff" stroke-width=".72">
                      <path v-for="n in 30" :key="n" :d="`M${34+n*3} 150 Q${161+n*2} ${120-n*4} 183 ${48+n*3} T252 ${-60+n*3}`"/>
                    </g>
                    <path d="M9 72 28 9 47 72V9L79 72V9" transform="translate(19 17) scale(.22)" stroke="white" stroke-width="10" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
                    <text x="20" y="71" fill="white" :font-size="en ? 17 : 19" font-weight="660">{{ tr('欢迎使用 ANet', 'Welcome to ANet') }}</text>
                    <rect x="20" y="88" width="77" height="23" rx="6" fill="#fff"/>
                    <text x="29" y="103" font-size="10" fill="#173779" font-weight="600">{{ tr('开始使用', 'Start') }}</text>
                    <path d="M76 99.5h11m-4-4 4 4-4 4" fill="none" stroke="#173779" stroke-width="1.4"/>
                  </svg>
                  <svg v-else-if="memberIndex===1" class="code-art" viewBox="0 0 240 144">
                    <rect width="240" height="144" fill="#202333"/>
                    <circle v-for="n in 3" :key="n" :cx="n*11+7" cy="17" r="3.2" fill="#84899d"/>
                    <path d="M0 33h240" stroke="#393f50" stroke-width="1"/>
                    <text x="17" y="58" fill="#c2beff">const <tspan fill="#fff">setup</tspan> = <tspan fill="#9bcbff">defineFlow</tspan>({</text>
                    <path d="M0 69h240v22H0z" fill="#4e293b"/><text x="17" y="85" fill="#ffbbc7">−   steps: 5,</text>
                    <path d="M0 91h240v22H0z" fill="#193f3a"/><text x="17" y="107" fill="#9ff2cc">+   steps: 3,</text>
                    <text x="17" y="132" fill="#d6e0ef">})</text>
                  </svg>
                  <svg v-else class="report-art" viewBox="0 0 240 144">
                    <rect width="240" height="144" fill="#e0f6ee"/>
                    <text x="20" y="37" font-size="16" font-weight="640" fill="#144438">{{ tr('登录回归测试', 'Sign-in tests') }}</text>
                    <g v-for="(system,i) in ['iOS','Android']" :key="system" :transform="`translate(17 ${i*39+52})`">
                      <rect width="206" height="32" rx="6" fill="white"/>
                      <text x="12" y="21" font-size="13" fill="#144438">{{ system }}</text>
                      <circle cx="186" cy="16" r="9" fill="#088061"/>
                      <path d="m182 16 3 3 5-6" stroke="white" stroke-width="1.8" fill="none"/>
                    </g>
                  </svg>
                </div>
                <div class="handoff-copy" :key="assignee.avatar">
                  <div class="task-row">
                    <span class="author">
                      <img :src="`/network/avatars/avatar-${assignee.avatar}.webp`" width="25" height="25" alt="">
                      <b>{{ assignee.name }}</b><span>{{ assignee.runtime }}</span>
                    </span>
                    <span class="replied"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m2 12 5 5L18 6m-6 10 2 2 8-9"/></svg>{{ tr('已回复', 'Replied') }}</span>
                  </div>
                  <strong>{{ assignee.task }}</strong>
                  <p>{{ assignee.reply }}</p>
                  <span class="filename"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H6v18h13V8zM14 3v6h5M9 13h7M9 17h4"/></svg>{{ assignee.file }}</span>
                </div>
              </div>
            </div>
            <a v-else :href="shotUrl" class="screen captures" target="_blank" rel="noopener" :title="zoomLabel">
              <span class="details-strip">
                <span v-for="(detail,i) in studioDetails" :key="detail.id" :class="detail.id">
                  <span class="step-name"><b>0{{ i + 1 }}</b>{{ detail.label }}</span>
                  <img :src="`/network/studio-${detail.id}-${mode}.webp`" :alt="detail.alt" :width="detail.width" :height="detail.height"/>
                  <svg v-if="detail.id==='team'" class="connector" viewBox="0 0 72 88" aria-hidden="true">
                    <circle cy="88" r="3" fill="currentColor"/>
                    <path d="M0 88h20q16 0 16-16V16Q36 0 52 0h12m-6-6 6 6-6 6"/>
                  </svg>
                  <svg v-if="detail.id==='task'" class="connector" viewBox="0 0 16 36" aria-hidden="true">
                    <path d="M8 0v34m-6-6 6 6 6-6"/>
                  </svg>
                </span>
              </span>
              <span class="zoom">{{ tr('查看完整原图', 'Full screenshot') }}
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/></svg>
              </span>
            </a>
          </div>
        </div>
        <a v-else :key="shot.id" :href="shotUrl" class="screen stage" :class="shot.id" target="_blank" rel="noopener" :title="zoomLabel">
          <img class="overview" :src="shotUrl" :alt="shot.alt || shot.title" loading="lazy"
            :width="shot.width || 2880" :height="shot.height || 1800"/>
          <span class="zoom">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/></svg>
          </span>
        </a>
        <details id="workspace" @toggle="revealDemo">
          <summary>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 8l6 4-6 4z"/><circle cx="12" cy="12" r="9"/></svg>
            {{ tr('试试派单和授权', 'Try the demo') }}
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
          </summary>
          <HeroInteractiveDemo :lang="en ? 'en' : 'zh'"/>
        </details>
      </div>
    </section>
    <section id="cases" class="wrap cases" aria-labelledby="cases-title">
      <h2 id="cases-title"><a :href="url('/cases')">{{ tr('应用案例', 'Use cases') }} <span aria-hidden="true">→</span></a></h2>
      <article>
        <svg viewBox="0 0 72 64" aria-hidden="true">
          <g transform="rotate(-9 30 31)">
            <rect x="9" y="8" width="39" height="48" rx="6"/>
            <path d="M17 17h23v13H17z" fill="var(--mat)" stroke="none"/>
            <path d="M18 36h15m-15 6h10m-10 6h8"/>
          </g>
          <g transform="rotate(6 49 39)">
            <rect x="32" y="25" width="35" height="28" rx="6" fill="var(--plate)"/>
            <path d="M46 33v12l10-6z" fill="white" stroke="white"/>
          </g>
        </svg>
        <div>
          <h3><a :href="url('/cases#jizhiliu')">{{ tr('机智流', '机智流 (Jizhiliu)') }}</a></h3>
          <p>{{ tr('支持微信公众号和视频号日更。', 'Daily updates on WeChat Official Accounts and Channels.') }}</p>
        </div>
      </article>
      <article>
        <svg viewBox="0 0 72 64" aria-hidden="true">
          <rect x="6" y="8" width="52" height="42" rx="6"/>
          <path d="M6 20h52M17 20v30M12 14h.1m5 0h.1m5 0h.1"/>
          <path d="M24 27h17m-17 6h9m-9 6h6"/>
          <path d="m50 26 16 8v17l-16 8-16-8V34z" fill="var(--plate)"/>
          <path d="m34 34 16 8 16-8M50 42v17" stroke="white"/>
        </svg>
        <div>
          <h3><a :href="url('/cases#internal-systems')">{{ tr('某上市公司', 'A publicly listed company') }}</a></h3>
          <p>{{ tr('用 ANet 搭建企业内部系统。', 'Building internal systems with ANet.') }}</p>
        </div>
      </article>
    </section>
    <section id="sponsors" class="wrap sponsors" aria-labelledby="sponsors-title">
      <div class="sponsors-head">
        <small>{{ tr('赞助支持', 'Sponsors') }}</small>
        <h2 id="sponsors-title">{{ tr('感谢赞助伙伴', 'Backed by our sponsors') }}</h2>
        <p>{{ tr('感谢 MiniMax 为 Agent Network 开源研发与多 Agent 基础设施提供赞助支持。', 'Sincere thanks to MiniMax for sponsoring Agent Network’s open-source development and multi-agent infrastructure.') }}</p>
      </div>
      <article class="sponsor-card">
        <div class="sponsor-top">
          <a class="sponsor-brand" href="https://www.minimaxi.com" target="_blank" rel="noopener noreferrer" aria-label="MiniMax">
            <img class="sponsor-mark" :src="minimaxColor" width="32" height="32" alt="">
            <img class="sponsor-wordmark" :src="minimaxText" width="105" height="22" alt="MiniMax">
          </a>
          <span class="sponsor-tier">{{ tr('官方赞助商', 'Official Sponsor') }}</span>
        </div>
        <p class="sponsor-desc">{{ tr('开箱即用支持 MiniMax-M4 与 MiniMax-M3.1-Flash，可通过 OpenCode V2、Hub 模型服务商或 Claude Agent SDK 驱动你的多 Agent 协作网络。', 'Ready out of the box with MiniMax-M4 and MiniMax-M3.1-Flash via OpenCode V2, Hub Providers, or Claude Agent SDK to power your multi-agent team.') }}</p>
        <div class="sponsor-meta">
          <div class="sponsor-models" :aria-label="tr('推荐模型', 'Recommended models')">
            <code>MiniMax-M4</code>
            <code>MiniMax-M3.1-Flash</code>
          </div>
          <div class="sponsor-links">
            <a href="https://www.minimaxi.com" target="_blank" rel="noopener noreferrer">{{ tr('MiniMax 官网', 'MiniMax') }} ↗</a>
            <a href="https://platform.minimaxi.com" target="_blank" rel="noopener noreferrer">{{ tr('开放平台', 'Open Platform') }} ↗</a>
            <a :href="url('/guide/multi-model')">{{ tr('接入指南', 'Provider guide') }} →</a>
          </div>
        </div>
      </article>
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
      <nav class="pitch" :aria-label="tr('更多搭建方式', 'Setup resources')">
        <div class="more">
          <a :href="url('/guide/getting-started')">{{ tr('新手指南', 'Get started') }} <span aria-hidden="true">→</span></a>
          <a :href="url('/deploy/cloud-hub')">{{ tr('部署 Hub', 'Deploy Hub') }} <span aria-hidden="true">→</span></a>
          <a :href="url('/enterprise')">{{ tr('企业私有化', 'Enterprise') }} <span aria-hidden="true">→</span></a>
        </div>
      </nav>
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
            <a v-if="!localHub" :href="url('/deploy/cloud-hub')">{{ tr('阿里云 / 腾讯云教程', 'Alibaba & Tencent Cloud guide') }} →</a>
            <a :href="url(hostCopy.link)">{{ hostCopy.action }} →</a>
            <a :href="url('/guide/architecture')">{{ tr('查看系统架构', 'Architecture') }} ↗</a>
          </div>
        </div>
        <div class="diagram" role="img" :aria-label="hostCopy.detail">
          <svg aria-hidden="true" viewBox="0 0 680 440" fill="none" stroke-linejoin="round" stroke-linecap="round">
            <g class="links">
              <path :d="localHub ? 'M132 202H335' : 'M104 202H335'"/>
              <template v-if="!localHub">
                <path d="M134 62H176Q194 62 206 82L265 182Q277 202 302 202"/>
                <path d="M134 346H176Q194 346 206 326L265 222Q277 202 302 202"/>
                <path d="M390 202H418Q434 202 447 181L486 122Q498 104 520 104"/>
                <path d="M390 202H418Q434 202 447 223L486 285Q498 305 520 305"/>
              </template>
              <path v-else d="M390 202H526"/>
            </g>
            <g stroke="var(--ink)" stroke-width="2" fill="var(--paper)">
              <g :transform="localHub ? 'translate(80 202)' : 'translate(80 62)'">
                <path d="M-9 23h18l4 14h-26zM-20 37h40"/>
                <rect x="-52" y="-34" width="104" height="63" rx="5"/>
                <rect x="-46" y="-28" width="92" height="51" rx="2" fill="var(--plate)" stroke="none"/>
                <path d="M-16 8h22l7 6v-6h3a5 5 0 0 0 5-5v-13a5 5 0 0 0-5-5h-32a5 5 0 0 0-5 5V3a5 5 0 0 0 5 5Z" fill="white" stroke="none"/>
                <path d="M-10-4h.1M0-4h.1M10-4h.1" stroke="var(--plate)" stroke-width="4"/>
                <text y="70">{{ tr('桌面应用','Desktop') }}</text>
              </g>
              <g v-if="!localHub">
                <rect x="56" y="160" width="48" height="84" rx="8"/>
                <rect x="62" y="166" width="36" height="72" fill="var(--plate)" stroke="none" rx="3"/>
                <path d="M73 168h14" stroke-width="4"/>
                <path d="m65 202 29-12-8 25-7-10-14-3 29-12-15 15" fill="white" stroke="white"/>
                <path d="M72 233h16" stroke="white"/>
                <text x="80" y="274">{{ tr('手机','Mobile') }}</text>
                <rect x="30" y="316" width="100" height="60" rx="5"/>
                <path d="M30 330H130"/>
                <path d="M39 323h.1m8 0h.1m8 0h.1" stroke-width="4"/>
                <path d="m52 342 12 10-12 10m22 0h21" fill="none" stroke="var(--blue)" stroke-width="3"/>
                <text x="80" y="408">{{ tr('命令行','CLI') }}</text>
              </g>
              <g :transform="localHub ? 'translate(578 202)' : 'translate(578 104)'">
                <rect x="-54" y="-39" width="108" height="76" rx="6"/>
                <image :href="claudeCode" x="-29" y="-30" width="58" height="58"/>
                <path d="M-68 36H68L62 44H-62Z" fill="var(--mat)"/>
                <text y="76">{{ localHub ? tr('本机','This computer') : tr('笔记本','Laptop') }}</text>
                <text class="machine-name" y="102">Claude Code</text>
              </g>
              <g v-if="!localHub" transform="translate(578 310)">
                <g v-for="y in [-32, -2, 28]" :key="y" :transform="'translate(0 '+y+')'">
                  <rect x="-52" y="-14" width="104" height="25" rx="3"/>
                  <path d="M-42-2h14" stroke="var(--blue)" stroke-width="4"/>
                  <path d="M14-2h.1m9 0h.1m9 0h.1m9 0h.1" stroke-width="4"/>
                </g>
                <image :href="codex" x="25" y="3" width="47" height="47"/>
                <text y="78">{{ tr('服务器','Server') }}</text>
                <text class="machine-name" y="104">Codex</text>
              </g>
            </g>
            <use href="#anet-stack" transform="translate(335 202)"/>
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

<style>
.anet-front {
  --paper: #fcfbf8;
  --ink: #181c22;
  --muted: #545b64;
  --hair: #d8d9d6;
  --mat: #e4e7e8;
  --rail: #9fa7af;
  --blue: #174ed1;
  --plate: #2055d7;
  --soft: #f1f2ef;
  --vp-c-bg: var(--paper);
  --vp-nav-bg-color: var(--paper);
  --vp-c-divider: var(--hair);
  --vp-c-text-1: var(--ink);
  --vp-c-text-2: var(--muted);
  --vp-c-brand-1: var(--blue);
  --vp-layout-max-width: min(1280px, 89vw + 64px);
  --vp-nav-logo-height: 30px;
  background: var(--paper);
  color: var(--ink);
}
.dark .anet-front {
  --paper: #181b20;
  --ink: #f2f1eb;
  --muted: #b3b9c2;
  --hair: #383e45;
  --mat: #343c48;
  --rail: #69747f;
  --blue: #90b4ff;
  --plate: #285ccf;
  --soft: #20252c;
}
.anet-front .VPNavBarTitle .title { font-size: clamp(17px, 2.2vw, 19px); font-weight: 660; letter-spacing: -.04em; }
.anet-front .VPNavBarTitle .logo { margin-right: 9px; }
@media (min-width:1151px) { .anet-front .VPNavBarSearch .DocSearch-Button { background: var(--soft); border-radius: 6px; } }
.anet-front .VPFooter { background: var(--paper); }
@media (max-width:1100px) { .anet-front { --vp-layout-max-width: 1280px; } }
/* Keep the last English menu button in view on tablets. */
@media (min-width:768px) and (max-width:959px) {
  .anet-front:lang(en) .VPNavBar .wrapper { padding-inline:16px; }
  .anet-front:lang(en) .VPNavBarTitle .title { font-size:17px; }
  .anet-front:lang(en) .VPNavBarMenu > a,
  .anet-front:lang(en) .VPNavBarMenuGroup > button { padding-inline:clamp(5px,1vw - 3px,7px); font-size:13px; }
}
@media (max-width:620px) { .anet-front .VPNavBarTitle .title { font-size:17px; } }
</style>

<style scoped>
.network { font-family: var(--vp-font-family-base); }
.network :is(a,button,summary,[role=tabpanel]):focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
.wrap { width: min(1216px,89%); margin: auto; }
.opening { display:grid; grid-template-columns: 43% 54%; justify-content: space-between; align-items:center; padding: clamp(58px,5vw,78px) 0 clamp(60px,5.3vw,90px); }
.pitch { min-width:0; container-type:inline-size; }
.signature,.more,.choices,.engines,.story,.player { display:flex; align-items:center; flex-wrap:wrap; gap:16px; }
.signature { font-size:14px; color:var(--muted); width:fit-content; gap:10px; line-height:1.6; }
.signature i { width:1px; height:12px; background:var(--rail); margin-inline:3px; }
.signature span { color: var(--ink); width:18px; height:18px; }
h1 { margin: 26px 0 22px; font-size:min(12cqw,60px); font-weight:620; letter-spacing:-.04em; line-height:1.18; text-wrap:balance; }
h1 em { display:block; font-style:normal; }
h1 span { white-space:nowrap; font-family: Georgia, 'Times New Roman', serif; font-style:italic; font-weight: 500; font-size:1.03em; letter-spacing:-.055em; color:var(--blue); }
.english h1 { font-size:min(8.2cqw,48px); letter-spacing:-.052em; line-height:1.08; }
.pitch p,.split p,.tourHead p { font-size:17px; color:var(--muted); line-height:1.78; text-wrap:pretty; }
.pitch p { max-width:25.5em; text-wrap:balance; }
.choices { margin-top:31px; gap:12px; font-weight:560; font-size:16px; }
.choices .solid,.choices .outline { display:inline-flex; align-items:center; justify-content:center; min-height:48px; padding:0 21px; gap:10px; border-radius:7px; transition:background-color .16s,border-color .16s; }
.choices .solid { background:var(--plate); color:#fff; }
.choices .solid:hover { background:#143da5; }
.choices .outline { border:1px solid var(--rail); }
.choices .outline:hover { border-color:var(--ink); background:var(--soft); }
.choices svg,.player svg { width:18px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; }
.pitch .tour-hint { margin:10px 0 0; max-width:none; font-size:13px; line-height:1.5; color:var(--muted); text-wrap:pretty; }
.more { gap:24px; margin-top:14px; font-size:14px; color:var(--muted); }
.more a,.signature,.host-links a { padding-block:4px; }
.network a:where(:not(.solid,.outline,.screen,.runtime,.capabilities a,.sponsor-brand)):hover { text-decoration:underline; text-underline-offset:4px; color:var(--blue); }
.scenario { min-width:0; container-type:inline-size; }
.map { aspect-ratio:670/360; container-type:inline-size; position:relative; display:grid; grid-template-rows:repeat(5,1fr); justify-items:end; }
.input-caption,.hub-caption { position:absolute; font-weight:540; font-size:clamp(12px,2.3cqw,15px); top:74%; line-height:1.4; transform:translateX(-50%); }
.input-caption { left:12.8%; }
.hub-caption { left:43.6%; }
.runtime { display:flex; align-items:center; gap:.5em; white-space:nowrap; }
.runtime img { width:1.6em; height:1.6em; object-fit:contain; flex:none; }
.runtime[data-runtime="Claude Code"] img,.runtime[data-runtime="Codex"] img { transform:scale(1.12); }
.runtime[data-runtime="OpenCode"] img { transform:scale(.88); }
.runtime img + img,.dark .runtime[data-runtime="OpenCode"] img:first-child { display:none; }
.dark .runtime img + img { display:block; }
.dark .runtime[data-runtime="Grok"] img { filter:invert(1); }
.node { position:relative; width:29.1%; padding-left:3.3%; gap:.64em; font-size:clamp(13px,2.5cqw,17px); line-height:1.34; text-align:left; border-radius:5px; }
.node::before { content:""; position:absolute; left:0; transform:translateX(-50%); width:8px; height:8px; border:1.5px solid var(--rail); background:var(--paper); border-radius:50%; }
.node[aria-pressed=true]::before { border-color:var(--blue); background:var(--blue); width:11px; height:11px; }
.node b { font-weight:600; letter-spacing:-.02em; }
.node small { display:block; color:var(--muted); margin-top:2px; font-size:max(11px,.74em); }
.node:hover b,.node[aria-pressed=true] b { color:var(--blue); }
.receipt { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; column-gap:10px; border-top:1px solid var(--hair); margin-top:19px; padding-top:9px; }
.story { gap:2px 12px; line-height:1.48; }
.story b { font-size:16px; font-weight:610; }
.story small { font-size:13px; color:var(--muted); }
.receipt p { grid-column:1 / -1; font-size:14px; color:var(--muted); margin-top:2px; line-height:1.62; text-wrap:pretty; }
@container (max-width:590px) {
  .node .host { display:none; }
  .english .receipt p { min-height:2lh; }
}
@container (max-width:330px) {
  .english .receipt p { min-height:3lh; }
}
.receipt strong { color:var(--blue); font-weight:580; }
.receipt p > span { display:block; }
.player { grid-area:1 / 2; gap:2px; }
.progress { font:13px var(--vp-font-family-mono); margin-right:7px; }
.progress span { color:var(--muted); }
.player button { display:grid; place-items:center; width:44px; height:44px; border-radius:50%; }
.player .play { background:var(--ink); color:var(--paper); }
.player svg { width:16px; }
.player button:hover { color:var(--paper); background:var(--blue); }
@media (min-width:901px) and (max-width:1100px) {
  .wrap { width:93%; }
  .pitch .choices a { padding-inline:14px; font-size:14px; }
  .pitch p { font-size:16px; }
}
@media (max-width:900px) {
  .opening { grid-template-columns:1fr; gap:26px; padding:38px 0; }
  .wrap { width:min(89%,640px); }
  .pitch p { max-width:32em; }
  .pitch p,.split p,.tourHead p { font-size:16px; }
  h1 { margin:18px 0; }
  .choices { margin-top:22px; }
  .more { margin-top:14px; }
}

/* All section leads share the same type scale. */
h2 { font-size:clamp(27px,2.45vw,36px); letter-spacing:-.035em; line-height:1.26; font-weight:620; margin:12px 0 0; text-wrap:balance; }
.driver h2 span,.tourHead small,.split small,.sponsors-head small { display:block; font-size:14px; line-height:1.5; font-weight:570; letter-spacing:.01em; color:var(--blue); }
.sponsors,.connect,.control,details,summary { scroll-margin-top:88px; }
.sponsors {
  display:grid; grid-template-columns:minmax(0,34%) minmax(0,1fr); gap:clamp(24px,4vw,56px); align-items:center;
  border-top:1px solid var(--hair); padding-block:clamp(38px,4.5vw,58px);
}
.sponsors-head h2 { margin:10px 0 0; font-size:clamp(23px,2.15vw,32px); }
.sponsors-head p { margin-top:12px; font-size:15px; line-height:1.72; color:var(--muted); text-wrap:pretty; }
.sponsor-card {
  min-width:0; padding:clamp(22px,2.8vw,32px); border-radius:16px; border:1px solid var(--hair);
  background:linear-gradient(135deg,color-mix(in srgb,#e2167e 4.5%,var(--paper)),var(--soft) 52%);
  transition:border-color .18s;
}
.dark .sponsor-card { background:linear-gradient(135deg,color-mix(in srgb,#e2167e 9%,var(--soft)),var(--soft) 55%); }
.sponsor-card:hover { border-color:color-mix(in srgb,#e2167e 34%,var(--hair)); }
.sponsor-top { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px 16px; }
.sponsor-brand { display:inline-flex; align-items:center; gap:11px; min-height:44px; max-width:100%; }
.sponsor-mark { width:32px; height:32px; flex:none; display:block; }
.sponsor-wordmark { height:22px; width:auto; max-width:100%; flex:none; display:block; opacity:.92; }
.dark .sponsor-wordmark { filter:invert(1); opacity:.96; }
.sponsor-tier {
  display:inline-flex; align-items:center; font-size:12px; font-weight:580; letter-spacing:.01em; line-height:1.3;
  padding:5px 11px; border-radius:999px; color:#b51265;
  background:color-mix(in srgb,#e2167e 9%,var(--paper));
  border:1px solid color-mix(in srgb,#e2167e 22%,var(--hair));
}
.dark .sponsor-tier {
  color:#ff8bc0; background:color-mix(in srgb,#e2167e 16%,var(--paper));
  border-color:color-mix(in srgb,#e2167e 34%,var(--hair));
}
.sponsor-desc { margin-top:14px; font-size:15px; line-height:1.72; color:var(--muted); text-wrap:pretty; }
.sponsor-meta {
  display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px 20px;
  margin-top:18px; padding-top:16px; border-top:1px solid var(--hair);
}
.sponsor-models { display:flex; align-items:center; flex-wrap:wrap; gap:8px; min-width:0; }
.sponsor-models code {
  font:500 13px/1.35 var(--vp-font-family-mono); color:var(--ink); background:var(--paper);
  border:1px solid var(--hair); border-radius:6px; padding:4px 9px; overflow-wrap:anywhere;
}
.sponsor-links { display:flex; align-items:center; flex-wrap:wrap; gap:6px 18px; font-size:14px; font-weight:560; }
.sponsor-links a { display:inline-flex; align-items:center; min-height:36px; color:var(--blue); }
.connect { padding:clamp(36px,4vw,54px) 0 44px; border-top:1px solid var(--hair); }
.driver,.parts h3,.prompt-actions,.parts button { display:flex; align-items:center; gap:10px; }
.driver { justify-content:space-between; flex-wrap:wrap; align-items:end; }
.driver h2 { margin:0; }
.driver h2 span { margin-bottom:12px; }
.connect p { color:var(--muted); margin-top:14px; line-height:1.75; text-wrap:pretty; }
.parts { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); margin-top:34px; }
.parts article { display:flex; flex-direction:column; align-items:start; padding-inline:clamp(20px,2.6vw,38px); }
.parts article + article { border-left:1px solid var(--hair); }
.parts article:first-child { padding-left:0; }
.parts article:last-child { padding-right:0; }
.parts h3 { font-size:19px; font-weight:610; letter-spacing:-.015em; }
.parts svg { width:23px; stroke-width:1.65; stroke:var(--blue); fill:none; stroke-linecap:round; stroke-linejoin:round; flex-shrink:0; }
.parts p { font-size:15px; margin:12px 0 16px; }
.driver a,.parts article > a,.parts button { font-size:14px; font-weight:550; color:var(--blue); }
.driver a { padding-block:6px; }
.parts article > a,.prompt-actions { margin-top:auto; display:flex; min-height:42px; align-items:center; }
.prompt-actions { flex-wrap:wrap; gap:4px 14px; }
.parts button { min-width:44px; min-height:44px; justify-content:center; gap:8px; border:1px solid var(--hair); border-radius:6px; padding:7px 12px; text-align:left; line-height:1.4; }
.parts [data-copy]:hover { border-color:var(--blue); }
.parts .show-task { color:var(--muted); border-color:transparent; padding-inline:2px; font-weight:500; }
.parts .show-task:hover { color:var(--blue); text-decoration:underline; }
.parts button svg { width:16px; }
.prompt-actions a { font-size:14px; color:var(--muted); padding-block:8px; }
.parts .preview { user-select:all; overflow-wrap:anywhere; white-space:pre-line; font-size:14px; border-left:2px solid var(--blue); background:var(--soft); padding:14px; }
.parts:has(.show-task[aria-expanded=true]) :is(article > a,.prompt-actions) { margin-top:0; }
.engines { border-block:1px solid var(--hair); justify-content:space-between; padding:22px 0; font-size:16px; font-weight:580; letter-spacing:-.016em; }
.engines .supported { font-size:14px; font-weight:450; color:var(--muted); }
.engines .runtime { min-height:42px; }
.network .engines .runtime:hover { color:var(--blue); }
.capabilities { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); column-gap:clamp(28px,4vw,68px); border-bottom:1px solid var(--hair); padding:44px 0; }
.capabilities a { display:grid; grid-template-columns:minmax(0,1fr) auto; grid-template-rows:auto auto 1fr; gap:10px; align-items:start; }
.capabilities .art { width:50px; height:40px; object-position:left center; object-fit:contain; }
.capabilities .go { grid-area:1 / 2; width:18px; color:var(--rail); align-self:center; }
.capabilities h2 { grid-column:1 / -1; margin:4px 0 0; font-size:19px; letter-spacing:-.015em; }
.capabilities p { grid-column:1 / -1; font-size:15px; line-height:1.72; color:var(--muted); white-space:pre-line; }
.dark .art { filter:brightness(1.9) saturate(.65); }
.capabilities a:is(:hover,:focus-visible) h2 { color:var(--blue); }
.capabilities a:is(:hover,:focus-visible) .go { color:var(--blue); }
.split { padding:clamp(56px,6vw,92px) 0; }
.tour svg { width:20px; fill:none; stroke:currentColor; stroke-width:1.7; stroke-linecap:round; stroke-linejoin:round; flex:none; }
.tabs { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:3px; padding:5px; background:var(--soft); border-radius:14px; }
.tabs [role=tablist] { display:grid; grid-area:1 / 1 / 2 / -1; grid-template-columns:inherit; gap:inherit; }
.tabs .more-views { display:none; }
.tabs button,summary { display:flex; align-items:center; justify-content:center; gap:9px; font-weight:550; min-height:44px; }
.tabs button { color:var(--muted); border-radius:10px; padding-block:10px; font-size:clamp(14px,1.25vw,16px); line-height:1.35; }
.tabs button:hover { color:var(--blue); }
.tabs button[aria-selected=true] { color:var(--blue); background:var(--paper); box-shadow:0 0 0 1px #161f3110,0 2px 5px #161f3110; }
#gallery-panel { display:grid; grid-template-columns:minmax(0,32%) minmax(0,63%); justify-content:space-between; align-items:center; margin:44px 0; }
.tourHead p { margin-top:16px; text-wrap:balance; }
.studio-title span { color:var(--blue); white-space:nowrap; }
@media (min-width:901px) {
  .studio-title { font-size:clamp(36px,3.5vw,48px); line-height:1.18; }
  .english .studio-title { font-size:clamp(28px,2.95vw,42px); }
  .studio-title span { display:block; }
  .studio-title + p { max-width:17em; text-wrap:pretty; }
}
.tourHead .voice-note { font-size:14px; line-height:1.65; }
.screen { display:block; cursor:zoom-in; }
.stage { container-type:inline-size; position:relative; display:grid; grid-template-rows:minmax(0,1fr); align-items:center; aspect-ratio:1.6; border-radius:16px; background:var(--soft); }
.stage.voice {
  background:radial-gradient(color-mix(in srgb, var(--rail) 42%, transparent) .8px, transparent 1.25px) center/20px 20px,
    linear-gradient(120deg,color-mix(in srgb,var(--plate) 5%,var(--paper)),var(--soft));
  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--rail) 24%,transparent);
}
.screen img { display:block; width:100%; height:auto; border-radius:10px; box-shadow:0 0 0 1px #20293615, 0 3px 6px #20293608, 0 14px 30px -8px #20293622; }
.screen .overview { height:100%; object-fit:cover; border-radius:inherit; border:1px solid var(--hair); }
.zoom { display:flex; gap:6px; align-items:center; position:absolute; top:14px; right:14px; padding:9px; background:var(--paper); border:1px solid var(--hair); border-radius:8px; color:var(--muted); font-size:14px; line-height:1.2; }
.screen:is(.chat,.files,.tasks) .zoom { top:auto; bottom:14px; }
.zoom svg,.voice .step-name svg { width:18px; }
.screen:is(:hover,:focus-visible) :is(.zoom,.step-name svg) { color:var(--blue); border-color:currentColor; }
.details-strip { display:grid; grid-template-columns:minmax(0,48%) minmax(0,42%); justify-content:space-between; align-items:center; row-gap:6cqw; padding-inline:5cqw; }
.step-name { display:flex; align-items:center; gap:9px; margin-bottom:12px; font-size:clamp(14px,2.1cqw,16px); font-weight:600; line-height:1.4; }
.step-name b { font:500 12px/1 var(--vp-font-family-mono); background:var(--plate); color:white; padding:4px 3px; border-radius:5px; }
.team { grid-row:span 2; position:relative; }
.task { position:relative; }
.tour .connector { position:absolute; overflow:visible; stroke-width:2; color:var(--blue); }
.team .connector { width:9cqw; left:100%; bottom:calc(50% - 16px); }
.task .connector { width:2cqw; left:calc(50% - 1cqw); top:calc(100% + .75cqw); }
.stage:is(.studio,.legion) {
  --sheet:#fff;
  --trace:#b5c7e9;
  --mint:#08785d;
  --base:#ecf3ff;
  --dot:#476fbc26;
  grid-template-rows:auto 1fr;
  background:
    radial-gradient(ellipse at 50% 52%,transparent 35%,color-mix(in srgb,var(--base) 83%,transparent)),
    radial-gradient(var(--dot) .85px,transparent 1px) center / 18px 18px,
    linear-gradient(145deg,color-mix(in srgb,var(--sheet) 58%,var(--base)),var(--base));
  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--blue) 10%,transparent);
}
.dark .stage:is(.studio,.legion) { --sheet:#232e42; --trace:#475b7d; --mint:#6dd9b7; --base:#192337; --dot:#93b4fa38; }
.studio-bar,.studio-bar span,.studio-bar button,.task-row,.replied,.member-name { display:flex; align-items:center; }
.studio-bar { align-self:start; justify-content:space-between; gap:8px; padding:12px 16px 0 24px; font-size:14px; line-height:1.4; }
.studio-bar span { gap:9px; font-weight:620; }
.studio-bar span svg { color:var(--blue); }
.studio-bar button { min-height:44px; border-radius:10px; gap:7px; padding:0 12px; color:var(--ink); font-weight:500; background:color-mix(in srgb,var(--sheet) 70%,transparent); box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--trace) 50%,transparent); }
.studio-bar button svg { width:17px; }
.studio-bar button:hover { color:var(--blue); background:var(--sheet); }
#gallery-panel[aria-labelledby=view-legion] .tourHead p { white-space:pre-line; text-wrap:pretty; }
#legion-view { position:relative; align-self:stretch; min-width:0; min-height:0; }
.legion .original { position:absolute; inset:10px 16px 16px; display:grid; }
.legion .original img { position:absolute; inset:0; margin:auto; object-fit:contain; height:100%; box-shadow:none; }
@media (max-width:620px) {
  #legion-view { height:clamp(325px,99cqw,438px); }
}
.legion-demo {
  display:grid; height:100%; grid-template-rows:1fr auto;
  padding:0 0 clamp(14px,3cqw,24px);
}
.legion-map { position:relative; }
.legion-map .orbit,.legion-map .core { stroke:none; position:absolute; inset:0; width:100%; height:100%; margin:auto; pointer-events:none; }
.orbit :is(ellipse,path) { vector-effect:non-scaling-stroke; stroke-width:1.4; }
.orbit .signal { stroke:var(--blue); stroke-width:2.5; }
.legion-map .core { width:29%; height:auto; filter:drop-shadow(0 9px 9px #00367924); }
.legion-map button {
  position:absolute; transform:translate(-50%,-50%); min-width:16%; min-height:44px;
  display:flex; align-items:center; justify-content:center; gap:9px;
  padding:clamp(10px,1.6cqw,14px) 16px; border-radius:14px; background:var(--sheet);
  font-size:clamp(15px,2.3cqw,18px); line-height:1.4; font-weight:580; white-space:nowrap;
  box-shadow:inset 0 0 0 1px #6e8bb632, 0 4px 0 var(--trace), 0 12px 20px -5px #1d428930;
}
.legion-map button svg { width:1.25em; height:1.25em; stroke:var(--blue); stroke-width:1.75; stroke-linecap:round; stroke-linejoin:round; fill:none; }
.legion-map button:hover { color:var(--blue); }
.legion-map button[aria-pressed=true] { background:var(--plate); color:white; box-shadow:0 4px 0 #14389a, 0 10px 24px -6px #235be49e; }
.legion-map button[aria-pressed=true] svg { stroke:currentColor; }
#department-summary {
  display:flex; align-items:center; gap:14px; margin-inline:4cqw;
  padding:clamp(12px,2cqw,18px) 3cqw; border-radius:14px; background:var(--sheet);
  color:var(--muted); font-size:clamp(14px,2cqw,16px); line-height:1.45;
  box-shadow:0 0 0 1px #6e8bb62b,0 5px 16px -8px #203f7133;
}
#department-summary strong { color:var(--ink); font-weight:640; font-size:1.14em; }
.legion-people { display:flex; gap:4px; }
.legion-people img { width:clamp(24px,4.4cqw,34px); height:auto; border-radius:50%; background:var(--base); }
.legion-running { display:flex; align-items:center; gap:8px; color:var(--ink); margin-left:auto; font-variant-numeric:tabular-nums; }
.legion-meter { display:flex; gap:3px; margin-right:5px; }
.legion-meter i { width:5px; height:16px; background:var(--trace); border-radius:2px; }
.legion-meter .on { background:var(--mint); }
@container (max-width:680px) {
  .legion-meter { display:none; }
  .legion-running::before { content:""; width:8px; height:8px; background:var(--mint); border-radius:50%; }
}
@container (max-width:580px) {
  .legion-map button { font-size:14px; gap:5px; padding:8px 10px; border-radius:11px; }
  #department-summary { gap:7px; font-size:13px; }
  .legion-people { gap:2px; }
}
@container (max-width:510px) {
  .legion-map .core { width:35%; }
  #department-summary { display:grid; grid-template-columns:1fr auto; padding:12px 14px; gap:4px; }
  .legion-people { justify-self:end; }
  .legion-running { grid-column:1; grid-row:2; margin:0; gap:6px; }
  .legion-people + span { justify-self:end; }
  .legion-map button { min-width:23%; }
}
@container (max-width:350px) {
  .legion-map button { flex-direction:column; font-size:13px; line-height:1.25; gap:4px; min-width:26%; padding:6px; }
  #department-summary { font-size:12px; padding:10px; }
  .legion-people img { width:21px; }
}
@media (prefers-reduced-motion:no-preference) {
  .legion-map button { transition:background-color .18s, box-shadow .18s, translate .18s; }
  @media (hover:hover) { .legion-map button:hover { translate:0 -2px; } }
  .legion-map button:active { translate:0 1px; }
  .signal { stroke-dasharray:1; animation:connect-department .4s ease-out; }
  @keyframes connect-department { from { stroke-dashoffset:1; } }
}
.cases {
  display:grid; grid-template-columns:1fr 2.5fr 2.1fr; gap:4%; align-items:center;
  border-top:1px solid var(--hair); padding-block:clamp(34px,4vw,52px);
}
.cases h2 { margin:0; font-size:clamp(23px,2vw,30px); }
.cases h2 a { display:inline-flex; align-items:center; gap:10px; min-height:44px; }
.cases h2 span { color:var(--blue); font-size:.8em; }
.cases article { position:relative; display:flex; gap:20px; align-items:center; }
.cases svg { flex:none; width:clamp(54px,5vw,72px); fill:var(--paper); stroke:var(--ink); stroke-width:1.7; stroke-linejoin:round; stroke-linecap:round; }
.cases h3 { color:var(--ink); font-size:19px; font-weight:620; line-height:1.45; }
.cases article a::after { content:''; position:absolute; inset:0; border-radius:8px; }
.cases article:hover a, .cases h2 a:hover { color:var(--blue); }
.cases a:focus-visible { outline:2px solid var(--blue); outline-offset:4px; }
.cases p { font-size:15px; line-height:1.65; color:var(--muted); margin-top:5px; text-wrap:pretty; }
@media (max-width:1000px) {
  .cases { grid-template-columns:repeat(2,1fr); gap:22px 32px; }
  .cases h2 { grid-column:1/-1; }
  .cases article { align-items:flex-start; gap:14px; }
}
@media (max-width:700px) {
  .cases { grid-template-columns:1fr; padding-block:28px; }
  .cases article { align-items:center; }
  .cases h3 { font-size:17px; }
  .cases svg { width:48px; }
}
#studio-view { min-width:0; padding-block:3cqw 5cqw; }
.stage:has(.team-map) {
  background:color-mix(in srgb,var(--soft) 73%,var(--paper));
  box-shadow:inset 0 0 0 1px var(--hair);
}
.team-map { margin:auto; width:91%; }
.members { position:relative; display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); }
.members button { position:relative; display:grid; justify-items:center; gap:10px; padding-block:4px; border-radius:12px; }
.portrait {
  position:relative; width:clamp(44px,8.2cqw,64px); aspect-ratio:1;
  display:grid; place-items:center; border-radius:26%; background:white;
  box-shadow:0 0 0 1px #232f4514,0 4px 8px -3px #21305016;
}
.portrait img { width:68%; height:68%; }
.members [aria-pressed=true] .portrait { box-shadow:0 0 0 2px var(--blue),0 4px 12px -3px #174ed132; }
.member-name { line-height:1.45; gap:7px; font-size:clamp(15px,2.25cqw,17px); font-weight:630; }
.member-name span { font-size:13px; color:var(--muted); font-weight:450; }
.members button:is(:hover,[aria-pressed=true]) .member-name { color:var(--blue); }
.network .members button:focus-visible { outline:none; }
.members button:focus-visible .member-name { text-decoration:underline; text-underline-offset:4px; }
.members button:focus-visible .portrait { outline:2px solid var(--ink); outline-offset:4px; }
.members .handover { position:absolute; top:34%; width:7%; transform:translate(-50%,-50%); pointer-events:none; color:var(--rail); }
.studio .routes { width:100%; height:clamp(20px,4.4cqw,34px); display:block; overflow:visible; }
.chosen-route { vector-effect:non-scaling-stroke; stroke:var(--blue); stroke-width:1.6; }
#task-receipt {
  position:relative; padding:clamp(14px,2.7cqw,22px); display:grid; align-items:center; grid-template-columns:39% minmax(0,1fr); gap:3.6cqw;
  background:var(--sheet); border:1px solid color-mix(in srgb,var(--hair) 85%,transparent);
  border-radius:14px; box-shadow:0 2px 3px #17223605,0 14px 27px -16px #17223622;
}
.dark #task-receipt { background:#262c35; }
#task-receipt::before { content:""; position:absolute; top:-1px; left:50%; transform:translate(-50%,-50%); width:10px; height:10px; border-radius:50%; background:var(--blue); border:2px solid var(--sheet); }
.work-sample { border-radius:9px; overflow:hidden; }
.work-sample svg { display:block; width:100%; stroke:none; }
.code-art text { font:13px ui-monospace,monospace; white-space:pre; }
.task-row,.author,.replied,.filename { display:flex; align-items:center; gap:6px; font-size:13px; line-height:1.45; }
.task-row { justify-content:space-between; }
.author { color:var(--muted); }
.author b { color:var(--ink); font-size:14px; font-weight:600; }
.author img { width:25px; height:25px; border-radius:50%; background:#fff; }
.replied { color:var(--mint); gap:4px; font-weight:550; }
.replied svg { width:16px; stroke-width:2; }
.handoff-copy strong { display:block; margin:12px 0 6px; font-size:clamp(17px,2.75cqw,22px); line-height:1.35; letter-spacing:-.02em; font-weight:640; }
.handoff-copy p { text-wrap:pretty; color:var(--muted); font-size:clamp(14px,2.1cqw,16px); line-height:1.6; min-height:2lh; }
.filename { margin-top:12px; color:var(--muted); font-size:13px; }
.filename svg { width:16px; }
.captures .zoom { position:static; margin:4cqw auto 0; width:fit-content; }
@media (prefers-reduced-motion:no-preference) {
  .portrait { transition:transform .18s,box-shadow .18s; }
  @media (hover:hover) { .members button:hover .portrait { transform:translateY(-3px); } }
  .members button:active .portrait { transform:scale(.97); }
  .chosen-route { animation:trace-route .26s ease-out; }
  @keyframes trace-route { from { opacity:.15; } }
  .handoff-copy,.work-sample { animation:reply-in .24s ease-out; }
  @keyframes reply-in { from { opacity:.45; transform:translateY(4px); } }
}
@container (max-width:620px) {
  .english .handoff-copy p { min-height:3lh; }
  .handoff-copy strong { margin-block:7px 4px; }
  .filename { margin-top:7px; }
}
@container (max-width:520px) {
  .studio-bar { padding:6px 8px 0 16px; font-size:13px; }
  .studio-bar span,.studio-bar button { gap:6px; }
  .studio-bar button { padding:0 9px; }
  .studio-bar svg { width:16px; }
  .member-name { flex-direction:column; gap:0; }
  .members .handover { top:25%; }
  .members button { gap:8px; }
  #studio-view { padding-block:14px 18px; }
  #task-receipt { grid-template-columns:minmax(0,1fr); gap:12px; padding:14px; }
  .work-sample { width:min(100%,212px); margin:auto; }
  .english .handoff-copy p { min-height:2lh; }
}
@container (max-width:329px) {
  .english .handoff-copy p { min-height:3lh; }
  .task-row,.author,.replied { font-size:12px; gap:4px; }
  .author img { width:20px; height:20px; }
}
@media (max-width:620px) {
  /* Keep the screenshot toggle in place when its accompanying copy changes. */
  #gallery-panel[aria-labelledby=view-studio] .tourHead p { min-height:2lh; }
}
.voice { grid-template-columns:repeat(2,minmax(0,27%)); justify-content:center; gap:8%; }
.voice .step-name svg { margin-left:auto; color:var(--muted); }
details { grid-column:1/-1; }
summary { width:fit-content; margin:22px auto 0; padding:0 15px; background:var(--plate); color:white; border-radius:7px; font-size:15px; cursor:pointer; list-style:none; }
summary::-webkit-details-marker { display:none; }
summary:hover { background:#143da5; }
summary svg:last-child { width:16px; }
details[open] summary svg:last-child { transform:rotate(180deg); }
/* Keep the demo control beside the copy while its content spans the full row. */
@supports selector(details::details-content) {
  @media (min-width:901px) {
    #gallery-panel { grid-template-rows:1fr auto auto 1fr auto; }
    .tourHead { grid-row:2; }
    .stage { grid-area:1 / 2 / 5; }
    details { display:contents; }
    summary { grid-area:3 / 1; margin-inline:0; }
    details::details-content { grid-row:5; grid-column:1/-1; }
    details[open]::details-content { margin-top:24px; }
  }
}
.host-modes { gap:clamp(18px,2vw,28px); border-bottom:1px solid var(--hair); }
.host-modes button { border-bottom:2px solid transparent; min-height:44px; font-size:15px; color:var(--muted); margin-bottom:-1px; }
.host-modes [aria-pressed=true] { border-bottom-color:var(--blue); color:var(--blue); font-weight:590; }
.host-modes button:hover { color:var(--blue); }
.split { display:grid; grid-template-columns:.85fr 1.15fr; gap:7%; align-items:center; }
.split p { margin:20px 0 24px; }
.split a:not(.solid) { color:var(--blue); font-weight:560; }
.control { background:var(--soft); border-block:1px solid var(--hair); }
.control .split { grid-template-columns:42% 55%; gap:3%; padding-block:clamp(42px,5vw,70px); }
.ownership em { display:block; font-style:normal; }
.host-modes,.host-modes button,.host-links { display:flex; align-items:center; }
.host-modes { width:fit-content; margin-top:20px; }
.host-modes button { gap:7px; }
.host-modes svg { width:18px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linejoin:round; stroke-linecap:round; }
.ownership p { min-height:3lh; }
.host-links { gap:10px 22px; flex-wrap:wrap; font-size:15px; }
.split .host-links a:last-child { color:var(--muted); font-weight:500; }
.diagram { container-type:inline-size; min-width:0; }
.diagram svg { display:block; width:100%; }
.diagram text { fill:var(--ink); stroke:none; text-anchor:middle; font-size:19px; font-weight:560; }
.diagram .machine-name { fill:var(--muted); font-weight:480; font-size:17px; }
.diagram .hub-name { font-size:22px; }
.diagram .links { stroke:var(--blue); stroke-width:2.3; }
.start video { width:100%; border-radius:8px; border:1px solid var(--hair); aspect-ratio:16/9; background:var(--soft); display:block; }
.start figcaption { font-size:13px; color:var(--muted); margin-top:10px; }
@container (max-width:520px) {
  .diagram text,.diagram .hub-name { font-size:24px; }
  .diagram .machine-name { font-size:22px; }
  .diagram .links { stroke-width:3; }
}
@media (max-width:1100px) {
  .capabilities { grid-template-columns:repeat(2,minmax(0,1fr)); gap:32px 54px; }
  .capabilities p { white-space:normal; }
}
@media (max-width:900px) {
  .sponsors,.parts,.start,.control .split { grid-template-columns:minmax(0,1fr); gap:26px; }
  .sponsors { gap:22px; }
  .parts { margin-top:26px; }
  .parts article { padding:0; }
  .parts article + article { border-left:none; }
  .parts p { margin:8px 0; }
  .parts h3 { font-size:18px; }
  .connect > p { font-size:15px; }
  .engines { justify-content:center; font-size:14px; gap:6px 14px; }
  .engines .supported { width:100%; text-align:center; }
  .ownership p { min-height:0; }
  .start figure { margin-top:6px; }
  .tabs button { flex-direction:column; font-size:13px; padding-block:8px; gap:6px; }
  #gallery-panel { grid-template-columns:minmax(0,1fr); margin:24px 0 28px; gap:18px; }
  .tourHead p { margin-top:10px; }
  summary { margin-top:0; }
}
@media (max-width:620px) {
  .sponsors { padding-block:30px; }
  .sponsor-card { padding:18px; border-radius:12px; }
  .sponsor-mark { width:28px; height:28px; }
  .sponsor-wordmark { height:19px; }
  .sponsor-desc { font-size:14px; line-height:1.65; }
  .sponsor-links a { min-height:44px; }
  .split { padding-block:42px; }
  .driver { align-items:start; }
  .driver h2 { width:100%; }
  .connect > p { margin-top:8px; }
  .engines { display:grid; grid-template-columns:repeat(6,auto); column-gap:9px; padding:18px 0; font-size:13px; }
  .engines .supported { grid-column:1/-1; }
  .engines .runtime { grid-column:span 2; justify-content:center; }
  .engines .runtime:nth-child(5) { grid-column:2/span 2; }
  .capabilities { grid-template-columns:1fr; padding:28px 0; gap:24px; }
  .capabilities a { grid-template: auto 1fr / 43px minmax(0,1fr) auto; gap:5px 10px; }
  .capabilities .art { grid-area:1 / 1 / 3 / 2; width:42px; }
  .capabilities .go { grid-area:1 / 3; align-self:center; }
  .capabilities h2 { grid-column:2; margin:0; font-size:17px; }
  .capabilities p { grid-column:2 / 4; font-size:14px; }
  .tabs { grid-template-columns:repeat(4,minmax(0,1fr)); gap:2px; padding:4px; border-radius:12px; }
  .tabs button { padding:0; border:1px solid transparent; border-radius:8px; font-size:clamp(12px,3.6vw,14px); -webkit-tap-highlight-color:transparent; }
  .tabs button:active { color:var(--blue); background:var(--paper); }
  .network .tabs button:focus-visible { outline-offset:-2px; }
  .tabs button:nth-child(4) { grid-column:1; }
  .tabs .extra { scroll-margin-bottom:12px; }
  .tabs:not(.expanded) .extra,.tabs [role=tab] svg { display:none; }
  .tabs .more-views { display:flex; grid-area:1 / 4; align-self:start; flex-direction:row; gap:2px; }
  .more-views svg { width:14px; }
  .more-views[aria-expanded=true] svg { transform:rotate(180deg); }
  .tabs button:is([aria-selected=true],.current) { color:var(--blue); background:var(--paper); border-color:var(--hair); box-shadow:0 2px 4px #191d2710; }
  .tourHead h2 { margin-top:6px; }
  .tourHead p { font-size:15px; line-height:1.65; }
  .host-modes button { font-size:14px; }
  .host-links { font-size:14px; gap:10px 16px; }
  .stage { aspect-ratio:auto; grid-template-rows:auto; border-radius:12px; }
  .zoom { top:12px; right:12px; font-size:13px; padding:6px; }
  .screen.chat .zoom { top:12px; bottom:auto; }
  .screen .overview { aspect-ratio:1/1; }
  .screen.tasks .overview { aspect-ratio:2/3; object-position:65% center; }
  .screen.files .overview { aspect-ratio:2/3; object-position:right; }
  .screen.providers .overview { aspect-ratio:3/4; }
  .details-strip { grid-template-columns:minmax(0,1fr); padding:18px; gap:16px; max-width:370px; margin:auto; }
  .tour .connector { display:none; }
  .step-name { margin-bottom:8px; }
  .voice { grid-template-columns:repeat(2,minmax(0,43%)); gap:4%; padding-block:20px; }
  .voice .step-name { font-size:13px; gap:5px; }
  .wrap { width:calc(100% - 40px); }
  .opening { padding:16px 0 24px; gap:15px; }
  h1 { margin:12px 0; }
  .pitch p { font-size:15px; line-height:1.55; }
  .signature { font-size:13px; }
  .signature span { width:16px; height:16px; }
  .choices { margin-top:16px; gap:10px; font-size:14px; }
  .choices .solid,.choices .outline { min-height:45px; gap:7px; padding:0 15px; }
  .more { font-size:13px; gap:0 clamp(12px,4vw,19px); margin-top:6px; }
  .more a,.host-links a { display:inline-flex; gap:4px; align-items:center; min-height:44px; }
  .host-links { row-gap:0; }
  .map { max-width:415px; margin:auto; aspect-ratio:360/266; grid-template-columns:repeat(5,minmax(0,1fr)); grid-template-rows:1fr; }
  .hub-caption,.input-caption { top:48.7%; font-size:clamp(11px,3.4cqw,14px); }
  .input-caption { left:23%; }
  .hub-caption { left:72.8%; }
  .node { flex-direction:column; align-self:end; align-items:center; padding:4cqw 0 0; height:31.58%; width:100%; gap:5px; font-size:clamp(10.5px,3.1cqw,13px); line-height:1.15; white-space:normal; text-align:center; }
  .node img { width:2.05em; height:2.05em; }
  .node small { display:none; }
  .node::before { top:0; left:50%; transform:translate(-50%,-50%); width:6px; height:6px; }
  .node[aria-pressed=true]::before { width:9px; height:9px; }
  .receipt { margin-top:5px; padding-top:6px; }
  .player { gap:0; }
  .progress { font-size:11px; margin-right:2px; }
  .story { gap:1px 8px; }
  .story b { font-size:14px; }
  .story small { font-size:12px; }
  .receipt p { font-size:13px; margin-top:3px; min-height:2lh; line-height:1.5; }
  .english .receipt p { min-height:3lh; }
}
@media (max-width:380px) {
  .more span { display:none; }
  .progress { display:none; }
  .english .story small { display:none; }
  .choices .solid,.choices .outline { padding-inline:10px; font-size:13px; gap:5px; }
  .choices svg { width:16px; }
}
@media (max-width:350px) {
  .english .pitch .choices svg { display:none; }
  .node b { letter-spacing:-.045em; }
}
@media (prefers-reduced-motion:no-preference) {
  .capabilities .go { transition:transform .18s; }
  .capabilities a:is(:hover,:focus-visible) .go { transform:translateX(3px); }
}
@media (prefers-reduced-motion:reduce) {
  .choices .solid,.choices .outline { transition:none; }
}
</style>
