import { computed, h, onUnmounted, reactive, ref } from 'vue'
import {
  HOSTS, MOBILE_TABS, READ_ONLY_CHECK, STARTERS, TOOLS, exampleAgents, nameError, sampleReply, suggestName, wizardSteps,
  type Act, type Agent, type DeviceFrame, type HostId, type Runtime, type Tab, type TourLang, type Translate, type Turn, type WizardStep,
} from './tourData'

// One same-origin sprite, using the client’s Ionicons and runtime marks.
export function TourIcon({ name, size = 20 }: { name: string, size?: number }) {
  return h('svg', { width: size, height: size, fill: 'currentColor', 'aria-hidden': 'true', class: ['glyph', 'glyph-' + name] },
    [h('use', { href: '/network/client-icons.svg#' + name })])
}

// AliasAvatar uses a different hash for the ring than for the portrait.
export function avatarRing(alias: string) {
  let hash = 0
  for (let i = 0; i < alias.length; i++) hash = (hash * 31 + alias.charCodeAt(i)) >>> 0
  return 'hsl(' + [180, 200, 220, 270, 300, 330, 30, 90][hash % 8] + ' 60% 45%)'
}

type CreateStep = 'quick' | 'server' | WizardStep | 'creating' | 'done'
type Goal = 'add' | 'chat' | 'forward' | 'recipient' | 'download'

