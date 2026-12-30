<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { withBase } from 'vitepress'
import TourStage from './tour/TourStage.vue'
import TourActConvert from './tour/TourActConvert.vue'
import { useTour } from './tour/useTour'
import type { Act, TourLang } from './tour/tourData'

const props = withDefaults(defineProps<{ lang?: TourLang, embedded?: boolean }>(), { lang: 'zh' })
const tour = useTour(props.lang, props.embedded)
const { t } = tour
const stage = ref<InstanceType<typeof TourStage>>()
const replayId = ref(0)
const showSteps = ref(false)
const acts = [
  { id: 1, label: t('新建节点', 'New node') },
  { id: 2, label: t('发任务', 'Send task') },
  { id: 3, label: t('转发回复', 'Forward') },
  { id: 4, label: t('下载使用', 'Get app') },
] as const

onMounted(() => {
  if (window.innerWidth <= 700) tour.switchFrame('mobile')
})

function coach(title: string, hint: string, action = t('下一步', 'Next')) {
  return { title, hint, action }
}
const guide = computed(() => {
  const name = tour.destination?.alias ?? ''
  switch (tour.target) {
    case 'add-employee': return coach(
      t('在 Agent 列表点「＋」', 'Select + in Agents'),
      tour.mobile
        ? t('已模拟登录团队 Hub。手机负责发消息，任务在联网的电脑或服务器上运行。', 'This demo is signed in to a team Hub. Tasks run on a connected computer or server.')
        : t('示例工作区已连接 Hub。首次使用可创建本地工作区，也可以登录团队 Hub。', 'This demo is connected to a Hub. In the app, create a local workspace or sign in to a team Hub.'),
      t('新建节点', 'New node'))
    case 'pick-server': return coach(t('选服务器', 'Select a server'),
      t('选择一台在线且有创建权限的电脑。这里只展示两台示例主机。', 'Choose a connected computer where you can create agents. Both hosts here are examples.'), 'Mac mini')
    case 'node-name': return coach(t('给节点起个名字', 'Name your node'),
      tour.form.name.trim() ? tour.error : t('例如「发布助手」。创建后用这个名字找到对话。', 'Try “LaunchAssistant”. Find your chat under that name.'),
      tour.form.name.trim() ? t('修改名字', 'Edit name') : t('填入示例名', 'Try a name'))
    case 'next-create': return coach(
      tour.createStep === 'name' ? t('确认节点名字', 'Check the name') : tour.createStep === 'runtime'
        ? t('选择 AI', 'Choose AI') : t('选择模型', 'Choose a model'),
      tour.createStep === 'runtime' ? t('按这台电脑的可用工具选择，注意核对执行权限。', 'Choose an available tool and review its permissions.')
        : t('确认后点「下一步」。可选项会随工具变化。', 'Select Next to continue. The available options depend on the tool.'))
    case 'confirm-create': return coach(
      tour.mobile ? t('核对设置，创建节点', 'Review and create') : t('确认运行位置、AI 和节点名称', 'Check the computer, AI and name'),
      tour.mobile ? t('上线后点「完成」，回到 Agent 列表。', 'Choose Done once the node is online to return to Agents.')
        : t('这里的工具已就绪。实际使用时可能需要安装或登录，可在「更多选项」里选工作目录。', 'The sample tools are ready. Real hosts may need setup or sign-in. Find the working folder under More options.'),
      t('创建节点', 'Create node'))
    case 'finish-create': return coach(t('节点已上线', 'Node online'), t('点「完成」回到列表，再打开刚建的节点。', 'Return to the list and open your new node.'), t('完成', 'Done'))
    case 'nav-agents':
    case 'filter-all':
    case 'back-list':
    case 'open-agent': return coach(t('打开 ', 'Open ') + (name || t('Agent 列表', 'Agents')),
      tour.goal === 'recipient' ? t('消息已转发。接收方的回复会出现在它自己的对话里。', 'Message forwarded. Find the reply in the recipient’s chat.')
        : t('在 Agent 列表中选择对话。切换时会保留各自的草稿。', 'Select the chat in Agents. Each conversation keeps its own draft.'),
      tour.target === 'filter-all' ? t('全部', 'All') : tour.target === 'open-agent' ? t('打开对话', 'Open chat') : t('返回列表', 'Back to list'))
    case 'starter-chip': return coach(t('选一条示例，试写草稿', 'Pick an example to draft'),
      t('示例只会填入输入框。「发送只读检查」会直接发送一条独立请求。', 'Examples fill the composer. Send read-only check submits a separate request immediately.'), t('填入示例', 'Try draft'))
    case 'composer': return coach(t('接着发一条消息', 'Send a follow-up'), t('试试输入「请只回复已连接」。', 'Try typing “Reply only with Connected”.'), t('开始输入', 'Write'))
    case 'send-task': return coach(t('确认后发送', 'Review and send'),
      t('示例有预设回复。自定义内容仅模拟收发，不调用 AI。', 'Examples have scripted replies. Custom messages simulate delivery without calling an AI.'), t('发送草稿', 'Send draft'))
    case 'reply-menu': return coach(t('转发这条回复', 'Forward this reply'),
      tour.mobile ? t('长按回复，选「转发」，再选另一位 Agent。', 'Press and hold the reply, choose Forward, then select another agent.')
        : t('右键点击回复，或点回复旁的「•••」，选择「转发…」。', 'Right-click the reply or use its ••• menu, then choose Forward…'),
      tour.mobile ? t('演示长按', 'Try long press') : t('更多操作', 'More actions'))
    case 'forward': return coach(t('选择「转发」', 'Choose Forward'), t('下一步选择接收方。', 'Choose the recipient in the next step.'), t('转发', 'Forward'))
    case 'reset-search': return coach(t('没有匹配的 Agent', 'No matching agents'),
      t('换个名字搜索，或清空搜索显示其他 Agent。', 'Try another name or clear the search to see all other agents.'), t('清空搜索', 'Clear search'))
    case 'forward-target': return coach(t('选择接收方', 'Select a recipient'),
      t('点击名字会直接发送回复原文。不能把回复转发回原对话。', 'Selecting an agent sends the reply text directly. The source chat is excluded.'), t('转发给 ', 'Send to ') + tour.defaultRecipient.alias)
    case 'read-reply': return coach(t('查看 ', 'Read the reply from ') + name + t(' 的回复', ''),
      t('你可以在这段对话里补充要求，或回到原对话继续。', 'Follow up here or go back to the original conversation.'), t('获取客户端', 'Get the app'))
    case 'act4-download': return coach(t('在自己的设备上继续', 'Continue on your device'),
      t('选择系统下载安装包，或返回自由体验。', 'Choose your platform below or keep exploring.'))
    default: return tour.createStep === 'creating'
      ? coach(t('正在创建节点', 'Creating a node'), t('等待节点上线。', 'Wait for the node to come online.'))
      : coach(t('等待模拟回复', 'Waiting for a simulated reply'), t('在当前对话里查看进度，无需重复发送。', 'Follow progress here. No need to resend.'))
  }
})
function back() {
  if (tour.menu) {
    if (tour.picking) tour.picking = false
    else tour.closeMenu()
  } else if (tour.createStep) tour.backCreate()
  else if (tour.act > 1) tour.jump((tour.act - 1) as Act)
}
watch(() => tour.act, async act => {
  if (props.embedded || act !== 4) return
  await nextTick()
  document.getElementById('tour-convert')?.scrollIntoView({ block: 'nearest' })
})
</script>

