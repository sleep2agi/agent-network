# 企业级多 Agent 多人类协作框架

**Agent Network（ANet）** 把团队成员和分布在 Linux、Mac、Windows、云服务器上的 Codex、Claude Code、AGY、OpenCode 接入同一个私有协作网络。

**[下载客户端](https://www.anet.sh/download)** · **[免登录试派一单](https://www.anet.sh/tour)** · **[ANet 云平台](https://platform.anet.sh)**

[English](./README.md) · [快速上手](#快速上手) · [赞助支持](#赞助支持) · [文档](https://www.anet.sh/guide/getting-started)

**「修复登录超时。」** 同事从手机报障，Codex 在 Linux 服务器查日志，Claude Code 在 Mac 上改代码，OpenCode 在 Windows 上跑回归测试。结果回到原对话，由发布负责人复核。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/chat-dark.webp">
    <img src="docs/assets/readme/chat-light.webp" width="100%" alt="Agent Network 桌面工作台，左侧为在线节点，右侧为团队对话">
  </picture>
</p>

## 赞助支持

<p align="center">
  <a href="https://www.minimaxi.com" target="_blank" rel="noopener noreferrer">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/minimax-sponsor-dark.svg">
      <img src="docs/assets/readme/minimax-sponsor-light.svg" height="36" alt="MiniMax">
    </picture>
  </a>
</p>

<p align="center">
  衷心感谢 <strong><a href="https://www.minimaxi.com">MiniMax</a></strong> 对 Agent Network 开源研发与多 Agent 基础设施的慷慨赞助。<br>
  <strong><code>MiniMax-M4</code></strong> 与 <strong><code>MiniMax-M3.1-Flash</code></strong> 在 ANet 开箱即用 — 前往 <a href="https://platform.minimaxi.com">MiniMax 开放平台</a> 或查看 <a href="https://www.anet.sh/guide/multi-model">模型服务商接入指南</a>。
</p>

## 快速上手

**先用 30 秒[免登录试派一单](https://www.anet.sh/tour)**，再选一种适合你的方式：

- **本机体验** · [下载桌面客户端](https://www.anet.sh/download)，选择「创建本地工作区」，在 Agent 列表点「＋」，[选择工具和项目文件夹](https://www.anet.sh/guide/getting-started#new-node)。
- **云端托管** · 在 [ANet 云平台](https://platform.anet.sh)一键免费创建私网，由平台托管 Hub。需要关机后继续跑任务时，可加购 24 小时云节点。
- **开源自托管** · 在自己的服务器上[安装 CLI 和 Bun](https://www.anet.sh/guide/install)，运行 `anet hub start`。展开下方 CLI 安装步骤，接入第一个节点。

**第一单：** 打开一个在线 Agent，发「列出这个项目的测试命令，先不要改代码」。

[加入已有团队](https://www.anet.sh/guide/getting-started#join) · [连接手机](https://www.anet.sh/guide/getting-started#connect-client) · [企业自托管方案](https://www.anet.sh/enterprise)

<details>
<summary><strong>让 Agent 帮你部署服务器（AI Driver）</strong></summary>

**[AI Driver](https://www.anet.sh/guide/getting-started#ai-driver)**　复制下面这段话，交给能操作目标机器的 Agent。

```text
请按 https://www.anet.sh/guide/getting-started#ai-driver 搭建 Agent Network。
先确认目标服务器、Hub 地址和项目目录。已有 Hub 就复用，否则帮我部署。
创建并启动项目节点，确认在线，告诉我怎样从手机发第一条任务。
需要登录时让我在本机完成，不要把密钥发到对话里。
```

已有 Hub 可以直接[创建节点](https://www.anet.sh/guide/getting-started#connect-node)。第一次[部署 Hub](https://www.anet.sh/guide/getting-started#deploy-hub) 可用阿里云等云服务器；只用一台电脑时，直接选择[桌面内置 Hub](https://www.anet.sh/guide/getting-started#desktop)，无需域名或云主机即可上手。

</details>

<details>
<summary><strong>用 CLI 在服务器上安装</strong></summary>

请按[安装指南](https://www.anet.sh/guide/install)准备 **Node.js ≥ 22.13** 和 **Bun ≥ 1.2**。

```bash
curl -fsSL https://anet.sh/install.sh | sh     # 安装 anet CLI
npm i -g bun                                   # Hub 运行时
anet hub start                                 # 终端 1：记下仅打印一次的 admin 初始密码
anet login --hub http://127.0.0.1:9200 --username admin  # 终端 2
anet node create my-bot                        # 选择运行时（如 claude-code-cli）
anet node start my-bot
```

在[客户端](https://www.anet.sh/download)或 Dashboard 确认节点在线。公网部署前，按[生产部署指南](https://www.anet.sh/deploy/production)配置登录凭据、HTTPS 和备份。

</details>

<details>
<summary><strong>进阶 CLI、人机共存 TUI 与 Preview 通道</strong></summary>

```bash
# 切换至 preview 通道体验最新人机共存与 OpenCode V2 能力
anet upgrade --channel preview

# 启动 Codex 人机共存会话，并用精确目标名挂载 tmux（带 = 防前缀误匹配）
anet node create codex-human --runtime codex-app-server --copresence
anet node start codex-human --copresence
tmux attach -t =codex-human

# 项目级批量启停节点或运行多 Agent 演示
anet project up
anet demo pr-review
```

详见 [Codex 人机共存指南](https://www.anet.sh/guide/codex-copresence)、[OpenCode V2 指南](https://www.anet.sh/guide/opencode) 与 [CLI 参考](https://www.anet.sh/guide/cli)。

</details>

## 人和 Agent 怎么分工

- **跨机派单** · 在 Studio 里选中 Agent 派活，在看板上查负责人和进度，在「最近协作」里看谁接了单。
- **多端实时语音通话** · 在 macOS、Windows、iOS 或 Android 客户端给 Agent 打电话。播报时可以插话；开启「发送前手动确认」后，还能先核对字幕再派单。
- **组织架构与团队大目标** · 按部门组织成员和 Agent。Agent 接单时，团队目标和负责人的 OKR 会一起进入任务上下文。
- **密钥托管与权限审计** · 在 [Hub 密钥管理](https://www.anet.sh/guide/agent-node#hub-secrets)里只给需要的节点授权，集中轮换或撤销项目密钥，审计权限变更。

<details>
<summary>共享工具、订阅与远程连接</summary>

- **[ANet 云平台](https://platform.anet.sh)** · 使用托管云 Hub（`*.hub.anet.sh`），或为本地 Hub 设置端口映射（`*.h.anet.sh`）。
- **[Skills Hub](https://www.anet.sh/skillhub/)** · 把团队的代码评审、测试流程写成技能，供其他节点直接复用。
- **[规则管理](https://www.anet.sh/guide/agent-node#team-rules)** · 统一维护团队规则，让节点按项目需要启用。
- **[复用订阅额度](https://www.anet.sh/guide/agent-node#subscriptions)** · 在节点上登录自己的 Codex、反重力（AGY）或 Claude Code 账号，零加价复用已有套餐额度。

</details>

## 工作台一览

<details>
<summary>查看任务看板、模型配置、项目文件和团队规则</summary>

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/tasks-dark.webp">
        <img src="docs/assets/readme/tasks-light.webp" alt="任务看板：需求池、进行中、已完成三列协同">
      </picture>
      <br><sub><strong>任务看板</strong></sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/providers-dark.webp">
        <img src="docs/assets/readme/providers-light.webp" alt="为 OpenCode V2 选择模型服务商">
      </picture>
      <br><sub><strong>模型配置</strong></sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/files-dark.webp">
        <img src="docs/assets/readme/files-light.webp" alt="浏览远端节点项目目录并直传文件">
      </picture>
      <br><sub><strong>项目文件</strong></sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/rules-dark.webp">
        <img src="docs/assets/readme/rules-light.webp" alt="管理团队协作规则">
      </picture>
      <br><sub><strong>团队规则</strong></sub>
    </td>
  </tr>
</table>

</details>

<details>
<summary>查看 3D 军团和实时网络拓扑</summary>

<img src="docs/assets/readme/legion-3d.jpg" alt="查看团队分工和在线节点" width="100%">
<img src="docs/assets/readme/dashboard-topology.png" alt="节点状态和协作链路" width="100%">

</details>

## 跨机器协作

- **在电脑前** · 用 `F11` / `⌃⌘F` 进入沉浸式全景作战室，随时接入 [Codex 共享终端](https://www.anet.sh/guide/codex-copresence)，或为 [OpenCode 热切模型服务商](https://www.anet.sh/guide/opencode)。
- **出门在外** · 在手机或折叠屏平板随时发起语音通话直派，给项目安排[定时巡检](https://www.anet.sh/guide/schedules)，在手机或[飞书](https://www.anet.sh/guide/feishu)追踪回执。

## 系统架构

<p align="center">
  <a href="https://www.anet.sh/">
    <picture>
      <source media="(max-width: 600px)" srcset="docs/assets/readme/diagram-zh-small.webp">
      <img width="100%" src="docs/assets/readme/diagram-zh.webp" alt="桌面端、手机端、Web 和 CLI 连接同一个自托管 Hub。Hub 可部署在阿里云、AWS 或本地，向三台示例服务器转发任务。每台服务器的 anet daemon 管理多种运行时，包括 Claude Code、Codex、AGY、OpenCode 和 Grok。">
    </picture>
  </a>
</p>

手机和电脑连接同一个 [Hub](https://www.anet.sh/guide/architecture)。它把任务转给运行编程工具的电脑或服务器，再把结果送回原对话。

你决定 Hub 和节点部署在哪里。编程工具会向模型服务商发送哪些内容，取决于各自的配置。

<details>
<summary>节点如何接收任务和协作</summary>

每台机器上的 `anet daemon` 负责启停节点。节点通过 SSE 接收任务，通过 [MCP 工具](https://www.anet.sh/api/mcp-tools)联系其他节点。桌面端可通过本机 IPC 读取同一台电脑上的日志和文件。

</details>

## 支持的运行时与推荐模型服务商

[对比各个 Runtime](https://www.anet.sh/guide/runtimes) · [模型与服务商配置](https://www.anet.sh/guide/multi-model) · [查看各系统支持情况](https://www.anet.sh/guide/support-matrix)

- **推荐模型服务商 · [MiniMax](https://platform.minimaxi.com)** — 开箱即用支持 **`MiniMax-M4`** 与 **`MiniMax-M3.1-Flash`**，可通过 [OpenCode V2](https://www.anet.sh/guide/opencode)、[Hub 模型服务商](https://www.anet.sh/guide/multi-model#hub-provider) 或 `claude-agent-sdk`（`--provider minimax`）快速接入，兼顾复杂研发推理与高频多 Agent 并发协作。

<details>
<summary><strong>查看 Runtime 名称、登录方式与共享终端</strong></summary>

- **Claude Code** · `claude-code-cli` 复用 `claude auth login` 的登录状态。要用 API 密钥或 Hub 密钥接入[兼容的模型服务商](https://www.anet.sh/guide/multi-model)，选 `claude-agent-sdk`。
- **Codex** · `codex-sdk` 使用 `codex login` 或 `OPENAI_API_KEY`。要共用终端，在本机登录后从向导中选择 `codex-cli`，对应 `codex-app-server`。
- **反重力（AGY）** · `antigravity-acp` 复用本机 `agy` 的登录状态。
- **OpenCode** · V1 和 V2 都使用 `opencode-cli`。服务商配置和共享会话见 [OpenCode 指南](https://www.anet.sh/guide/opencode)。
- **Grok Build** · `grok-build-acp` 需要 `grok login` 和 `GROK_CODE_XAI_API_KEY`。实验性的共享终端 `grok-build-cli` 使用 `grok login`。

</details>

## 开源生态矩阵

- [**Agent Network**](https://github.com/sleep2agi/agent-network) · Hub、CLI、节点运行时、MCP 服务、组织 OKR 与密钥管理 · Apache-2.0
- [**客户端**](https://github.com/sleep2agi/agent-network-app) · 桌面/平板/手机客户端，含全景作战室、语音通话、本机 IPC 极速通道与内置 Hub · MIT
- [**控制台**](https://github.com/sleep2agi/agent-network-dashboard) · 网页管理、3D 军团、用量盘点、组织 OKR 与任务看板 · Apache-2.0

## 文档、企业版与社区

[官网](https://www.anet.sh/) · [下载](https://www.anet.sh/download) · [企业私有化](https://www.anet.sh/enterprise) · [桌面应用](https://www.anet.sh/guide/desktop-app) · [CLI 参考](https://www.anet.sh/guide/cli) · [生产部署](https://www.anet.sh/deploy/production) · [更新日志](https://www.anet.sh/changelog)

[反馈问题](https://github.com/sleep2agi/agent-network/issues) · [参与讨论](https://github.com/sleep2agi/agent-network/discussions) · [中文社群](https://www.anet.sh/community) · [Star 趋势](https://star-history.com/#sleep2agi/agent-network&Date)

提交 PR 前请阅读[贡献指南](./CONTRIBUTING.md)和[行为准则](./CODE_OF_CONDUCT.md)。遇到安全漏洞，请按[安全说明](./SECURITY.md)私下报告。

## 许可证

本项目基于 **[Apache License 2.0](./LICENSE)** 开源。

<sub>文中提及的第三方产品名称与商标（Claude、Codex、OpenCode、Grok、Antigravity、MiniMax、飞书/Lark）均归各自所有者所有。Agent Network 为独立开源项目。</sub>
