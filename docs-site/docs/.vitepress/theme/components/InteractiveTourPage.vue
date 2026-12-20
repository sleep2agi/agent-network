<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import TourStage from './tour/TourStage.vue'
import TourActConvert from './tour/TourActConvert.vue'
import {
  ACT2_STREAM_TEMPLATE,
  GUIDED_STEPS,
  INITIAL_EMPLOYEES,
  INITIAL_MESSAGES,
  MODEL_PRESETS,
  READ_ONLY_CHECK,
  ROLE_OPTIONS,
  STARTER_PROMPTS,
  TOUR_ACTS,
  type ChatMessage,
  type DeviceFrame,
  type StageView,
  type TourEmployee,
  type TourLang,
  type TourMode,
} from './tour/tourData'

const props = withDefaults(defineProps<{ lang?: TourLang }>(), { lang: 'zh' })
const zh = computed(() => props.lang !== 'en')
const t = (cn: string, en: string) => (zh.value ? cn : en)

const mode = ref<TourMode>('guided')
const deviceFrame = ref<DeviceFrame>('desktop')
const stageView = ref<StageView>('chat')
const stepIndex = ref(0)

const employees = ref<TourEmployee[]>(INITIAL_EMPLOYEES.map((e) => ({ ...e })))
const activeEmployeeId = ref<string>('architect')
const messagesByEmployee = ref<Record<string, ChatMessage[]>>(cloneInitialMessages())

const createModalOpen = ref(false)
const selectedRoleId = ref(ROLE_OPTIONS[0].id)
const selectedPresetId = ref(MODEL_PRESETS[0].id)
const hasCreatedEmployee = computed(() => employees.value.some(e => e.id === 'new-agent'))
const replayId = ref(0)

const drafts = ref<Record<string, string>>({})
const draft = computed({
  get: () => drafts.value[activeEmployeeId.value] ?? '',
  set: (text: string) => { drafts.value[activeEmployeeId.value] = text },
})
const waiting = ref<Record<string, 'queued' | 'starting'>>({})
const streaming = ref(false)
const streamThinkingCount = ref(0)
const streamToolCount = ref(0)
const streamShowReply = ref(false)
const handoffPhase = ref<'idle' | 'dispatching' | 'reviewing' | 'done'>('idle')

const timers = new Set<number>()
function later(ms: number, fn: () => void) {
  const id = window.setTimeout(() => {
    timers.delete(id)
    fn()
  }, ms)
  timers.add(id)
}
function clearTimers() {
  for (const id of timers) window.clearTimeout(id)
  timers.clear()
  waiting.value = {}
  streaming.value = false
  for (const emp of employees.value) {
    if (['connecting', 'working', 'reviewing'].includes(emp.status)) emp.status = 'online'
  }
  if (handoffPhase.value !== 'done') handoffPhase.value = 'idle'
}
onUnmounted(clearTimers)

onMounted(() => {
  if (window.innerWidth <= 540) {
    deviceFrame.value = 'mobile'
  }
})

function cloneInitialMessages(): Record<string, ChatMessage[]> {
  const out: Record<string, ChatMessage[]> = {}
  for (const [k, list] of Object.entries(INITIAL_MESSAGES)) {
    out[k] = list.map((m) => ({ ...m }))
  }
  return out
}

const currentStep = computed(() => GUIDED_STEPS[stepIndex.value] ?? GUIDED_STEPS[0])
const currentAct = computed(() => currentStep.value.act)
const stage = ref<InstanceType<typeof TourStage>>()
function advanceStep() {
  if (currentStep.value.id === 'confirm-create') return handleConfirmCreate()
  if (currentStep.value.id === 'relay-handoff') return handleTriggerHandoff()
  if (awayFromTask.value) return handleSelectEmployee('new-agent')
  if (!onFirstTask.value) return hydrateStateForStep(stepIndex.value + 1)
  stageView.value = 'chat'
  if (editing.value) handleSendPrompt()
  else stage.value?.fillExample()
}
const awayFromTask = computed(() => currentStep.value.id === 'send-task'
  && (activeEmployeeId.value !== 'new-agent' || stageView.value !== 'chat'))