<template>
  <component :is="embedded ? 'section' : 'main'" class="tour-page" :class="{ embedded, expanded: showSteps }" :data-tour-lang="lang">
    <div class="tour-wrap">
      <header v-if="!embedded" class="tour-hero">
        <div class="hero-copy">
          <h1>{{ t('在 ANet 发出第一条任务', 'Your first task in ANet') }}</h1>
          <p>{{ t('浏览器模拟 · 免登录，无需密钥，不访问本机文件。', 'Browser simulation · No login, API key or file access.') }}</p>
        </div>
        <button class="steps-toggle" type="button" :aria-expanded="showSteps" aria-controls="tour-steps" @click="showSteps = !showSteps">
          {{ t('模拟体验', 'Simulation') }} · {{ tour.act }}/4 <span aria-hidden="true">{{ showSteps ? '⌃' : '⌄' }}</span>
        </button>
        <div class="hero-controls">
          <div class="seg-group" role="group" :aria-label="t('切换体验模式', 'Switch interaction mode')">
            <button
              type="button"
              data-tour-mode="guided"
              :aria-pressed="tour.guided"
              :class="['seg-btn', { 'is-active': tour.guided }]"
              @click="tour.guided = true"
            >
              {{ t('引导教学', 'Guided tour') }}
            </button>
            <button
              type="button"
              data-tour-mode="sandbox"
              :aria-pressed="!tour.guided"
              :class="['seg-btn', { 'is-active': !tour.guided }]"
              @click="tour.guided = false"
            >
              {{ t('自由体验', 'Explore') }}
            </button>
          </div>

          <div class="seg-group" role="group" :aria-label="t('切换客户端视图', 'Switch client viewport')">
            <button
              type="button"
              data-tour-frame="desktop"
              :aria-pressed="tour.frame === 'desktop'"
              :class="['seg-btn', { 'is-active': tour.frame === 'desktop' }]"
              @click="tour.switchFrame('desktop')"
            >
              {{ t('桌面', 'Desktop') }}
            </button>
            <button
              type="button"
              data-tour-frame="mobile"
              :aria-pressed="tour.frame === 'mobile'"
              :class="['seg-btn', { 'is-active': tour.frame === 'mobile' }]"
              @click="tour.switchFrame('mobile')"
            >
              {{ t('手机', 'Mobile') }}
            </button>
          </div>
        </div>
      </header>


      <nav v-if="!embedded" id="tour-steps" class="act-stepper" :aria-label="t('体验步骤', 'Tour steps')">
        <button v-for="item in acts" :key="item.id" type="button"
          :aria-current="tour.act === item.id ? 'step' : undefined" :disabled="tour.createStep === 'creating'"
          :class="['act-step', { 'is-current': tour.act === item.id }]" @click="tour.jump(item.id); showSteps = false">
          <span class="act-num">{{ item.id }}</span>
          <strong>{{ item.label }}</strong>
        </button>
      </nav>

      <div class="tour-play" :class="{ 'guided-phone': tour.mobile && tour.guided }">
        <section v-if="tour.guided" class="guide-bar" aria-live="polite">
          <div class="guide-bar-copy">
            <span class="step-pill">{{ tour.act }} / 4</span>
            <div><strong>{{ guide.title }}</strong><p>{{ guide.hint }}</p></div>
          </div>
          <div class="guide-bar-actions">
            <button type="button" class="ctrl-btn" :aria-label="t('上一步', 'Back')" :disabled="tour.createStep === 'creating' || (tour.act === 1 && !tour.createStep)" @click="back">
              ← <span>{{ t('上一步', 'Back') }}</span>
            </button>
            <button v-if="tour.act !== 4" type="button" class="ctrl-btn is-primary" :disabled="!tour.target"
              @click="stage?.advance()">{{ guide.action }} →</button>
            <button type="button" class="ctrl-btn" :aria-label="t('重播', 'Replay')" @click="tour.replay(); replayId++">↺ <span>{{ t('重播', 'Replay') }}</span></button>
          </div>
        </section>

        <section v-else class="guide-bar is-sandbox">
          <div class="guide-bar-copy">
            <div>
              <strong>{{ t('自由体验', 'Explore freely') }}</strong>
              <p>{{ t('用示例发任务，或在 Release-Ops 对话里试用保险库授权。消息仅在浏览器中模拟。', 'Send an example task or try a vault grant in Release-Ops. All actions are simulated in this browser.') }}</p>
            </div>
          </div>
          <div class="guide-bar-actions">
            <a v-if="embedded" :href="withBase(t('/tour', '/en/tour'))">{{ t('打开引导教学', 'Open guided tour') }} →</a>
            <button v-else type="button" class="ctrl-btn is-primary" @click="tour.guided = true">{{ t('继续教学', 'Resume tour') }}</button>
          </div>
        </section>

        <TourStage :key="replayId" ref="stage" :tour="tour" />
      </div>
      <TourActConvert v-if="!embedded" :lang="lang" :highlighted="tour.act === 4" :completed="tour.act === 4" />
    </div>
  </component>
