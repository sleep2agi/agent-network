<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import TourChat from './TourChat.vue'
import TourCreate from './TourCreate.vue'
import { CHAT_TOOLS, DESKTOP_TABS, HOSTS, MOBILE_TABS, TOOLS, avatarFile, hostName, suggestName, type Agent } from './tourData'
import { TourIcon, avatarRing, type Tour } from './useTour'

const { tour } = defineProps<{ tour: Tour }>()
const { t } = tour
const tabs = computed(() => tour.mobile ? MOBILE_TABS : DESKTOP_TABS)
const schedule = { label: t('定时任务', 'Schedules'), icon: 'time' }
const navigation = {
  agents: { label: t('Agent', 'Agents'), icon: 'people' },
  tasks: { label: t('任务', 'Tasks'), icon: 'list' },
  scheduled: schedule,
  messages: { label: t('消息', 'Messages'), icon: 'newspaper' },
  server: { label: t('服务器', 'Server'), icon: 'server' },
  org: { label: t('组织', 'Org'), icon: 'git-network' },
  studio: { label: t('协同作战台', 'Studio'), icon: 'pulse' },
  settings: { label: t('设置', 'Settings'), icon: 'settings' },
}
const filters = { all: t('全部', 'All'), unread: t('未读', 'Unread'), working: t('进行中', 'In progress') }
const working = (a: Agent) => a.turns.some(turn => turn.waiting)
const status = (a: Agent) => working(a) ? t('工作中', 'Working') : t('在线', 'Online')
const visibleAgents = computed(() => tour.agents.filter(agent => tour.filter === 'all'
  || (tour.filter === 'unread' ? agent.unread > 0 : working(agent))))
const grouping = ref<'name' | 'server' | 'flat'>('name')
const groupLabels = { name: t('名称前缀', 'Prefix'), server: t('服务器', 'Server'), flat: t('不分组', 'None') }
const folded = ref(new Set<string>())
function groupKey(a: Agent) {
  if (grouping.value === 'flat') return ''
  if (grouping.value === 'server') return hostName(a.host)
  const prefix = a.alias.split(/[-_]/)[0]
  return prefix && prefix !== a.alias ? prefix : a.alias.slice(0, 2)
}
const groups = computed(() => {
  const byKey = new Map<string, Agent[]>()
  for (const agent of visibleAgents.value) {
    const key = groupKey(agent)
    if (!byKey.has(key)) byKey.set(key, [])
    byKey.get(key)!.push(agent)
  }
  return [...byKey]
})
watch(grouping, () => folded.value.clear())
const announcement = t('群发消息', 'Broadcast')
function zoom() {
  if (document.fullscreenElement) return document.exitFullscreen()
  const unavailable = () => tour.explain(t('全屏', 'Full screen'))
  if (!stageRoot.value?.requestFullscreen) return unavailable()
  stageRoot.value.requestFullscreen().catch(unavailable)
}
const inspector = ref<typeof CHAT_TOOLS[number]>()
const tools = {
  tasks: { label: t('任务', 'Tasks'), icon: 'checkbox' },
  schedules: schedule,
  rules: { label: t('规则', 'Rules'), icon: 'book' },
  skills: { label: t('技能', 'Skills'), icon: 'sparkles' },
  files: { label: t('文件', 'Files'), icon: 'folder' },
  logs: { label: t('日志', 'Logs'), icon: 'document-text' },
}
const board = [
  { label: t('需求池', 'Backlog'), name: '#104 · ' + t('核对发布清单', 'Review launch checklist'), agent: 'QA-Design' },
  { label: t('进行中', 'In progress'), name: '#103 · ' + t('准备发布简报', 'Prepare launch brief'), agent: 'Architect' },
  { label: t('完成', 'Done'), name: '#102 · ' + t('确认发布时间', 'Set launch date'), agent: 'Release-Ops' },
  { label: t('废弃', 'Abandoned') },
]
const assigned = computed(() => board.find(item => item.agent === tour.active.alias))
const projectTasks = ref(false)
watch(() => tour.active, () => { projectTasks.value = false })
const overlay = ref<HTMLElement>()
let opener: HTMLElement | null = null
watch(() => [tour.menu, tour.picking], async ([menu], previous) => {
  if (!menu) {
    if (opener?.isConnected) opener.focus({ preventScroll: true })
    opener = null
    return
  }
  if (!previous[0]) opener = document.activeElement as HTMLElement
  await nextTick()
  overlay.value?.querySelector<HTMLElement>('input, [data-tour-target="forward"]')?.focus({ preventScroll: true })
})
function cycleFocus(event: KeyboardEvent) {
  const fields = overlay.value?.querySelectorAll<HTMLElement>('button, input')
  if (!fields?.length) return
  const first = fields[0], last = fields[fields.length - 1]
  if (document.activeElement === (event.shiftKey ? first : last)) {
    event.preventDefault()
    ;(event.shiftKey ? last : first).focus()
  }
}
function armOverlayTap() {
  tour.ignoreReleaseClick = false
}
function guardReleaseClick(event: MouseEvent) {
  if (!tour.ignoreReleaseClick) return
  tour.ignoreReleaseClick = false
  if (event.isTrusted) {
    event.preventDefault()
    event.stopPropagation()
  }
}