const onFirstTask = computed(() => currentStep.value.id === 'send-task' && !awayFromTask.value)
const sending = computed(() => !!waiting.value[activeEmployeeId.value] || (onFirstTask.value && streaming.value))
const editing = computed(() => onFirstTask.value && !!draft.value.trim())
const connecting = computed(() => editing.value && employees.value.some(e => e.id === 'new-agent' && e.status === 'connecting'))
const guidedTarget = computed(() => {
  if (mode.value !== 'guided' || sending.value || awayFromTask.value || (createModalOpen.value && currentAct.value !== 1)) return null
  return editing.value ? 'send-task' : currentStep.value.target
})
const coach = computed(() => {
  if (awayFromTask.value) return {
    title: t('回到新员工的对话', 'Return to your new agent'),
    hint: t('每段对话都单独保留草稿。回到新员工的对话即可继续。', 'Each chat keeps its own draft. Return to your new agent to continue.'),
  }
  if (onFirstTask.value && sending.value) return {
    title: t('等待模拟回复', 'Waiting for a simulated reply'),
    hint: t('进度会显示在这段对话里，不用重复发送。', 'Follow the status in this chat. No need to send again.'),
  }
  if (editing.value) return {
    title: t('确认草稿后发送', 'Review your draft'),
    hint: t('改写任务，再点「发送」。接下来会播放一段模拟的执行过程。', 'Edit the message and choose Send to see a simulated run.'),
  }
  if (onFirstTask.value && messagesByEmployee.value['new-agent']?.at(-1)?.id === 'check-reply') return {
    title: t('只读检查已完成', 'Read-only check complete'),
    hint: t('接下来可以用示例起草任务，也可以直接输入。', 'Try the example below the reply or write your own task.'),
  }
  const step = currentStep.value
  return { title: t(step.titleZh, step.titleEn), hint: t(step.hintZh, step.hintEn) }
})
const isTourCompleted = computed(() => stepIndex.value === GUIDED_STEPS.length - 1 || handoffPhase.value === 'done')

function ensureCreatedEmployee(status: TourEmployee['status'] = 'online') {
  const existing = employees.value.find((e) => e.id === 'new-agent')
  if (existing) {
    existing.status = status
    return existing
  }
  const role = ROLE_OPTIONS.find((r) => r.id === selectedRoleId.value) ?? ROLE_OPTIONS[0]
  const preset = MODEL_PRESETS.find((p) => p.id === selectedPresetId.value) ?? MODEL_PRESETS[0]
  const created: TourEmployee = {
    id: 'new-agent',
    alias: role.alias,
    roleZh: role.nameZh,
    roleEn: role.nameEn,
    deptZh: role.deptZh,
    deptEn: role.deptEn,
    initials: role.initials,
    accent: role.accent,
    hostZh: '本机工作区 · 内置 Hub',
    hostEn: 'Local Workspace · Built-in Hub',
    runtime: preset.runtime,
    model: preset.model,
    status,
    usage24h: '12K',
    skillsZh: ['代码定位与补丁', '自动回归单测', '交付卡片汇报'],
    skillsEn: ['Code Patching', 'Auto Unit Tests', 'Delivery Cards'],
    rulesZh: ['改动前先跑通最小复现测试', '交付附 diff 统计与测试结论'],
    rulesEn: ['Reproduce before patching', 'Include diff stats & test results'],
  }
  employees.value = [created, ...employees.value]
  if (!messagesByEmployee.value['new-agent']) {
    messagesByEmployee.value['new-agent'] = []
  }
  return created
}

function handleOpenCreate() {
  createModalOpen.value = true
  if (mode.value === 'guided' && stepIndex.value === 0) {
    stepIndex.value = 1
  }
}

function handleCloseCreate() {
  createModalOpen.value = false
  if (mode.value === 'guided' && currentAct.value === 1) stepIndex.value = 0
}

function handleSelectRole(id: string) {
  selectedRoleId.value = id
}

function handleSelectPreset(id: string) {
  selectedPresetId.value = id
  if (mode.value === 'guided' && stepIndex.value === 1) {
    stepIndex.value = 2
  }
}