export function useTour(lang: TourLang, embedded: boolean) {
  const t: Translate = (zh, en) => lang === 'zh' ? zh : en
  const notice = ref('')
  let hideNotice: ReturnType<typeof setTimeout>
  function explain(label: string) {
    clearTimeout(hideNotice)
    notice.value = label + t(' · 请在客户端使用此功能。演示不会连接你的设备。', ' · Available in the app. This demo never connects to your device.')
    hideNotice = setTimeout(() => { notice.value = '' }, 3500)
  }
  onUnmounted(() => clearTimeout(hideNotice))
  const guided = ref(!embedded)
  const frame = ref<DeviceFrame>('desktop')
  const mobile = computed(() => frame.value === 'mobile')
  const agents = ref(exampleAgents(lang))
  const plans = ref<{ title: string, goal: string, steps: string[], checked: boolean[] }[]>([])
  const active = ref(agents.value[embedded ? 1 : 0])
  const tab = ref<Tab>('agents')
  const list = ref(false)
  const filter = ref<'all' | 'unread' | 'working'>('all')
  const showingChat = computed(() => tab.value === 'agents' && !list.value && !createStep.value)
  const goal = ref<Goal>('add')
  const source = ref<Agent>()
  const recipient = ref<Agent>()
  const menu = ref<Turn>()
  const picking = ref(false)
  const search = ref('')
  const ignoreReleaseClick = ref(false)
  const createStep = ref<CreateStep>()
  const starter = STARTERS[lang]
  const timers = new Set<number>()
  function later(delay: number, run: () => void) {
    const id = window.setTimeout(() => { timers.delete(id); run() }, delay)
    timers.add(id)
  }
  function cancelTimers() {
    timers.forEach(id => window.clearTimeout(id))
    timers.clear()
  }
  onUnmounted(cancelTimers)

  function openMenu(turn: Turn, fromLongPress = false) {
    if (fromLongPress) ignoreReleaseClick.value = true
    else if (!menu.value) ignoreReleaseClick.value = false
    menu.value = turn
  }
  function closeMenu() {
    menu.value = undefined
    picking.value = false
    search.value = ''
    ignoreReleaseClick.value = false
  }
  function replay() {
    cancelTimers()
    plans.value = []
    notice.value = ''
    createStep.value = undefined
    agents.value = exampleAgents(lang)
    active.value = agents.value[embedded ? 1 : 0]
    source.value = undefined
    recipient.value = undefined
    guided.value = !embedded
    jump(1)
  }
  function showTab(next: Tab) {
    if (createStep.value === 'creating') return
    createStep.value = undefined
    closeMenu()
    tab.value = next
    list.value = mobile.value && next === 'agents'
    if (showingChat.value) active.value.unread = 0
  }
  function openChat(agent: Agent) {
    if (createStep.value === 'creating') return
    createStep.value = undefined
    closeMenu()
    active.value = agent
    tab.value = 'agents'
    list.value = false
    agent.unread = 0
    if (goal.value === 'add' && !agent.turns.length) {
      source.value = agent
      goal.value = 'chat'
    }
  }

  // Desktop + opens LocalQuickCreateScreen. On phones it opens HostSupervisorPickerScreen
  // followed by CreateNodeWizardScreen. The mobile wizard skips empty model/parameter steps.
  const form = reactive({
    host: 'mac' as HostId, runtime: 'codex' as Runtime, model: '', name: '', edited: false,
    autoExecute: false, folder: '', touched: false,
  })
  const host = computed(() => HOSTS.find(h => h.id === form.host)!)
  const models = computed(() => TOOLS[form.runtime].models)
  const error = computed(() => nameError(form.name, agents.value, t))
  const wizard = computed(() => wizardSteps(form.runtime))
  function selectTool(runtime: Runtime) {
    if (!host.value.tools.some(tool => tool === runtime)) return
    if (form.runtime !== runtime) {
      form.runtime = runtime
      form.model = models.value[0] ?? ''
    }
    if (!form.edited && !mobile.value) form.name = suggestName(runtime, agents.value)
  }
  function selectHost(id: HostId) {
    if (id !== form.host) {
      form.host = id
      form.folder = ''
      selectTool(host.value.tools[0])
    }
    if (mobile.value) createStep.value = 'name'
  }
  function openCreate() {
    closeMenu()
    Object.assign(form, {
      host: 'mac', folder: '', name: '', edited: false, touched: false, autoExecute: mobile.value,
    })
    selectTool('codex')
    createStep.value = mobile.value ? 'server' : 'quick'
  }
  function switchFrame(next: DeviceFrame) {
    if (next === frame.value) return
    frame.value = next
    closeMenu()
    if (mobile.value && !MOBILE_TABS.some(key => key === tab.value)) tab.value = 'agents'
    if (createStep.value && !['creating', 'done'].includes(createStep.value)) {
      createStep.value = mobile.value ? 'server' : 'quick'
      if (!form.edited) form.name = mobile.value ? '' : suggestName(form.runtime, agents.value)
    }
    list.value = mobile.value && (goal.value === 'add' || !!createStep.value)
    if (showingChat.value) active.value.unread = 0
  }
  function backCreate() {
    if (createStep.value === 'creating') return
    if (createStep.value === 'done') return nextCreate()
    const index = wizard.value.findIndex(step => step === createStep.value)
    createStep.value = index < 0 ? undefined : index === 0 ? 'server' : wizard.value[index - 1]
  }
  function nextCreate() {
    const step = createStep.value
    if (!step || step === 'creating' || step === 'server') return
    if (step === 'done') {
      createStep.value = undefined
      if (mobile.value) showTab('agents')
      else openChat(source.value!)
      return
    }
    if (error.value) {
      form.touched = true
      return
    }
    if (step !== 'quick' && step !== 'confirm') {
      createStep.value = wizard.value[wizard.value.indexOf(step) + 1]
      return
    }
    const created: Agent = {
      alias: form.name.trim(), host: form.host, runtime: form.runtime, model: form.model,
      autoExecute: form.runtime === 'codex' ? form.autoExecute : undefined,
      folder: form.folder, turns: [], unread: 0, draft: '',
    }
    createStep.value = 'creating'
    later(650, () => {
      agents.value.unshift(created)
      source.value = agents.value[0]
      recipient.value = undefined
      filter.value = 'all'
      goal.value = 'chat'
      createStep.value = 'done'
      if (!mobile.value) nextCreate()
    })
  }

  // One FIFO per Agent. A fresh message is delivered immediately. Only a message
  // behind unfinished work is queued, even if the visitor switches conversations.
  function runTurn(agent: Agent, turn: Turn) {
    turn.waiting = 'delivered'
    later(380, () => { turn.waiting = 'starting' })
    later(880, () => { turn.waiting = 'thinking' })
    later(1480, () => {
      turn.reply = sampleReply(lang, agent, turn.prompt, turn.forwarded)
      delete turn.waiting
      if (!showingChat.value || active.value !== agent) agent.unread++
      const next = agent.turns.find(item => item.waiting === 'queued')
      if (next) runTurn(agent, next)
      else if (source.value === agent && goal.value === 'chat') goal.value = 'forward'
    })
  }
  function enqueue(agent: Agent, prompt: string, forwarded = false) {
    const busy = agent.turns.some(item => item.waiting)
    const time = new Date().toTimeString().slice(0, 5)
    agent.turns.push({ prompt, time, waiting: 'queued', forwarded })
    if (!busy) runTurn(agent, agent.turns.at(-1)!)
  }
  function send(readOnly = false) {
    const agent = active.value
    if (readOnly && (agent.turns.length || agent.draft.trim())) return
    const prompt = readOnly ? READ_ONLY_CHECK[lang] : agent.draft.trim()
    if (!prompt) return
    agent.draft = ''
    source.value = agent
    goal.value = 'chat'
    enqueue(agent, prompt)
  }
  function forward(to: Agent) {
    const text = menu.value?.reply
    if (!picking.value || !text || to === active.value) return
    source.value = active.value
    recipient.value = to
    goal.value = 'recipient'
    closeMenu()
    filter.value = 'all'
    enqueue(to, text, true)
  }

  // Section shortcuts navigate to an existing example. They never manufacture a
  // completed task, overwrite a visitor's conversation or send a draft.
  function jump(act: Act) {
    if (createStep.value === 'creating') return
    closeMenu()
    createStep.value = undefined
    filter.value = 'all'
    if (act === 4) { goal.value = 'download'; return }
    if (act === 1) {
      showTab('agents')
      goal.value = 'add'
      return
    }
    const example = act === 2 ? 'QA-Design' : 'Architect'
    const fallback = agents.value.find(a => a.alias === example)!
    const agent = act === 2 ? (source.value && !source.value.turns.length ? source.value : fallback)
      : source.value?.turns.some(m => m.reply) ? source.value : fallback
    openChat(agent)
    source.value = agent
    goal.value = act === 2 ? 'chat' : 'forward'
  }
  const act = computed<Act>(() => {
    if (createStep.value) return 1
    if (menu.value) return 3
    if (goal.value === 'add') return 1
    if (goal.value === 'chat') return 2
    if (goal.value === 'download') return 4
    return 3
  })
  const destination = computed(() => goal.value === 'recipient' ? recipient.value : goal.value === 'add' ? undefined : source.value)
  const latestReply = computed(() => active.value.turns.findLast(m => m.reply))
  const matches = computed(() => agents.value.filter(agent => agent !== active.value
    && agent.alias.toLowerCase().includes(search.value.trim().toLowerCase())))
  const defaultRecipient = computed(() => matches.value.find(a => a.alias === 'QA-Design') ?? matches.value[0])
  const target = computed(() => {
    if (createStep.value) return createStep.value === 'server' ? 'pick-server'
      : createStep.value === 'creating' ? ''
      : createStep.value === 'done' ? 'finish-create'
      : error.value ? 'node-name'
      : ['quick', 'confirm'].includes(createStep.value) ? 'confirm-create' : 'next-create'
    if (menu.value) return !picking.value ? 'forward' : defaultRecipient.value ? 'forward-target' : 'reset-search'
    if (goal.value === 'download') return 'act4-download'
    if (tab.value !== 'agents') return 'nav-agents'
    if (goal.value === 'add') return list.value || !mobile.value ? 'add-employee' : 'back-list'
    if (list.value || active.value !== destination.value) {
      if (mobile.value && !list.value) return 'back-list'
      return filter.value === 'all' ? 'open-agent' : 'filter-all'
    }
    if (active.value.turns.some(m => m.waiting)) return ''
    if (goal.value === 'recipient') return 'read-reply'
    if (active.value.draft.trim()) return 'send-task'
    if (goal.value === 'forward' && latestReply.value) return 'reply-menu'
    return active.value.turns.length ? 'composer' : 'starter-chip'
  })
  return reactive({
    lang, t, explain, notice, guided, frame, mobile, switchFrame, agents, plans, active, list, tab, filter, showingChat,
    showTab, openChat, form, host, models, error, wizard, createStep, selectHost, selectTool,
    openCreate, backCreate, nextCreate, starter, send, menu, picking, search, matches, ignoreReleaseClick, openMenu, closeMenu, forward,
    act, goal, jump, replay, destination, defaultRecipient, latestReply, target,
  })
}

export type Tour = ReturnType<typeof useTour>
