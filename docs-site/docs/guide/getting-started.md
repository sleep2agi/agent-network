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
  <a href="#desktop"><strong>桌面应用</strong><span>使用内置 Hub</span></a>
  <a href="#cli"><strong>命令行</strong><span>独立部署 Hub</span></a>
</nav>

<section data-setup="ai-driver" aria-labelledby="ai-driver">

## AI Driver {#ai-driver}

### 部署 Hub {#deploy-hub}

已有 Hub 可以[直接创建节点](#connect-node)。否则，复制这段任务给能操作阿里云等云服务器的 Agent。

<<< @/guide/ai-driver/hub-zh.txt{text}

### 创建节点 {#connect-node}

在要运行节点的电脑或服务器上打开项目。把上一步得到的 Hub 地址和这段任务一起交给 Agent。

<<< @/guide/ai-driver/node-zh.txt{text}

### 用手机发任务 {#connect-client}

[下载客户端](/download)，登录同一个 Hub，选中刚上线的节点，发出下方的[示例任务](#first-message)。电脑上也能接着聊。

</section>

<section data-setup="desktop" aria-labelledby="desktop">

## 桌面应用 {#desktop}

### 打开本地工作区 {#local-workspace}

[下载客户端](/download)，打开后选择**本地工作区**。团队已有 Hub 时，用团队提供的地址和账号登录。

### 连接这台电脑 {#connect-machine}

打开**服务器**，选择本机并重新扫描。按提示安装缺少的组件，再启动本机 daemon。它负责在这台电脑上启动和停止 Agent。

### 创建第一个节点 {#new-node}

选择**新建节点**，指定项目目录，选择已登录的编程工具。等节点显示在线，打开对话。

::: details 找不到本机或节点没有上线？
在「服务器」里查看扫描结果，确认本机 daemon 已在当前 Hub 注册。如果编程工具还没登录，请在运行节点的电脑上完成登录。详见[客户端指南](/guide/desktop-app)和[故障排查](/troubleshooting)。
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
