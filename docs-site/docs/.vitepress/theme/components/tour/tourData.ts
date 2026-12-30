// The example workspace is already connected to a Hub. No credentials, file access or
// model requests are needed. See scripts/check-tour-client.mjs for the client contracts.
export type TourLang = 'zh' | 'en'
export type DeviceFrame = 'desktop' | 'mobile'
export type VisitorOs = 'macos' | 'windows' | 'linux' | 'ios' | 'android'
export type Translate = (zh: string, en: string) => string
export type Runtime = 'codex' | 'claude' | 'opencode' | 'agy'
export type Waiting = 'delivered' | 'queued' | 'starting' | 'thinking'
export type Act = 1 | 2 | 3 | 4
export type WizardStep = 'name' | 'runtime' | 'model' | 'confirm'

// App.tsx keeps Settings last and puts the server entry inside Settings on phones.
export const DESKTOP_TABS = ['agents', 'tasks', 'scheduled', 'messages', 'server', 'org', 'studio', 'settings'] as const
export const MOBILE_TABS = ['agents', 'tasks', 'org', 'scheduled', 'settings'] as const
export const CHAT_TOOLS = ['tasks', 'schedules', 'rules', 'skills', 'files', 'logs'] as const
export type Tab = typeof DESKTOP_TABS[number]

export const HOSTS = [
  { id: 'mac', name: 'Mac mini', os: 'macOS', tools: ['codex', 'claude', 'opencode'] },
  { id: 'linux', name: 'dev-linux', os: 'Ubuntu', tools: ['codex', 'agy'] },
] as const
export type HostId = typeof HOSTS[number]['id']

// Available tools are a sample of what these two hosts report, not a platform matrix.
// Quick create uses the host account for Codex / Claude Code and the V1 OpenCode catalog.
export const TOOLS: Record<Runtime, { name: string, prefix: string, models: string[] }> = {
  codex: { name: 'Codex', prefix: 'Codex', models: [] },
  claude: { name: 'Claude Code', prefix: 'Claude', models: [] },
  opencode: { name: 'OpenCode', prefix: 'OpenCode', models: ['opencode/mimo-v2.6-flash-free', 'opencode/north-mini-code-free'] },
  agy: { name: 'Antigravity', prefix: 'Antigravity', models: ['gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low'] },
}

export interface Turn {
  prompt: string
  time?: string
  reply?: string
  waiting?: Waiting
  forwarded?: boolean
  vaultRequest?: boolean
}

export function wizardSteps(runtime: Runtime): WizardStep[] {
  return TOOLS[runtime].models.length > 1
    ? ['name', 'runtime', 'model', 'confirm'] : ['name', 'runtime', 'confirm']
}
export interface Agent {
  alias: string
  host: HostId
  runtime: Runtime
  model?: string
  folder?: string
  autoExecute?: boolean
  draft: string
  unread: number
  turns: Turn[]
}

export function hostName(id: HostId) {
  return HOSTS.find(host => host.id === id)!.name
}

// New nodes without a Hub avatar use the client's stable UTF-16 pool selection.
export function avatarFile(alias: string) {
  let hash = 5381
  for (let i = 0; i < alias.length; i++) hash = ((hash << 5) + hash + alias.charCodeAt(i)) >>> 0
  return 'avatar-' + String(hash % 20 + 1).padStart(2, '0') + '.webp'
}

export function suggestName(runtime: Runtime, agents: Agent[]) {
  // The generated alias is independent of the interface language.
  const prefix = TOOLS[runtime].prefix + '助手'
  const names = new Set(agents.map(a => a.alias.toLowerCase()))
  let i = 1
  while (names.has((prefix + i).toLowerCase())) i++
  return prefix + i
}

