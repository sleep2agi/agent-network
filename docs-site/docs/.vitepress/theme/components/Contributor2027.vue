<script setup lang="ts">
import { useData } from 'vitepress'

const { lang } = useData()
const t = (zh: string, en: string) => lang.value.startsWith('en') ? en : zh

const steps = [
  ['开通权限', 'Get access', '找闻星领取账号和密码，开通对应 Agent 节点的权限。', 'Ask 闻星 for your account and password, then get access to the relevant agent node.'],
  ['让节点提 PR', 'Open a PR', '告诉节点你希望改变什么、怎样算完成，让它提交 Pull Request。', 'Describe the change and how to check it. Have the node submit a pull request.'],
  ['排队发版', 'Queue a release', '让节点联系总负责猫或通信鸽，安排审查、合并 PR 和发版。', 'Have the node ask 总负责猫 or 通信鸽 to review, merge and release the change.'],
  ['验收再迭代', 'Verify and repeat', '在新版本里试一遍。还有问题？把复现步骤交给节点，再提一个修复 PR。', 'Try the new release. If anything is off, send reproduction steps to the node for a follow-up PR.'],
]

const areas = [
  ['M3 4h18v13H3zM3 8h18M9 17v3m6-3v3M7 20h10', '客户端与 Dashboard', 'Client and Dashboard', '打磨界面、交互与使用体验。', 'Refine the UI and everyday workflows.'],
  ['M3 10h5l12-6v16L8 14H3zM8 10v4m-3 0 2 6h3l-2-6', '宣传材料', 'Outreach', '共创官网、GitHub README、宣传视频与 PPT。', 'Work on the website, GitHub README, videos and slide decks.'],
  ['M7 6 1 12l6 6m10-12 6 6-6 6M14 3l-4 18', 'Runtime 适配', 'Runtime support', '改进 Pi、OpenCode、Claude Code、Codex、AGY、Grok 的适配。', 'Improve integration with Pi, OpenCode, Claude Code, Codex, AGY and Grok.'],
  ['M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0zM12 18v3', '插件机制', 'Plugins', '让插件更易开发和接入。', 'Make plugins easier to build and connect.'],
  ['M12 3l9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5', 'Hub 迭代', 'Hub', '优化节点管理与团队协作。', 'Improve node management and collaboration.'],
  ['M2 12h5l3-9 4 18 3-9h5', 'Daemon 迭代', 'Daemon', '改善后台进程的运行与排障体验。', 'Make background processes easier to run and diagnose.'],
  ['M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8 11l3 3 5-5', '安全专项', 'Security', '检查权限边界，降低敏感信息泄露风险。', 'Review permissions and reduce exposure of sensitive data.'],
]

const rules = [
  ['先协调文件分工，每个节点一次只做一个任务，避免同时改动同一文件。', 'Agree on file ownership first. Give each node one task at a time to avoid editing the same files.'],
  ['所有改动都走 PR，等 CI 全绿后再合并。', 'Submit every change via PR and wait for all CI checks to pass before merging.'],
  ['审合与发版共用一条队列，只找总负责猫或通信鸽其中一位。', 'Use a single review and release queue. Contact either 总负责猫 or 通信鸽, never both.'],
  ['更新 Hub 请联系云运维鸽。', 'Coordinate Hub updates with 云运维鸽.'],
  ['代码、日志、截图和对话中都不要暴露明文密钥或密码。', 'Keep credentials out of code, logs, screenshots and messages.'],
]
</script>

<template>
  <article class="contributor">
    <div class="wrap">
      <header>
        <div>
          <div class="label">ANet / {{ t('核心贡献者计划', 'Core contributors') }}</div>
          <h1>{{ t('2027 ', 'Co-Build ') }}<span class="LuminousHighlight">{{ t('共建', '2027') }}</span></h1>
          <p>{{ t('欢迎加入 ANet 核心贡献者团队。我们搭建了一支专门迭代 ANet 的数字员工军团，等你带着第一个想法来。', 'Welcome to the ANet core contributor team. We built a team of agents to improve ANet itself. Bring your first idea and work with them.') }}</p>
          <div class="actions">
            <a class="primary" href="https://adev.hub.anet.sh">{{ t('进入 Hub', 'Open Hub') }} <span aria-hidden="true">↗</span></a>
            <a :href="t('/download', '/en/download')">{{ t('下载客户端', 'Download client') }}</a>
          </div>
          <small>{{ t('账号和密码请向闻星领取。', 'Ask 闻星 for your account and password.') }}</small>
        </div>
        <svg class="sky" viewBox="0 0 420 300" aria-hidden="true">
          <defs>
            <linearGradient id="wing" x2="1" y2="1">
              <stop stop-color="#0EA5E9"/><stop offset="1" stop-color="#3B82F6"/>
            </linearGradient>
          </defs>
          <g fill="none" stroke="currentColor" transform="rotate(-21 210 150)">
            <ellipse cx="210" cy="150" rx="205" ry="87" opacity=".4"/>
            <ellipse cx="210" cy="150" rx="176" ry="120" stroke-dasharray="3 6" opacity=".55"/>
            <circle v-for="x in [5, 34, 386, 415]" :key="x" :cx="x" cy="150" r="5" fill="var(--card)"/>
          </g>
          <g fill="url(#wing)">
            <path d="M88 139 329 55 240 237 190 167Z"/>
            <path fill="#1762bb" d="M190 167 176 219 217 192Z"/>
            <path fill="#b9e6ff" d="M160 159 329 55 190 167 176 219Z"/>
            <path fill="white" opacity=".4" d="M88 139 329 55 160 159Z"/>
            <path v-for="pos in ['translate(94 62)', 'translate(334 212) scale(.7)']" :key="pos" :transform="pos" d="M0-17Q1-1 17 0Q1 1 0 17Q-1 1-17 0Q-1-1 0-17"/>
          </g>
        </svg>
      </header>

      <section>
        <h2>{{ t('四步「许愿式迭代」', 'From wish to release in four steps') }}</h2>
        <ol class="steps">
          <li v-for="([zh, en, detail, english], i) in steps" :key="en">
            <span class="label">0{{ i + 1 }}</span>
            <h3>{{ t(zh, en) }}</h3>
            <p>{{ t(detail, english) }}</p>
          </li>
        </ol>
      </section>

      <section>
        <h2>{{ t('七大优化方向', 'Seven ways to contribute') }}</h2>
        <ul class="areas">
          <li v-for="[icon, zh, en, detail, english] in areas" :key="en">
            <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round">
              <path :d="icon"/>
            </svg>
            <div><h3>{{ t(zh, en) }}</h3><p>{{ t(detail, english) }}</p></div>
          </li>
        </ul>
      </section>

      <section class="rules">
        <h2>{{ t('贡献前须知', 'Before you contribute') }}</h2>
        <ul>
          <li v-for="[zh, en] in rules" :key="en">{{ t(zh, en) }}</li>
        </ul>
      </section>
    </div>
  </article>
