# 10 分钟跑通第一个节点

<!-- 🔴 下面这两条戳被 scripts/check-doc-version-claims.py 读取,渲染出来看不见。
     本页有多处**带版本号的行为断言**(某个版本上第一条命令会怎样),它们在发版那一刻
     同时变假。release gate 会拿正在发的版本和这两条戳比对,不一致就拦下发布并列出
     每一处需要改的行。改了正文也要改戳,反之亦然 —— 两边不一致时门同样会红。
     latest 标记已核对的通道版本，preview 标记本页核对的版本；是否发布另核 npm 精确版本；
     讲历史的版本引用(如 `≤ 2.3.0-preview.37`)故意不标。 -->
<!-- version-claim: package=agent-network channel=latest version=2.3.0-preview.221 -->
<!-- version-claim: package=agent-network channel=preview version=2.3.4 -->

从启动 Hub 到在 Dashboard 里和第一个 Agent 对话，**4 步**。每步一条命令 + 一句验证。

**开始之前**：按[安装](/guide/install)装好 Node.js ≥ 22.13、Bun ≥ 1.2 和 `anet`，`anet -v` 能正常输出。已经装过、只想升级的，走[升级指南](/guide/upgrade)。

::: tip 最快路径（推荐）：有 Claude 订阅就零配置
本机装好 Claude Code CLI（`npm i -g @anthropic-ai/claude-code`）并 `claude auth login` 后，第 3 步**选 `claude-code-cli` runtime**：不用填 API key、不用选模型。没有 Claude 订阅就用 `claude-agent-sdk` + 一个模型 API key（MiniMax / DeepSeek / 书生 / 小米），见第 3 步。
:::

---

## 1. 启动 Hub {#start-hub}

打开第一个终端, **保持开着**：

```bash
anet hub start
```

启动后默认监听 `http://127.0.0.1:9200`, SQLite 数据库在 `~/.commhub/commhub.db`, 并自动创建管理员 **`admin`**，密码是一个**随机生成、只打印这一次**的 `anet-xxxxxxxx…` 串（`latest` 与 `preview` 两条通道都是这样）。**当场把它存下来**，第 2 步登录要用。

::: warning 公网部署立刻改密
首次登录后会提示你改掉这个随机密码。任何 `--host 0.0.0.0` 公网部署都要立刻 `anet passwd` 改成自己的强密码。想自己指定初始密码：`anet hub start --password <pass>`，或设环境变量 `ANET_HUB_BOOTSTRAP_PASSWORD`。
:::

::: tip 停止 / 查看状态
`anet hub status` / `anet hub stop`（不用 `lsof + kill`）。
:::

---

## 2. 启动 Dashboard 并登录 {#login}

开第二个终端, **保持开着**：

```bash
anet hub dashboard
```

浏览器访问 `http://localhost:3000`, 用 `admin` 加**你自己那次 `anet hub start` 打印的密码**登录。

::: warning 密码从 `anet hub start` 的输出里取,不要照抄这里
`anet hub start` 第一次跑的时候会打印一次管理员凭据:

```
✅ Admin account created
   username: admin
   password: <这里打印的那个串>
   Store this password now; it will not be shown again.
```