// Keep the docs build self-contained. The shared Hub NODE_NAME_CASES exercise this copy.
export function nameError(raw: string, agents: Agent[], t: Translate) {
  const name = raw.trim()
  if (!name) return t('名字不能为空', 'Enter a name')
  if ([...name].length > 64) return t('名字最多 64 个字符', 'Use at most 64 characters')
  if (name !== name.normalize('NFC')) return t('名字需要是 Unicode NFC 规范形式', 'Use Unicode NFC for the name')
  if (name.startsWith('-')) return t('名字不能以 - 开头', 'A name cannot start with a hyphen')
  if (!/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_-]*$/u.test(name)) {
    return t('名字只能用文字、字母、数字、_ 和 -', 'Use letters, numbers, underscores and hyphens')
  }
  if (agents.some(a => a.alias.toLowerCase() === name.toLowerCase())) return t('节点名字已被使用', 'This name is already in use')
  return ''
}

// agent-network-app/src/first-chat-starter.ts
export const STARTERS = {
  zh: [
    { id: 'plan', label: '拆解任务', text: '我要准备一场产品发布会。请拆成 3 个步骤，列出每一步要交付什么。' },
    { id: 'write', label: '写公众号', text: '写一段公众号开场白，介绍如何用手机指挥电脑上的 AI。只写草稿，不发布。' },
  ],
  en: [
    { id: 'plan', label: 'Plan a project', text: 'Help me plan a product launch. List three steps and the result of each step.' },
    { id: 'write', label: 'Draft a post', text: 'Draft a post about using ANet to control a computer from a phone. Do not publish.' },
  ],
}
export const READ_ONLY_CHECK = {
  zh: '【只读验证】请不要修改、创建或删除任何文件。直接检查当前工作目录状态（是否为空目录）并确认你的运行时与基础环境信息，用 3 条简短要点回复我，让我确认连接已就绪。',
  en: '[Read-only check] Do not modify, create, or delete any files. Check the current working directory status (including whether it is empty) and confirm your runtime and basic environment info, then reply in 3 short bullet points so I can verify everything is ready.',
}

