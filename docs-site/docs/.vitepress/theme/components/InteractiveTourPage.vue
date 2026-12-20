<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import TourStage from './tour/TourStage.vue'
import TourActConvert from './tour/TourActConvert.vue'
import {
  ACT2_STREAM_TEMPLATE,
  GUIDED_STEPS,
  INITIAL_EMPLOYEES,
  INITIAL_MESSAGES,
  MODEL_PRESETS,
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
const hasCreatedEmployee = ref(false)

const streaming = ref(false)
const streamThinkingCount = ref(0)
const streamToolCount = ref(0)
const streamShowReply = ref(false)
const handoffPhase = ref<'idle' | 'dispatching' | 'reviewing' | 'done'>('idle')

const timers: number[] = []
function later(ms: number, fn: () => void) {
  const id = window.setTimeout(fn, ms)
  timers.push(id)
  return id
}
function clearTimers() {
  while (timers.length) {
    const id = timers.pop()
    if (id !== undefined) window.clearTimeout(id)
  }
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
const guidedTarget = computed(() => (mode.value === 'guided' ? currentStep.value.target : null))
const isTourCompleted = computed(() => stepIndex.value === GUIDED_STEPS.length - 1 || handoffPhase.value === 'done')

function ensureCreatedEmployee(status: TourEmployee['status'] = 'online') {
  const existing = employees.value.find((e) => e.id === 'new-agent')
  if (existing) {
    existing.status = status
    hasCreatedEmployee.value = true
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
  hasCreatedEmployee.value = true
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
  const created = ensureCreatedEmployee('connecting')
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

  if (mode.value === 'guided' && stepIndex.value <= 2) {
    stepIndex.value = 3
  }
}

function handleSelectEmployee(id: string) {
  activeEmployeeId.value = id
  stageView.value = 'chat'
}

function handleSendPrompt(promptText: string) {
  clearTimers()
  const empId = activeEmployeeId.value
  const emp = employees.value.find((e) => e.id === empId)
  if (!emp) return

  const list = messagesByEmployee.value[empId] ?? []
  const isAct2Flow = empId === 'new-agent' && !list.some((m) => m.id === 'act2-reply')

  const userMsg: ChatMessage = {
    id: `u-${Date.now()}`,
    sender: 'user',
    author: t('你', 'You'),
    time: '09:41',
    textZh: promptText,
    textEn: promptText,
  }

  if (isAct2Flow) {
    emp.status = 'working'
    streaming.value = true
    streamThinkingCount.value = 1
    streamToolCount.value = 0
    streamShowReply.value = false

    const replyMsg: ChatMessage = {
      id: 'act2-reply',
      sender: 'agent',
      author: emp.alias,
      time: '09:41',
      textZh: ACT2_STREAM_TEMPLATE.replyZh,
      textEn: ACT2_STREAM_TEMPLATE.replyEn,
      thinkingZh: ACT2_STREAM_TEMPLATE.thinkingZh,
      thinkingEn: ACT2_STREAM_TEMPLATE.thinkingEn,
      tools: ACT2_STREAM_TEMPLATE.tools,
      delivery: ACT2_STREAM_TEMPLATE.delivery,
    }
    messagesByEmployee.value[empId] = [...list, userMsg, replyMsg]

    later(180, () => {
      streamThinkingCount.value = 2
      streamToolCount.value = 1
    })
    later(380, () => {
      streamThinkingCount.value = 3
      streamToolCount.value = 2
    })
    later(620, () => {
      streamToolCount.value = 3
      streamShowReply.value = true
      streaming.value = false
      emp.status = 'online'
      emp.usage24h = '48K'
      if (mode.value === 'guided' && stepIndex.value <= 3) {
        stepIndex.value = 4
      }
    })
  } else {
    // Free Sandbox ad-hoc reply
    emp.status = 'working'
    const replyMsg: ChatMessage = {
      id: `a-${Date.now()}`,
      sender: 'agent',
      author: emp.alias,
      time: '09:42',
      textZh: `已收到指令「${promptText.slice(0, 42)}」。在自由沙盒模式下，你可以随时切换员工、查看右侧名片与规则，或进入协同作战台演练跨员工接力。`,
      textEn: `Received "${promptText.slice(0, 48)}". In Free Explore mode you can switch teammates, inspect profiles/rules, or run War Room relays anytime.`,
      thinkingZh: ['解析指令意图并核对本机仓库上下文…', '生成安全只读答复建议。'],
      thinkingEn: ['Parsing request against local workspace context…', 'Drafting concise response.'],
    }
    messagesByEmployee.value[empId] = [...list, userMsg]
    later(300, () => {
      messagesByEmployee.value[empId] = [...(messagesByEmployee.value[empId] ?? []), replyMsg]
      emp.status = 'online'
    })
  }
}

function handleClickDelivery() {
  if (mode.value === 'guided' && stepIndex.value === 4) {
    stepIndex.value = 5
    return
  }
  stageView.value = 'warroom'
}

function handleSwitchView(view: StageView) {
  stageView.value = view
  if (view === 'warroom' && mode.value === 'guided' && (stepIndex.value === 4 || stepIndex.value === 5)) {
    stepIndex.value = 6
  }
}

function handleTriggerHandoff() {
  clearTimers()
  ensureCreatedEmployee('online')
  const reviewer = employees.value.find((e) => e.id === 'qa-design')
  handoffPhase.value = 'dispatching'

  later(260, () => {
    handoffPhase.value = 'reviewing'
    if (reviewer) reviewer.status = 'reviewing'
  })

  later(720, () => {
    handoffPhase.value = 'done'
    if (reviewer) reviewer.status = 'done'

    const targetList = messagesByEmployee.value['new-agent'] ?? []
    if (!targetList.some((m) => m.id === 'act3-receipt')) {
      messagesByEmployee.value['new-agent'] = [
        ...targetList,
        {
          id: 'act3-receipt',
          sender: 'system',
          author: 'QA-Design',
          time: '09:42',
          receiptBadgeZh: '协同回执闭环 · QA-Design 验收通过',
          receiptBadgeEn: 'Closed-Loop Receipt · Signed off by QA-Design',
          textZh: '已完成 PR #4435 桌面（1440×900）与手机（390×844）走查，6/6 回归通过，可直接合并发布。',
          textEn: 'Verified PR #4435 across desktop (1440×900) and mobile (390×844) with 6/6 checks green. Ready to ship.',
        },
      ]
    }
    if (mode.value === 'guided' && stepIndex.value <= 6) {
      stepIndex.value = 7
    }
  })
}

function hydrateStateForStep(idx: number) {
  clearTimers()
  const clamped = Math.max(0, Math.min(GUIDED_STEPS.length - 1, idx))
  stepIndex.value = clamped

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
      {
        id: 'act2-reply',
        sender: 'agent',
        author: created.alias,
        time: '09:41',
        textZh: ACT2_STREAM_TEMPLATE.replyZh,
        textEn: ACT2_STREAM_TEMPLATE.replyEn,
        thinkingZh: ACT2_STREAM_TEMPLATE.thinkingZh,
        thinkingEn: ACT2_STREAM_TEMPLATE.thinkingEn,
        tools: ACT2_STREAM_TEMPLATE.tools,
        delivery: ACT2_STREAM_TEMPLATE.delivery,
      },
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
  if (clamped === 6) {
    stageView.value = 'warroom'
    handoffPhase.value = 'idle'
    const reviewer = employees.value.find((e) => e.id === 'qa-design')
    if (reviewer) reviewer.status = 'online'
    return
  }
  // clamped === 7 (Act 4)
  stageView.value = 'warroom'
  handoffPhase.value = 'done'
  const reviewer = employees.value.find((e) => e.id === 'qa-design')
  if (reviewer) reviewer.status = 'done'
}

function jumpToAct(act: 1 | 2 | 3 | 4) {
  const firstStepOfAct = GUIDED_STEPS.findIndex((s) => s.act === act)
  if (firstStepOfAct >= 0) hydrateStateForStep(firstStepOfAct)
}

function replayTour() {
  clearTimers()
  mode.value = 'guided'
  stageView.value = 'chat'
  stepIndex.value = 0
  employees.value = INITIAL_EMPLOYEES.map((e) => ({ ...e }))
  activeEmployeeId.value = 'architect'
  messagesByEmployee.value = cloneInitialMessages()
  createModalOpen.value = false
  hasCreatedEmployee.value = false
  streaming.value = false
  streamThinkingCount.value = 0
  streamToolCount.value = 0
  streamShowReply.value = false
  handoffPhase.value = 'idle'
}

function switchMode(next: TourMode) {
  mode.value = next
  if (next === 'sandbox' && !hasCreatedEmployee.value) {
    ensureCreatedEmployee('online')
  }
}
</script>

<template>
  <main class="tour-page" :data-tour-lang="lang">
    <div class="tour-wrap">
      <!-- Compact Hero Header -->
      <header class="tour-hero">
        <div class="hero-copy">
          <span class="hero-kicker">
            {{ t('免登录 · 免配 Key · 1:1 客户端模拟交互教程', 'No Sign-In · No API Key · 1:1 Interactive Client Replica') }}
          </span>
          <h1>{{ t('3 分钟亲手体验 ANet 多数字员工协作', 'Experience ANet Multi-Agent Collaboration Live') }}</h1>
          <p>
            {{
              t(
                '不是静态截图轮播——直接在浏览器内真实点击，从 30 秒招入首位数字员工、观看实时 Thinking 思考流与交付卡片，到协同作战台跨员工接力闭环。',
                'Not a static slideshow — click through a real browser replica from hiring your first digital teammate and streaming Thinking/tool calls to multi-agent War Room handoffs.',
              )
            }}
          </p>
        </div>

        <!-- Mode & Device Controls -->
        <div class="hero-controls">
          <div class="seg-group" role="group" :aria-label="t('切换体验模式', 'Switch interaction mode')">
            <button
              type="button"
              data-tour-mode="guided"
              :class="['seg-btn', { 'is-active': mode === 'guided' }]"
              @click="switchMode('guided')"
            >
              {{ t('手把手模拟点击教学', 'Guided Click-Through') }}
            </button>
            <button
              type="button"
              data-tour-mode="sandbox"
              :class="['seg-btn', { 'is-active': mode === 'sandbox' }]"
              @click="switchMode('sandbox')"
            >
              {{ t('自由点击体验', 'Free Sandbox') }}
            </button>
          </div>

          <div class="seg-group" role="group" :aria-label="t('切换客户端视图', 'Switch client viewport')">
            <button
              type="button"
              data-tour-frame="desktop"
              :class="['seg-btn', { 'is-active': deviceFrame === 'desktop' }]"
              @click="deviceFrame = 'desktop'"
            >
              {{ t('桌面客户端窗口', 'Desktop Window') }}
            </button>
            <button
              type="button"
              data-tour-frame="mobile"
              :class="['seg-btn', { 'is-active': deviceFrame === 'mobile' }]"
              @click="deviceFrame = 'mobile'"
            >
              {{ t('手机客户端视图', 'Mobile View') }}
            </button>
          </div>
        </div>
      </header>

      <!-- 4-Act Stepper -->
      <nav class="act-stepper" :aria-label="t('四幕教学进度', '4-act walkthrough progress')">
        <button
          v-for="item in TOUR_ACTS"
          :key="item.act"
          type="button"
          :class="['act-step', { 'is-current': currentAct === item.act, 'is-done': currentAct > item.act }]"
          @click="jumpToAct(item.act)"
        >
          <span class="act-num">{{ currentAct > item.act ? '✓' : item.act }}</span>
          <span class="act-text">
            <strong>{{ zh ? item.shortZh : item.shortEn }}</strong>
            <small>{{ zh ? item.titleZh : item.titleEn }}</small>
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
            <strong>{{ zh ? currentStep.titleZh : currentStep.titleEn }}</strong>
            <p>{{ zh ? currentStep.hintZh : currentStep.hintEn }}</p>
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
            @click="hydrateStateForStep(stepIndex + 1)"
          >
            {{ t('下一步', 'Next') }} →
          </button>
          <button type="button" class="ctrl-btn" @click="replayTour">
            ↺ {{ t('重播', 'Replay') }}
          </button>
        </div>
      </section>

      <section v-else class="guide-bar is-sandbox">
        <div class="guide-bar-copy">
          <span class="step-pill sandbox">{{ t('自由沙盒模式', 'Free Sandbox') }}</span>
          <div>
            <strong>{{ t('窗口内所有按钮均可自由点击体验', 'Every control inside the window is unlocked') }}</strong>
            <p>
              {{
                t(
                  '你可以自由切换员工会话、发任意消息测试思考流、点开右侧「名片 / 规则」、新建员工，或切到「协同作战台」演练接力派单。',
                  'Switch conversations, send custom prompts, inspect right-rail profiles/rules, add agents, or run War Room relays freely.',
                )
              }}
            </p>
          </div>
        </div>
        <div class="guide-bar-actions">
          <button type="button" class="ctrl-btn is-primary" @click="replayTour">
            {{ t('回到手把手教学', 'Back to Guided Tour') }}
          </button>
        </div>
      </section>

      <!-- 1:1 Interactive Client Replica Stage -->
      <TourStage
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
        :streaming="streaming"
        :stream-thinking-count="streamThinkingCount"
        :stream-tool-count="streamToolCount"
        :stream-show-reply="streamShowReply"
        :handoff-phase="handoffPhase"
        :has-created-employee="hasCreatedEmployee"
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
  padding: 38px 0 64px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
}
.tour-wrap {
  width: min(1220px, 94%);
  margin: 0 auto;
}
.tour-hero {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 18px 24px;
  padding-bottom: 18px;
}
.hero-copy {
  max-width: 68ch;
  min-width: 0;
}
.hero-kicker {
  display: inline-flex;
  padding: 4px 11px;
  border-radius: 999px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-size: 12px;
  font-weight: 650;
}
.tour-hero h1 {
  margin: 10px 0 8px;
  font-size: clamp(26px, 3.2vw, 38px);
  line-height: 1.18;
  font-weight: 750;
  letter-spacing: -0.025em;
}
.tour-hero p {
  margin: 0;
  font-size: 15px;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}
.hero-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  max-width: 100%;
}
.seg-group {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
  max-width: 100%;
}
.seg-btn {
  border: 0;
  border-radius: 8px;
  padding: 7px 12px;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
}
.seg-btn.is-active {
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.12);
}