function handleConfirmCreate() {
  clearTimers()
  createModalOpen.value = false
  stageView.value = 'chat'
  // A new setup can change both the role and the model, including after replay.
  employees.value = employees.value.filter((emp) => emp.id !== 'new-agent')
  const created = ensureCreatedEmployee('connecting')
  drafts.value[created.id] = ''
  resetReview()
  activeEmployeeId.value = created.id
  messagesByEmployee.value[created.id] = []
  streaming.value = false
  streamThinkingCount.value = 0
  streamToolCount.value = 0
  streamShowReply.value = false

  later(520, () => {
    const target = employees.value.find((e) => e.id === created.id)
    if (target && target.status === 'connecting') target.status = 'online'
  })

  if (mode.value === 'guided') {
    stepIndex.value = 3
  }
}

function handleSelectEmployee(id: string) {
  activeEmployeeId.value = id
  stageView.value = 'chat'
}

function exampleReply(emp: TourEmployee): ChatMessage {
  return {
    id: 'act2-reply', sender: 'agent', author: emp.alias, time: '09:41',
    textZh: ACT2_STREAM_TEMPLATE.replyZh, textEn: ACT2_STREAM_TEMPLATE.replyEn,
    thinkingZh: ACT2_STREAM_TEMPLATE.thinkingZh, thinkingEn: ACT2_STREAM_TEMPLATE.thinkingEn,
    tools: ACT2_STREAM_TEMPLATE.tools, delivery: ACT2_STREAM_TEMPLATE.delivery,
  }
}

// The browser demo never sends a message or reads a visitor's working directory.
function handleSendPrompt(readOnly = false) {
  const empId = activeEmployeeId.value
  const emp = employees.value.find((e) => e.id === empId)
  if (!emp || !['online', 'done'].includes(emp.status)) return
  const list = messagesByEmployee.value[empId] ?? []
  const text = draft.value.trim()
  if (readOnly && (list.length || text || emp.status !== 'online')) return
  const promptText = readOnly ? READ_ONLY_CHECK[props.lang] : text
  if (!promptText) return

  draft.value = ''
  emp.status = 'working'
  waiting.value[empId] = 'queued'
  messagesByEmployee.value[empId] = [...list, {
    id: 'u-' + list.length, sender: 'user', author: t('你', 'You'), time: '09:41',
    textZh: promptText, textEn: promptText,
  }]
  const firstTask = empId === 'new-agent' && !list.some((m) => m.id === 'act2-reply')
  later(480, () => { waiting.value[empId] = 'starting' })
  later(1050, () => {
    const messages = messagesByEmployee.value[empId]
    delete waiting.value[empId]
    if (readOnly) {
      messages.push({
        id: 'check-reply', sender: 'agent', author: emp.alias, time: '09:41',
        textZh: `1. 示例工作目录包含一个项目。
2. 运行时已就绪，模型为 ${emp.model}。
3. 模拟连接正常，未读取或修改你的文件。`,
        textEn: `1. The sample directory contains a project.
2. The runtime is ready with ${emp.model}.
3. The simulated connection works. No personal files were accessed or changed.`,
      })
      emp.status = 'online'
      return
    }
    if (!firstTask) {
      messages.push({
        id: 'a-' + list.length, sender: 'agent', author: emp.alias, time: '09:42',
        textZh: '收到。这条任务只在浏览器里模拟。你还可以切换员工、查看名片，或在作战台练习交接。',
        textEn: 'Received in this browser simulation. Try switching agents, viewing a profile or handing off work in the War Room.',
      })
      emp.status = 'online'
      return
    }

    streaming.value = true
    streamThinkingCount.value = 1
    streamToolCount.value = 0
    streamShowReply.value = false
    messages.push(exampleReply(emp))
    later(420, () => {
      streamThinkingCount.value = 2
      streamToolCount.value = 1
    })
    later(870, () => {
      streamThinkingCount.value = 3
      streamToolCount.value = 2
    })
    later(1350, () => {
      streamToolCount.value = 3
      streamShowReply.value = true
      streaming.value = false
      emp.status = 'online'
      emp.usage24h = '48K'
      if (mode.value === 'guided' && stepIndex.value <= 3) stepIndex.value = 4
    })
  })
}

