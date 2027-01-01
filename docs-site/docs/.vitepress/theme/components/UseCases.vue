<script setup lang="ts">
import { ref } from 'vue'
import { useData } from 'vitepress'

const { lang } = useData()
const en = lang.value.startsWith('en')
const t = (zh: string, english: string) => en ? english : zh
const url = (path: string) => (en ? '/en' : '') + path
const video = ref(false)
const review = ref(false)
const topic = t('出门了，怎么知道测试跑完没有？', 'Did the tests finish while I was away?')
const scenes = [
  ['00:00', t('镜头对准电脑，测试还在运行。', 'Show the tests still running on the computer.')],
  ['00:05', t('切到手机，打开刚才派任务的对话。', 'Cut to the same conversation on the phone.')],
  ['00:10', t('展示测试结果，追问哪一项没通过。', 'Show the result and ask which check failed.')],
]
const approved = t('已通过', 'Approved')
const requests = [
  [t('设备采购', 'Equipment'), t('研发部', 'Engineering'), t('待审批', 'Pending')],
  [t('差旅报销', 'Travel expenses'), t('市场部', 'Marketing'), approved],
  [t('权限申请', 'Account access'), t('设计部', 'Design'), t('待审批', 'Pending')],
]
const checks = [
  t('普通员工只能看到自己提交的申请。', 'Employees can only see their own requests.'),
  t('审批人只能处理分配给自己的申请。', 'Reviewers can only act on requests assigned to them.'),
  t('同一条申请重复提交不会产生第二条记录。', 'Submitting twice does not create a duplicate.'),
]
</script>

