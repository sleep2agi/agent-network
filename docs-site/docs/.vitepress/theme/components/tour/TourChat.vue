<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { TOOLS, avatarFile, hostName, type Turn, type Waiting } from './tourData'
import { TourIcon, avatarRing, type Tour } from './useTour'

const { tour } = defineProps<{ tour: Tour }>()
const { t } = tour
const self = 'tester'
const related = ref(false)
const broadcast = t('群发消息', 'Broadcast')
const attach = t('添加附件', 'Add attachment')
const voice = t('语音输入', 'Voice input')
const chooseModel = t('选择模型', 'Select model')
const zh = tour.lang === 'zh'
const chatStreamEl = ref<HTMLElement>()
const hasDraft = computed(() => !!tour.active.draft.trim())
const runtime = computed(() => TOOLS[tour.active.runtime].name)
const pending = computed(() => tour.active.turns.at(-1)?.waiting)
const waitingText = computed<Record<Waiting, string>>(() => ({
  delivered: t('已送达', 'Delivered'),
  queued: t('排队中（前方有任务正在处理）', 'Queued (another task is running ahead)'),
  starting: t('节点已收到，正在启动 ' + runtime.value + '…', 'Received by node, starting ' + runtime.value + '…'),
  thinking: t('正在思考…', 'Thinking…'),
}))
const composer = ref<HTMLTextAreaElement>()
const help = ref<HTMLDialogElement>()
const info = ref<HTMLDialogElement>()
const models = computed(() => TOOLS[tour.active.runtime].models)
const helpSteps = computed(() => [
  { title: t('先写一份草稿', 'Start with a draft'),
    body: t('点示例会填入输入框。换成自己的内容，写清希望收到的结果。', 'Choose an example to fill the message box. Edit it to describe what you want back.') },
  { title: t('确认后发送', 'Review and send'),
    body: t('点发送才会提交草稿。「发送只读检查」会直接发出检查请求。', 'Send submits your draft. “Send read-only check” sends a separate request immediately.') },
  { title: t('在这里收回复', 'Follow the same chat'),
    body: t('排队或启动时不用重复发送。回复会出现在任务下方，你可以接着追问。', 'While a task is queued or starting, you can wait here. The reply appears below your message.') },
])

watch(() => [tour.active, tour.active.turns.length, pending.value], async () => {
  await nextTick()
  const el = chatStreamEl.value
  if (el) el.scrollTop = tour.active.turns.length ? el.scrollHeight : 0
}, { immediate: true })

async function fillExample(text: string) {
  if (hasDraft.value) return
  tour.active.draft = text
  await nextTick()
  composer.value?.focus()
  composer.value?.setSelectionRange(text.length, text.length)
}

function handleEnter(event: KeyboardEvent) {
  if (tour.mobile || event.isComposing || event.keyCode === 229 || event.shiftKey) return
  event.preventDefault()
  if (event.ctrlKey || event.metaKey) {
    const input = event.target as HTMLTextAreaElement
    input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end')
    tour.active.draft = input.value
    return
  }
  tour.send()
}

// The phone client opens message actions on long press. Let scrolling cancel it.
let pressTimer: number | undefined
let pressStart: { x: number, y: number } | undefined
function cancelPress() {
  window.clearTimeout(pressTimer)
  pressTimer = undefined
  pressStart = undefined
}
function press(event: PointerEvent, turn: Turn) {
  if (!tour.mobile || !event.isPrimary) return
  cancelPress()
  pressStart = { x: event.clientX, y: event.clientY }
  pressTimer = window.setTimeout(() => {
    pressTimer = undefined
    tour.openMenu(turn, true)
  }, 500)
}
function movePress(event: PointerEvent) {
  if (!pressTimer || !pressStart) return
  if (Math.hypot(event.clientX - pressStart.x, event.clientY - pressStart.y) > 10) cancelPress()
}
onBeforeUnmount(cancelPress)
watch(() => tour.active, cancelPress)
</script>