// A single ring follows real button bounds, including within the scrolling sheet.
const stageRoot = ref<HTMLElement>()
const spotlight = ref<HTMLElement>()
let observer: ResizeObserver | undefined
let target: HTMLElement | null = null
function positionSpotlight() {
  const el = spotlight.value
  const root = stageRoot.value
  if (!el || !root) return
  const active = tour.guided && tour.target
    ? root.querySelector<HTMLElement>('[data-tour-target="' + tour.target + '"]') : null
  if (active !== target) {
    observer?.disconnect()
    observer?.observe(root)
    target?.classList.remove('is-hotspot')
    target = active
    // The online action or a wrapped line can move a centered chip without resizing it.
    if (active) {
      observer?.observe(active)
      const content = active.closest('.empty-starter, .message-list, .create-form, .roster, .menu-card')
      if (content) observer?.observe(content)
    }
  }
  if (!active) {
    el.hidden = true
    return
  }
  active.classList.add('is-hotspot')
  const rect = active.getBoundingClientRect()
  const frame = root.getBoundingClientRect()
  const pane = active.closest('.chat-stream, .create-pane, .roster-list, .menu-card')?.getBoundingClientRect() ?? frame
  if (!rect.width || rect.top < pane.top - 1 || rect.bottom > pane.bottom + 1) {
    el.hidden = true
    return
  }
  el.hidden = false
  Object.assign(el.style, {
    top: rect.top - frame.top - 3 + 'px', left: rect.left - frame.left - 3 + 'px',
    width: rect.width + 6 + 'px', height: rect.height + 6 + 'px',
    borderRadius: getComputedStyle(active).borderRadius,
  })
}
onMounted(() => {
  observer = new ResizeObserver(positionSpotlight)
  if (stageRoot.value) observer.observe(stageRoot.value)
  positionSpotlight()
})
onBeforeUnmount(() => observer?.disconnect())
watch(() => [tour.guided, tour.target, tour.frame, tour.active, tour.createStep, tour.picking,
  tour.filter, tour.form.runtime, tour.form.host, tour.matches, grouping.value, folded.value.size], async () => {
  if (tour.guided && tour.target === 'open-agent' && tour.destination) folded.value.delete(groupKey(tour.destination))
  await nextTick()
  positionSpotlight()
  if (!target || tour.target === 'add-employee') return
  // A sticky submit button already has its own place. Scrolling it also shifts
  // the form under the phone header and hides the current wizard step.
  if (target.closest('footer')) {
    const rect = target.getBoundingClientRect()
    if (rect.bottom > window.innerHeight || rect.top < 64) stageRoot.value?.scrollIntoView({ block: 'nearest' })
  } else target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
})

// The guide activates the same control as a manual click. Only the phone gesture,
// a suggested name, and page navigation need their own accessibility shortcuts.
function advance() {
  if (tour.target === 'read-reply') return tour.jump(4)
  if (tour.target === 'reply-menu' && tour.mobile) {
    if (tour.latestReply) tour.openMenu(tour.latestReply)
    return
  }
  if (tour.target === 'node-name') {
    if (!tour.form.name.trim()) {
      tour.form.name = suggestName(tour.form.runtime, tour.agents)
      tour.form.edited = true
    }
    tour.form.touched = true
    target?.focus()
    return
  }
  if (tour.target === 'composer') {
    target?.focus()
    return
  }
  if (tour.target === 'reset-search') {
    tour.search = ''
    return
  }
  target?.click()
}
defineExpose({ advance })
</script>

