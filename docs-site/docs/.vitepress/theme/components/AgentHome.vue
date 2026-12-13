<script setup lang="ts">
import { computed, ref } from 'vue'
import { useData } from 'vitepress'

const { frontmatter, lang, isDark } = useData()
const en = computed(() => lang.value.startsWith('en'))
const tr = (zh: string, english: string) => en.value ? english : zh
const url = (path: string) => tr('', '/en') + path
const repo = 'https://github.com/sleep2agi/agent-network'
const title = computed(() => frontmatter.value.hero.text.split(en.value ? '. ' : '，'))
const step = ref(0)
const tab = ref(0)
const workspace = ref<HTMLDetailsElement>()
const handoff = computed(() => [
  { name: 'Claude Code', host: 'Mac mini', color: '#ffad7a', task: tr('定位问题', 'Investigate'),
    result: tr('复现了登录超时，已把日志发给 Codex。', 'Reproduced the login timeout. Sent logs to Codex.') },
  { name: 'Codex', host: 'Linux', color: '#82c0ff', task: tr('修复代码', 'Fix'),
    result: tr('修复了重试逻辑，请 OpenCode 跑回归测试。', 'Fixed the retry logic. OpenCode can run the tests now.') },
  { name: 'OpenCode', host: 'Windows', color: '#68f5d5', task: tr('回归测试', 'Verify'),
    result: tr('登录测试通过，修复分支等你审阅。', 'Login tests passed. The fix is ready for your review.') },
])
const shots = computed(() => [
  { id: 'chat', label: tr('对话', 'Chat'), title: tr('像微信一样指挥', 'Command it like a chat'),
    text: tr('发一句需求，附上报错截图。Agent 可以把任务交给另一台机器上的队友，带着结果回到对话里。', 'Share a bug report and a screenshot. Your agent can ask a teammate on another machine for help and bring the result back to the conversation.') },
  { id: 'tasks', label: tr('任务看板', 'Tasks'), title: tr('一眼看清整支军团', 'See your whole team at a glance'),
    text: tr('谁在改代码，谁在跑测试，哪项任务等你确认？看板把每个任务的负责人、状态和讨论放在一起。', 'See who is writing code, who is testing it and what needs your review. Each task keeps its owner, status and discussion together.') },
  { id: 'files', label: tr('文件', 'Files'), title: tr('直接打开队友交回的文件', 'Inspect the work itself'),
    text: tr('在会话旁查看项目目录，打开代码和测试报告，结合上下文继续追问。', 'Browse the project files beside the conversation. Read a diff or a test report and ask a follow-up without switching windows.') },
  { id: 'providers', label: tr('模型配置', 'Models'), title: tr('沿用你已有的模型服务', 'Use the providers you already pay for'),
    text: tr('为 OpenCode V2 选择模型服务商，按任务切换模型。也可以接入自己的推理服务。', 'Configure a provider for OpenCode V2, switch models for different tasks or connect your own inference service.') },
])
const shot = computed(() => shots.value[tab.value])
const shotUrl = computed(() => `/network/${shot.value.id}-${isDark.value ? 'dark' : 'light'}.webp`)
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
          <a class="signature" :href="repo"><span></span> Agent Network <i>/</i> {{ tr('开源 · 自托管', 'Open source · Self-hosted') }}</a>
          <h1>{{ title[0] }}{{ en ? '.' : '，' }}<br><em>{{ title[1] }}</em></h1>
          <p>{{ frontmatter.hero.tagline }}</p>
          <div class="choices">
            <a class="solid" :href="url('/download')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>{{ tr('下载客户端', 'Download app') }}</a>
            <button class="outline" @click="tryDemo">{{ tr('体验工作台', 'Try the demo') }} <span>↗</span></button>
          </div>
          <div class="more"><a :href="url('/guide/getting-started')">{{ tr('快速上手', 'Get started') }} →</a><a :href="url('/enterprise')">{{ tr('企业私有化', 'Enterprise') }} →</a></div>
        </div>
        <div class="scenario">
          <div class="map">
            <svg class="orbits" viewBox="0 0 600 410" fill="none" aria-hidden="true">
              <defs>
                <linearGradient id="hub-signal"><stop stop-color="#85aaff"/><stop offset="1" stop-color="#4bf0d8"/></linearGradient>
                <radialGradient id="hub-core"><stop stop-color="#3269d2"/><stop offset=".78" stop-color="#11264f"/><stop offset="1" stop-color="#24569e"/></radialGradient>
                <pattern id="hub-dots" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="#81b4ff" opacity=".33"/></pattern>
              </defs>
              <circle cx="300" cy="210" r="208" fill="url(#hub-dots)"/>
              <g stroke="#7199ef" stroke-width=".8" opacity=".34">
                <ellipse v-for="i in 12" :key="i" cx="300" cy="210" :rx="218+i*5" :ry="89+i*4" :transform="`rotate(${i*4-34} 300 210)`"/>
                <circle v-for="r in [82,115,181]" :key="r" cx="300" cy="210" :r="r" stroke-dasharray="2 6"/>
              </g>
              <g v-for="(d,i) in ['M300 210Q192 217 130 99','M300 210Q411 215 468 119','M300 210Q300 296 379 340']" :key="d">
                <path :d="d" :stroke="handoff[i].color" stroke-width="2" opacity=".6"/>
                <path v-if="step===i" class="signal" :d="d" pathLength="100" stroke="white" stroke-width="3" stroke-linecap="round"/>
              </g>
              <circle cx="300" cy="210" r="59" fill="url(#hub-core)" stroke="url(#hub-signal)" stroke-width="2"/>
              <path d="M266 238 285 181 303 238V181L334 238V181" stroke="url(#hub-signal)" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
              <circle v-for="(point,i) in [[90,258],[211,73],[460,278],[501,153],[222,338],[374,84]]" :key="i" :cx="point[0]" :cy="point[1]" r="3" fill="#81cbff"/>
            </svg>
            <button v-for="(a,i) in handoff" :key="a.name" :class="['node','n'+i]" :style="{'--agent':a.color}" :aria-pressed="step===i" @click="step=i">
              <b>{{ a.name }}</b><small>{{ a.host }} · {{ a.task }}</small>
            </button>
            <span class="hub">ANet Hub</span>
          </div>
          <div class="receipt">
            <div><small>{{ tr('任务示例', 'EXAMPLE') }} &nbsp; / &nbsp; 0{{ step+1 }} — 03</small><b>{{ tr('修复登录超时', 'Fix the login timeout') }}</b></div>
            <p aria-live="polite"><strong :style="{color:handoff[step].color}">{{ handoff[step].name }}</strong> {{ handoff[step].result }}</p>
            <button :aria-label="tr('查看下一步','Next step')" @click="step=(step+1)%3">{{ step===2 ? '↺' : '→' }}</button>
          </div>
        </div>
      </div>
      <div class="wrap engines">
        <a :href="url('/guide/support-matrix')">{{ tr('支持的运行时','Supported runtimes') }} ↗</a>
        <span v-for="name in ['Claude Code','Codex','OpenCode','Grok','Antigravity']" :key="name">{{ name }}</span>
      </div>
    </section>
    <section class="wrap tour">
      <div class="tourHead">
        <div><small>{{ tr('桌面工作台','Workspace') }}</small><h2>{{ shot.title }}</h2></div>
        <div class="tabs"><button v-for="(item,i) in shots" :key="item.id" :title="item.title" :aria-pressed="tab===i" @click="tab=i">{{ item.label }}</button></div>
      </div>
      <p aria-live="polite">{{ shot.text }}</p>
      <a :href="shotUrl" class="screen" target="_blank" rel="noopener"><img :src="shotUrl" :alt="shot.title" width="2880" height="1800" loading="lazy"/></a>
      <details ref="workspace" id="workspace"><summary>{{ tr('打开交互演示，试试派活和审批', 'Try assigning and approving tasks') }}</summary>
        <HeroInteractiveDemo :lang="en ? 'en' : 'zh'"/>
      </details>
    </section>
    <section class="control">
      <div class="wrap split">
        <div>
          <small>{{ tr('自托管','Self-hosted') }}</small>
          <h2>{{ tr('军团在你自己的机器上', 'Your team runs on your machines') }}</h2>
          <p>{{ tr('先用桌面端内置的 Hub 连接本机。再把服务器和其他电脑接进来，每台机器上的 Agent 都能接任务、发消息、交回结果。','Start with the Hub built into the desktop app. Connect your servers and laptops so agents on each machine can take tasks, exchange messages and report back.') }}</p>
          <a :href="url('/guide/architecture')">{{ tr('查看系统架构', 'Explore the architecture') }} →</a>
        </div>
        <img :src="`/network/architecture-${en ? 'en' : 'zh'}.webp`" :alt="tr('客户端通过 Hub 连接笔记本和服务器','Clients connect to agents on laptops and servers via the Hub')" width="2048" height="1020" loading="lazy"/>
      </div>
    </section>
    <section class="wrap split start">
      <div><small>{{ tr('开始使用','Get started') }}</small><h2>{{ tr('从第一个 Agent 开始','Connect your first agent') }}</h2>
        <p>{{ tr('在桌面端登录已有的模型服务，或者使用 CLI 把开发机接入网络。','Sign in to your existing provider on desktop or use the CLI to connect a development server.') }}</p>
        <div class="choices"><a class="solid" :href="url('/download')">{{ tr('下载客户端','Download app') }} ↓</a><a :href="url('/guide/install')">{{ tr('安装 CLI','Install CLI') }} →</a></div>
        <div class="more"><a :href="repo">GitHub ↗</a><a :href="url('/changelog')">{{ tr('更新日志','Changelog') }}</a><a :href="url('/community')">{{ tr('社区','Community') }}</a><a :href="url('/privacy')">{{ tr('隐私政策','Privacy') }}</a></div>
      </div>
      <figure><video controls playsinline preload="none" poster="/network/tour.svg" :aria-label="tr('产品介绍','Product tour')" src="/intro/anet-intro-v6.mp4"/>
        <figcaption>{{ tr('48 秒产品介绍 · 片中数据截至 2026 年 11 月 15 日','48-second tour · Figures as of November 15, 2026') }}</figcaption></figure>
    </section>
  </main>