</template>

<style scoped>
.tour-page {
  --an-canvas: #faf6f0;
  --an-surface: #ffffff;
  --an-chrome: #f3ece2;
  --an-sidebar: #fdfaf6;
  --an-border: #e8dfd3;
  --an-user-bubble: #efe9df;
  --an-ink: #1f1a15;
  --an-muted: #5b5248;
  --an-brand: #9a5510;
  --an-on-brand: #fff;
  --an-tonal: #f7ecdd;
  --an-panel: #fff;
  --an-green: #15803d;
  --an-amber: #ad5a12;
  --an-violet: #7852af;
  --vp-c-brand-1: var(--an-brand);
  --vp-c-brand-soft: var(--an-tonal);
  padding: 12px 0 52px;
  color: var(--an-ink);
}
.dark .tour-page {
  --an-canvas: #141210;
  --an-surface: #1c1916;
  --an-chrome: #100e0c;
  --an-sidebar: #181512;
  --an-border: #2d2722;
  --an-user-bubble: #2c2722;
  --an-ink: #f1ece6;
  --an-muted: #b0a79c;
  --an-brand: #f0b36a;
  --an-on-brand: #14110d;
  --an-tonal: #2e2214;
  --an-panel: #211d19;
  --an-green: #4ade80;
  --an-amber: #fdba74;
  --an-violet: #c4b5fd;
}
.tour-wrap { width: min(1260px, 94%); margin: auto; }
.tour-page.embedded { padding: 14px 0 0; }
.tour-page.embedded .tour-wrap { width: 100%; margin: 0; }
.embedded a { color: var(--an-brand); font-size: 14px; font-weight: 600; }
.tour-hero, .hero-controls, .seg-group, .act-step, .guide-bar, .guide-bar-copy, .guide-bar-actions {
  display: flex;
  align-items: center;
}
.tour-hero, .guide-bar { justify-content: space-between; gap: 12px; }
.steps-toggle { display: none; }
.tour-hero h1 { margin: 0; font-size: clamp(21px, 2vw, 25px); font-weight: 680; line-height: 1.28; letter-spacing: -.026em; }
.tour-hero p, .guide-bar p { color: var(--an-muted); margin: 3px 0 0; font-size: 13px; line-height: 1.5; }
.hero-controls, .guide-bar-actions { gap: 8px; flex: none; }
.guide-bar-actions { max-width: 100%; }
.guide-bar-actions .ctrl-btn { min-width: 0; overflow-wrap: anywhere; }
.guide-bar-actions .is-primary { max-width: 240px; }
.seg-group { background: var(--vp-c-bg-alt); border: 1px solid var(--vp-c-divider); border-radius: 12px; padding: 3px; }
.seg-btn, .ctrl-btn { border-radius: 9px; padding: 7px 13px; color: var(--an-muted); font-size: 13px; font-weight: 550; line-height: 1.45; }
.seg-btn.is-active, .ctrl-btn { color: var(--an-ink); background: var(--an-surface); box-shadow: 0 1px 3px #38220613; }
.ctrl-btn { border: 1px solid var(--an-border); min-height: 38px; }
.ctrl-btn.is-primary { background: var(--an-brand); color: var(--an-on-brand); border-color: transparent; }
.ctrl-btn:disabled { opacity: .49; cursor: not-allowed; }
.tour-page :deep(button:focus-visible), .tour-page :deep(a:focus-visible) { outline: 2px solid var(--an-brand); outline-offset: 2px; }
.act-stepper { display: flex; align-items: center; margin: 8px 0; }
.act-step { gap: 9px; min-width: 0; color: var(--an-muted); font-size: 14px; line-height: 1.35; }
.act-step strong { font-weight: 550; }
.act-step:not(:last-child) { flex: 1; }
.act-step:not(:last-child)::after { content: ''; height: 1px; background: var(--vp-c-divider); flex: 1; margin: 0 18px 0 9px; }
.act-num, .step-pill {
  display: inline-grid;
  place-items: center;
  height: 26px;
  min-width: 26px;
  border-radius: 22px;
  font-size: 12px;
  font-weight: 600;
  background: var(--an-chrome);
}
.act-step.is-current, .act-step:hover { color: var(--an-brand); }
.act-step.is-current strong { font-weight: 700; }
.act-step.is-current .act-num { color: var(--an-on-brand); background: var(--an-brand); }
.step-pill { color: var(--an-brand); background: var(--an-tonal); }
.step-pill { padding: 0 10px; flex: none; font-variant-numeric: tabular-nums; }
.guide-bar { min-height: 54px; padding: 6px 12px; margin-bottom: 9px; background: var(--an-canvas); border-radius: 14px; border: 1px solid var(--an-border); }
.guide-bar-copy { min-width: 0; overflow-wrap: anywhere; gap: 14px; font-size: 14px; line-height: 1.4; }
.guide-bar-copy strong { font-weight: 650; }
.guide-bar p { margin-top: 2px; }
@media (max-width: 890px) {
  .tour-hero { flex-wrap: wrap; }
  .guide-bar-copy { align-items: flex-start; }
  .guide-bar { flex-wrap: wrap; }
}
@media (max-width: 720px) {
  .tour-page { padding: 0 0 36px; }
  .tour-wrap { width: auto; margin: 0 8px; }
  .tour-hero { gap: 0; padding: 0 3px; }
  .hero-copy { flex: 1; }
  .tour-hero h1 { font-size: clamp(15px, 4vw, 18px); }
  .steps-toggle { display: flex; align-items: center; gap: 6px; min-height: 44px; color: var(--an-brand); font-size: 12px; }
  .hero-controls { display: grid; width: 100%; grid-template-columns: 1.12fr 1fr; }
  .seg-group { min-width: 0; padding: 0 2px; }
  .seg-btn { flex: 1; display: inline-flex; align-items: center; justify-content: center; font-size: 12px; padding: 6px 1px; min-height: 44px; }
  .act-stepper { margin: 8px 0; }
  .act-step { flex: 1; justify-content: center; flex-direction: column; font-size: 12px; gap: 4px; position: relative; min-height: 48px; }
  .act-step:not(:last-child)::after { position: absolute; top: 14px; left: calc(50% + 18px); width: calc(100% - 36px); margin: 0; }
  .guide-bar { margin: 7px 0; padding: 4px 4px 4px 10px; flex-wrap: nowrap; gap: 4px; }
  .guide-bar-copy { font-size: 13px; gap: 4px; }
  .step-pill { display: none; }
  .guide-bar-actions { gap: 2px; }
  .guide-bar-actions .ctrl-btn { display: inline-flex; align-items: center; justify-content: center; padding: 4px 7px; font-size: 12px; min-height: 44px; min-width: 44px; }
  .guide-bar-actions .ctrl-btn:not(.is-primary) { font-size: 18px; background: transparent; border: none; box-shadow: none; padding: 0; }
  .guide-bar-actions .is-primary { max-width: 30vw; }
  .tour-page:not(.embedded, .expanded) :is(.hero-copy p, .act-stepper, .guide-bar-copy p), .ctrl-btn span { display: none; }
  .expanded .hero-copy { padding: 10px 0; }
  .expanded .guide-bar, .embedded .guide-bar { flex-direction: column; padding: 10px; align-items: flex-start; }
  .expanded .guide-bar-actions { align-self: flex-end; }
}
@media (max-width: 700px) and (min-height: 760px) {
  .tour-page:not(.expanded) .guided-phone .guide-bar { position: sticky; top: 64px; z-index: 2; box-shadow: 0 3px 8px #1f1a150d; }
}
@media (max-width: 406px) {
  .tour-page:not(.embedded) :deep(.frame-mobile) { width: calc(100% + 16px); margin-inline: -8px; }
}
@media (prefers-reduced-motion: reduce) {
  .tour-page :deep(*), .tour-page :deep(*::before), .tour-page :deep(*::after) {
    transition: none !important;
    animation: none !important;
    scroll-behavior: auto !important;
  }
}
</style>

<style>
@media (min-width:768px) and (max-width:959px) {
  .Layout:has(.tour-page:not(.embedded)) .VPNavBar .wrapper { padding-inline:14px; }
  .Layout:has(.tour-page:not(.embedded)) .VPNavBarTitle .title { font-size:16px; letter-spacing:-.035em; }
  .Layout:has(.tour-page:not(.embedded)) .VPNavBarTitle .logo { height:26px; margin-right:6px; }
  .Layout:has(.tour-page:not(.embedded)) .VPNavBarSearch { padding-left:8px; }
  .Layout:has(.tour-page:not(.embedded)) .VPNavBarMenu > a,
  .Layout:has(.tour-page:not(.embedded)) .VPNavBarMenuGroup > button { padding-inline:clamp(4px,1vw - 4px,7px); font-size:13px; }
}
</style>