<template>
  <main class="casebook">
    <header class="intro">
      <div>
        <h1>{{ t('应用案例', 'Use cases') }}</h1>
        <p>{{ t('从一个选题写出两份稿件，从一项业务需求搭起内部系统。', 'See how people and agents work together on daily publishing and internal software.') }}</p>
      </div>
      <nav :aria-label="t('跳到案例', 'Jump to a case')">
        <a href="#jizhiliu">{{ t('内容运营', 'Publishing') }} ↓</a>
        <a href="#internal-systems">{{ t('内部系统', 'Internal tools') }} ↓</a>
      </nav>
    </header>

    <section id="jizhiliu" aria-labelledby="media-title">
      <div class="story">
        <div class="eyebrow">01 <i/> {{ t('内容运营', 'Publishing') }}</div>
        <h2 id="media-title">{{ t('机智流', '机智流 (Jizhiliu)') }}</h2>
        <p>{{ t('机智流用 ANet 支持微信公众号和视频号日更。', 'Jizhiliu uses ANet to publish daily on WeChat Official Accounts and Channels.') }}</p>
        <h3>{{ t('协作示例', 'Example workflow') }}</h3>
        <ol>
          <li>{{ t('编辑定下一个读者关心的问题，附上可引用的材料。', 'An editor picks a reader question and shares sources.') }}</li>
          <li>{{ t('两个 Agent 分头写公众号图文和视频号分镜，共用同一份素材。', 'Two agents use that material to draft an article and a video storyboard.') }}</li>
          <li>{{ t('编辑对照原文核实说法，分别审稿，决定是否发布。', 'The editor checks the facts, reviews both drafts and decides what to publish.') }}</li>
        </ol>
        <a class="action" :href="url('/tour')">{{ t('试试转发一条回复', 'Try a handoff') }} <span>→</span></a>
      </div>
      <figure>
        <div class="preview">
          <div class="preview-head">
            <strong>{{ t('一题两稿', 'One topic, two drafts') }}</strong>
            <div role="group" :aria-label="t('切换样稿', 'Sample format')">
              <button type="button" :aria-pressed="!video" @click="video = false">{{ t('公众号', 'Article') }}</button>
              <button type="button" :aria-pressed="video" @click="video = true">{{ t('视频号', 'Video') }}</button>
            </div>
          </div>
          <div aria-live="polite">
            <div class="cover">
              <b>{{ topic }}</b>
              <svg viewBox="0 0 192 148" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <g stroke-width="1" opacity=".45">
                  <path v-for="n in 14" :key="n" :d="'M-155 174C5 ' + (172-n*3) + ' 99 ' + (167-n*4) + ' 206 ' + (14-n*5)" />
                </g>
                <g transform="rotate(-8 76 78)">
                  <rect x="18" y="34" width="111" height="73" rx="6" fill="#1544bd"/>
                  <path d="M9 107h128l-7 8H16z" fill="white"/><path d="m35 55 6 5-6 5m14 0h17M35 79h58m-58 9h42" />
                </g>
                <g transform="rotate(9 143 82)">
                  <rect x="116" y="28" width="56" height="100" rx="10" fill="white" stroke="#1544bd"/>
                  <path d="M138 37h12m-14 83h16" stroke="#1544bd" />
                  <circle cx="144" cy="78" r="16" fill="#1544bd" />
                  <path d="m137 78 5 5 9-10"/>
                </g>
              </svg>
            </div>
            <div v-if="video" class="scenes">
              <p v-for="[time, action] in scenes" :key="time"><b>{{ time }}</b>{{ action }}</p>
            </div>
            <div v-else class="excerpt">
              <b>{{ t('图文开头', 'Opening paragraph') }}</b>
              <p>{{ t('出门前，你让电脑上的 Agent 跑一轮测试。电脑保持在线，路上拿出手机，打开同一个对话，就能看到测试结果。哪一项没通过？直接在这里追问。', 'You asked an agent to run the tests before heading out. Leave the computer online, open the same chat on your phone and read the results. A test failed? Ask about it right there.') }}</p>
            </div>
          </div>
        </div>
        <figcaption>{{ t('示例选题与样稿，仅用于说明协作方式。', 'Illustrative drafts, not published material.') }}</figcaption>
      </figure>
    </section>

    <section id="internal-systems" aria-labelledby="internal-title">
      <div class="story">
        <div class="eyebrow">02 <i/> {{ t('企业研发', 'Software delivery') }}</div>
        <h2 id="internal-title">{{ t('某上市公司', 'A publicly listed company') }}</h2>
        <p>{{ t('这家公司使用 ANet 搭建企业内部系统。以审批功能为例，可以这样拆分工作。', 'This company uses ANet to build internal systems. An approvals feature illustrates how a team could divide the work.') }}</p>
        <h3>{{ t('协作示例', 'Example workflow') }}</h3>
        <ol>
          <li>{{ t('业务负责人说明谁能提交、谁能查看、谁有审批权。', 'The business owner defines who can submit, view and approve requests.') }}</li>
          <li>{{ t('开发者让 Agent 根据权限规则搭建列表，逐项检查改动。', 'A developer asks an agent to build the list and reviews each change.') }}</li>
          <li>{{ t('测试 Agent 按角色检查越权和重复提交，负责人核对结果后验收。', 'A test agent checks access and duplicate submissions. The owner reviews the results before sign-off.') }}</li>
        </ol>
        <a class="action" :href="url('/enterprise')">{{ t('了解企业私有化', 'Explore private deployment') }} <span>→</span></a>
      </div>
      <figure>
        <div class="preview">
          <div class="preview-head">
            <strong>{{ t('审批工作台', 'Approvals') }}</strong>
            <div role="group" :aria-label="t('切换交付物', 'Sample deliverable')">
              <button type="button" :aria-pressed="!review" @click="review = false">{{ t('界面', 'UI') }}</button>
              <button type="button" :aria-pressed="review" @click="review = true">{{ t('验收', 'Checks') }}</button>
            </div>
          </div>
          <div class="system" aria-live="polite">
            <div><img src="/network/mark.svg" alt="" />{{ review ? t('验收清单', 'Acceptance criteria') : t('分配给我的申请', 'Assigned to me') }}</div>
            <ul v-if="review">
              <li v-for="check in checks" :key="check"><i aria-hidden="true"/>{{ check }}</li>
            </ul>
            <table v-else>
              <thead><tr><th>{{ t('申请事项', 'Request') }}</th><th>{{ t('部门', 'Team') }}</th><th>{{ t('状态', 'Status') }}</th></tr></thead>
              <tbody>
                <tr v-for="[name, team, status] in requests" :key="name">
                  <th scope="row">{{ name }}</th><td>{{ team }}</td><td><span :class="{ approved: status === approved }">{{ status }}</span></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <figcaption>{{ t('审批流程、界面和数据均为示例，不含客户内部资料。', 'The workflow, interface and data are examples. No internal customer material is shown.') }}</figcaption>
      </figure>
    </section>
  </main>
