---
description: 下载客户端，创建本地工作区或连接团队 Hub。了解手机地址和本地模型怎么填，用 AI 新手引导或模板创建第一条任务。
pageClass: first-agent
searchIntro: |
  # 快速上手 · 入门指南 {#start}

  AI Driver 部署 Hub 创建节点 桌面应用 命令行 新建节点 第一个 Agent 手机 Wi-Fi 局域网 模拟器 AI 新手引导 本地模型 模板
outline: [2, 3]
---

<script setup>
import HubAddress from '../.vitepress/theme/components/HubAddress.vue'
</script>

<!-- version-claim: package=agent-network channel=latest version=2.3.0-preview.221 -->
<!-- version-claim: package=agent-network channel=preview version=2.3.10 -->

# 10 分钟跑通第一个节点

在**客户端**发任务，**Hub** 转给电脑或服务器上的**节点**，结果回到同一个对话。

<div class="setup">
<nav class="start-paths" id="start" aria-label="选择接入方式">
  <a href="#desktop"><strong>只有一台电脑</strong><span>桌面端自带 Hub</span></a>
  <a href="#join"><strong>已有 Hub 地址</strong><span>用团队账号直接登录</span></a>
  <a href="#connect-client"><strong>手机连电脑</strong><span>同一 Wi-Fi 或安卓模拟器</span></a>
  <a href="#ai-driver"><strong>搭建共享 Hub</strong><span>让 Agent 部署和创建节点</span></a>
  <a href="#cli"><strong>使用命令行</strong><span>CLI 与 Web 控制台</span></a>
</nav>

<section data-setup="join" aria-labelledby="join">

## 已有 Hub 地址 {#join}

### 登录现有工作区 {#join-workspace}

[下载客户端](/download)。电脑上选**使用已有 Hub 登录**，手机上直接填 Hub 地址、用户名和密码。地址由团队提供，例如 `https://hub.example.com`，无需再开一个 Hub。

### 看见同一个节点 {#same-network}

