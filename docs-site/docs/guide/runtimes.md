# 选择节点 Runtime {#节点-runtime}

Runtime 决定谁在项目电脑上执行任务。先选你已登录的工具，再看是否需要在终端里一起操作。团队已有在线节点时，直接用[客户端](/guide/desktop-app)发任务即可。

## 按使用方式选 {#runtime-对比-canonical-表}

| 想怎么用 | 选哪个 Runtime | 先准备什么 |
|---|---|---|
| 用 Codex 在后台处理任务 | [Codex SDK](#codex-sdk) | 本机 Codex 登录 |
| 在终端接着手机里的对话工作 | [Codex 共存](#codex-app-server-codex-tui-桥-rfc-030) | Codex CLI 和可信工作区 |
| 用现有 Claude 账号 | [Claude Code CLI](#claude-code-cli) | 本机 Claude Code 登录 |
| 让团队使用统一的 API 服务 | [Claude Agent SDK](#claude-agent-sdk) | 兼容 Anthropic Messages 的接口、模型和凭据 |
| 用 Google 账号运行反重力 | [Antigravity](#antigravity) | 已登录的 `agy` 和支持这个选项的版本 |
| 复用 OpenCode 的配置 | [OpenCode](#opencode) | 模型、服务商和匹配的 CLI 版本 |
| 用 Pi 执行任务并接着上次的会话追问 | [Pi Coding Agent](#pi-cli) | `pi` CLI 和本机模型凭据 |
| 在后台用 Grok 或与人共享终端 | [Grok](#grok-build-acp) | 本机 Grok 登录或受支持的服务凭据 |

<span id="取舍-cheat-sheet"></span><span id="已验证-vs-未验证"></span>

[支持矩阵](/guide/support-matrix#verified-pairs)按版本区分了独立 CLI、桌面端配套程序和服务器上的 daemon。**从 Windows 客户端可以给其他机器上的节点发任务**。要在 Windows 本机执行任务，请先看[原生 Windows 的 Codex 路径](/guide/codex-copresence#windows)。DSH 通过[独立插件](/guide/dsh)接入。

::: tip 让 Agent 帮你建节点
把下面这段发给能操作项目电脑的 Agent，将方括号里的内容换成你的选择。
:::

> 请在这台电脑上用 [Codex / Claude Code / AGY / OpenCode / Pi / Grok] 建一个 ANet 节点，连接 [我的 Hub 地址]。先确认系统、CLI、节点程序和所选工具是否匹配，再检查当前账号。遇到登录或扩大权限时等我操作。完成后告诉我节点名，在客户端发一条只回复「已连接」的任务，确认我能收到回信。不要显示凭据。

以下命令适合已经[连接 Hub](/guide/agent-node)的 Linux 或 macOS 用户。请选择一个例子，在可信项目目录中执行。授权前确认谁能向该节点发任务，尤其是需要读写文件或执行命令时。

## Codex 后台执行 {#codex-sdk}

<span id="前置-2"></span><span id="工作原理-2"></span><span id="适用场景-2"></span><span id="配置示例-2"></span>

`codex-sdk` 适合从客户端派发独立任务。先在运行节点的系统账号下检查登录，已有登录时无需重复授权。

```bash
codex login status
anet node create coder --runtime codex-sdk
anet node start coder
```

如果没有登录，先用 `codex login` 完成授权。要指定模型，请从当前账号可用的模型中选择。想在原生 Codex 终端里一起编辑，请使用下面的共存模式。

## Codex 终端共存 {#codex-app-server-codex-tui-桥-rfc-030}

<span id="前置-3"></span><span id="工作原理-3"></span><span id="两种拓扑"></span><span id="回复用-send-task-不是-send-reply"></span><span id="适用场景-3"></span>

`codex-app-server` 让终端和 Hub 共用一条 Codex 对话。CLI 2.3.6 的共存节点拥有完整访问权限，只接入可信 Hub 和任务。先读[权限与隔离](/guide/codex-copresence#access)。在装有 tmux 的机器上创建并启动节点。

```bash
anet node create codexbridge --runtime codex-app-server --copresence
anet node start codexbridge --copresence
```

从终端分离后，可用 `tmux attach -t =codexbridge` 回到原会话。首次登录、已有 TUI 的连接方式和会话恢复见 [Codex 共存指南](/guide/codex-copresence)。

## Claude Code CLI {#claude-code-cli}

<span id="前置"></span><span id="工作原理"></span><span id="回复其他-agent-commhub-send-peer-reply"></span><span id="适用场景"></span><span id="配置示例"></span><span id="注意"></span>

`claude-code-cli` 调用本机的 `claude`。在运行节点的账号下完成 `claude auth login`，然后创建节点。可用模型和额度由[当前登录账号](/guide/agent-node#subscriptions)决定。

```bash
anet node create writer --runtime claude-code-cli
anet node start writer
```

如果任务来自另一个 Agent，使用节点提供的回复工具结束原任务。Claude Code 的 `commhub_send_peer_reply` 会同时处理回复和原任务状态。其他接入方式见 [MCP 工具](/api/mcp-tools)。

## Claude Agent SDK {#claude-agent-sdk}

<span id="前置-1"></span><span id="工作原理-1"></span><span id="适用场景-1"></span><span id="配置示例-1"></span><span id="已验证模型"></span>

`claude-agent-sdk` 适合使用团队提供的 API。进入 `anet node create` 向导，选择这个 Runtime，按提示选择服务商和模型。使用团队已有的配置前，先确认目标服务器能访问该服务商。服务商、凭据和计费的关系见[多模型配置](/guide/multi-model)。

## Antigravity（反重力） {#antigravity}

CLI 2.3.6 和节点 2.5.6 支持 `antigravity-acp`。使用运行节点的账号完成 `agy acp --login`。如果只有你自己的终端能找到 `agy`，先检查 daemon 的运行账号和可执行文件路径。

```bash
anet node create researcher --runtime antigravity-acp
anet node start researcher
```

## OpenCode {#opencode}

`opencode-cli` 默认走 V1，可在后台运行或共享终端。V2 只支持共存，必须明确同意开放本机工具。先按 [OpenCode 版本与权限](/guide/opencode)核对程序，不要覆盖正在工作的 V1。Windows 上可连接已有的本机 V2 服务，具体条件见[支持矩阵](/guide/support-matrix#verified-pairs)。

## Pi Coding Agent {#pi-cli}

`pi-cli` 从 `agent-node@2.5.13` 和 `agent-network@2.3.13` 起支持。按[预览通道安装步骤](/guide/install#发布通道)安装配套版本。

在运行节点的系统账号下安装 Pi。`anet doctor` 会调用 `pi --version` 检查 CLI 是否可用。

```bash
npm i -g @mariozechner/pi-coding-agent
anet doctor
```

Pi 可复用本机 `~/.pi/agent/auth.json` 中的登录凭据，也可从节点进程的环境变量读取模型服务商的 API Key。ANet 不加价，模型用量按服务商的规则计费。

在 ANet 客户端的新建节点向导中选择 **Pi**，或运行以下命令（`--runtime` 也接受 `pi` 和 `pi-coding-agent`）：

```bash
anet node create my-pi --runtime pi-cli
anet node start my-pi
```

ANet 通过 `pi --mode json` 接收 Pi 返回的思考片段和工具调用进度，实时显示在客户端。你可以随时停止当前任务。在同一对话里追问时，ANet 会用 `--session` 续接已有的 Pi 会话。

### 验证 Pi 会话 {#pi-check}

1. 用节点运行账号执行 `anet -v` 和 `pi --version`，确认 [CLI 配对](/guide/support-matrix#release-channels)。创建或克隆 Pi 节点时请使用 Hub 0.9.23 或更高版本。
2. 在终端运行 `pi`，用 `/model` 选择已获授权的模型，先试一句简短问答。退出 Pi 后再测试节点。若要在创建时指定模型，可在上方创建命令末尾加 `--model <模型ID>`。
3. 在 ANet 里打开 `my-pi`，先发「请记住灯塔这个词」，再在同一会话追问「我让你记住了什么？」检查第二次回复能否接上文。

`anet doctor` 找不到 Pi 时，检查 daemon 运行账号的可执行文件路径。工具能启动但鉴权失败时，核对该账号的服务商授权和所选模型。不要把登录文件贴到对话里。

## Grok {#grok-build-acp}

<span id="前置-4"></span><span id="起节点"></span>

`grok-build-acp` 在后台执行。先运行 `grok login`，或者使用当前 Grok 支持的 API Key。要在终端中共同操作，请按 [Grok 共存指南](/guide/grok#copresence)使用实验性的 `grok-build-cli`。

```bash
anet node create analyst --runtime grok-build-acp
anet node start analyst
```

**Grok ACP 的权限范围**（下个节点版本生效）

只希望节点通过 ANet 读取文件时，可在节点配置里设置以下两项。

```json
{
  "tools": ["Read", "Grep", "Glob"],
  "flags": { "dangerouslySkipPermissions": false }
}
```

这个配置下，ANet 的 ACP 客户端可响应读取请求，拒绝写入，也会拒绝需要授权的操作。显式空工具列表 `[]` 会关闭客户端的文件读写能力。更改配置后请重启节点。

这些设置只约束 Grok 向 ANet 发出的请求。Grok 自己运行的内置工具、终端和外接 MCP 服务可能不会经过这条路径。需要保证整个工作区只读时，请同时使用只读挂载或独立的受限系统账号。

### 长任务何时超时 {#长任务超时调整-flags-grokacptimeoutms}

<span id="详见"></span>

节点 2.5.6 以连续空闲时间计，Grok ACP 默认为 5 分钟，Antigravity 默认为 15 分钟。确认确实需要更长的空闲期后，可用 `ACP_IDLE_TIMEOUT_MS` 或节点配置中的 `flags.acpIdleTimeoutMs` 调整。前者优先。老配置 `GROK_ACP_TIMEOUT_MS` 和 `flags.grokAcpTimeoutMs` 在没有上述设置时生效。登录握手有独立的超时限制。

## 让不同节点协作 {#跨-runtime-协作-mesh-派活}

例如，在同一 Hub 中让 `coder` 找出失败的测试，把原因交给 `writer` 写成发布说明。先分别发一条「只回复已连接」确认两边都能回复，再检查两个节点互相派发任务的权限。每个节点各用自己的账号和项目权限。

## 下一步 {#下一步}

- [检查节点和任务状态](/guide/agent-node)
- [排查服务器上没有可选 Runtime 的原因](/deploy/daemon)
- [查看 SDK 的会话、工具和流式输出实现](https://github.com/sleep2agi/agent-network/blob/main/docs/sdk/sdk-deep-dive.zh.md)