</template>

<style scoped>
.contributor {
  --paper: #F7F7F5;
  --card: #FFFFFF;
  --line: #E6E6E4;
  --ink: #142944;
  --copy: #47586a;
  --blue: #1064ae;
  --ice: #e5f4ff;
  --highlight: #ace3ff;
  color: var(--ink);
  background: radial-gradient(ellipse 680px 500px at 87% 4%, rgb(56 189 248 / 22%), transparent), var(--paper);
  overflow-wrap: anywhere;
}
.dark .contributor {
  --paper: #151e2b;
  --card: #1d2a3a;
  --line: #344457;
  --ink: #f0f6ff;
  --copy: #c1cede;
  --blue: #86d3ff;
  --ice: #213f5c;
  --highlight: #175080;
}
.wrap { width: min(1120px, 90%); margin: auto; padding: 64px 0 88px; }
header { display: grid; grid-template-columns: 1.3fr 1fr; align-items: center; gap: 32px; }
.sky { width: 100%; color: var(--blue); }
.label { color: var(--blue); font: 600 14px/1.5 var(--vp-font-family-mono); letter-spacing: .08em; }
h1 { font-size: clamp(40px, 6vw, 78px); line-height: 1.15; letter-spacing: -.045em; margin: 16px 0; font-weight: 750; }
.LuminousHighlight { background: linear-gradient(transparent 69%, var(--highlight) 69% 92%, transparent 92%); }
p, .rules ul, small { color: var(--copy); line-height: 1.75; }
header p { font-size: 18px; max-width: 32em; }
.actions { display: flex; flex-wrap: wrap; gap: 12px; margin: 26px 0 10px; }
.actions a {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 12px 22px;
  border-radius: 12px;
  font-weight: 650;
  color: var(--blue);
  background: var(--card);
  border: 1px solid var(--line);
}
.actions .primary {
  color: white;
  background: linear-gradient(110deg, #0EA5E9, #3B82F6);
  border: 0;
  font-size: 19px;
  font-weight: 700;
  box-shadow: 0 6px 20px rgb(14 165 233 / 17%);
}
.actions a:hover { filter: brightness(.94); }
.actions a:focus-visible { outline: 3px solid var(--blue); outline-offset: 4px; }
small { font-size: 14px; }
section { margin-top: 64px; }
h2 { font-size: clamp(25px, 3vw, 34px); line-height: 1.3; font-weight: 700; margin-bottom: 24px; }
h3 { font-size: 19px; line-height: 1.35; font-weight: 650; margin-bottom: 8px; }
.steps, .areas { display: grid; gap: 16px; grid-template-columns: repeat(4, 1fr); }
.steps li, .areas li, .rules {
  background: var(--card);
  border-radius: 16px;
  border: 1px solid var(--line);
  padding: 24px;
}
.steps h3 { margin-top: 20px; }
.areas { grid-template-columns: repeat(2, 1fr); }
.areas li { display: flex; gap: 16px; }
.areas li:last-child { grid-column: 1 / -1; }
.areas svg {
  flex: none;
  width: 36px;
  height: 36px;
  background: var(--ice);
  color: var(--blue);
  padding: 8px;
  border-radius: 10px;
}
.rules { display: grid; grid-template-columns: 1fr 2fr; padding: 36px; gap: 24px; }
.rules ul { list-style: disc; padding-left: 20px; }
.rules li::marker { color: var(--blue); }
.rules li + li { margin-top: 10px; }
/* Keep the logo and navigation controls together on narrow tablets. */
@media (min-width: 768px) and (max-width: 959px) {
  :global(.contributor-2027 .VPNavBarTitle .title) { font-size: 0; }
}
@media (max-width: 960px) {
  .steps { grid-template-columns: repeat(2, 1fr); }
  header { grid-template-columns: 3fr 2fr; gap: 12px; }
}
@media (max-width: 720px) {
  .wrap { padding: 40px 0; }
  header, .rules { display: block; }
  .sky { display: none; }
  header p { font-size: 16px; }
  section { margin-top: 40px; }
  .actions a { padding: 10px 14px; }
  .steps, .areas { grid-template-columns: 1fr; gap: 12px; }
  .steps li, .areas li, .rules { padding: 20px; }
  .steps h3 { display: inline; margin-left: 12px; }
  .steps p { margin-top: 8px; }
}
</style>