function handleClickDelivery() {
  if (mode.value === 'guided' && stepIndex.value === 4) {
    stepIndex.value = 5
    return
  }
  handleSwitchView('warroom')
}

function handleSwitchView(view: StageView) {
  stageView.value = view
  if (view === 'warroom' && mode.value === 'guided' && (stepIndex.value === 4 || stepIndex.value === 5)) {
    stepIndex.value = 6
  }
}

function resetReview() {
  handoffPhase.value = 'idle'
  const reviewer = employees.value.find(e => e.id === 'qa-design')
  if (reviewer?.status === 'done') reviewer.status = 'online'
  const conversation = messagesByEmployee.value['new-agent']
  if (conversation) messagesByEmployee.value['new-agent'] = conversation.filter(m => m.id !== 'act3-receipt')
}

function finishReview() {
  handoffPhase.value = 'done'
  const reviewer = employees.value.find(e => e.id === 'qa-design')
  if (reviewer) reviewer.status = 'done'
  const conversation = messagesByEmployee.value['new-agent']
  if (!conversation.some(m => m.id === 'act3-receipt')) {
    conversation.push({
      id: 'act3-receipt', sender: 'system', author: 'QA-Design', time: '09:42',
      receiptBadgeZh: 'QA-Design 验收通过',
      receiptBadgeEn: 'Approved by QA-Design',
      textZh: '已检查 PR #128 的桌面（1440×900）和手机（390×844）布局，6 项回归测试全部通过。',
      textEn: 'Reviewed PR #128 on desktop (1440×900) and mobile (390×844). All 6 regression checks passed.',
    })
  }
  if (mode.value === 'guided') stepIndex.value = 7
}

function handleTriggerHandoff() {
  if (streaming.value || waiting.value['new-agent'] || waiting.value['qa-design'] || handoffPhase.value !== 'idle') return
  ensureCreatedEmployee('online')
  const reviewer = employees.value.find((e) => e.id === 'qa-design')
  handoffPhase.value = 'dispatching'

  later(260, () => {
    handoffPhase.value = 'reviewing'
    if (reviewer) reviewer.status = 'reviewing'
  })

  later(720, finishReview)
}

function hydrateStateForStep(idx: number) {
  clearTimers()
  const clamped = Math.max(0, Math.min(GUIDED_STEPS.length - 1, idx))
  stepIndex.value = clamped
  if (clamped < 7) resetReview()

  if (clamped === 0) {
    createModalOpen.value = false
    stageView.value = 'chat'
    return
  }
  if (clamped === 1 || clamped === 2) {
    stageView.value = 'chat'
    createModalOpen.value = true
    return
  }
  createModalOpen.value = false
  const created = ensureCreatedEmployee('online')
  activeEmployeeId.value = created.id

  if (clamped === 3) {
    stageView.value = 'chat'
    messagesByEmployee.value['new-agent'] = []
    streaming.value = false
    return
  }

  // Ensure Act 2 conversation exists for step >= 4
  if (!messagesByEmployee.value['new-agent']?.some((m) => m.id === 'act2-reply')) {
    messagesByEmployee.value['new-agent'] = [
      {
        id: 'u-act2',
        sender: 'user',
        author: t('你', 'You'),
        time: '09:41',
        textZh: STARTER_PROMPTS[0].promptZh,
        textEn: STARTER_PROMPTS[0].promptEn,
      },
      exampleReply(created),
    ]
  }
  streaming.value = false
  streamThinkingCount.value = 3
  streamToolCount.value = 3
  streamShowReply.value = true

  if (clamped === 4 || clamped === 5) {
    stageView.value = 'chat'
    return
  }
  stageView.value = 'warroom'
  if (clamped === 7) finishReview()
}

function jumpToAct(act: 1 | 2 | 3 | 4) {
  const firstStepOfAct = GUIDED_STEPS.findIndex((s) => s.act === act)
  if (firstStepOfAct >= 0) hydrateStateForStep(firstStepOfAct)
}