/* 4-Act Stepper */
.act-stepper {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}
.act-step {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 12px;
  border-radius: 13px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
  color: var(--vp-c-text-1);
  text-align: left;
  cursor: pointer;
  min-width: 0;
  transition: border-color 0.15s, background-color 0.15s;
}
.act-step.is-current {
  border-color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-soft) 60%, var(--vp-c-bg));
}
.act-step.is-done {
  border-color: rgba(16, 185, 129, 0.4);
}
.act-num {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 750;
  flex-shrink: 0;
}
.act-step.is-current .act-num {
  background: var(--vp-c-brand-1);
  border-color: var(--vp-c-brand-1);
  color: #fff;
}
.act-step.is-done .act-num {
  background: #10b981;
  border-color: #10b981;
  color: #fff;
}
.act-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.act-text strong {
  font-size: 13px;
  line-height: 1.25;
}
.act-text small {
  font-size: 11.5px;
  color: var(--vp-c-text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Guided Callout Bar */
.guide-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px 16px;
  padding: 13px 16px;
  margin-bottom: 16px;
  border-radius: 14px;
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 35%, var(--vp-c-divider));
  background: color-mix(in srgb, var(--vp-c-brand-soft) 45%, var(--vp-c-bg));
}
.guide-bar.is-sandbox {
  border-color: var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}
