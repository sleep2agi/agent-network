---
description: 把部署 Hub 和创建节点交给 Agent，再用手机发出第一条任务。
pageClass: first-agent
searchIntro: |
  # 快速上手 · 入门指南 {#start}

  AI Driver 部署 Hub 创建节点 桌面应用 命令行 新建节点 第一个 Agent
outline: [2, 3]
---

<!-- version-claim: package=agent-network channel=latest version=2.3.0-preview.221 -->
<!-- version-claim: package=agent-network channel=preview version=2.3.6 -->

# 10 分钟跑通第一个节点

推荐把下面两段任务交给任意能在目标机器上执行命令的 Agent。它负责部署和验证，你只需确认目标并完成账号授权。

<div class="setup">
<nav class="start-paths" id="start" aria-label="选择接入方式">
  <a href="#ai-driver"><strong>AI Driver</strong><span>推荐 · 交给 Agent</span></a>
  <a href="#desktop"><strong>桌面应用</strong><span>本机试用 · 内置 Hub</span></a>
  <a href="#cli"><strong>命令行</strong><span>独立部署 Hub</span></a>
</nav>

<section data-setup="ai-driver" aria-labelledby="ai-driver">

## AI Driver {#ai-driver}

### 部署 Hub {#deploy-hub}

已有 Hub 可以[直接创建节点](#connect-node)。否则，复制这段任务给能操作阿里云等云服务器的 Agent。

<<< @/guide/ai-driver/hub-zh.txt{text}

### 创建节点 {#connect-node}

团队已有 Hub 且只需要先发任务时，可以直接[下载客户端](/download)并用团队地址和账号登录；如果要把电脑或服务器接成节点，在目标项目里把 Hub 地址和下面这段任务交给 Agent。

<<< @/guide/ai-driver/node-zh.txt{text}

### 用手机发任务 {#connect-client}

[下载客户端](/download)，登录同一个 Hub，选中刚上线的节点，发出下方的[示例任务](#first-message)。电脑上也能接着聊。

</section>

<section data-setup="desktop" aria-labelledby="desktop">

## 桌面应用 {#desktop}

仅在这台电脑试用？打开桌面应用内置 Hub 即可，首次使用无需域名或云主机。团队已有 Hub 时可直接用团队地址和账号登录，或看[连接已有 Hub](#connect-node)；需要新部署云端团队 Hub 可选[交给 Agent 代部署（AI Driver）](#ai-driver)。

### 打开本地工作区 {#local-workspace}

[下载客户端](/download)，打开后选择**本地工作区**（使用内置 Hub，无需云服务器）。团队已有 Hub 时，改用团队提供的地址和账号登录。

### 连接这台电脑 {#connect-machine}

打开**服务器**，选择本机并重新扫描。按提示安装缺少的组件，再启动本机 daemon。它负责在这台电脑上启动和停止 Agent。

> Windows 提示：桌面内置本地 Hub 可直接体验，但 Windows daemon 暂不支持远控新建节点（会报 `anet_bin_unsafe_path`）。无需云主机，改在本机终端运行 `anet node create` / `anet node start` 连回 `http://127.0.0.1:9200`，或在同机 WSL2（Ubuntu）中运行节点。

### 创建第一个节点 {#new-node}

选择**新建节点**，指定项目目录，选择已登录的编程工具。等节点显示在线，打开对话。

#### 按操作系统核对本机运行时边界（无需云主机） {#local-runtimes}

- **macOS（Apple 芯片）**：桌面内置 Hub 与本机 daemon 已验证。
  - **Codex**（`codex-sdk` / `codex-app-server`）：本机可用。先在终端运行 `codex login` 或填写 `OPENAI_API_KEY`；若未识别或离线，在「服务器」重新扫描确认本机 daemon 在线，重跑 `codex login` 或用本机 `anet node create` + `anet doctor` 排查（[Codex 指南](/guide/codex-copresence)）。
  - **OpenCode（V1 vs V2 共享服务）**：V1（默认 `opencode-ai`）支持 headless 与共存（默认关闭本机工具，需执行命令须开启 `flags.opencodeUnsafeTools=true`，走 `ANTHROPIC_API_KEY` 或 `anet opencode auth-login`，免费 Zen 档不能与默认安全预设同用）；V2 共享服务（`@opencode/cli@2.0.22`，仅共存，读取本机 `opencode.json` 且须独立 npm 前缀）目前端到端验收在 Linux、桌面向导尚未接入。遇 `opencode_generation_mismatch` 核对独立前缀与版本；macOS 想开箱稳跑本机节点可先切换 `codex-sdk` 或 `claude-agent-sdk`（[OpenCode 指南](/guide/opencode)）。
  - **Claude Agent SDK**（`claude-agent-sdk` / `claude-code-cli`）：本机可用，支持 Anthropic 与 MiniMax、DeepSeek、GLM、Kimi、OpenRouter 等兼容接口。在向导填 API Key（或 Hub 密钥金库引用），使用 `claude-code-cli` 时先运行 `claude auth login`；遇 401 或无回复请核对 `ANTHROPIC_BASE_URL` 与 Key 并运行 `anet doctor`（[模型与供应商](/guide/multi-model)）。
- **Windows（10 / 11）**：内置本地 Hub 可用，但 Windows daemon 暂不支持远控建节点；本机建节点无需云主机，统一走本机 CLI 或同机 WSL2（Ubuntu）。
  - **Codex**：先在终端运行 `codex login` 或配置 `OPENAI_API_KEY`；Windows 原生 TUI 共存存在约 8% 间歇失败，优先用本机 CLI `codex-sdk` 连回 `http://127.0.0.1:9200` 或转入 WSL2。
  - **OpenCode（V1 / V2 共享服务）**：Windows 原生暂不支持 V1 与 V2；同一台电脑请改选 `claude-agent-sdk` / `codex-sdk`，或在 WSL2（Ubuntu）内按 Linux 步骤配置并连回本机 Hub。
  - **Claude Agent SDK**：支持 API Key 接入 Anthropic 与兼容供应商（`claude-code-cli` 需先运行 `claude auth login`）；若桌面端选中 Windows daemon 建节点失败，直接在本机项目目录执行 `anet node create` / `anet node start` 并用 `anet doctor` 排查。
- **Linux**：CLI 与本机 daemon 全生命周期已验证（详见[命令行接入](#cli)与[完整支持矩阵](/guide/support-matrix)）。
  - **Codex**：`codex-sdk` 与 `codex-app-server`（tmux 共存）全能力已验证；授权走 `codex login` 或 `OPENAI_API_KEY`，异常时运行 `anet doctor` 并查看 `.anet/nodes/<alias>/logs/`。
  - **OpenCode（V1 vs V2 共享服务）**：V1 与 V2 均已在 Linux 完成验收；V2 共享服务仅支持共存模式，须独立 npm 前缀（`umask 0022`）、配置 `opencode.json` 并显式传 `--opencode-generation v2 --opencode-unsafe-tools`。报目录属主异常请检查前缀组写位，缺 `/run/user/<uid>` 时设 `ANET_OPENCODE_SAFE_BASE`，报 `opencode_generation_mismatch` 核对 `opencode --version` 为 `2.0.22`。
  - **Claude Agent SDK**：CLI 与本机 daemon 全生命周期已验证；向导配置供应商与 API Key（或 `claude auth login`），异常时核对 `ANTHROPIC_BASE_URL` 并运行 `anet doctor`。

::: details 找不到本机或节点没有上线？
在「服务器」里查看扫描结果，确认本机 daemon 已在当前 Hub 注册。如果编程工具还没登录，请在运行节点的电脑上完成登录；Windows 用户可直接在项目目录用 `anet node create` / `anet node start` 连回本机 Hub，无需云主机。详见[本机运行时对比](/download#local-runtimes)、[客户端指南](/guide/desktop-app)和[故障排查](/troubleshooting)。
:::

</section>

<section data-setup="cli" aria-labelledby="cli">

## 命令行 {#cli}

适合 Linux、独立服务器或习惯用终端的开发者。先按[安装指南](/guide/install)准备 Node.js ≥ 22.13、Bun ≥ 1.2 和 `anet`。用 `anet -v` 确认安装成功。

### 启动 Hub {#start-hub}

在第一个终端运行以下命令，保持终端打开。

```bash
anet hub start
```

Hub 负责转发任务和保存会话。默认地址是 `http://127.0.0.1:9200`。新装时，记下终端里**只显示一次**的 `admin` 随机密码。已有 Hub 请沿用原账号。

### 登录账号 {#login}

在第二个终端启动 Dashboard，同样保持打开。

```bash
anet hub dashboard
```

在运行 Dashboard 的电脑上打开 `http://localhost:3000`，用 `admin` 和刚才的密码登录，按提示修改密码。

打开第三个终端，在项目目录里登录 CLI。出现密码提示时，输入当前密码。如果已在网页改过密，用新密码。

```bash
anet login --hub http://127.0.0.1:9200 --username admin
anet whoami
```

**检查结果**　`anet whoami` 应显示你刚才登录的账号。

::: details 错过了初始密码？
已核对的 CLI 版本 `latest`（`2.3.0-preview.221`）和 `preview`（`2.3.6`）都默认生成随机密码。旧教程中的固定密码无法用于新装 Hub。

如果你管理这台 Hub，可以在 Hub 所在机器上运行 `anet hub admin reset-user --username admin` 重置密码。团队成员请联系管理员。参见[账号与权限](/guide/account-system)和[更新日志](/changelog)。
:::

### 创建并启动节点 {#create-node}

在第三个终端里继续：

```bash
anet node create my-bot
```

在向导中选择运行时。例如，已经登录 Claude Code 就选 `claude-code-cli`，用 Codex 就选 `codex-sdk`。如果需要 API 密钥，按向导提示填写。参见[运行时对比](/guide/runtimes)和[模型配置](/guide/multi-model)。

```bash
anet node start my-bot
```

**检查结果**　回到 Dashboard，确认 `my-bot` 在线。部分运行时会在终端显示 `SSE connected`。首次启动可能需要下载依赖，请保持终端打开。

### 打开节点对话 {#dispatch}

回到 Dashboard 的 **Overview**，打开 `my-bot` 的对话。

</section>
</div>

## 发出第一条任务 {#first-message}

复制下面的消息，发送给刚刚上线的节点。

```text
请在当前项目里找出测试入口，列出文件路径和一条测试命令。只读文件，不运行测试，也不要改代码。
```

::: tip 检查结果
打开回复提到的文件，核对命令是否存在。刷新页面，确认对话和回复都还在。
:::

::: details 节点没有回复？
检查编程工具的登录状态。如果使用 CLI，请在项目目录运行 `anet doctor`。也可以[查看节点日志](/troubleshooting)。
:::

## 下一步 {#next-steps}

- [接入另一台电脑](/deploy/daemon)，让远程节点也能接任务。
- [用任务看板跟进进度](/guide/tasks)，查看负责人、讨论和交付结果。
- [查看 CLI 命令](/guide/cli)，或了解[多个节点如何协作](/guide/architecture)。
- 对外提供服务前，先阅读[生产部署指南](/deploy/production)。