<template>
  <div ref="stageRoot" class="stage-outer" :class="'frame-' + tour.frame" @scroll.capture="positionSpotlight" @toggle.capture="positionSpotlight">
    <div :class="tour.mobile ? 'mobile-shell' : 'desktop-window'" role="region"
      :aria-label="tour.mobile ? t('ANet 手机客户端模拟视图', 'ANet mobile simulator') : t('ANet 桌面客户端模拟窗口', 'ANet desktop simulator')">
      <TourCreate v-if="tour.mobile && tour.createStep" :tour="tour" />
      <template v-else>
        <nav v-if="!tour.mobile || !tour.showingChat" :inert="!!tour.menu || tour.createStep === 'creating'" class="navigation"
          :aria-label="t('客户端导航栏', 'Client navigation')">
          <img v-if="!tour.mobile" src="/network/mark.svg" alt="ANet" />
          <template v-for="key in tabs" :key="key">
            <div v-if="key === 'settings' && !tour.mobile" class="rail-bottom">
              <button type="button" :aria-label="t('切换引导教学', 'Toggle guide')" @click="tour.guided = !tour.guided"><TourIcon name="help-circle-outline" :size="18" /></button>
              <button type="button" :aria-label="t('切换全屏', 'Toggle full screen')" @click="zoom"><TourIcon name="expand-outline" :size="18" /></button>
              <span class="account" :title="t('示例账号', 'Demo account')">T</span>
            </div>
            <button type="button" :title="navigation[key].label" :aria-label="navigation[key].label"
              :data-tour-target="'nav-' + key" :aria-pressed="tour.tab === key" @click="tour.showTab(key)">
              <TourIcon :name="navigation[key].icon + (tour.tab === key ? '' : '-outline')" :size="tour.mobile ? 23 : 22" />
              <span v-if="tour.mobile">{{ navigation[key].label }}</span>
            </button>
          </template>
          <small v-if="!tour.mobile">{{ t('演示', 'DEMO') }}</small>
        </nav>

        <template v-if="tour.tab === 'agents'">
          <aside v-if="!tour.mobile || tour.list" class="roster" :inert="!!tour.menu || tour.createStep === 'creating'" :aria-label="t('Agent 列表', 'Agent list')">
            <header>
              <button v-if="tour.mobile" type="button" class="account" :aria-label="t('示例账号', 'Demo account')" @click="tour.showTab('settings')">T</button>
              <span class="count">{{ tour.agents.length }} {{ tour.mobile ? t('个', 'agents') : t('个 agent', 'agents') }}</span>
              <button type="button" class="broadcast" :aria-label="announcement" @click="tour.explain(announcement)"><TourIcon name="megaphone-outline" :size="18" /></button>
              <div class="roster-actions">
                <label class="group-by">
                  {{ tour.mobile ? '' : t('分组 · ', 'Group · ') }}{{ groupLabels[grouping] }} <TourIcon v-if="tour.mobile" name="chevron-down" :size="12" />
                  <select v-model="grouping" :aria-label="t('分组方式', 'Group agents by')">
                    <option v-for="(label, key) in groupLabels" :key="key" :value="key">{{ label }}</option>
                  </select>
                </label>
                <button type="button" class="add-btn" data-tour-target="add-employee" :disabled="!!tour.createStep" :aria-label="t('新建节点', 'New node')" @click="tour.openCreate()"><TourIcon name="add-outline" :size="22" /></button>
              </div>
            </header>
            <div class="roster-filters" role="group" :aria-label="t('会话筛选', 'Conversation filter')">
              <button v-for="(label, key) in filters" :key="key" type="button" :aria-pressed="tour.filter === key"
                :data-tour-target="'filter-' + key" @click="tour.filter = key">{{ label }}</button>
            </div>
            <div class="roster-list">
              <p v-if="!visibleAgents.length" class="no-results">{{ tour.filter === 'unread' ? t('暂无未读消息', 'No unread messages') : t('暂无进行中的任务', 'No active tasks') }}</p>
              <div v-for="[key, members] in groups" :key="key" class="agent-group">
                <button v-if="key" class="group-head" type="button" :aria-expanded="!folded.has(key)"
                  @click="folded.has(key) ? folded.delete(key) : folded.add(key)">
                  <TourIcon :name="folded.has(key) ? 'chevron-forward' : 'chevron-down'" :size="14" />
                  <strong>{{ key }}</strong>
                  <small>{{ members.length }}/{{ members.length }} {{ tour.mobile ? t('在线', 'online') : '' }}</small>
                </button>
                <template v-if="!folded.has(key)">
                  <button v-for="agent in members" :key="agent.alias" class="emp-row" type="button" :title="agent.alias + ' · ' + status(agent)"
                    :data-agent="agent.alias" :data-tour-target="agent === tour.destination ? 'open-agent' : undefined"
                    :aria-pressed="tour.showingChat && agent === tour.active" @click="tour.openChat(agent)">
                    <span class="avatar" :style="{ borderColor: avatarRing(agent.alias) }" aria-hidden="true"><img :src="'/network/avatars/' + avatarFile(agent.alias)" alt="" /><i :class="{ working: working(agent) }" /></span>
                    <span class="agent-info">
                      <span class="agent-line"><strong>{{ agent.alias }}</strong><small>{{ hostName(agent.host) }}</small></span>
                      <small v-if="working(agent)" class="draft">{{ status(agent) }}</small>
                      <small v-else-if="agent.draft.trim()" class="draft">{{ t('[草稿] ', '[Draft] ') }}{{ agent.draft }}</small>
                    </span>
                    <span v-if="agent.unread" class="unread">{{ agent.unread }}</span>
                  </button>
                </template>
              </div>
            </div>
          </aside>

          <TourCreate v-if="tour.createStep" :tour="tour" />
          <TourChat v-if="tour.showingChat" :tour="tour" :inert="!!tour.menu" />
          <aside v-if="!tour.mobile && !tour.createStep" class="inspector" :inert="!!tour.menu" :aria-label="t('会话工具', 'Chat tools')">
            <div v-if="inspector" class="panel">
              <header>
                <strong>{{ tools[inspector].label }}</strong>
                <button type="button" class="close" :aria-label="t('关闭工具面板', 'Close panel')" @click="inspector = undefined">×</button>
              </header>
              <template v-if="inspector === 'tasks'">
                <div class="tool-tabs">
                  <button type="button" :aria-pressed="!projectTasks" @click="projectTasks = false">{{ t('派给它的', 'Assigned') }}</button>
                  <button type="button" :aria-pressed="projectTasks" @click="projectTasks = true">{{ t('项管', 'Project') }}</button>
                </div>
                <template v-if="projectTasks">
                  <article v-if="assigned">{{ assigned.name }}<small>{{ assigned.label }}</small></article>
                  <p v-else>{{ t('暂无项管任务', 'No project tasks') }}</p>
                </template>
                <template v-else>
                  <p v-if="!tour.active.turns.length">{{ t('暂无任务', 'No tasks yet') }}</p>
                  <article v-for="(turn, i) in [...tour.active.turns].reverse()" :key="i">
                    <p>{{ turn.prompt }}</p>
                    <small>{{ turn.waiting === 'queued' ? t('排队中', 'Queued') : turn.waiting
                      ? t('进行中', 'In progress') : t('已回复', 'Replied') }}</small>
                  </article>
                </template>
              </template>
              <p v-else-if="inspector === 'schedules'">{{ t('暂无定时任务', 'No scheduled tasks') }}</p>
              <p v-else-if="inspector === 'rules'">{{ t('示例规则 · 先确认交付内容，发布前征得同意。', 'Sample rule · Confirm the deliverable and get approval before publishing.') }}</p>
              <p v-else>{{ t('暂无已安装技能', 'No skills installed') }}</p>
            </div>
            <div class="tool-rail">
              <button v-for="key in CHAT_TOOLS" :key="key" type="button"
                :aria-label="tools[key].label" :data-tool="key" :aria-pressed="inspector === key"
                :disabled="key === 'files' || key === 'logs'"
                :title="tools[key].label + (key === 'files' || key === 'logs' ? t(' · 需连接真实节点', ' · Requires a connected node') : '')"
                @click="inspector = inspector === key ? undefined : key">
                <TourIcon :name="tools[key].icon + '-outline'" :size="18" />
              </button>
            </div>
          </aside>
        </template>
        <section v-else class="overview">
          <h3>{{ navigation[tour.tab].label }} <small>· {{ t('示例工作区', 'Sample workspace') }}</small></h3>
          <template v-if="tour.tab === 'tasks'">
            <p>{{ t('任务看板展示项目任务。对话中的消息和回复请在 Agent 里查看。', 'The board tracks project tasks. Find messages and replies under Agents.') }}</p>
            <div class="board">
              <div v-for="(item, i) in board" :key="item.label">
                <strong>{{ item.label }}</strong>
                <template v-if="i === 0">
                  <article v-for="(plan, n) in tour.plans" :key="n" class="template-task">
                    <b>{{ plan.title }}</b><p>{{ plan.goal }}</p>
                    <label v-for="(step, index) in plan.steps" :key="index"><input type="checkbox" v-model="plan.checked[index]">{{ step }}</label>
                  </article>
                </template>
                <article v-if="item.name">{{ item.name }}<small>{{ item.agent }}</small></article>
              </div>
            </div>
          </template>
          <p v-else-if="tour.tab === 'scheduled'">{{ t('暂无定时任务', 'No scheduled tasks') }}</p>
          <template v-else-if="tour.tab === 'settings'">
            <p>{{ t('示例团队 · 已连接 Hub', 'Sample team · Connected to Hub') }}</p>
            <button v-if="tour.mobile" class="emp-row" type="button" @click="tour.showTab('server')">{{ navigation.server.label }} ›</button>
          </template>
          <div v-else-if="tour.tab === 'server'" class="board">
            <article v-for="host in HOSTS" :key="host.id">{{ host.name }} · {{ host.os }}<small>{{ host.tools.map(id => TOOLS[id].name).join(' · ') }}</small></article>
          </div>
          <template v-else-if="tour.tab === 'messages'">
            <div v-for="agent in tour.agents" :key="agent.alias" class="feed">
              <article v-for="(turn, i) in agent.turns" :key="i">
                <strong>{{ t('你', 'You') }} → {{ agent.alias }}</strong><p>{{ turn.prompt }}</p>
                <template v-if="turn.reply"><strong>{{ agent.alias }} → {{ t('你', 'You') }}</strong><p>{{ turn.reply }}</p></template>
              </article>
            </div>
          </template>
          <template v-else>
            <p>{{ tour.tab === 'studio' ? t('团队全景', 'Team panorama') : t('Agent 组织', 'Agent teams') }} · {{ t('示例团队', 'Sample team') }}</p>
            <div class="team">
              <button v-for="agent in tour.agents" :key="agent.alias" type="button" @click="tour.openChat(agent)">
                <span class="avatar" aria-hidden="true"><img :src="'/network/avatars/' + avatarFile(agent.alias)" alt="" /></span>
                <strong>{{ agent.alias }}</strong>
                <small>{{ hostName(agent.host) }} · {{ status(agent) }}</small>
              </button>
            </div>
          </template>
        </section>

        <div v-if="tour.menu" class="menu-overlay" @pointerdown.capture="armOverlayTap" @keydown.capture="armOverlayTap" @click.capture="guardReleaseClick" @click.self="tour.closeMenu()" @keydown.esc.prevent="tour.closeMenu()" @keydown.tab="cycleFocus">
          <div ref="overlay" class="menu-card" role="dialog" aria-modal="true"
            :aria-label="tour.picking ? t('转发给', 'Forward to') : t('更多操作', 'More actions')">
            <header>
              <strong>{{ tour.picking ? t('转发给', 'Forward to') : tour.active.alias }}</strong>
              <button type="button" class="close" :aria-label="t('关闭', 'Close')" @click="tour.closeMenu()">×</button>
            </header>
            <template v-if="tour.picking">
              <input v-model="tour.search" type="search" data-tour-target="reset-search" :placeholder="t('搜索 agent…', 'Search agents…')" :aria-label="t('搜索 agent', 'Search agents')" />
              <button v-for="agent in tour.matches" :key="agent.alias" type="button" class="emp-row"
                :data-tour-target="agent === tour.defaultRecipient ? 'forward-target' : undefined"
                :data-recipient="agent.alias" @click="tour.forward(agent)">
                <span class="avatar" aria-hidden="true"><img :src="'/network/avatars/' + avatarFile(agent.alias)" alt="" /></span>
                <span class="agent-info"><strong>{{ agent.alias }}</strong><small>{{ status(agent) }} · {{ hostName(agent.host) }}</small></span>
              </button>
              <p v-if="!tour.matches.length" class="no-results">{{ t('没有匹配的 Agent', 'No matching agents') }}</p>
            </template>
            <template v-else>
              <p class="excerpt">{{ tour.menu.reply }}</p>
              <button class="forward" type="button" data-tour-target="forward" @click="tour.picking = true">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 9H9a6 6 0 0 0-6 6v4c2-4 4-5 8-5h3v5l7-7.5L14 4Z" /></svg>
                {{ tour.mobile ? t('转发', 'Forward') : t('转发…', 'Forward…') }}
              </button>
            </template>
          </div>
        </div>
      </template>
    </div>
    <div v-if="tour.notice" class="preview-tip" role="status">{{ tour.notice }}</div>
    <div ref="spotlight" class="spotlight" hidden aria-hidden="true">
      <svg viewBox="0 0 26 30"><path d="M2 2 23 16 13 17 8 26Z"/></svg>
    </div>
  </div>
