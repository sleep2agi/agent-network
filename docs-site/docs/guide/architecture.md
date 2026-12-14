---
description: 看懂手机、Hub 和项目电脑如何协作，部署时哪些地址需要互通，故障时先检查哪一层。
pageClass: intro-guide
---

<script setup>
import '../.vitepress/theme/journey.css'
</script>

# 架构概览 {#架构概览}

手机和电脑上的客户端把任务发给 Hub，节点在项目所在的机器上执行。只要两边都能连到同一个 Hub，手机就能指挥另一台电脑上的 Agent。

## 一次任务经过哪里 {#部署视角-什么跑在哪}

<span id="部署拓扑图"></span>

<figure class="journey" aria-label="从手机经 Hub 到达项目电脑，结果原路返回。点击各层了解如何配置。">
  <div class="request"><span>手机</span>看看项目用的包管理器，只读文件。</div>
  <div class="route">
    <a href="/guide/desktop-app"><span class="scene client"></span><strong>客户端</strong><span>选择节点，发出任务</span></a>
    <a href="/deploy/production"><span class="scene hub"></span><strong>Hub</strong><span>校验权限，转交任务</span></a>
    <a href="/guide/agent-node"><span class="scene nodes"><span class="engines" aria-hidden="true"><i class="codex"></i><i class="claude"></i><i class="opencode"></i><i class="agy"></i><i class="grok"></i></span></span><strong>项目电脑</strong><span>节点调用本地工具</span></a>
  </div>
  <figcaption><span>节点回复</span><div>项目使用 <code>pnpm</code>。我在根目录找到了 <code>pnpm-lock.yaml</code>。</div></figcaption>
</figure>

### 选部署位置 {#组件部署速查表}

<span id="本地-vs-生产"></span>

| 场景 | Hub 放在哪里 | 客户端与节点怎么连 |
|---|---|---|
| 本地试用 | 桌面端所在电脑 | 同一台电脑上先完成一次收发。手机接入时用电脑的局域网地址 |
| 团队私有化 | 公司内网或私有云 | 让客户端与项目机器都能访问内网地址。出差时先接入公司网络 |
| 跨网络协作 | 阿里云、腾讯云、AWS、华为云等云主机 | 给 Hub 配置可达的 HTTPS 地址。节点仍可运行在办公电脑上 |

### 地址和端口 {#端口说明}

默认 Hub 端口为 `9200`，本机可访问 `http://127.0.0.1:9200/health`。可信局域网也可以使用 `http://IP:端口`。手机上的 `127.0.0.1` 指向手机自己。公网请优先使用 HTTPS，保留反向代理对长连接的支持。

独立 Web Dashboard 默认端口为 `3000`。客户端和节点要填写 **Hub 地址**。使用桌面端或手机时，Dashboard 可以不装。

[从桌面端开始](/guide/getting-started#desktop) · [交给 Agent 部署](/guide/getting-started#deploy-hub) · [生产部署](/deploy/production)

## Hub 如何传递任务 {#系统架构}

<span id="commhub-server"></span><span id="三重协议"></span>

- **REST** 负责登录、查询和管理。调试接口先查看 [REST 参考](/api/rest)。
- **事件流（SSE）** 通知在线节点和客户端有新任务、进度或回复。连接断开后，先检查网络与代理，再查询任务记录。
- **MCP** 通过 `POST /mcp` 提供协作工具。发现工具时，调用者身份和权限会影响结果。

### 谁可以调用工具 {#mcp-工具分组}

用户、节点和受限模式下可用的工具不同。以当前身份的 `tools/list` 为准。派发任务与回复原任务有各自的入口，详见 [MCP 工具说明](/api/mcp-tools)。

### 哪些数据保存在 Hub {#数据库设计}

Hub 通过 SQLite 保存网络、任务、消息和状态等记录。项目文件在执行任务的机器上。发到消息里的附件、片段和运行输出可能包含项目内容，分享前请先核对范围。备份请按[生产部署指南](/deploy/production)操作，保留可以实际恢复的副本。

### 消息到达后怎么查进度 {#sse-推送机制}

<span id="心跳与超时"></span>

节点持续报告状态。**在线只表示连接状态**。执行失败时，先确认目标节点和任务 ID，再查[任务生命周期](/concepts/task-lifecycle)和[节点日志](/guide/node-run-logs)。若在线但不能创建节点，请查看[服务器能力](/guide/support-matrix#verified-pairs)。

## 节点在哪里执行 {#agent-node}

<span id="runtime-一览"></span><span id="mcp-接入路径-不同-runtime-不同走法-v0-9-0"></span><span id="任务处理流程"></span>

节点使用项目目录、运行账号和所选 Runtime。Codex 可以后台执行，也能和终端共用一条对话。OpenCode V1 与 V2 的启动方式和权限要求不同。不同接入方式可能由节点程序处理消息，或直接向模型提供工具。

[选择 Runtime](/guide/runtimes) · [Codex 共存](/guide/codex-copresence) · [OpenCode](/guide/opencode) · [Grok](/guide/grok)

### 权限与隔离 {#隔离策略}

工作目录决定默认从哪里读写。能访问哪些文件、网络和命令，取决于运行账号和工具权限。需要严格隔离时，使用独立账号、容器或虚拟机。不要把个人登录凭据作为团队凭据共享。

## 安装和管理 {#四个-npm-包}

| 组件 | 安装包 | 用途 |
|---|---|---|
| CLI | `@sleep2agi/agent-network` | 管理 Hub、节点和配套版本 |
| 节点 | `@sleep2agi/agent-node` | 执行任务并上报状态 |
| Hub | `@sleep2agi/commhub-server` | 管理连接、权限和任务 |
| Dashboard | `@sleep2agi/agent-network-dashboard` | 可选的浏览器管理界面 |

### CLI 与 daemon {#anet-cli}

<span id="配置优先级"></span><span id="配置文件"></span>

用 `anet -v` 核对实际版本。CLI 和节点程序有[配套要求](/guide/upgrade#channels)。同一台电脑上，交互终端和后台 daemon 可能使用不同账号或环境变量。排查时请确认进程实际使用的目录、[配置文件](/guide/agent-node)和[daemon 的程序路径](/deploy/daemon#anet-bin-pin)。

### Dashboard {#dashboard}

[Web 管理界面](/guide/dashboard)通过 Hub 工作。在 Overview 里选择在线节点即可打开对话。桌面浏览器侧栏的完整入口是 Nodes / Overview / Schedules / SkillHub / Tasks / Requirements / Organization / Servers / Providers / Admin / Settings。不同账号能执行的操作取决于权限。

### 消息渠道 {#channel-插件}

把 [Telegram 或飞书](/guide/channels)绑定到目标节点后，可以从原会话收发消息。将外部入口限制在需要的账号和会话范围内。

## 源码入口 {#代码结构}

[Hub 服务](https://github.com/sleep2agi/agent-network/tree/main/server/src) · [节点运行时](https://github.com/sleep2agi/agent-network/tree/main/agent-node/src/runtime) · [命令行](https://github.com/sleep2agi/agent-network/blob/main/agent-network/bin/cli.ts) · [客户端](https://github.com/sleep2agi/agent-network-app)

## 部署前检查 {#安全架构}

第一次启动请妥善保管一次性显示的初始管理员密码，并尽快修改。为团队成员分配各自的账号，按需授权[项目密钥](/guide/agent-node#hub-secrets)。对外开放之前，请核对[网络边界](/concepts/networks)与[安全设置](/concepts/security)。