function replayTour() {
  clearTimers()
  mode.value = 'guided'
  drafts.value = {}
  selectedRoleId.value = ROLE_OPTIONS[0].id
  selectedPresetId.value = MODEL_PRESETS[0].id
  stageView.value = 'chat'
  stepIndex.value = 0
  employees.value = INITIAL_EMPLOYEES.map((e) => ({ ...e }))
  activeEmployeeId.value = 'architect'
  messagesByEmployee.value = cloneInitialMessages()
  createModalOpen.value = false
  replayId.value++
  streaming.value = false
  streamThinkingCount.value = 0
  streamToolCount.value = 0
  streamShowReply.value = false
  handoffPhase.value = 'idle'
}

function switchMode(next: TourMode) {
  if (mode.value === next) return
  mode.value = next
  if (next === 'guided' && createModalOpen.value) stepIndex.value = 1
  if (next === 'guided' && hasCreatedEmployee.value && !createModalOpen.value) {
    activeEmployeeId.value = 'new-agent'
    const delivered = messagesByEmployee.value['new-agent']?.some(m => m.id === 'act2-reply')
    stepIndex.value = handoffPhase.value === 'done' ? 7 : stageView.value === 'warroom' ? 6 : delivered && !streaming.value ? 4 : 3
  }
  if (next === 'sandbox' && !hasCreatedEmployee.value && !createModalOpen.value) {
    activeEmployeeId.value = ensureCreatedEmployee('online').id
  }
}

// Keep the next control on screen when a compact window cannot fit the full simulator.
watch(currentAct, async (act) => {
  await nextTick()
  const section = document.querySelector(act === 4 ? '#tour-convert' : '.stage-outer')
  if (!section) return
  const bounds = section.getBoundingClientRect()
  if (bounds.top < 62 || bounds.bottom > window.innerHeight) section.scrollIntoView({ block: 'nearest' })
})
</script>