<template>
  <section class="center-pane" :aria-label="tour.active.alias">
    <header class="chat-head">
      <button v-if="tour.mobile" type="button" class="back" data-tour-target="back-list" :aria-label="t('返回 Agent 列表', 'Back to agents')"
        @click="tour.showTab('agents')"><TourIcon name="chevron-back" /></button>
      <span class="avatar" :style="{ borderColor: avatarRing(tour.active.alias) }" aria-hidden="true"><img :src="'/network/avatars/' + avatarFile(tour.active.alias)" alt="" /></span>
      <div class="chat-meta">
        <strong>{{ tour.active.alias }}</strong>
        <small class="head-status" :class="{ busy: pending }">
          {{ pending ? waitingText[pending] : t('在线', 'Online') }}
        </small>
      </div>
      <template v-if="!tour.mobile">
        <button type="button" class="head-tool related" :aria-pressed="related" @click="related = !related">
          <TourIcon name="person-outline" :size="15" />{{ t('只看与我相关', 'Only mine') }}
        </button>
        <button type="button" class="head-tool" :aria-label="t('语音通话', 'Call')" @click="tour.explain(t('语音通话', 'Call'))"><TourIcon name="call-outline" :size="17" /></button>
      </template>
      <button type="button" class="head-tool" :aria-label="broadcast" @click="tour.explain(broadcast)"><TourIcon name="megaphone-outline" :size="18" /></button>
      <button type="button" class="head-tool" data-tour-target="chat-info" aria-haspopup="dialog"
        :aria-label="t('聊天信息', 'Chat info')" :title="t('聊天信息', 'Chat info')" @click="info?.showModal()"><TourIcon name="ellipsis-horizontal" /></button>
    </header>
    <dialog ref="info" class="starter-help" :aria-label="t('聊天信息', 'Chat info')" @keydown.tab.prevent @click.self="info?.close()">
      <div>
        <div class="modal-head">
          <h3>{{ t('聊天信息', 'Chat info') }}</h3>
          <button class="modal-close" type="button" autofocus :aria-label="t('关闭聊天信息', 'Close chat info')" @click="info?.close()">×</button>
        </div>
        <dl class="details">
          <dt>Agent</dt><dd>{{ tour.active.alias }}</dd>
          <dt>{{ t('服务器', 'Server') }}</dt><dd>{{ hostName(tour.active.host) }}</dd>
          <dt>Runtime</dt><dd>{{ runtime }}</dd>
          <dt>{{ t('模型', 'Model') }}</dt><dd>{{ tour.active.model || t('跟随宿主登录', 'Use host sign-in') }}</dd>
          <dt>{{ t('工作目录', 'Working folder') }}</dt><dd>{{ tour.active.folder || t('自动', 'Automatic') }}</dd>
          <template v-if="tour.active.autoExecute !== undefined">
            <dt>{{ t('自动执行', 'Auto-execute') }}</dt><dd>{{ tour.active.autoExecute ? t('开启', 'On') : t('关闭', 'Off') }}</dd>
          </template>
        </dl>
      </div>
    </dialog>
    <div ref="chatStreamEl" class="chat-stream" :class="{ 'is-empty': !tour.active.turns.length }">
      <div v-if="!tour.active.turns.length" class="empty-starter">
        <button type="button" class="help-toggle" data-tour-target="starter-help" aria-haspopup="dialog"
          :aria-label="t('如何发出第一条任务', 'Your first task')" @click="help?.showModal()">
          <TourIcon name="help-circle-outline" />
        </button>
        <div class="starter-icon"><TourIcon name="chatbubble-ellipses-outline" :size="24" /></div>
        <h3 :title="tour.active.alias">{{ zh ? `和 ${tour.active.alias} 聊聊` : `Chat with ${tour.active.alias}` }}</h3>
        <p aria-live="polite">
          {{ hasDraft ? t('改好后点发送，进度和回复会出现在这里。', 'Send when ready. Progress and replies will appear here.')
            : t('点一个示例填入输入框，改好后再发送。', 'Pick an example to edit, then send it when ready.') }}
        </p>
        <div v-if="!hasDraft" class="starter-chips">
          <button v-for="(sp, idx) in tour.starter" :key="sp.id" type="button"
            :data-tour-target="idx === 0 ? 'starter-chip' : undefined"
            class="starter-chip" :data-example="sp.id"
            @click="fillExample(sp.text)">
            <TourIcon :name="idx === 0 ? 'list-outline' : 'create-outline'" />
            <span>
              <strong>{{ sp.label }}</strong>
              <small>{{ sp.text }}</small>
            </span>
            <TourIcon class="chip-arrow" name="arrow-down" :size="17" />
          </button>
        </div>
        <button v-if="!hasDraft" type="button"
          class="read-only" data-tour-target="readonly-check" @click="tour.send(true)">
          <strong><TourIcon name="shield-checkmark-outline" :size="16" />
            {{ t('发送只读检查', 'Send read-only check') }}
          </strong>
          <small>{{ t('请它用 3 点回复目录和运行环境信息，不改文件。', 'Ask for three points about the folder and runtime, with no file changes.') }}</small>
        </button>
      </div>
      <div v-else class="message-list" role="log" aria-live="polite">
        <span class="history-start">{{ related ? t('只显示你参与的对话', 'Showing conversations you took part in') : t('— 聊天记录起点 —', '— Start of chat —') }}</span>
        <time class="history-time">{{ tour.active.turns[0].time || '09:41' }}</time>
        <template v-for="(turn, i) of tour.active.turns" :key="i">
          <div class="user-bubble">
            <span class="avatar" :style="{ borderColor: avatarRing(self) }" aria-hidden="true"><img :src="'/network/avatars/' + avatarFile(self)" alt="" /></span>
            <div class="bubble-meta">{{ self }} · {{ turn.time || '09:41' }}</div>
            <p>{{ turn.prompt }}</p>
          </div>
          <p v-if="turn.waiting" :data-waiting="turn.waiting" class="waiting-stage" role="status">
            {{ waitingText[turn.waiting] }}
          </p>
          <article v-else class="agent-card" @contextmenu.prevent="tour.openMenu(turn, tour.mobile)">
            <span class="avatar" :style="{ borderColor: avatarRing(tour.active.alias) }" aria-hidden="true"><img :src="'/network/avatars/' + avatarFile(tour.active.alias)" alt="" /></span>
            <div class="agent-meta">
              <span>{{ tour.active.alias }} · {{ turn.time || '09:41' }}</span>
              <button v-if="!tour.mobile" type="button" class="more" aria-haspopup="dialog"
                :data-tour-target="turn === tour.latestReply ? 'reply-menu' : undefined"
                :aria-label="t('更多操作', 'More actions')" @click="tour.openMenu(turn)"><TourIcon name="ellipsis-horizontal" :size="17" /></button>
            </div>
            <p class="agent-text" :tabindex="tour.mobile ? 0 : undefined"
              :data-tour-target="tour.mobile && turn === tour.latestReply ? 'reply-menu' : undefined"
              :aria-haspopup="tour.mobile ? 'dialog' : undefined"
              @pointerdown="press($event, turn)" @pointermove="movePress" @pointerleave="cancelPress" @pointercancel="cancelPress" @pointerup="cancelPress"
              @keydown.enter.prevent="tour.openMenu(turn)" @keydown.space.prevent="tour.openMenu(turn)">
              <template v-if="/^1\. /.test(turn.reply ?? '')">
                <span v-for="(line, n) in turn.reply?.split('\n')" :key="n" class="item">{{ (n ? '\n' : '') + line }}</span>
              </template>
              <template v-else>{{ turn.reply }}</template>
            </p>
            <blockquote class="quote">{{ self }}: {{ turn.prompt }}</blockquote>
            <section v-if="turn.vaultRequest" class="vault-card">
              <strong>{{ t('需要密钥', 'Key required') }}</strong>
              <small>Release-Ops · DEMO_RELEASE</small>
              <p>{{ t('从保险库选', 'Choose from vault') }} · {{ t('模拟授权', 'Simulated grant') }}</p>
              <button type="button" @click="turn.vaultRequest = false">
                {{ t('授权给', 'Grant to ') }}Release-Ops
              </button>
            </section>
            <p v-else-if="turn.vaultRequest === false" class="grant" role="status">{{ t('模拟授权已生效', 'Simulated grant active') }}</p>
          </article>
        </template>
      </div>
    </div>

    <form class="composer" @submit.prevent="tour.send()">
      <button v-if="tour.mobile" class="head-tool audio" type="button" :aria-label="voice" @click="tour.explain(voice)"><TourIcon name="volume-high-outline" /></button>
      <textarea ref="composer" v-model="tour.active.draft" rows="1" data-tour-target="composer"
        :placeholder="t('发消息给 ', 'Message ') + tour.active.alias + '…'"
        :aria-label="t('输入任务指令', 'Message agent')" @keydown.enter="handleEnter" />
      <div class="composer-bar">
        <button v-if="!tour.mobile || !hasDraft" class="head-tool plus" type="button" :aria-label="attach" @click="tour.explain(attach)">
          <TourIcon :name="tour.mobile ? 'add-outline' : 'add-circle-outline'" :size="tour.mobile ? 24 : 22" />
        </button>
        <div class="model-chip" :title="runtime">
          <TourIcon :name="tour.active.runtime" :size="18" />
          <span>{{ tour.active.model || chooseModel }}</span>
          <TourIcon name="chevron-down" :size="13" />
          <select v-if="models.length" v-model="tour.active.model" data-tour-target="chat-model"
            :aria-label="chooseModel" :disabled="!!pending">
            <option v-for="model in models" :key="model">{{ model }}</option>
          </select>
          <button v-else type="button" :aria-label="chooseModel + ' · ' + runtime" @click="info?.showModal()" />
        </div>
        <template v-if="!tour.mobile">
          <span class="shortcut">{{ t('Enter 发送 · Shift/Ctrl/⌘+Enter 换行', 'Enter to send · Shift/Ctrl/⌘+Enter for a new line') }}</span>
          <button class="head-tool" type="button" :aria-label="voice" @click="tour.explain(voice)"><TourIcon name="mic-outline" :size="18" /></button>
        </template>
        <button v-show="!tour.mobile || hasDraft" type="submit" data-tour-target="send-task" class="send-btn" :disabled="!hasDraft">
          <TourIcon v-if="!tour.mobile" name="arrow-up" :size="15" />{{ t('发送', 'Send') }}
        </button>
      </div>
    </form>
    <dialog ref="help" class="starter-help" aria-labelledby="tour-help-title"
      @keydown.tab.prevent @click.self="help?.close()">
      <div>
        <div class="modal-head">
          <h3 id="tour-help-title">{{ t('如何发出第一条任务', 'Your first task') }}</h3>
          <button class="modal-close" type="button" autofocus :aria-label="t('关闭', 'Close')" @click="help?.close()">×</button>
        </div>
        <div v-for="(step, i) in helpSteps" :key="i" class="help-step">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path v-if="i === 0" d="M11 4H5a2 2 0 0 0-2 2v13c0 1 .9 2 2 2h13c1.1 0 2-1 2-2v-6M16 5l3 3M9 15l4-1 9-9-3-3-9 9-1 4Z"/>
            <path v-else-if="i === 1" d="m2 9 20-7-7 20-4-9-9-4Zm9 4L22 2"/>
            <path v-else d="M8 18 3 20l1-5a8 8 0 1 1 12-1A8 8 0 0 1 8 18Zm6-1q3 0 6 2l-1-4q4-5-2-9"/>
          </svg>
          <div><strong>{{ step.title }}</strong><p>{{ step.body }}</p></div>
        </div>
      </div>
    </dialog>
  </section>