已核对的 `latest`（`2.3.0-preview.221`）打印随机密码（该路径自 `.181` 起未改），形如 `anet-` 加 22 位十六进制字符。**已发布**的干净 SemVer CLI `2.3.4` 配对 agent-node `2.5.4`（新增数字员工个人名片本地档案解析 `#4184`、一键 Git Worktree 隔离创建与安全清理 `#4179`、Codex 脱敏登录态采集与单节点 Device Code 控制器 `#4175`、Antigravity 脱敏账号与登录后强刷 `#4165`/`#4034`、以及 `#4163`/`#4044`/`#4159` 运行时稳定性修复）；**已发布**的正式版 CLI `2.3.3` 精确配对 agent-node `2.5.3`（新增 `claude-agent-sdk` 全局 Hub Provider 原子 `0600` 接入与 Vault 热轮换 `#4152`、修复 OpenCode V2 Vault `_envRef` 引用 `#4048`，并同步共享 14 域名探针白名单镜像 `#4153`）；**已发布**的正式版 CLI `2.3.2` 精确配对 agent-node `2.5.2`（新增 OpenCode V2 原生 Provider 18 项受控操作：332+ 内置 Provider 目录、API Key/动态表单/Hub Vault、OAuth/Command、多账号管理与自定义 `opencode.json` `providers` 0600 CRUD / Hub Provider 三协议一键下发 `#4140`/`#4141`/`#4142`/`#4144`）；**已发布**的正式版 CLI `2.3.1` 精确配对 agent-node `2.5.1`（新增 OpenCode V2 Token/Cost 增量与活跃上下文快照 `opencode_usage` 采集 `#6047`，以及 `remote-stage` 节流窗 `tool_call` 高优保真队列与多 Runtime 工具标签归一化 `#6057`）。**已发布**的正式版 CLI `2.3.0` 精确配对 agent-node `2.5.0`（含 OpenCode V2 owned 节点自动挂载 `commhub_upload` 与 `ANET-COMMHUB.md` `upload_file` 引导 `#4104`/`#4106`、134 条凭据脱敏夹具跨端对齐 `#4096`，以及干净 SemVer 配对版本比较 `#4111`；正在晋级 `latest` 前的真实环境烟测窗口）；**已发布**的 CLI `2.3.0-preview.284` 配对 agent-node `2.5.0-preview.247`（新增 Antigravity `agy` 周额度与 5h 剩余额度零 token 采集 `#6022`、本机节点文件双向直传与 `reply-index` `#6012`、以及 Hub `/health` `task_sender_is_node_owner` 入站归属 fail-closed `#4097`）；`2.3.0-preview.283` 精确配对 agent-node `2.5.0-preview.246`（修复 `#6005` `.245` `CURRENT_TASK_ID` 投毒热保活根因、新增脱敏 INFO 级 `warm=hit/miss` 日志、默认保活 TTL 提升至 60 分钟并缓存 `checkAgyReadiness` 成功态，PR `#4088`；含 `.282`/`.245` 的 新增 Antigravity `agy acp` 常驻保活 `#6005`、OpenCode V2 共存与 Codex 本机实时流 `#6004`、远程 `onConsumed` 修正与脱敏实时步骤上报 `#6007`、弱网启动容错 `#6000`；含 `.281`/`.244` 的 新增 Local 体验本机私有 IPC v1 实时过程流与打断控制 `#5995`、SSE 断网/休眠低 CPU 秒级自愈 `#5986`、节点文件浏览隐藏 `.anet` 凭据与 local-ipc 令牌 `#4069`、macOS 可回收内存口径修复 `#4064`），并在 CLI 侧新增 `anet skill` 命令族与 Hub Skills 同步支持（`#5991`）及 Claude 会话键修复（`#4032`）。**已发布**的 CLI `2.3.0-preview.280` 精确配对 agent-node `2.5.0-preview.243`（修复 `ack_inbox` 对已签收记录误重试 `#3784`、SSE 断连满 1 小时后每 5 分钟低频重连 `#3787`），并在全局 `agent-node` 比当前 CLI 预期版本更新时明确给出升级 CLI 或对齐精确版本的安装命令（`#3795`）。**已发布**的 CLI `2.3.0-preview.279` 只更新配对常量，指向 agent-node `2.5.0-preview.242`：Windows 节点回复里贴本机文件（`C:\…`、`C:/…`、`/C:/…`）现在能上传，裸 `/…` 路径里的 `%20` 也会 decode（带空格/中文文件名不再判「不存在」）；回复附件上限改为按**成功数**算（扫描 50 / 成功 6），前面的失败链接不再吃掉配额，超额会显式标注。**已发布**的 CLI `2.3.0-preview.278` 只更新配对常量，指向 agent-node `2.5.0-preview.241`：节点端支持密钥授权分发的 Phase 2（声明式授权/离线补发/一键轮换/秒级吊销）与 Phase 3（高敏密钥纯内存 + X25519 信封）。**已发布**的 CLI `2.3.0-preview.277` 只更新配对常量，指向 agent-node `2.5.0-preview.240`：运行时能看到节点已配置的密钥变量名（绝不含值），克隆支持复制 Skills/规则，项目有大目标文档。**已发布**的 CLI `2.3.0-preview.276` 只更新配对常量，指向 agent-node `2.5.0-preview.239`（支持空 `agy` 节点克隆 runtime 归一、补齐克隆节点 `secrets-source.json` 绑定、支持 `copy_secrets` 本机 `0600` 原子复制节点专属密钥且零明文过 Hub，并过滤超过 24 小时的启动迟到补发记录；`#3963` / `#3960`）。**已发布**的 CLI `2.3.0-preview.275`（跳过 `.274`，那次发布在 publish 前已取消、没有发出）为 `claude-code` 频道新增 S3/OSS 直传上传与流式落盘下载，并给直传主路由、区域 fallback 与 Hub `?proxy=1` 兜底每次尝试使用独立 `AbortController`（`#3954` / `#3956`）；精确配对 agent-node `2.5.0-preview.238`。**已发布**的 CLI `2.3.0-preview.273` 只更新配对常量，指向 agent-node `2.5.0-preview.237`：保存密钥后下一次请求直接用新值，不重启进程、会话 ID 不变（5 个自拉起 runtime；忙时延后到空闲，被遮住时报 `shadowed` 且不重启；`#5675` PR-3 Phase-1）。**已发布**的 CLI `2.3.0-preview.272` 只更新配对常量，指向 agent-node `2.5.0-preview.236`：用户点停止后回「已按要求停止。」（有部分文本附「停止前已产出：…」），不再显示成模型错误；超时与上游断开仍报错（`#5392`）。**已发布**的 CLI `2.3.0-preview.271` 只更新配对常量，指向 agent-node `2.5.0-preview.235`：所有 runtime 的停止回执都带 `interrupted: true/false`，App 点「停止」立刻能确认已停，不再卡「已发送，节点未确认（可能仍在跑）」（`#3914`）。**已发布**的 CLI `2.3.0-preview.270` 只更新配对常量，指向 agent-node `2.5.0-preview.234`：Antigravity（`agy`）节点换模型不再重启，不会掉线 12–60 秒、会话保留（`#3889`；需 Hub `0.9.0-preview.301`，只对自报 `agy_hot_model_capable` 的节点走热切换；同时改设置或频道的仍会重启）。**已发布**的 CLI `2.3.0-preview.269` 在对方节点收不了原子回复、只能用「叫醒任务」送达回复时，把这条任务标成回复；Hub `0.9.0-preview.300` 不再因此提醒发送方「任务可能没人收尾」（`#3893`）；仍与 agent-node `2.5.0-preview.233` 配对。**已发布**的 CLI `2.3.0-preview.268` 只更新配对常量，指向 agent-node `2.5.0-preview.233`：会话交给新节点时若 OpenCode 被拒，日志会写明原因（CLI 早就打印了原因，但交接流程只保留错误码，`#3890`）；Hub 仍为 `0.9.0-preview.299`。**已发布**的 CLI `2.3.0-preview.267` 修复 OpenCode 共存节点 `anet node start <名字> --new-session` 不生效（原先被静默丢掉、仍恢复旧会话，`#3886`），`anet node stop` 停掉 OpenCode 节点后不再误报「not running locally」（`#3887`），并在 OpenCode 测试二进制被拒时说明是哪一项检查没过（`#3878`）；仍与 agent-node `2.5.0-preview.232`、Hub `0.9.0-preview.299` 配对（节点与服务端无改动）。**已发布**的 CLI `2.3.0-preview.266` 同步让 OpenCode 共存节点与 Claude 路径一致、索要密钥必须走安全卡片 `request_secret`（`#3882`），并更新配对常量指向 agent-node `2.5.0-preview.232`（同机同名节点通过 `agent-node.lock` 防双开，第二次启动直接拒绝并给出持有进程 PID 与 `anet node stop` 提示，崩溃遗留锁自动回收、Windows 符号链接 fail-closed；所有 AI 运行时索要密钥统一走安全卡片 `request_secret`，不让用户把密钥写进文件；Hub `0.9.0-preview.299` 对齐版本号，服务端行为与 `.298` 一致）。**已发布**的 CLI `2.3.0-preview.265` 修复 `anet node ls` 与 `sseAllConnected` 匹配带网络前缀的 SSE 键、修复 OpenCode V2 建节点不再误报 V1 安装警告、修复 `anet node create --network <id|name>` 真正生效并补齐 `--help`，配对 agent-node `2.5.0-preview.231`（Antigravity 节点上报实时 `agySessionId`；Hub `0.9.0-preview.298` 在 `/api/status` 规范投影 `runtime: "antigravity-acp"`）。**已发布**的 CLI `2.3.0-preview.264` 只改配对常量，指向 agent-node `2.5.0-preview.230`（修复 `agy models` Tab 分隔解析让 `agy_models` 完整上报 27 个可用模型；节点心跳 `secret_keys` 合并上报 `node-secrets.json` 键名不回传值；Hub 侧 `0.9.0-preview.297` 新增 `POST /api/tasks/:id/recall` 原子消息撤回）。**已发布**的 CLI `2.3.0-preview.263` 在 source resume 前拒用 OpenCode 二进制时会写明原因，并配对 agent-node `2.5.0-preview.229`（新增聊天密钥卡片 `request_secret` / `reply_secret_request` 能力——Hub 侧生效需运维重启 `commhub-hub`；Antigravity 缺程序/读不出版本时给清晰人话提示；OpenCode V2 无原因失败给出排查指引；补齐 Hub 在 PostgreSQL 下的 rowid 兼容修复）。**已发布**的 CLI `2.3.0-preview.262` 只改配对常量，指向 agent-node `2.5.0-preview.228`（Antigravity 节点不再在每次回复前面重复上一轮的内容；Claude 节点启动时在日志里写明用的是哪个 claude 程序）。**已发布**的 CLI `2.3.0-preview.261` 只改配对常量，指向 agent-node `2.5.0-preview.227`（被本机 daemon「接管」的节点，从远程启动后不再被误报为启动失败；用 `anet node start` 启动的节点也能被接管——两者自 11 月 10 日起失效）。**已发布**的 CLI `2.3.0-preview.260` 指向 agent-node `2.5.0-preview.226`（原生 Windows 上 Codex 共存节点恢复可以启动——自 11 月 17 日起它能新建但启动被拒；其余被拒绝的启动方式现在会说明是哪个参数或运行时不行、该怎么办）。**已发布**的 CLI `2.3.0-preview.259` 指向 agent-node `2.5.0-preview.225`（原生 Windows 上可以把 OpenCode V2 节点连到本机已在运行的共享 Server：`anet node create / start / stop` 可用，停止、强行结束后恢复原会话均在两台真机验证；Antigravity 未登录时新建节点会显示「未登录」，报错改为一句人话）。**已发布**的 CLI `2.3.0-preview.258` 只改配对常量：指向 agent-node `2.5.0-preview.224`（任务进行中点「停止」会立即处理：claude / codex-app-server / antigravity / grok 不再等当前任务跑完；真机验证在发布后进行）。**已发布**的 CLI `2.3.0-preview.255` 只改配对常量：指向 agent-node `2.5.0-preview.221`（回合控制能力位 `turn_interrupt_capable`/`turn_steer_capable`，以及 agy ACP 历史重放修复 —— 不再每轮复读 96–98KB）。**已发布**的 CLI `2.3.0-preview.254` 只改配对常量：指向 agent-node `2.5.0-preview.220`（agy 节点上报 `agy_models` 与 `agy_login_state`；探测在后台跑、读不到一律 unknown，不影响心跳）。**已发布**的 CLI `2.3.0-preview.253` 只改配对常量：指向 agent-node `2.5.0-preview.219`（把「CLI 在等一个选项」的信号接到 Hub：agy / grok 子进程 stderr 观测 → `interactive_prompt` → `/api/nodes` 的 `prompt_pending`；跑完一轮即清除）。**已发布**的 CLI `2.3.0-preview.252` 只改配对常量：指向 agent-node `2.5.0-preview.218`（OpenCode V2 思考档位持久化：切换成功后才写回配置，重启时尽力恢复；失败/未知不落盘）。**已发布**的 CLI `2.3.0-preview.251` 只改配对常量：指向 agent-node `2.5.0-preview.217`（节点在 config_snapshot 顶层上报 workdir，Hub 的 `workdir_state` 才能从 `not_reported` 变 `reported`）。**已发布**的 CLI `2.3.0-preview.250` 只改配对常量：指向 agent-node `2.5.0-preview.216`（浏览器能力修正版 —— `browser-use get text body`、`--no-sandbox` 每条命令都带、不再主动 close）。**已发布**的 CLI `2.3.0-preview.249` 只改配对常量：指向 agent-node `2.5.0-preview.215`（建节点时默认铺浏览器能力：`.agents/skills` + `.claude/skills` 的 browser-use SKILL.md 与 `.anet/bin/browser-use` wrapper；Linux 自动带 `--no-sandbox`，可选 `BROWSER_USE_ALLOWED_DOMAINS` 域白名单）。**已发布**的 CLI `2.3.0-preview.248` 只改配对常量：指向 agent-node `2.5.0-preview.214`（agy 版本不 match 只告警不 throw，`AGY_STRICT_VERSION=1` 才严格锁版本；会话回放去掉前缀堆叠）。**已发布**的 CLI `2.3.0-preview.247` 只改配对常量：指向 agent-node `2.5.0-preview.213`（该运行时接了 `#4821` 的 daemon 侧会话列表 bridge：拉 Hub 请求 → 读本地 OpenCode V2 → 回填原始页，读不到就报错、不装空列表）。**已发布**的 CLI `2.3.0-preview.246` 修一处重复提示：Node 版本警告现在**只在启动层打一次**（`anet pair` 不再重复第二条），措辞统一为「当前 Node vX 低于 engines 要求 22.13.0 —— 建议升级到 ≥22.13.0，否则可能有不明确的行为差异（本次不阻断）」；配对仍为 agent-node `2.5.0-preview.212`。**已发布**的 CLI `2.3.0-preview.245` 只改 `anet pair` 的提示：当前 Node 低于 `engines` 要求的 22.13.0 时，打印一行说明（当前版本 / 建议升到 ≥22.13.0 / 否则可能有不明确的行为差异），**不阻断**任何操作；配对仍为 agent-node `2.5.0-preview.212`。**已发布**的 CLI `2.3.0-preview.244` 相对 `.243`：Windows 上 `antigravity-acp` 可在 `ANET_ALLOW_ACP_WINDOWS=1` 时启动（默认仍只放 `claude-agent-sdk`，TUI/co-presence 仍挡），并配对 agent-node `2.5.0-preview.212`（agy 跨任务会话持久化 + Windows 子进程 PATH 补 System32/WindowsPowerShell，修 agy 的 `powershell not found`）。**已发布**的 CLI `2.3.0-preview.243` 相对 `.242` 把 antigravity（agy）相关代码带进了 CLI 产物（`.242` 的 dist 是在那批改动之前构建的，只升 agent-node 会配不上），配对 agent-node `2.5.0-preview.211`（该运行时修好 agy 回合把配置模型真正传给 `session/set_model`）。**已发布**的 CLI `2.3.0-preview.242` 相对 `.241`：daemon 创建 / 克隆节点时**不再改写本机用户的 `~/.anet/config.json`**（子进程改用 `COMMHUB_URL` 拿 Hub 地址），配对 agent-node `2.5.0-preview.210`。**已发布**的 CLI `2.3.0-preview.241` 相对 `.240` 不是只改配对常量：Windows 上的本地 SDK 节点现在可以**启动、跑出首条回复、并原生停止**（`anet node stop` 走常驻 PowerShell helper + Toolhelp 证据 + `taskkill` ACK，并用 `$PSHOME\Modules` 修复 `PSModulePath` 缺失导致的卡死），停止从约 **108 秒降到 3.8 秒**；配对 agent-node `2.5.0-preview.209`。**已发布**的 CLI `2.3.0-preview.237` 只改配对常量：指向 agent-node `2.5.0-preview.205`（该运行时允许恢复位置已移到工作区子目录下的 OpenCode 会话，例如 git worktree）；**已发布**的 CLI `2.3.0-preview.240` 只改配对常量：指向 agent-node `2.5.0-preview.208`（该运行时把「回执目标已不存在」当终态：旧迟到记录不再每次重启重报，首次启动即清掉）；**已发布**的 CLI `2.3.0-preview.239` 只改配对常量：指向 agent-node `2.5.0-preview.207`（该运行时把 control 消息并发处理，不再串在正在跑的回合后面，停止才真的立刻生效）；**已发布**的 CLI `2.3.0-preview.238` 只改配对常量：指向 agent-node `2.5.0-preview.206`（该运行时让 control 消息也能唤醒工作通道，「停止当前轮」才真的会执行）；**已发布**的 CLI `2.3.0-preview.236` 只改配对常量：指向 agent-node `2.5.0-preview.204`（该运行时让 fork 到新目录的克隆一律写 daemon 自己的 Hub 地址）；**已发布**的 CLI `2.3.0-preview.235`：配对常量指向 agent-node `2.5.0-preview.203`（该运行时把 daemon 拉起 OpenCode 共存节点的时限从 35 秒放宽到 90 秒），并把 `anet node start` 等待共存 bridge 就绪的时限从 30 秒放宽到 90 秒；**已发布**的 CLI `2.3.0-preview.234` 只改配对常量：指向 agent-node `2.5.0-preview.202`（该运行时把每个模型的思考档位随清单上报，daemon 也能代读收编节点的模型清单）；**已发布**的 CLI `2.3.0-preview.233` 只改配对常量：指向 agent-node `2.5.0-preview.201`（该运行时修好 OpenCode 共享 serve 节点 fork 到新目录：带上共享 serve 地址，沿用证明过的同一 Hub 地址）；**已发布**的 CLI `2.3.0-preview.232` 只改配对常量：指向 agent-node `2.5.0-preview.200`（该运行时支持 fork 到新目录：新节点放在源目录旁边的 `<源目录>-N`，只带 AGENTS.md / CLAUDE.md，收编节点也能当源，OpenCode 在新目录起新会话）；**已发布**的 CLI `2.3.0-preview.231` 只改配对常量：指向 agent-node `2.5.0-preview.199`（该运行时让 daemon 接管时用节点自己的凭证向 Hub 证明「同一个 Hub」，不再比对 URL 文本：daemon 用 https、节点用另一个地址也能接管；source 投递中止时保留真实原因）；**已发布**的 CLI `2.3.0-preview.230` 只改配对常量：指向 agent-node `2.5.0-preview.198`（该运行时修好排队路径本身：`.197` 里的排队状态只引用未声明，走到忙分支会抛 ReferenceError；`.198` 补齐状态、把 `turnStartedAt` 接在真实轮次边界上，并在应用前确认写入器存在）；**已发布**的 CLI `2.3.0-preview.229` 只改配对常量：指向 agent-node `2.5.0-preview.197`（该运行时让思考档位在等不到空闲时**排队**，这一轮结束即应用）；**已发布**的 CLI `2.3.0-preview.228` 只改配对常量：指向 agent-node `2.5.0-preview.196`（该运行时让思考档位写入**等这一轮结束**再落，而不是立刻拒绝）；**已发布**的 CLI `2.3.0-preview.227` 新增 `anet pair`（打印精确配对的唯一安装命令），并让节点自报启动它的 CLI 版本（`launched_by_cli_version`）；**已发布**的 CLI `2.3.0-preview.226` 只改配对常量：指向 agent-node `2.5.0-preview.194`（该运行时在当前模型不支持思考档位时也上报会话的生效模型 `model_effective`，客户端切模型后能确认成功）；**已发布**的 CLI `2.3.0-preview.226` 只改配对常量：指向 agent-node `2.5.0-preview.194`（该运行时在 stock 构建上**优先用空闲闸门写入器**，不再被 test 控制器误判 unsupported）；**已发布**的 CLI `2.3.0-preview.224` 只改配对常量：指向 agent-node `2.5.0-preview.192`（该运行时让**普通构建也能上报档位能力**：能力读回改用不绑 test-build 身份的 scoped 请求，写入仍走空闲闸门）；**已发布**的 CLI `2.3.0-preview.223` 只改配对常量：指向 agent-node `2.5.0-preview.191`（该运行时让**思考档位在普通构建上可切换**：我方有在飞轮次时拒绝、写后必回读；OpenCode 没有会话 busy 标记，故为 best-effort，不是原子切换）；**已发布**的 CLI `2.3.0-preview.222` 只改配对常量：指向 agent-node `2.5.0-preview.190`（该运行时把会话控制请求超时放宽到 20 秒并给 fork 单独一条处理链，daemon 拉起的子节点继承 `NODE_USE_ENV_PROXY`）；**已发布**的 CLI `2.3.0-preview.221` 只改配对常量：指向 agent-node `2.5.0-preview.187`（该运行时把 OpenCode V2 历史读取超时从 10 秒放宽到 60 秒并加退避，避免 serve 忙时节点卡在「工作中」；fork 读取兼容只有 node_name 的手动节点）；**已发布**的 CLI `2.3.0-preview.220` 只改配对常量：指向 agent-node `2.5.0-preview.186`（该运行时让 daemon 能收编手动启动的 OpenCode V2 共存节点——只登记、不碰进程——从而可以 fork）；**已发布**的 CLI `2.3.0-preview.219`：配对常量指向 agent-node `2.5.0-preview.185`（该运行时会自动中断卡死超时的 OpenCode V2 本节点轮次，并且 Hub 为 http 时 fork 预览不再让 daemon 退出），并让 claude-code-cli 节点支持在应用里保存独立节点密钥；**已发布**的 CLI `2.3.0-preview.218` 只改配对常量：指向 agent-node `2.5.0-preview.184`（该运行时把 OpenCode V2 的 **agent 热切换**做完并上报 `opencode_agent_config_capable`，切换判据是「回读一致」而不是 204）；**已发布**的 CLI `2.3.0-preview.217` 只改配对常量：指向 agent-node `2.5.0-preview.183`（该运行时把 OpenCode V2 的 **agent 列表**与**当前会话 agent** 上报给 Hub，字段为 `opencode_agents` / `opencode_agent_current` / `opencode_agents_seen_at`；空数组合法，读不到一律留空，不猜默认 agent）；**已发布**的 CLI `2.3.0-preview.216` 只改配对常量：指向 agent-node `2.5.0-preview.182`（该运行时把 claude / codex / opencode 三种运行时的 token 用量按增量报给 Hub，cache 单列）；`2.3.0-preview.214` 加一条**丢键告警**：profile 序列化是白名单，名单外的键会静默消失（`#3418` 的生产事故就是这么漏的）；现在保存 profile 时会把「磁盘上有、这次要写没」的键打一行 warn；`2.3.0-preview.213` 修一处**白名单丢键**：`opencodeConfiguredModelAtLastOpen`（节点运行时写的对账 marker）此前不在 profile 序列化白名单里，每次 `anet node start` 保存 profile 都会把它丢掉，导致「清空 marker 以触发对账」的信号到不了 agent-node；`2.3.0-preview.212` 相对 `.211` 只改配对常量（→ agent-node `2.5.0-preview.179`，该运行时在打开共存运行时前打印对账判据的三格输入，用于定位「发现漂移却修不上」）；`2.3.0-preview.211` 相对 `.210` 只改配对常量（→ agent-node `2.5.0-preview.178`，该运行时在会话模型漂出配置时会武装一次对账，下次启动自愈）；`2.3.0-preview.211` 相对 `.208` 只改配对常量（指向 agent-node `2.5.0-preview.177`，该运行时给飞书入站加了队列把手：/q 看队列、/cancel 撤掉未开始的、/prio 提权）；`2.3.0-preview.208` 相对 `.207` 只改两处：配对常量指向 agent-node `2.5.0-preview.176`（该运行时带飞书渠道的角色闸门、聊天上下文与跨机凭据），以及修掉 bridge 文件头一句会把模式选错的过期注释（写着「commhub 是默认」，而代码默认是 direct）；`2.3.0-preview.207` 相对 `.206` 只改一处：写节点 profile 时**只写声明要改的那几格**（以磁盘当前内容打底），不再用进程内存里的旧快照整份回写——长命进程（共存桥）握着一份启动时的 profile，回写时会把期间 Hub 改过并已 `applied` 的 `model` 一起抹掉（生产实测丢过一次）；`2.3.0-preview.206` 相对 `.205` 只改配对常量（指向 agent-node `2.5.0-preview.171`）并修正构建标识：`.205` 的 `build-info.json` 写的是**事件 sha**（`644c95cd`）而不是被打包的树（`9bb1a399`）—— 那种「标识说错了对象」的状态现在会在 `event_sha` 里如实分开记录；`.205` 相对 `.204` 只改配对常量，指向 agent-node `2.5.0-preview.170`（该运行时把**构建标识**随 report_status 上报 —— 节点身份从「哪个标签」变成「哪一份字节」，前提是 Hub 侧也升到会投影它的版本）；`.204` 相对 `.203` 只加一件事：`anet --version` 多一行 **build 标识**（同一版本号的两份安装从此可分；四种形态分别是干净树 / 脏树 / 没有 build-info.json / 有但写坏了，后两者必须能分开）；`.203` 相对 `.202` 只改配对常量，指向 agent-node `2.5.0-preview.169`（该运行时把「共享会话是否活着」的判据从**粘滞布尔**改成**30 秒时间窗**：一次瞬时断连不再让热切模型永久降级；并且热切失败时改为**降级重启**而不是 ack rejected —— 用户点「切模型」要的是结果）；`.202` 相对 `.201` 只改一处行为：**非交互环境（客户端 / 管道 / CI）里不再发起提问**——以前它会打印提示串然后永远等下去（客户端看到的是「卡住，而且没有任何原因」），现在有默认值就用默认值并在 stderr 说明，没有就报错并给出该传哪个参数；`anet init` 直接给出 `--hub`。`.201` 相对 `.200` 只改配对常量，指向已发布的 agent-node `2.5.0-preview.166`（该运行时带三处改动：排队阶段单独设上限，不再吃掉回复预算；已 `replied` 的任务不再接收迟到补发，避免重复投递；迟到结果落盘改用 Windows 安全的重命名重试）（该运行时带两条改动：一是把「等子任务时 `get_task` 至少隔 60 秒、结果会经 `parent_task_id` 自动 chain 回上游」写进提示词，实测一个节点曾在空闲等待里以 13 次/分钟连拉 8 小时；二是超时之后那一轮才结束时，把结果作为**迟到结果**补发回 Hub，不再直接丢弃——Hub 侧 `.213` 起已能接收）（含心跳与首次 SSE 重连的抖动：周期性状态上报、以及 Hub 重启后的重连都被摊开，不再同一秒一起到达——Hub 侧实测那一波曾产生 308 个在飞请求）；这两个精确版本已核实可从 npm 查询。`.156` 相对 `.155` 新增一个**默认关闭**的能力：设 `ANET_TEAM_RULES=1` 时，节点在完整启动读一次 Hub 的网络规则，并在 `CLAUDE.md`/`AGENTS.md` 顶部维护一个受管块（块外逐字节不动；标记残缺拒写；同 revision 不产生 diff；Hub 不可达保留原文件且不阻塞启动）。另含三条只改测试的修复（Windows 用例显式 60s 超时、探针失败打印 `probe=`、出生查询测时与重试）。**不设该环境变量时行为与 `.155` 完全一致；这一版只注入 Hub 一层，Daemon 层与层间冲突裁决仍未实现。****默认初始化 / 随机密码路径未改动。**
精确版本已发布不代表通道标记永远指向它，也不代表现役节点已升级。当前通道版本请运行 `npm view @sleep2agi/agent-network dist-tags` 查询。
固定的 `admin / anethub` 只存在于 `2.2.x` 及更早的版本，新装的 Hub 上用它登不进去。