</template>

<style scoped>
.casebook {
  --ink: #181c22; --sub: #545b64; --line: #d8d9d6; --blue: #174ed1;
  --sheet: #fff; --back: #f1f2ef; --positive: #096c55;
  color: var(--ink); width: min(1152px,89%); margin: auto; padding-bottom: 48px;
  line-height: 1.55; overflow-wrap: anywhere;
}
.dark .casebook {
  --ink: #f2f1eb; --sub: #b3b9c2; --line: #383e45; --blue: #90b4ff;
  --sheet: #202329; --back: #15181d; --positive: #5bd8b3;
}
.intro, .preview-head, nav, .preview-head div, .eyebrow, .action, .system > div { display:flex; align-items:center; }
.intro { justify-content:space-between; gap:18px 36px; flex-wrap:wrap; padding:clamp(42px,5vw,76px) 0 36px; align-items:flex-end; }
h1, h2 { font-weight:670; letter-spacing:-.035em; line-height:1.14; text-wrap:balance; }
h1 { font-size:clamp(37px,4.5vw,64px); }
h2 { font-size:clamp(28px,3vw,42px); margin:14px 0; }
.intro p, .story > p { max-width:60ch; margin-top:16px; color:var(--sub); font-size:clamp(16px,1.25vw,18px); line-height:1.75; }
nav { gap:24px; flex-wrap:wrap; }
a { display:inline-flex; min-height:44px; align-items:center; color:var(--blue); font-weight:580; gap:8px; font-size:15px; }
a:hover { text-decoration:underline; text-underline-offset:5px; }
a:focus-visible, button:focus-visible { outline:2px solid var(--blue); outline-offset:3px; border-radius:6px; }
section {
  display:grid; grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr); gap:clamp(30px,6vw,88px);
  align-items:center; border-top:1px solid var(--line); padding:clamp(52px,5vw,78px) 0;
}
.eyebrow { gap:10px; font-size:14px; font-weight:600; color:var(--blue); font-variant-numeric:tabular-nums; }
.eyebrow i { width:24px; height:1px; background:currentColor; }
h3 { font-weight:630; margin:28px 0 12px; font-size:16px; }
ol { counter-reset:step; padding:0; margin:0; list-style:none; }
ol li { counter-increment:step; position:relative; padding-left:26px; font-size:15px; line-height:1.75; color:var(--sub); }
ol li + li { margin-top:10px; }
ol li::before { content:counter(step) "."; position:absolute; left:0; color:var(--blue); font-weight:600; }
.action { width:fit-content; margin-top:14px; }
figure { margin:0; min-width:0; }
.preview { padding:clamp(16px,2vw,26px); border:1px solid var(--line); border-radius:20px; background:var(--sheet); box-shadow:0 9px 22px -16px #14233e30; }
.preview-head { justify-content:space-between; gap:6px 12px; margin-bottom:18px; flex-wrap:wrap; }
.preview-head strong { font-size:18px; font-weight:630; }
.preview-head div { background:var(--back); border-radius:12px; padding:3px; }
button { min-width:60px; min-height:44px; border-radius:9px; padding:5px 16px; color:var(--sub); font-size:14px; font-weight:540; }
button[aria-pressed=true] { color:var(--blue); background:var(--sheet); box-shadow:0 1px 4px #14233e17; }
.cover { display:flex; align-items:center; justify-content:space-between; background:#1748c7; color:white; border-radius:12px; overflow:hidden; }
.cover b { flex:1; font-size:clamp(21px,1.9vw,28px); line-height:1.35; font-weight:620; text-wrap:balance; padding:22px 0 22px 6%; letter-spacing:-.022em; }
.cover svg { width:42%; align-self:stretch; overflow:visible; }
.scenes, .excerpt { margin-top:20px; min-height:118px; font-size:15px; line-height:1.7; color:var(--sub); }
.excerpt b { color:var(--ink); font-weight:600; }
.excerpt p, .scenes p + p { margin-top:6px; }
.scenes p { display:flex; gap:14px; }
.scenes b { color:var(--blue); font-variant-numeric:tabular-nums; font-weight:560; }
figcaption { margin:12px 4px 0; font-size:13px; color:var(--sub); }
.system { min-height:260px; background:var(--back); padding:20px; border-radius:12px; font-size:14px; }
.system > div { gap:10px; margin-bottom:16px; font-weight:600; font-size:16px; }
.system img { width:24px; }
.system ul { padding:0; list-style:none; }
.system li { display:flex; gap:12px; align-items:flex-start; padding:14px 0; border-top:1px solid var(--line); }
.system i { flex:none; margin-top:3px; width:15px; height:15px; border-radius:4px; border:1.5px solid var(--blue); }
table { width:100%; border-collapse:collapse; }
th, td { text-align:left; padding:13px 4px; color:var(--sub); font-weight:450; }
thead th { font-size:13px; padding-block:8px; }
tbody th { font-weight:550; color:var(--ink); }
tbody tr { border-top:1px solid var(--line); }
td:last-child, thead th:last-child { text-align:right; white-space:nowrap; }
td span { color:var(--blue); }
td .approved { color:var(--positive); }
@media (max-width:860px) {
  .casebook { width:min(650px,100% - 40px); padding-bottom:12px; }
  .intro { padding:36px 0 18px; gap:8px; }
  section { grid-template-columns:minmax(0,1fr); gap:20px; padding:36px 0 42px; }
  .intro p, .story > p { margin-top:12px; }
  .story { display:contents; }
  section { row-gap:0; }
  figure { grid-row:4; margin-top:20px; }
  h3 { margin-top:22px; }
  .action { margin-top:8px; }
}
@media (max-width:500px) {
  .casebook { width:calc(100% - 32px); }
  .preview { padding:14px; border-radius:16px; }
  .preview-head { margin-bottom:12px; }
  .preview-head strong { font-size:16px; }
  button { font-size:13px; padding-inline:9px; min-width:48px; }
  .cover b { padding:18px 0 18px 5%; font-size:clamp(17px,5vw,22px); }
  .scenes, .excerpt { margin-top:16px; font-size:14px; min-height:130px; }
  .system { padding:14px 12px; font-size:13px; }
  .system th, .system td { padding-inline:3px; }
}
</style>

<style>
@media (min-width:768px) and (max-width:959px) {
  .anet-cases .VPNavBar .wrapper { padding-inline:14px; }
  .anet-cases .VPNavBarTitle .title { font-size:16px; letter-spacing:-.035em; }
  .anet-cases .VPNavBarTitle .logo { height:26px; margin-right:6px; }
  .anet-cases .VPNavBarSearch { padding-left:8px; }
  .anet-cases .VPNavBarMenu > a,
  .anet-cases .VPNavBarMenuGroup > button { padding-inline:clamp(4px,1vw - 4px,7px); font-size:13px; }
}
</style>