<template>
  <main class="tour-page" :data-tour-lang="lang">
    <div class="tour-wrap">
      <!-- Compact Hero Header -->
      <header class="tour-hero">
        <div class="hero-copy">
          <h1>{{ t('在 ANet 发出第一条任务', 'Your first task in ANet') }}</h1>
          <p>{{ t('浏览器模拟 · 免登录，无需密钥，不访问本机文件。', 'Browser simulation · No login, API key or file access.') }}</p>
        </div>

        <!-- Mode & Device Controls -->
        <div class="hero-controls">
          <div class="seg-group" role="group" :aria-label="t('切换体验模式', 'Switch interaction mode')">
            <button
              type="button"
              data-tour-mode="guided"
              :aria-pressed="mode === 'guided'"
              :class="['seg-btn', { 'is-active': mode === 'guided' }]"
              @click="switchMode('guided')"
            >
              {{ t('引导教学', 'Guided tour') }}
            </button>
            <button
              type="button"
              data-tour-mode="sandbox"
              :aria-pressed="mode === 'sandbox'"
              :class="['seg-btn', { 'is-active': mode === 'sandbox' }]"
              @click="switchMode('sandbox')"
            >
              {{ t('自由体验', 'Explore') }}
            </button>
          </div>

          <div class="seg-group" role="group" :aria-label="t('切换客户端视图', 'Switch client viewport')">
            <button
              type="button"
              data-tour-frame="desktop"
              :aria-pressed="deviceFrame === 'desktop'"
              :class="['seg-btn', { 'is-active': deviceFrame === 'desktop' }]"
              @click="deviceFrame = 'desktop'"
            >
              {{ t('桌面', 'Desktop') }}
            </button>
            <button
              type="button"
              data-tour-frame="mobile"
              :aria-pressed="deviceFrame === 'mobile'"
              :class="['seg-btn', { 'is-active': deviceFrame === 'mobile' }]"
              @click="deviceFrame = 'mobile'"
            >
              {{ t('手机', 'Mobile') }}
            </button>
          </div>
        </div>
      </header>

      <!-- 4-Act Stepper -->
      <nav class="act-stepper" :aria-label="t('四幕教学进度', '4-act walkthrough progress')">
        <button
          v-for="item in TOUR_ACTS"
          :key="item.act"
          :aria-current="currentAct === item.act ? 'step' : undefined"
          :title="zh ? item.titleZh : item.titleEn"
          type="button"
          :class="['act-step', { 'is-current': currentAct === item.act, 'is-done': currentAct > item.act }]"
          @click="jumpToAct(item.act)"
        >
          <span class="act-num">{{ currentAct > item.act ? '✓' : item.act }}</span>
          <span class="act-text">
            <strong>{{ zh ? item.shortZh : item.shortEn }}</strong>
          </span>
        </button>
      </nav>

      <!-- Guided Callout Bar (Guided Mode) OR Sandbox Banner -->
      <section v-if="mode === 'guided'" class="guide-bar" aria-live="polite">
        <div class="guide-bar-copy">
          <span class="step-pill">
            {{ t(`步骤 ${stepIndex + 1} / ${GUIDED_STEPS.length}`, `Step ${stepIndex + 1} / ${GUIDED_STEPS.length}`) }}
          </span>
          <div>
            <strong>{{ coach.title }}</strong>
            <p>{{ coach.hint }}</p>
          </div>
        </div>
        <div class="guide-bar-actions">
          <button
            type="button"
            class="ctrl-btn"
            :disabled="stepIndex === 0"
            @click="hydrateStateForStep(stepIndex - 1)"
          >
            ← {{ t('上一步', 'Back') }}
          </button>
          <button
            v-if="stepIndex < GUIDED_STEPS.length - 1"
            type="button"
            class="ctrl-btn is-primary"
            :disabled="sending || connecting || handoffPhase === 'dispatching' || handoffPhase === 'reviewing'"
            @click="advanceStep"
          >
            {{ awayFromTask ? t('回到对话', 'Resume chat') : onFirstTask
              ? editing ? t('发送草稿', 'Send draft') : t('填入示例', 'Try draft')
              : t('下一步', 'Next') }} →
          </button>
          <button type="button" class="ctrl-btn" @click="replayTour">
            ↺ {{ t('重播', 'Replay') }}
          </button>
        </div>
      </section>

      <section v-else class="guide-bar is-sandbox">
        <div class="guide-bar-copy">
          <div>
            <strong>{{ t('自由体验', 'Explore freely') }}</strong>
            <p>{{ t('切换会话、试发任务或转交验收。回复与工具调用都是示例。', 'Switch chats, send a message or try a handoff. Replies and tool calls are simulated.') }}</p>
          </div>
        </div>
        <div class="guide-bar-actions">
          <button type="button" class="ctrl-btn is-primary" @click="switchMode('guided')">
            {{ t('继续教学', 'Resume tour') }}
          </button>
        </div>
      </section>

      <!-- 1:1 Interactive Client Replica Stage -->
      <TourStage
        :key="replayId"
        ref="stage"
        v-model:draft="draft"
        :waiting="waiting[activeEmployeeId]"
        :lang="lang"
        :mode="mode"
        :device-frame="deviceFrame"
        :stage-view="stageView"
        :guided-target="guidedTarget"
        :employees="employees"
        :active-employee-id="activeEmployeeId"
        :messages-by-employee="messagesByEmployee"
        :create-modal-open="createModalOpen"
        :selected-role-id="selectedRoleId"
        :selected-preset-id="selectedPresetId"
        :streaming="streaming && activeEmployeeId === 'new-agent'"
        :stream-thinking-count="streamThinkingCount"
        :stream-tool-count="streamToolCount"
        :stream-show-reply="streamShowReply"
        :handoff-phase="handoffPhase"
        @open-create="handleOpenCreate"
        @close-create="handleCloseCreate"
        @select-role="handleSelectRole"
        @select-preset="handleSelectPreset"
        @confirm-create="handleConfirmCreate"
        @select-employee="handleSelectEmployee"
        @send-prompt="handleSendPrompt"
        @click-delivery="handleClickDelivery"
        @switch-view="handleSwitchView"
        @trigger-handoff="handleTriggerHandoff"
      />

      <!-- Act 4: Zero-Friction Download & Local Replay Conversion -->
      <TourActConvert
        :lang="lang"
        :highlighted="guidedTarget === 'act4-download'"
        :completed="isTourCompleted"
      />
    </div>
  </main>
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
  padding: 18px 0 52px;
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
.tour-hero, .hero-controls, .seg-group, .act-step, .guide-bar, .guide-bar-copy, .guide-bar-actions {
  display: flex;
  align-items: center;
}
.tour-hero, .guide-bar { justify-content: space-between; gap: 12px; }
.tour-hero h1 { margin: 0; font-size: clamp(23px, 2.4vw, 30px); font-weight: 680; line-height: 1.28; letter-spacing: -.026em; }
.tour-hero p, .guide-bar p { color: var(--an-muted); margin: 3px 0 0; font-size: 13px; line-height: 1.5; }
.hero-controls, .guide-bar-actions { gap: 8px; flex: none; }
.seg-group { background: var(--vp-c-bg-alt); border: 1px solid var(--vp-c-divider); border-radius: 12px; padding: 3px; }
.seg-btn, .ctrl-btn { border-radius: 9px; padding: 7px 13px; color: var(--an-muted); font-size: 13px; font-weight: 550; line-height: 1.45; }
.seg-btn.is-active, .ctrl-btn { color: var(--an-ink); background: var(--an-surface); box-shadow: 0 1px 3px #38220613; }
.ctrl-btn { border: 1px solid var(--an-border); min-height: 38px; }
.ctrl-btn.is-primary { background: var(--an-brand); color: var(--an-on-brand); border-color: transparent; }
.ctrl-btn:disabled { opacity: .49; cursor: not-allowed; }
.tour-page :deep(button:focus-visible), .tour-page :deep(a:focus-visible) { outline: 2px solid var(--an-brand); outline-offset: 2px; }
.act-stepper { display: flex; align-items: center; margin: 14px 0 11px; }
.act-step { gap: 9px; min-width: 0; color: var(--an-muted); font-size: 14px; line-height: 1.35; }
.act-step strong { font-weight: 550; }
.act-step:not(:last-child) { flex: 1; }
.act-step:not(:last-child)::after { content: ''; height: 1px; background: var(--vp-c-divider); flex: 1; margin: 0 18px 0 9px; }
.act-step.is-done::after { background: var(--an-brand); }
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
.act-step.is-done .act-num, .step-pill { color: var(--an-brand); background: var(--an-tonal); }
.step-pill { padding: 0 10px; flex: none; font-variant-numeric: tabular-nums; }
.guide-bar { min-height: 64px; padding: 10px 14px; margin-bottom: 12px; background: var(--an-canvas); border-radius: 14px; border: 1px solid var(--an-border); }
.guide-bar-copy { gap: 14px; font-size: 14px; line-height: 1.4; }
.guide-bar-copy strong { font-weight: 650; }
.guide-bar p { margin-top: 2px; }
@media (max-width: 890px) {
  .tour-hero { flex-wrap: wrap; }
  .guide-bar-copy { align-items: flex-start; }
}
@media (max-width: 720px) {
  .tour-page { padding: 17px 0 36px; }
  .tour-wrap { width: auto; margin: 0 12px; }
  .hero-controls { display: grid; width: 100%; grid-template-columns: 1.12fr 1fr; }
  .seg-group { min-width: 0; }
  .seg-btn { flex: 1; font-size: 12px; padding: 6px 1px; min-height: 36px; }
  .act-stepper { margin: 8px 0 9px; }
  .act-step { flex: 1; justify-content: center; flex-direction: column; font-size: 12px; gap: 4px; position: relative; padding-top: 4px; }
  .act-step:not(:last-child)::after { position: absolute; top: 17px; left: calc(50% + 18px); width: calc(100% - 36px); margin: 0; }
  .guide-bar { align-items: stretch; flex-direction: column; padding: 10px; gap: 8px; }
  .guide-bar-copy { gap: 8px; align-items: flex-start; }
  .step-pill { min-width: 0; padding: 0; background: none; height: 21px; }
  .guide-bar-actions { gap: 6px; }
  .guide-bar-actions .ctrl-btn { flex: 1; padding: 5px 2px; font-size: 12px; min-height: 40px; }
}
@media (prefers-reduced-motion: reduce) {
  .tour-page :deep(*), .tour-page :deep(*::before), .tour-page :deep(*::after) {
    transition: none !important;
    animation: none !important;
    scroll-behavior: auto !important;
  }
}
</style>