.guide-bar-copy {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  min-width: 0;
  flex: 1;
}
.step-pill {
  padding: 3px 9px;
  border-radius: 999px;
  background: #195ed0;
  color: #fff;
  font-size: 11.5px;
  font-weight: 700;
  flex-shrink: 0;
  margin-top: 2px;
}
.step-pill.sandbox {
  background: #0d9488;
}
.guide-bar-copy strong {
  display: block;
  font-size: 14px;
  line-height: 1.35;
}
.guide-bar-copy p {
  margin: 2px 0 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--vp-c-text-2);
}
.guide-bar-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.ctrl-btn {
  padding: 7px 13px;
  border-radius: 9px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 12.5px;
  font-weight: 650;
  cursor: pointer;
}
.ctrl-btn.is-primary {
  background: #195ed0;
  border-color: #195ed0;
  color: #fff;
}
.ctrl-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

@media (max-width: 900px) {
  .act-stepper {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 680px) {
  .guide-bar {
    flex-direction: column;
    align-items: stretch;
  }
  .guide-bar-actions {
    width: 100%;
  }
  .guide-bar-actions .ctrl-btn {
    flex: 1 1 0;
    text-align: center;
  }
}
@media (max-width: 560px) {
  .tour-page {
    padding: 18px 0 42px;
  }
  .tour-wrap {
    width: auto;
    margin-inline: 14px;
  }
  .act-stepper {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .act-text small {
    white-space: normal;
  }
  .guide-bar-copy {
    flex-direction: column;
    gap: 6px;
  }
  .seg-group {
    width: 100%;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .seg-btn {
    padding: 7px 6px;
    font-size: 12px;
    text-align: center;
  }
}
</style>