</template>

<style scoped>
.stage-outer {
  width: 100%;
  position: relative;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif;
  isolation: isolate;
  line-height: 1.45;
  scroll-margin-block: 80px 14px;
}
.stage-outer :is(button, textarea) { font-family: inherit; }
.stage-outer button:not(:disabled) { cursor: pointer; }
.stage-outer { font-size: 14px; }
.stage-outer :deep(:where(.avatar)) {
  position: relative; width: 36px; height: 36px; flex: none; border-radius: 50%;
  display: grid; place-items: center; background: var(--an-tonal); color: var(--an-brand);
  border: 1px solid var(--an-border); font-size: 12px; font-weight: 650;
}
.stage-outer :deep(.avatar img) { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; }
.avatar i { position: absolute; right: -1px; bottom: 0; width: 11px; height: 11px; background: var(--an-green); border: 2px solid var(--an-surface); border-radius: 50%; }
.avatar i.working { background: var(--an-brand); }
/* Match the client's warm WindowGlowRoot under its transparent panes. */
.desktop-window {
  --wash: 248,218,184; --near: .52; --far: .2; --extent: 75% 80%;
  position: relative; display: flex; width: 100%; height: clamp(620px, 100svh - 254px, 820px);
  border-radius: 16px; border: 1px solid var(--an-border);
  background:
    radial-gradient(ellipse var(--extent) at 8% 10%, rgba(var(--wash), var(--near)), rgba(var(--wash), var(--far)) 40%, transparent 72%),
    radial-gradient(ellipse var(--extent) at 94% 92%, rgba(var(--wash), var(--near)), rgba(var(--wash), var(--far)) 40%, transparent 72%), var(--an-canvas);
  color: var(--an-ink); overflow: hidden; box-shadow: 0 16px 48px -32px #0f172a50;
}
.dark .desktop-window { --wash: 255,190,130; --near: .09; --far: .03; --extent: 60% 65%; }
.stage-outer:fullscreen .desktop-window { height: 100%; border: 0; border-radius: 0; }
.stage-outer :deep(.glyph) { flex: none; display: block; }
.stage-outer :deep(.glyph-claude) { color: #df7956; }
.stage-outer :deep(.glyph-agy) { color: #448aff; }
.preview-tip { position: absolute; z-index: 27; bottom: 14%; left: 50%; transform: translateX(-50%); pointer-events: none; width: max-content; max-width: 90%; background: var(--an-ink); color: var(--an-canvas); padding: 10px 14px; border-radius: 14px; font-size: 13px; }
.mobile-shell {
  position: relative; display: flex; flex-direction: column; width: 100%; max-width: 390px; margin: auto;
  border-radius: 22px; border: 1px solid var(--an-border); background: var(--an-canvas); color: var(--an-ink);
  overflow: hidden; height: clamp(600px, 100svh - 236px, 810px); box-shadow: 0 14px 48px -25px #24170845;
}
.navigation { display: flex; flex-direction: column; flex: none; border-right: 1px solid var(--an-border); width: 64px; gap: 12px; align-items: center; padding: 20px 0 8px; }
.navigation img { width: 22px; height: 22px; margin-bottom: 13px; }
.navigation button, .broadcast, .add-btn, .account { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 44px; height: 44px; border-radius: 12px; }
.navigation button { flex-direction: column; width: 40px; height: 40px; font-size: 11px; color: var(--an-muted); }
.navigation button:is(:hover, [aria-pressed=true]) { background: color-mix(in srgb, var(--an-brand) 8%, transparent); color: var(--an-brand); }
.rail-bottom { display: grid; justify-items: center; margin-top: auto; gap: 5px; }
.navigation small { font-size: 10px; color: var(--an-muted); margin-top: -6px; }
.account { width: 30px; height: 30px; background: #f6e8e9; border: 1px solid var(--an-border); color: #743149; font-size: 13px; font-weight: 650; border-radius: 50%; }
.dark .account { background: #371e28; color: #f6c6d9; }
.forward svg { width: 21px; height: 21px; stroke: currentColor; fill: none; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.roster { display: flex; flex-direction: column; width: clamp(286px, 25vw, 310px); border-right: 1px solid var(--an-border); flex: none; }
header { display: flex; align-items: center; justify-content: space-between; min-height: 54px; padding: 0 10px 0 16px; }
header strong, .group-head strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.roster header { justify-content: flex-start; min-height: 60px; padding-inline: 12px 8px; gap: 10px; }
.roster-actions { display: contents; }
.count { font-size: 12px; color: var(--an-muted); white-space: nowrap; }
.broadcast { order: 2; margin-left: auto; }
.broadcast:hover { background: var(--an-tonal); }
.group-by { position: relative; color: var(--an-muted); font-size: 11px; white-space: nowrap; background: var(--an-chrome); padding: 3px 8px; border-radius: 20px; }
.group-by select { position: absolute; cursor: pointer; inset: 0; width: 100%; opacity: 0; }
.group-by:focus-within { outline: 2px solid var(--an-brand); }
.add-btn { order: 3; }
.add-btn, .close { min-width: 44px; min-height: 44px; font-size: 24px; color: var(--an-brand); border-radius: 12px; }
.add-btn:hover, .close:hover { background: var(--an-tonal); }
.roster-filters, .tool-tabs { display: flex; padding: 3px; margin: 15px 12px 6px; background: var(--an-chrome); border-radius: 20px; }
.roster-filters button, .tool-tabs button { flex: 1; white-space: nowrap; min-height: 30px; font-size: 13px; border-radius: 18px; padding: 0 4px; color: var(--an-muted); }
.roster-filters [aria-pressed=true], .tool-tabs [aria-pressed=true] { font-weight: 600; background: var(--an-surface); color: var(--an-ink); }
.desktop-window .roster-filters [aria-pressed=true] { background: var(--an-canvas); }
.roster-list, .panel { overflow-y: auto; padding: 6px 12px; scroll-padding-block: 12px; }
.agent-group + .agent-group { margin-top: 8px; }
.group-head { display: flex; align-items: center; gap: 6px; min-height: 44px; width: calc(100% - 12px); margin-left: 12px; padding: 0 14px 0 2px; color: var(--an-muted); }
.group-head[aria-expanded=true] { border-bottom: 1px solid var(--an-border); }
.group-head strong { font-size: 14px; font-weight: 600; color: var(--an-ink); }
.group-head small { font-size: 12px; margin-left: auto; white-space: nowrap; }
.emp-row { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 12px; text-align: left; width: 100%; }
.emp-row:is(:hover, [aria-pressed=true]) { background: color-mix(in srgb, var(--an-user-bubble) 68%, var(--an-border)); }
.emp-row .avatar { width: 34px; height: 34px; }
.agent-line { display: flex; align-items: center; gap: 6px; }
.roster .agent-line strong { font-size: 13px; }
.roster .agent-line small { margin-top: 0; font-size: 10px; flex: none; }

.agent-info { min-width: 0; flex: 1; }
.agent-info strong, .agent-info small { display: block; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
.agent-info strong { font-size: 14px; font-weight: 630; }
.agent-info small, .panel small, .team small, .board small, .overview p { display: block; color: var(--an-muted); font-size: 12px; margin: 3px 0 0; }
.agent-info .draft { color: var(--an-brand); }
.unread { color: white; background: #bb351f; border-radius: 18px; font-size: 11px; line-height: 18px; text-align: center; min-width: 18px; }
.no-results { padding: 22px 0; text-align: center; color: var(--an-muted); font-size: 13px; }
.inspector { display: flex; border-left: 1px solid var(--an-border); }
.panel { width: 228px; background: var(--an-sidebar); border-right: 1px solid var(--an-border); }
.panel header { padding: 0 5px; }
.tool-rail { width: 43px; padding: 6px 1.5px; }
.tool-rail button { display: grid; place-items: center; width: 40px; height: 40px; color: var(--an-muted); border-radius: 10px; }
.tool-rail button:is([aria-pressed=true], :enabled:hover) { background: var(--an-tonal); color: var(--an-brand); }
.tool-rail button:disabled { opacity: .45; }
.tool-rail svg { width: 18px; height: 18px; }
.feed { overflow-wrap: anywhere; }
.feed article { padding: 12px 0; border-bottom: 1px solid var(--an-border); }
.feed p { white-space: pre-line; margin-bottom: 8px; }
.overview h3 small { font-size: 13px; font-weight: 400; color: var(--an-muted); }
.panel { font-size: 13px; overflow-wrap: anywhere; }
.panel p { margin: 6px 0; }
.panel article p, .excerpt { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; margin: 0; }
.panel article, .board article, .template-task label { display: flex; gap: 7px; padding: 6px 0; font-size: 13px; cursor: pointer; }
.template-task input { flex: none; appearance: auto; accent-color: var(--an-brand); }
.template-task label:has(:checked) { text-decoration: line-through; color: var(--an-muted); }
.team button { background: var(--an-surface); padding: 12px; border-radius: 12px; border: 1px solid var(--an-border); margin-top: 10px; }
.overview { flex: 1; min-width: 0; padding: 20px; overflow: auto; }
.overview h3 { font-size: 18px; margin: 0; }
.board, .team { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: 14px; margin: 20px 0; }
.team button { text-align: left; overflow-wrap: anywhere; }
.team button:hover { border-color: var(--an-brand); }
.team .avatar { margin-bottom: 10px; }
.menu-overlay { position: absolute; inset: 0; display: grid; place-items: center; padding: 16px; background: #130d084c; z-index: 5; }
.menu-card { background: var(--an-surface); padding: 8px 14px 14px; width: min(100%, 356px); max-height: 90%; overflow-y: auto; border-radius: 18px; box-shadow: 0 12px 32px #160d0620; }
.menu-card header { padding: 0; }
.menu-card input { display: block; width: 100%; height: 44px; padding: 8px 12px; color: var(--an-ink); background: var(--an-canvas); border: 1px solid var(--an-border); border-radius: 10px; margin-bottom: 8px; font-size: 16px; }
.excerpt { color: var(--an-muted); overflow-wrap: anywhere; margin-bottom: 14px; }
.forward { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 8px 12px; width: 100%; color: var(--an-brand); background: var(--an-tonal); border-radius: 10px; }
.mobile-shell .navigation { gap: 0; width: 100%; flex-direction: row; padding: 0; border: none; border-top: 1px solid var(--an-border); order: 3; }
.mobile-shell .navigation button { flex: 1; height: 59px; }
.mobile-shell .navigation [aria-pressed=true] { background: transparent; font-weight: 650; }
.mobile-shell .roster { width: 100%; flex: 1; min-height: 0; border: 0; }
.mobile-shell .roster header { padding: 2px 16px 0; min-height: 46px; gap: 8px; }
.mobile-shell .roster-actions { margin-left: auto; display: flex; height: 38px; border: 1px solid var(--an-border); border-radius: 22px; align-items: center; background: var(--an-surface); }
.mobile-shell .broadcast { order: 0; margin: 0; }
.mobile-shell .count { order: 1; }
.mobile-shell .roster-actions { order: 2; }
.mobile-shell .group-by { display: flex; align-items: center; padding: 0 11px; height: 44px; gap: 5px; font-size: 13px; background: none; }
.mobile-shell .group-by::after { content: ''; height: 16px; border-right: 1px solid var(--an-border); margin-left: 6px; }
.mobile-shell .roster-filters { margin: 10px 16px 6px; }
.mobile-shell .roster-list { padding-inline: 16px; }
.mobile-shell .agent-group { border-radius: 16px; background: var(--an-surface); }
.mobile-shell .emp-row { padding: 12px 16px; }
.mobile-shell .emp-row .avatar { width: 44px; height: 44px; }
.mobile-shell .agent-line strong { font-size: 16px; font-weight: 450; }
.mobile-shell .agent-line small { font-size: 12px; }
.mobile-shell .menu-card { align-self: end; margin-bottom: 8px; }
/* The ring and pointer are visual only. The target remains the actual button. */
.spotlight {
  pointer-events: none;
  position: absolute;
  z-index: 25;
  outline: 1.5px solid var(--an-brand);
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--an-brand) 12%, transparent);
  transition: top .2s ease, left .2s ease, width .2s ease, height .2s ease, border-radius .2s ease;
}
.spotlight svg {
  position: absolute;
  bottom: -13px;
  right: 0;
  width: 22px;
  height: 26px;
  fill: var(--an-brand);
  stroke: var(--an-surface);
  stroke-width: 1.8px;
  stroke-linejoin: round;
  filter: drop-shadow(0 2px 2px #180c0233);
  animation: pointer-hint 1.7s ease-in-out infinite;
}
@keyframes pointer-hint {
  0%, 100% { transform: translate(2px, 3px); }
  50% { transform: translate(-1px, -1px); }
}
@media (max-width: 1100px) {
  .inspector { display: none; }
}
@media (max-width: 960px) {
  .desktop-window .roster { width: 234px; }
  .desktop-window .roster header { gap: 3px; padding-inline: 6px; }
  .desktop-window .broadcast { display: none; }
  .desktop-window .roster-actions .add-btn { margin-left: auto; }
  .roster-filters button { font-size: 11px; padding: 0 2px; }
}
@media (max-width: 700px) {
  .desktop-window { flex-direction: column; height: 876px; }
  .desktop-window .navigation { width: 100%; flex-direction: row; padding: 4px; gap: 0; }
  .desktop-window .navigation :is(img, .rail-bottom, small) { display: none; }
  .desktop-window .navigation button { width: auto; flex: 1; }
  .desktop-window .roster header { min-height: 48px; padding-inline: 12px; }
  .desktop-window .roster-filters { margin-block: 10px 0; }
  .desktop-window .roster-list { gap: 4px; }
  .desktop-window .agent-group + .agent-group { margin: 0; }
  .desktop-window .agent-group { min-width: 0; }
  .desktop-window .group-head { min-height: 28px; margin-left: 0; padding: 0; width: 100%; }
  .desktop-window .group-head small { display: none; }
  .desktop-window .roster { width: 100%; max-height: 184px; }
  .desktop-window .roster-list { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .desktop-window .emp-row { padding: 4px; }
  .desktop-window .emp-row .avatar, .desktop-window .emp-row small { display: none; }
}
@media (max-width: 700px) {
  .mobile-shell { height: clamp(416px, 100svh - 233px, 820px); box-shadow: none; border-radius: 16px; }
  .stage-outer.frame-mobile { scroll-margin-block: 124px 10px; }
}
@media (min-width: 701px) and (max-width: 890px) {
  .desktop-window { height: clamp(510px, 100svh - 310px, 820px); }
}
@media (min-width: 701px) and (max-height: 869px) {
  .desktop-window { height: clamp(510px, 100svh - 258px, 614px); }
  .desktop-window .navigation { gap: 3px; padding-block: 8px 6px; }
  .desktop-window .navigation img { margin-bottom: 6px; }
  .desktop-window .navigation button { height: 38px; }
  .desktop-window .rail-bottom { gap: 1px; }
  .desktop-window .navigation small { margin: 0; }
}
@media (max-width: 406px) {
  .mobile-shell { border-inline: none; border-radius: 0; }
}
@media (max-width: 365px) {
  .mobile-shell .roster header { padding-inline: 10px; gap: 3px; }
  .mobile-shell .group-by { padding-inline: 7px; font-size: 12px; }
  .mobile-shell .roster-list { padding-inline: 12px; }
  .mobile-shell .roster-filters { margin-inline: 12px; }
}
</style>
