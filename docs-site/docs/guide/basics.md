---
description: 用一条查找测试命令的任务，分清客户端、Hub、节点、运行时，以及登录和密钥各自的用途。
---

# 核心概念

你在手机上发「帮我查一下这个项目怎么跑测试，只看文件」。办公室电脑上的 Codex 读了 `package.json`，把命令发回手机。这件事涉及三个部分。

## 从发消息到收到回复 {#服务端-vs-客户端}

1. **客户端**是你发消息的地方。手机、电脑或浏览器连上同一个 Hub，就可以在账号有权访问的会话里继续工作。
2. **Hub** 负责找到收件人，转发任务和回复，保存会话。
3. **节点**在项目所在的电脑上处理任务。它能读取哪些文件，取决于工作目录和本机工具的权限。

[看一条任务怎么走](/guide/introduction) · [发第一条消息](/guide/getting-started#first-message)

### Hub 放在哪里？ {#commhub-是什么}

个人试用可以用桌面端内置的本地 Hub。团队可以把 Hub 放在自己的内网，或部署到阿里云、腾讯云、AWS、华为云等平台。其他设备需要一个能访问的地址。请优先使用 HTTPS，尤其是跨网络访问时。

### 节点和服务器有什么区别？ {#agent-node-是什么}

「服务器」可以是你的电脑。一台机器能运行多个节点，例如一个处理网站，另一个检查客户端。要从客户端在这台机器上创建节点，需要先让这台机器的后台服务（daemon）连上 Hub，并具备创建权限。

### 如何区分节点？ {#alias-是什么}

给节点起一个好找的名字，例如「网站检查」。命令行里的 `alias` 是节点别名。两台机器上都装了 Codex 时，先核对所选网络、节点和项目目录，再发任务。

## 运行时是哪个工具？ {#runtime-是什么}

Runtime 是节点调用的工具或接入方式。例如，节点可以通过 Codex、Claude Code 或 OpenCode 处理任务。即使两台电脑登录同一个 Hub，可选项也会因系统、版本和本机授权而不同。[查看运行时选择](/guide/runtimes)

### CLI 和 MCP 什么时候用？ {#cli-是什么}

**CLI** 是命令行工具。`anet` 可以从终端管理 Hub 和节点。只想用现成节点时，直接在客户端里选一个在线节点就行。

<span id="mcp-是什么"></span>

**MCP** 是让 AI 工具调用外部功能的协议。ANet 通过它提供[查询任务、发送回复等工具](/api/mcp-tools)。能调用哪些工具取决于节点身份、权限和运行时。

## 需要登录几次？ {#登录到底是怎么回事}

<span id="一张表看清楚"></span>

| 你要做的事 | 在哪里登录 |
| --- | --- |
| 连接团队、查看会话 | 在客户端用团队的 Hub 地址和账号登录 |
| 在项目电脑上使用 `anet` | 在那台电脑执行 `anet login`，用 `anet whoami` 核对身份 |
| 让本机工具访问模型 | 在运行节点的机器上完成工具登录，或配置它支持的密钥 |

<span id="_1-anet-login-agent-network-登录"></span><span id="_2-dashboard-登录-网页登录"></span><span id="_1-dashboard-cli-登录账号"></span>

团队的 Hub 地址和账号由管理员提供。自己新装 Hub 时，请保存初始化时显示的密码。需要网页登录或重置密码时，请看[登录说明](/guide/getting-started#login)。

<span id="_3-codex-login-openai-账号-和-agent-network-无关"></span><span id="_4-claude-anthropic-账号-和-agent-network-无关"></span>

Codex、Claude Code 和 Antigravity 等工具能否使用已有订阅，取决于工具的登录方式和订阅权益。登录 Hub 后，仍需在运行工具的机器上完成相应授权。

## 密钥和令牌有什么区别？ {#账号和密钥从哪来}

<span id="_2-ai-模型-api-key-去哪拿"></span><span id="_3-key-保存在哪"></span>

- **API Key** 由模型服务商提供。使用 Hub 共享配置时，在密钥管理里授权给需要它的节点，或在 Provider 配置中引用已有密钥。保存后核对目标和生效状态。[查看模型配置](/guide/multi-model)
- <span id="token-是什么"></span>**访问令牌**用来证明调用者身份，例如允许一个节点连接 Hub。它和模型计费用的 token 数量含义不同。

不要把密码、API Key 或访问令牌粘贴到任务、截图或项目文件中。

## 接下来做什么？ {#下一步}

<span id="总结-先做什么"></span>

有团队地址就[登录客户端](/guide/desktop-app)。想自己搭建时，把[部署 Hub 和创建节点的任务](/guide/getting-started#ai-driver)交给能操作目标机器的 Agent。