export function sampleReply(lang: TourLang, agent: Agent, prompt: string, forwarded = false) {
  const t: Translate = (zh, en) => lang === 'zh' ? zh : en
  if (forwarded) {
    if (agent.alias === 'QA-Design') {
      if (prompt.includes('发布简报') || prompt.includes('launch brief')) {
        return t(
          '已核对转发方案：3 步交付项清晰，建议第 2 步补上现场降级预案，并在发布前 15 分钟做一次全链路走查。',
          'Reviewed the forwarded plan: all 3 deliverables are clear; add a live-demo fallback to step 2 and run a 15-minute pre-launch check.',
        )
      }
      return t(
        '已核对转发内容：核心结构清晰，建议发布前补充验收清单与边界回归项。',
        'Reviewed the forwarded content: the structure is clear; add a quick acceptance checklist and edge-case pass before release.',
      )
    }
    return t(
      '已收到转发内容，核心信息清晰，可直接据此推进下一步。',
      'Received the forwarded message. The key details are clear and ready for the next step.',
    )
  }
  if (prompt === READ_ONLY_CHECK[lang]) {
    const folder = agent.folder || t('自动创建的工作目录', 'New working folder')
    return [
      '1. ' + folder + t(agent.folder ? '（示例项目）' : '（空）', agent.folder ? ' (sample project)' : ' (empty)'),
      '2. ' + hostName(agent.host) + ' · ' + TOOLS[agent.runtime].name + (agent.model ? ' · ' + agent.model : ''),
      '3. ' + t('模拟连接正常，未访问或修改你的文件。', 'Simulated connection ready. No personal files were accessed or changed.'),
    ].join('\n')
  }
  if (prompt === STARTERS[lang][0].text) return t(
    '1. 确定受众和主打卖点，写出一页发布简报。\n2. 准备演示并彩排，交付演示稿和现场流程表。\n3. 发布后整理反馈，交付数据复盘和后续行动清单。',
    '1. Define the audience and key benefit. Write a one-page launch brief.\n2. Rehearse the demo. Prepare the slides and run sheet.\n3. Collect feedback. Deliver a results report and a follow-up checklist.',
  )
  if (prompt === STARTERS[lang][1].text) return t(
    '草稿\n出门才想起有份报告要整理？打开手机上的 ANet，把要求发给电脑上的 AI。等你到站，回到同一段对话就能看进度、补充要求、收取结果。',
    'Draft\nRemember a report you forgot to finish just as you leave home? Open ANet on your phone and send instructions to the AI on your computer. Check progress, add details and read the result in the same chat.',
  )
  if (/^请只回复[“‘'"]?已连接[”’'"]?[。！!]?$/u.test(prompt)) return '已连接'
  if (/^reply (?:only )?(?:with )?["“']?connected["”']?\.?$/i.test(prompt)) return 'Connected'
  return t(
    '模拟消息已送达 ' + agent.alias + '。自定义内容只演示收发流程，未调用 AI 或执行任务。',
    'Simulated delivery to ' + agent.alias + '. Custom messages demonstrate delivery only. No AI was called and no task ran.',
  )
}

export function exampleAgents(lang: TourLang): Agent[] {
  const example: Agent = {
    alias: 'Architect', host: 'linux', runtime: 'codex', draft: '', unread: 0, turns: [],
  }
  const prompt = STARTERS[lang][0].text
  example.turns.push({ prompt, reply: sampleReply(lang, example, prompt) })
  return [
    example,
    { alias: 'QA-Design', host: 'mac', runtime: 'claude', draft: '', unread: 0, turns: [] },
    {
      alias: 'Release-Ops', host: 'linux', runtime: 'agy', model: TOOLS.agy.models[0], draft: '', unread: 0,
      turns: [{
        prompt: lang === 'zh' ? '帮我检查演示环境的发布配置。' : 'Check the release settings in the demo environment.',
        reply: lang === 'zh' ? '需要示例保险库的授权才能继续。' : 'I need access to a key in the sample vault to continue.',
        vaultRequest: true,
      }],
    },
  ]
}

/** Client template examples (GuidedSetupScreen). Never send the plan to a provider. */
export function taskTemplates(t: Translate) {
  return [
    {
      title: t('内容创作', 'Content studio'),
      goal: t('把一条产品更新变成公众号文章和 60 秒视频号脚本，发出前由我确认。', 'Turn a product update into a newsletter and a 60-second video script for my approval.'),
      steps: [
        t('梳理读者、核心变化和待核实的事实，给出三个选题', 'Identify readers, changes and facts to verify. Propose three angles.'),
        t('按最合适的选题写出标题、导语和公众号正文初稿', 'Choose an angle and draft a headline, introduction and newsletter.'),
        t('把文章拆成 60 秒分镜、口播和字幕，整理待我审核的清单', 'Produce a 60-second storyboard, narration, captions and review checklist.'),
      ],
    },
    {
      title: t('开发与测试', 'Build & test'),
      goal: t('为我的应用设计一个登录页，列出实现步骤和上线前的测试用例。', 'Plan a login page for my app with implementation steps and release tests.'),
      steps: [
        t('明确使用场景、异常情况和验收标准', 'Identify scenarios, error cases and acceptance criteria.'),
        t('给出最小实现方案、文件改动范围和风险', 'Outline a minimal implementation, affected files and risks.'),
        t('列出可复现的测试用例、预期结果和回滚步骤', 'List reproducible tests, expected outcomes and rollback steps.'),
      ],
    },
    {
      title: t('选型调研', 'Research'),
      goal: t('对比本地推理和云端 API，为小团队选一个试用方案。', 'Compare local inference with a cloud API and recommend a small-team pilot.'),
      steps: [
        t('列出使用量、数据范围、预算和已知限制', 'Outline volume, data scope, budget and constraints.'),
        t('制作成本、上手难度与维护负担对照表，标记待核实数据', 'Compare cost, setup and maintenance. Flag unverified data.'),
        t('给出建议、适用条件和一周试用清单', 'Recommend an option, its prerequisites and a one-week trial plan.'),
      ],
    },
    {
      title: t('日常协作', 'Team planning'),
      goal: t('把一次项目例会整理成团队可以执行的行动清单。', 'Turn a project meeting into an actionable team checklist.'),
      steps: [
        t('整理目标、已有资料和缺少的信息', 'Summarize goals, source material and missing information.'),
        t('按先后顺序拆解工作，列出依赖和建议分工', 'Break down the work in order with dependencies and proposed owners.'),
        t('按交付物列出验收标准和下一步跟进时间', 'List acceptance criteria and follow-up dates by deliverable.'),
      ],
    },
  ]
}