</template>

<style scoped>
.center-pane { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; container-type: inline-size; }
.chat-head, .agent-meta, .modal-head { display: flex; align-items: center; justify-content: space-between; gap: 9px; }
.chat-head { padding: 0 12px 0 16px; min-height: 60px; gap: 12px; border-bottom: 1px solid var(--an-border); }
.chat-head .avatar { width: 32px; height: 32px; }
.head-tool, .back { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 40px; height: 40px; border-radius: 12px; color: var(--an-muted); }
.head-tool.related { width: auto; gap: 5px; padding: 0 6px; font-size: 13px; }
.chat-head .back, .modal-close { min-width: 40px; min-height: 40px; font-size: 24px; color: var(--an-muted); border-radius: 50%; }
.chat-meta { flex: 1; min-width: 0; }
.chat-meta strong, .chat-meta small, .agent-meta span { display: block; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.chat-meta strong { font-size: 16px; font-weight: 600; }
.head-status, .grant { font-size: 12px; color: var(--an-green); }
.head-status.busy { color: var(--an-brand); }

.details { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 12px; margin: 14px 0; font-size: 14px; }
.details dt { color: var(--an-muted); }
.details dd { text-align: right; margin: 0; overflow-wrap: anywhere; }
.modal-head h3 { font-size: 18px; }
.chat-stream {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  scroll-padding-block: 12px;
}
.message-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 16px 34px;
  margin-top: auto;
  overflow-wrap: anywhere;
}
.agent-text, .user-bubble p { white-space: pre-wrap; }
.waiting-stage {
  margin: -8px 0 0;
  align-self: flex-end;
  font-size: 12px;
  color: var(--an-muted);
}
.chat-stream.is-empty { position: relative; padding: 18px 16px 12px; }
.empty-starter {
  width: min(100%, 444px);
  margin: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  text-align: center;
}
.starter-help svg {
  width: 20px;
  height: 20px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.75;
}
.help-toggle {
  display: grid;
  place-items: center;
  position: absolute;
  top: 6px;
  right: 6px;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  color: var(--an-muted);
}
.help-toggle:hover, .modal-close:hover { background: var(--an-tonal); color: var(--an-brand); }
.starter-icon {
  width: 46px;
  height: 46px;
  display: grid;
  place-items: center;
  margin-bottom: 4px;
  border-radius: 50%;
  color: var(--an-brand);
  background: var(--an-tonal);
}
.starter-icon svg { width: 24px; height: 24px; }
@media (max-height: 960px) {
  .desktop-window .empty-starter { gap: 6px; }
  .desktop-window .starter-chips { margin-top: 6px; }
  .desktop-window .starter-chip { padding-block: 10px; }
  .desktop-window .read-only { padding: 8px 0; }
}
.empty-starter h3 { margin: 0; font-size: 21px; font-weight: 600; line-height: 28px; max-width: 100%; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.empty-starter > p { max-width: 360px; margin: 0; color: var(--an-muted); font-size: 14px; line-height: 21px; }
.starter-chips { width: 100%; display: grid; gap: 10px; margin-top: 12px; }
.starter-chip {
  display: flex;
  gap: 12px;
  width: 100%;
  min-width: 0;
  align-items: center;
  padding: 13px 15px;
  border: 1px solid var(--an-border);
  border-radius: 18px 18px 4px 18px;
  text-align: left;
  color: var(--an-brand);
  background: var(--an-surface);
  transition: border-color .15s, background-color .15s, transform .1s;
}
.starter-chip span { display: grid; gap: 3px; flex: 1; color: var(--an-ink); overflow-wrap: anywhere; }
.starter-chip strong, .read-only strong, .help-step strong { font-size: 15px; line-height: 21px; font-weight: 600; }
.starter-chip small, .read-only small, .help-step p { color: var(--an-muted); font-size: 13px; line-height: 19px; }
.starter-chip .chip-arrow { width: 17px; color: var(--an-muted); }
.starter-chip:is(:hover, :focus-visible, :active) { background: var(--an-tonal); border-color: var(--an-brand); }
.starter-chip:active { transform: scale(.985); }
.read-only { display: grid; gap: 5px; padding: 12px 0; color: var(--an-brand); }
.read-only strong { display: flex; gap: 6px; align-items: center; justify-content: center; }
.read-only svg { width: 16px; height: 16px; }
.read-only:hover strong { text-decoration: underline; text-underline-offset: 3px; }
.starter-help {
  width: min(392px, 100% - 32px);
  max-height: calc(100dvh - 32px);
  margin: auto;
  padding: 0;
  color: var(--an-ink);
  background: var(--an-panel);
  border: 1px solid var(--an-border);
  border-radius: 16px;
  box-shadow: 0 12px 52px #100a0629;
}
.starter-help::backdrop { background: rgb(12 9 7 / 54%); }
.starter-help > div { padding: 16px; }
.help-step { display: flex; align-items: flex-start; gap: 12px; margin-top: 20px; }
.help-step svg { color: var(--an-brand); margin-top: 2px; }
.help-step p { margin: 4px 0 0; }
.history-start, .history-time { align-self: center; font-size: 11px; color: var(--an-muted); }
.history-start { margin: 6px 0 10px; }
.history-time { background: var(--an-chrome); padding: 0 8px; border-radius: 12px; }
.user-bubble, .agent-card { position: relative; width: fit-content; min-width: 0; max-width: min(84%, 100% - 44px); }
.user-bubble { align-self: flex-end; margin-right: 44px; }
.agent-card { margin-left: 44px; }
.desktop-window .agent-card { max-width: min(84%, 100% - 86px); }
.desktop-window .quote { width: min(100cqw - 128px, 530px); max-width: 100%; }
.agent-text, .agent-meta { width: fit-content; max-width: 100%; }

.message-list .avatar { position: absolute; top: 0; }
.user-bubble .avatar { right: -44px; }
.agent-card .avatar { left: -44px; }
.bubble-meta, .agent-meta { font-size: 11px; line-height: 16px; color: var(--an-muted); margin-bottom: 3px; }
.bubble-meta { text-align: right; }
.agent-meta span { min-width: 0; }
.agent-meta { position: relative; }
.desktop-window .agent-meta { padding-right: 44px; }
.more { position: absolute; right: 0; top: -8px; width: 34px; height: 28px; border-radius: 10px; color: var(--an-muted); display: grid; place-items: center; }
.agent-card:not(:hover, :focus-within) .more:not(.is-hotspot) { opacity: 0; }
.more:hover, .head-tool:is(:hover, [aria-pressed=true]) { color: var(--an-brand); background: var(--an-tonal); }
.agent-text, .user-bubble p { font-size: 14px; line-height: 1.5; background: color-mix(in srgb, var(--an-surface) 66%, transparent); margin: 0; border-radius: 18px; padding: 13px 16px; }
.user-bubble p { background: var(--an-user-bubble); }
.agent-text .item { display: block; padding-left: 24px; text-indent: -20px; white-space: normal; }
.quote { width: 0; min-width: 100%; margin: 4px 0 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding-left: 8px; border-left: 2px solid var(--an-border); font-size: 12px; color: var(--an-muted); }
.vault-card { padding: 14px; display: grid; gap: 6px; background: var(--an-surface); margin-top: 10px; border-radius: 12px; font-size: 14px; }
.vault-card small, .vault-card p { color: var(--an-muted); margin: 0; font-size: 12px; }
.vault-card button { padding: 11px; color: var(--an-on-brand); background: var(--an-brand); border-radius: 9px; }
.composer {
  position: relative; display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px;
  margin: 0 12px 12px; padding: 11px 14px 9px; border-radius: 16px;
  background: color-mix(in srgb, var(--an-surface) 68%, transparent); box-shadow: 0 1px 3px #2616051f;
}
.composer::before { content: ''; position: absolute; top: -4px; left: calc(50% - 18px); height: 3px; width: 36px; border-radius: 4px; background: var(--an-border); }
.composer:focus-within { box-shadow: 0 0 0 1px var(--an-brand); }
.composer textarea {
  width: 100%; min-width: 0; min-height: 23px; max-height: 105px; field-sizing: content;
  resize: none; border: 0; padding: 0 1px; outline: none; background: transparent;
  color: var(--an-ink); font: inherit; font-size: 14px; line-height: 22px;
}
.composer textarea::placeholder { color: var(--an-muted); text-overflow: ellipsis; }
.composer-bar, .model-chip, .send-btn { display: flex; align-items: center; gap: 10px; }
.composer-bar { min-width: 0; }
.composer-bar .head-tool { width: 30px; height: 34px; }
.model-chip { position: relative; min-width: 0; gap: 6px; width: fit-content; max-width: 46%; margin-right: auto; font-size: 13px; padding: 6px 10px; border-radius: 20px; background: var(--an-chrome); }
.model-chip span { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.model-chip select, .model-chip button { position: absolute; inset: 0; width: 100%; cursor: pointer; opacity: 0; }
.model-chip:focus-within { outline: 2px solid var(--an-brand); }
.shortcut { font-size: 10px; color: var(--an-muted); text-align: right; }
.send-btn { flex: none; justify-content: center; gap: 6px; padding: 0 16px; min-height: 32px; border-radius: 20px; background: var(--an-brand); color: var(--an-on-brand); font-size: 13px; font-weight: 600; }
.send-btn:disabled { color: var(--an-muted); background: var(--an-chrome); cursor: not-allowed; }
@container (max-width: 595px) { .shortcut, .head-tool.related { display: none; } }
@container (max-width: 414px) {
  .chat-stream.is-empty { padding: 35px 16px 10px; }
  .starter-chip { padding: 12px 14px; gap: 10px; }
  .starter-chips { margin-top: 6px; }
  .read-only { padding: 8px 0; }
  .empty-starter { gap: 6px; }
}
@container (max-width: 344px) {
  .starter-icon { display: none; }
  .empty-starter h3 { font-size: 18px; line-height: 24px; }
  .empty-starter > p { font-size: 13px; line-height: 18px; }
  .starter-chip { padding: 7px 9px; gap: 7px; }
  .starter-chip small, .read-only small { font-size: 12px; line-height: 17px; }
  .starter-chips { gap: 8px; }
}
.mobile-shell .chat-head { padding: 0 8px; gap: 5px; min-height: 57px; }
.mobile-shell .chat-head .avatar { margin-inline: -1px 3px; }
.mobile-shell .chat-meta strong { font-size: 17px; }
.mobile-shell .agent-text { -webkit-touch-callout: none; user-select: none; background: var(--an-surface); }
.mobile-shell .message-list { padding: 12px 16px 26px; }
.mobile-shell .composer {
  margin: 0; padding: 0 8px 4px; gap: 4px 0;
  border-radius: 20px 20px 0 0; background: var(--an-surface);
  grid-template-columns: auto minmax(0, 1fr) auto;
}
.mobile-shell .composer::before { grid-area: 2/1/3/4; position: static; height: auto; width: auto; border-radius: 22px; background: var(--an-chrome); }
.mobile-shell .composer-bar { display: contents; }
.mobile-shell .model-chip { grid-area: 1/1/2/4; max-width: 100%; background: none; padding: 0 8px; min-height: 44px; }
.mobile-shell .composer textarea { grid-area: 2/2/3/3; padding: 12px 4px; min-height: 48px; font-size: 16px; align-self: center; }
.mobile-shell .audio { grid-area: 2/1/3/2; }
.mobile-shell .plus, .mobile-shell .send-btn { grid-area: 2/3/3/4; }
.mobile-shell .head-tool, .mobile-shell .send-btn { height: 44px; align-self: center; width: auto; min-width: 44px; }
.mobile-shell .send-btn { margin-right: 2px; }
</style>