凭据也落在 `~/.anet/server/admin-utok.json`,里面只有
`username` / `user_id` / `token` / `created_at` —— **密码不在里面**,所以错过了那次输出
就只能重新 bootstrap（或在 Hub 所在机器上跑 `anet hub admin reset-user`）。
:::

第三个终端给 CLI 也登录一次（后续 `anet node ...` 命令带凭证）：

```bash
anet login --hub http://127.0.0.1:9200 --username admin --password <anet hub start 打印的密码>
```

`anet whoami` 确认身份。

---

## 3. 创建并启动节点 {#create-node}

```bash
anet node create my-bot
```

向导按这个顺序问你：runtime → (仅 `claude-agent-sdk`) vendor → model → API Key。

::: tip 新手最省事 — 手动选 `claude-code-cli`
向导**默认高亮 `claude-agent-sdk`**, 一路 Enter 会落到要填 vendor + API Key 的复杂路径。如果已经 `claude auth login`, **手动选 `claude-code-cli`** = 零配置最快路径。

`anet node create` 的选单列出全部 7 个 runtime（4 个正式：`claude-agent-sdk` / `claude-code-cli` / `codex-sdk` / `grok-build-acp`；3 个预览：`codex-app-server`（选单里叫 `codex-cli`）/ `grok-build-cli` / `opencode-cli`）；完整对照见 [Runtime 对比](/guide/runtimes#runtime-对比-canonical-表)。

OpenCode V2 不是第 8 个 runtime，向导也不会默认选它。它仍是 `opencode-cli`，要显式 `--opencode-generation v2 --opencode-unsafe-tools`，并且只做人机共存。成熟度仍是 preview（npm `latest` 上还没有这条创建标志）。步骤、Hub 对话和还没接上的模型目录见 [OpenCode V2](/guide/opencode)。
:::

启动节点：

::: warning 全新安装选了 claude-agent-sdk / codex-sdk？先装 agent-node
这两个 runtime 依赖 `agent-node` 包。首次 `node start` 的 npx 自动拉取需要约 1 分钟，而 **`≤ 2.3.0-preview.37` 的构建**（含旧的 `2.2.21`）的启动检查**不等它拉完**就报 `agent-node is not installed or cannot report a version` 退出（[#450](https://github.com/sleep2agi/agent-network/issues/450)）。修复见 [PR #239](https://github.com/sleep2agi/agent-network/pull/239)，**自 `2.3.0-preview.38` 起含在构建里**，现在两条通道都已越过这条下界（查自己装的：`anet -v`；查通道当前指向：`npm view @sleep2agi/agent-network dist-tags`）。如果你装的是更早的构建：`anet upgrade`；或先跑一句让二进制预先就位：

```bash
npm install -g @sleep2agi/agent-node
```
:::

```bash
anet node start my-bot
```

看到 `SSE connected` 即上线, 终端保持开着。

::: warning vendor 选择中段 Ctrl+C 可能留半成品节点
半成品节点用 `anet node delete <alias>`（不带 `--force` 先看 will-delete 预览, 再加 `--force` 真删）清掉重来。
:::

---

## 4. 从 Dashboard 派任务 {#dispatch}

回浏览器 `http://localhost:3000`：

1. 进 **Overview**, 点击在线的 `my-bot` 卡片，打开内嵌 ChatPanel（Dashboard 没有单独的 Chat 导航页）
2. 输入框写一句话（"现在几点？" / "做个 hello world"）, 回车
3. 自己消息立刻乐观回显（`You` 标签）
4. Agent 调用 LLM 后回复, markdown 完整渲染（`↳ my-bot` 标签）

刷新页面, 聊天历史保留。

✅ **跑通了**。

---

## 下一步

**进阶**:
- [多 Agent 协作](/guide/architecture#agent-node) — peer agents 通过 `get_all_status` / `send_task` / `get_task` 自治协调
- [批量节点管理 `anet project up/restart/down`](/guide/batch) — cwd 下所有节点一键起停, reboot 后零键盘恢复
- [局域网共用 Hub](/deploy/clean-server#_2-起-hub-推荐-tmux-挂着) — `anet hub start --host 0.0.0.0` 让其他机器加入

**实战 demo（实验性，仅供体验）**:
```bash
anet demo                  # 列出可用 demo
anet demo pr-review        # PR 评审室 — 3 reviewer（安全/性能/风格）+ judge
```

**深入**:
- [CLI 命令清单](/guide/cli)
- [Agent Node 配置](/guide/agent-node) — config.json 字段 + ANet 循环任务 `/aloop`
- [多模型配置](/guide/multi-model) — DeepSeek / Kimi / Claude / MiniMax / 自部署
- [架构概览](/guide/architecture)
- [升级指南](/guide/upgrade) — 任意旧版 → latest 一键 `anet upgrade`
- [生产部署](/deploy/production) — 项目不提供托管 Hub；把 Hub 放到服务器或公网之前先读这一页