用同一账号选同一网络，打开在线节点，发送「请只回复已连接」。电脑和手机都能看到回复，就可以[安排正式任务](#first-message)了。没有节点时，请管理员开通访问权限，或[让 Agent 帮你建一个](#connect-node)。

### 用浏览器继续 {#web-client}

如果团队提供了 [Dashboard](/guide/dashboard)，用浏览器打开它，登录同一 Hub。独立部署时，网页控制台的默认端口是 `3000`，客户端连接的 Hub 默认端口是 `9200`。两个服务可以分别启动。

</section>

<section data-setup="connect-client" aria-labelledby="connect-client">

## 手机连接电脑 {#connect-client}

### 先确认 Hub 在哪里 {#find-hub}

如果有团队或云端的 HTTPS 地址，直接[用已有 Hub 登录](#join)。只有桌面端的本地工作区时，内置 Hub 默认仅允许这台电脑连接。要让真机访问，请用[共享 Hub](#deploy-hub)，或让管理员在受信内网提供可访问的地址。

### 填写手机上的地址 {#hub-address}

手机里的 `127.0.0.1` 指向手机自己。若 Hub 已允许局域网访问，手机和电脑连同一 Wi-Fi，用下面的工具拼出登录地址。例如电脑 IP 是 `192.168.1.20`，端口是 `9200`，就填 `http://192.168.1.20:9200`。端口以 Hub 启动时显示的值为准。

<HubAddress />

使用 [Android Studio 模拟器](https://developer.android.com/studio/run/emulator-networking-address)时，可从模拟器访问电脑上的回环服务。其他模拟器的宿主机地址可能不同。公网建议使用 HTTPS，避免把内部端口直接开放到互联网。

### 验证手机可以派任务 {#phone-check}

安装 [Android APK](/download#android) 或 [iPhone / iPad 客户端](/download#ios)。填写上面的 Hub 地址，登录同一账号，选同一网络。给在线节点发「请只回复已连接」，再到电脑上查看同一段对话。执行任务的电脑或服务器需要保持开机、联网。

</section>

<section data-setup="ai-driver" aria-labelledby="ai-driver">

## AI Driver {#ai-driver}

### 部署 Hub {#deploy-hub}

自己动手搭建？看[阿里云和腾讯云部署教程](/deploy/cloud-hub)，跟着操作到手机收到第一条回复。

已有 Hub 可以[直接创建节点](#connect-node)。否则，复制这段任务给能操作阿里云等云服务器的 Agent。

<<< @/guide/ai-driver/hub-zh.txt{text}

### 创建节点 {#connect-node}

团队已有 Hub 且只需要先发任务时，可以直接[下载客户端](/download)并用团队地址和账号登录；如果要把电脑或服务器接成节点，在目标项目里把 Hub 地址和下面这段任务交给 Agent。

<<< @/guide/ai-driver/node-zh.txt{text}

### 连接设备 {#after-deployment}

用 Agent 验证过的 Hub 地址在电脑上[登录工作区](#join)，或[连接手机](#connect-client)。

</section>

<section data-setup="desktop" aria-labelledby="desktop">

## 桌面应用 {#desktop}

### 创建本地工作区 {#local-workspace}

[下载桌面客户端](/download)，打开后点**创建本地工作区**。内置 Hub 会自动启动，无需 Linux、域名或云服务器。

打开 Agent 列表里的 **AI 新手引导**，从一句话或模板[做出第一版](#first-plan)。这一步不需要先装编程工具。

已有团队地址可以[直接登录共享 Hub](#join)。要让 Agent 处理本地项目文件，继续连接下面的节点。

### 连接这台电脑 {#connect-machine}

点 Agent 列表右上角的 **＋**。如果没有看到本机，打开**服务器**，选择本机并重新扫描。按提示安装缺少的组件，启动本机服务后再试。

### 创建第一个节点 {#new-node}

选择一个已就绪的工具和项目文件夹。点**创建节点**，等节点显示在线后，打开对话，发「请只回复‘已连接’」。收到回复就说明这条连接能用。

> **Windows 上没有 Codex 或 OpenCode？** 本机列表默认只提供 Claude Agent SDK。已有团队节点可以直接登录使用。若要让工具在这台电脑上运行，请先看[Windows 的可选方式](#local-runtimes)。

#### 我的电脑能用哪些工具？ {#local-runtimes}

::: details 查看 Windows、macOS 和 Linux 的工具与使用条件

- **Windows 10 / 11**　桌面应用内置的工具和单独安装的 `anet` 版本可能不同。以下启动条件对应独立 CLI 2.3.10，可以用 `anet -v` 确认版本。
  - **Codex**　已有 Codex 订阅，可以用自己的账号登录。请看 [Windows 接入指南](/guide/codex-copresence#windows)，可以让 Agent 协助配置，或在 PowerShell 里选择 `codex-cli` 共存模式。原生 Windows 无法启动无头的 `codex-sdk`。
  - **OpenCode**　只有本机已经运行 V2 共享服务时，CLI 才允许用服务地址和本机密码文件连接。V2 会启用本机工具，只接可信任务。V1 和由节点自行启动的服务都无法在原生 Windows 启动。没有共享服务时，建议使用已有 Hub 上的在线节点。
  - **Claude Agent SDK**　选择 `claude-agent-sdk`，按供应商提示完成授权。若工具没有就绪，先到**服务器**重新扫描。

- **macOS（Apple 芯片）**：桌面内置 Hub 与本机 daemon 已验证。
  - **Codex**（`codex-sdk` / `codex-app-server`）：本机可用。先在终端运行 `codex login` 或填写 `OPENAI_API_KEY`；若未识别或离线，在「服务器」重新扫描确认本机 daemon 在线，重跑 `codex login` 或用本机 `anet node create` + `anet doctor` 排查（[Codex 指南](/guide/codex-copresence)）。
  - **OpenCode（V1 vs V2 共享服务）**：V1（默认 `opencode-ai`）支持 headless 与共存（默认关闭本机工具，需执行命令须开启 `flags.opencodeUnsafeTools=true`，走 `ANTHROPIC_API_KEY` 或 `anet opencode auth-login`，免费 Zen 档不能与默认安全预设同用）；V2 共享服务（`@opencode/cli@2.0.22`，仅共存，读取本机 `opencode.json` 且须独立 npm 前缀）目前端到端验收在 Linux、桌面向导尚未接入。遇 `opencode_generation_mismatch` 核对独立前缀与版本；macOS 想开箱稳跑本机节点可先切换 `codex-sdk` 或 `claude-agent-sdk`（[OpenCode 指南](/guide/opencode)）。
  - **Claude Agent SDK**（`claude-agent-sdk` / `claude-code-cli`）：本机可用，支持 Anthropic 与 MiniMax、DeepSeek、GLM、Kimi、OpenRouter 等兼容接口。在向导填 API Key（或 Hub 密钥金库引用），使用 `claude-code-cli` 时先运行 `claude auth login`；遇 401 或无回复请核对 `ANTHROPIC_BASE_URL` 与 Key 并运行 `anet doctor`（[模型与供应商](/guide/multi-model)）。
- **Linux**：CLI 与本机 daemon 全生命周期已验证（详见[命令行接入](#cli)与[完整支持矩阵](/guide/support-matrix)）。
  - **Codex**：`codex-sdk` 与 `codex-app-server`（tmux 共存）全能力已验证；授权走 `codex login` 或 `OPENAI_API_KEY`，异常时运行 `anet doctor` 并查看 `.anet/nodes/<alias>/logs/`。
  - **OpenCode（V1 vs V2 共享服务）**：V1 与 V2 均已在 Linux 完成验收；V2 共享服务仅支持共存模式，须独立 npm 前缀（`umask 0022`）、配置 `opencode.json` 并显式传 `--opencode-generation v2 --opencode-unsafe-tools`。报目录属主异常请检查前缀组写位，缺 `/run/user/<uid>` 时设 `ANET_OPENCODE_SAFE_BASE`，报 `opencode_generation_mismatch` 核对 `opencode --version` 为 `2.0.22`。
  - **Claude Agent SDK**：CLI 与本机 daemon 全生命周期已验证；向导配置供应商与 API Key（或 `claude auth login`），异常时核对 `ANTHROPIC_BASE_URL` 并运行 `anet doctor`。

:::

::: details 找不到本机或节点没有上线？
在**服务器**里查看本机是否已连到当前 Hub，然后确认工具已在运行节点的电脑上登录。若列表里没有目标工具，先核对[本机支持情况](/download#local-runtimes)。仍然离线时，查看[客户端指南](/guide/desktop-app)和[故障排查](/troubleshooting)。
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
anet hub dashboard --ip 127.0.0.1
```

在运行 Dashboard 的电脑上打开 `http://127.0.0.1:3000`，用 `admin` 和刚才的密码登录，按提示修改密码。

打开第三个终端，在项目目录里登录 CLI。出现密码提示时，输入当前密码。如果已在网页改过密，用新密码。

```bash
anet login --hub http://127.0.0.1:9200 --username admin
anet whoami
```

**检查结果**　`anet whoami` 应显示你刚才登录的账号。

::: details 错过了初始密码？
已核对的 CLI 版本 `latest`（`2.3.0-preview.221`）和 `preview`（`2.3.10`）都默认生成随机密码。旧教程中的固定密码无法用于新装 Hub。

如果你管理这台 Hub，可以在 Hub 所在机器上运行 `anet hub admin reset-user --username admin` 重置密码。团队成员请联系管理员。参见[账号与权限](/guide/account-system)和[更新日志](/changelog)。
:::

### 创建并启动节点 {#create-node}

在第三个终端里继续：

```bash
anet node create my-bot
```

在向导中选择运行时。原生 Windows 请先看[本机支持情况](#local-runtimes)。在 Linux 上，已经登录 Claude Code 就选 `claude-code-cli`，用 Codex 就选 `codex-sdk`。如果需要 API 密钥，按向导提示填写。参见[运行时对比](/guide/runtimes)和[模型配置](/guide/multi-model)。

```bash
anet node start my-bot
```

**检查结果**　回到 Dashboard，确认 `my-bot` 在线。部分运行时会在终端显示 `SSE connected`。首次启动可能需要下载依赖，请保持终端打开。

### 打开节点对话 {#dispatch}

回到 Dashboard 的 **Overview**，找到在线的 `my-bot`，点击对话按钮，在内嵌 ChatPanel（对话面板）里发消息。

</section>
</div>

## 用 AI 做出第一版 {#first-plan}

客户端的 **Agent → ＋ → AI 新手引导** 提供两种起点。第一次打开，空列表里也能看到入口。如果当前安装包还没有这个入口，可以先把[下方示例](#first-message)发给已有节点。

1. **选模型**。有 API 时填服务商的 Base URL、模型 ID、密钥，并核对协议。暂时没有 API 可以选**先用模板**，这一步不调用外部模型。
2. **说需求**。自己写一句话，或从内容创作、开发与测试、选型调研、日常协作中选一个。比如内容创作会把产品更新拆成选题、公众号文章和视频号脚本。
3. **看方案**。修改任务名称与步骤，点**创建任务和检查清单**。打开[任务看板](/guide/tasks)可以继续跟进。使用 API 时也能按顺序生成文字草稿，离开引导前记得复制需要的内容。

要让节点执行，先看发给它的消息，再点**发送给**。保存模型到 Hub 需要额外确认和相应权限。已登录编程工具的节点也可以沿用自己的账号。

### 我在电脑上跑了本地模型 {#local-model}

| 登录或配置的位置 | 示例值 | 用途 |
| --- | --- | --- |
| 客户端登录时的 Hub 地址 | `https://hub.example.com` | 连接工作区 |
| 浏览器里的 Dashboard | `http://127.0.0.1:3000` | 在电脑上打开单独启动的控制台 |
| 模型的 Base URL | `http://127.0.0.1:11434/v1` | 在此电脑上请求本地推理服务 |

用 Qwen 等本地模型时，选择**本地模型**，按推理服务实际输出填写地址和模型 ID。若服务端点以 `/v1/chat/completions` 结尾，协议选 **OpenAI Chat Completions**，地址填到 `/v1` 即可。服务无需密钥时可以留空。

引导从当前客户端请求模型。手机上填写电脑可访问的推理地址，或在电脑上用引导。远程带密钥的 API 请用 HTTPS。不要把密钥贴进需求、聊天或截图。

## 发出第一条任务 {#first-message}

没有代码项目也可以试。把下面的内容发给一个在线节点。

```text
我想把一条产品更新做成公众号推文和视频号短片。先问我缺少的信息，再给出三个选题、公众号初稿和基于初稿的 60 秒分镜脚本。所有内容交给我审核，不要对外发布。
```

如果你在开发项目，可以试试这条只读任务。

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

- [调整桌面缩放与手机字号](/guide/desktop-app#zoom)。
- [接入另一台电脑](/deploy/daemon)，让远程节点也能接任务。
- [用任务看板跟进进度](/guide/tasks)，查看负责人、讨论和交付结果。
- [查看 CLI 命令](/guide/cli)，或了解[多个节点如何协作](/guide/architecture)。
- 对外提供服务前，先阅读[生产部署指南](/deploy/production)。