</template>

<style>
/* Keep the documentation nav accessible on tablets; secondary links are in the footer. */
@media (min-width:768px) and (max-width:1150px){
  .Layout:has(.network) .VPNavBarMenu > a:is([href$="/community"],[href$="/privacy"]){display:none}
  .Layout:has(.network) .VPNavBarMenu > a,.Layout:has(.network) .VPNavBarMenuGroup > button{padding-inline:7px}
}
@media (min-width:768px) and (max-width:925px){
  .Layout:has(.network) .VPNavBarSearch .DocSearch-Button-Placeholder,
  .Layout:has(.network) .VPNavBarSearch .DocSearch-Button-Keys,
  .Layout:has(.network) .VPNavBarMenu > a[href$="/enterprise"]{display:none}
}
</style>

<style scoped>
.network{--sky:#77bcff;--ink:#070e1c;--soft:#b3c4de;--edge:#ffffff21;--dim:var(--vp-c-text-2);color:var(--vp-c-text-1);font-family:Inter,system-ui,sans-serif}
.wrap{width:min(1180px,90%);margin:auto}
.launch,.control{background:var(--ink);color:white}
.launch{background:radial-gradient(ellipse at 76% 38%,#142c57 0%,transparent 46%),linear-gradient(112deg,#050a13,#0a152c 68%,#061020);overflow:hidden}
.opening,.split{display:grid;grid-template-columns:46% 54%;align-items:center}
.opening{padding:52px 0 60px;min-height:625px}
.pitch{position:relative;z-index:1}
.signature,.more,.choices,.engines,.tourHead,.tabs,.receipt div{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.signature{font-size:14px;letter-spacing:.02em;color:#c3d2e8;gap:11px;width:fit-content}
.signature i{color:#5d708d}.signature span{width:7px;height:7px;border-radius:50%;background:#73f4d5;box-shadow:0 0 14px #5afad5}
h1{margin:26px 0 22px;font-size:clamp(46px,5vw,76px);font-weight:750;letter-spacing:-.055em;line-height:1.17}
.english h1{font-size:clamp(48px,4.8vw,70px);line-height:1.06}
h1 em{font-style:normal;background:linear-gradient(107deg,#7eacff 10%,#62f1d4 95%);background-clip:text;color:transparent}
.pitch p,.split p,.tour>p{font-size:17px;line-height:1.8;color:var(--dim);max-width:29em;text-wrap:pretty}
.pitch p,.control p{color:var(--soft);width:94%}
.choices{margin-top:30px;font-size:16px;font-weight:650;gap:14px}
.choices .solid,.outline{display:inline-flex;align-items:center;justify-content:center;gap:10px;min-height:51px;padding:0 22px;border-radius:12px;transition:transform .2s,background .2s}
.choices .solid{background:#2864dc;color:white;box-shadow:0 8px 32px #1a5de332}
.launch .solid{background:#f2f7ff;color:#091428}
.solid svg{width:19px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.outline{border:1px solid #ffffff40;background:#ffffff08}.outline:hover{background:#ffffff15}
.solid:hover{transform:translateY(-2px)}
.more{gap:24px;margin-top:22px;font-size:14px;color:var(--dim)}.pitch .more{color:var(--soft)}
.network a:not(.solid):hover{text-decoration:underline;text-underline-offset:4px}
.map{position:relative;aspect-ratio:600/410;max-width:600px;margin:auto;background:radial-gradient(circle at 50% 52%,#296cda5c,transparent 38%)}
.orbits{width:100%;height:100%;position:absolute;inset:0;overflow:visible}
.signal{stroke-dasharray:10 90;animation:packet 2.4s linear 2;filter:drop-shadow(0 0 4px #fff)}
@keyframes packet{to{stroke-dashoffset:-100}}
.hub,.node{position:absolute;transform:translate(-50%,-50%)}
.hub{left:50%;top:71%;font-size:13px;letter-spacing:.02em;color:#bdd6ff;font-weight:650}
.node{background:linear-gradient(130deg,#1a2f52,#0c1930);box-shadow:0 12px 30px #0004;border:1px solid #9bb5e24a;border-radius:15px;padding:14px 17px;text-align:left;white-space:nowrap;line-height:1.35;transition:border-color .25s,box-shadow .25s}
.n0{left:23%;top:23%}.n1{left:80%;top:28%}.n2{left:67%;top:84%}
.node[aria-pressed=true],.node:hover{border-color:var(--agent);box-shadow:0 0 34px color-mix(in srgb,var(--agent) 19%,transparent)}
.node b{font-size:17px}.node b::before{content:'';display:inline-block;width:8px;height:8px;margin-right:10px;border-radius:50%;background:var(--agent);box-shadow:0 0 10px var(--agent)}
.node small{display:block;color:#bed0ec;font-size:13px;margin-top:5px}
.receipt{position:relative;background:#0b142477;border:1px solid var(--edge);border-radius:16px;padding:18px 72px 18px 22px;max-width:530px;margin:auto}
.receipt small{font:12px monospace;color:#acc7f0;letter-spacing:.08em}.receipt p{color:#c8d7ea;font-size:14px;margin-top:6px;min-height:2lh}.receipt strong{margin-right:6px}
.receipt button{position:absolute;top:50%;right:18px;transform:translateY(-50%);border-radius:50%;width:40px;height:40px;border:1px solid #ffffff42;font-size:21px}.receipt button:hover{background:#ffffff1f}
.engines{border-top:1px solid var(--edge);justify-content:space-between;padding:30px 0 34px;color:#d5def0;font-size:18px;font-weight:650;letter-spacing:-.025em}
.engines a{font-size:14px;font-weight:450;color:var(--soft)}
.tour,.split{padding:clamp(60px,7vw,104px) 0}
.tourHead{justify-content:space-between;align-items:end}
.tourHead small,.split small{color:var(--vp-c-brand-1);font:600 14px monospace;letter-spacing:.12em;text-transform:uppercase}
h2{font-size:clamp(30px,3vw,44px);letter-spacing:-.045em;line-height:1.22;font-weight:720;margin:14px 0 0;text-wrap:balance}
.tabs{background:var(--vp-c-bg-mute);border-radius:12px;gap:2px;padding:4px}
.tabs button{border-radius:9px;font-size:15px;padding:9px 17px;color:var(--dim)}
.tabs [aria-pressed=true]{background:var(--vp-c-bg);box-shadow:0 2px 6px #101c3620;color:var(--vp-c-brand-1);font-weight:650}
.tour>p{margin:20px 0 32px;max-width:48em}
.screen{display:block;padding:clamp(12px,3vw,46px);background:linear-gradient(135deg,#94b6ff,#c2deff 48%,#83e3db);border-radius:24px}
.screen img{border-radius:12px;box-shadow:0 14px 40px #17295142;width:100%;height:auto}
details{scroll-margin-top:88px;margin-top:28px}
summary{color:var(--vp-c-brand-1);font-weight:600;cursor:pointer;text-align:center;padding:12px}
.split{grid-template-columns: .85fr 1.15fr;gap:7%}
.split p{margin:20px 0 24px}.split a:not(.solid){color:var(--vp-c-brand-1);font-weight:600}
.control small,.control a:not(.solid){color:var(--sky)}
.control img,.start video{width:100%;height:auto;border-radius:18px;border:1px solid var(--edge)}
.start video{aspect-ratio:16/9;background:#030815;display:block}figcaption{font-size:13px;color:var(--dim);margin-top:10px}
@media(max-width:1040px){.wrap{width:92%}.node{padding:10px 12px}.node b{font-size:15px}.node small{font-size:12px}.hub{font-size:11px}.receipt{padding:14px 59px 14px 16px}.receipt button{right:12px}.engines{font-size:16px}}
@media(max-width:840px){.opening,.split{grid-template-columns:1fr;gap:30px}.opening{padding:54px 0 40px}.wrap{width:min(92%,620px)}.pitch{text-align:center}.pitch p,.signature{margin-inline:auto}.pitch .choices,.more,.engines{justify-content:center}.engines{gap:10px 19px}.engines a{width:100%;text-align:center}.start .more{justify-content:start}.scenario{margin-top:-16px}.screen{border-radius:16px}.tabs button{font-size:14px;padding:8px 11px}.split p,.tour>p{max-width:none}.pitch p,.split p,.tour>p{font-size:16px}.english h1{font-size:clamp(40px,8vw,60px)}}
@media(max-width:520px){.opening{padding-top:42px}.signature{font-size:12px}h1{font-size:10vw;margin:20px 0 14px}.english h1{font-size:9.6vw}.pitch p{font-size:15px}.choices{gap:10px;margin-top:20px}.choices .solid,.outline{font-size:14px;min-height:46px;padding:0 14px;gap:7px}.map{margin:10px auto 18px}.node{border-radius:10px;padding:7px 9px}.node b{font-size:13px}.node small{font-size:10px;margin-top:2px}.hub{font-size:10px;top:72%}.node b::before{width:6px;height:6px;margin-right:6px}.receipt div{gap:6px;font-size:14px}.receipt small{font-size:10px}.receipt p{font-size:13px}.tabs{flex-wrap:nowrap;width:100%;justify-content:space-between}.tabs button{font-size:13px;flex:auto;padding:8px 3px}.tourHead{gap:22px}.more{gap:16px}.engines{font-size:14px}.screen img{border-radius:6px}}
@media(prefers-reduced-motion:reduce){.signal{animation:none}.solid:hover{transform:none}}
</style>
