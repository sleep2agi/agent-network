# 选择模型与服务商 {#多模型配置}

**已经在这台电脑上登录了 Codex、Claude Code 或反重力？** 先按[复用已有订阅](/guide/agent-node#subscriptions)创建节点。团队要给多台机器使用同一套 API 配置时，再到客户端的 [**服务器 → 模型服务商**](#custom-endpoint) 设置。

## 该选哪种接口？ {#supported-providers}

先按接入方式选协议，再找服务商确认对应的基础地址。

| 接入方式 | 可用协议 |
|---|---|
| Codex TUI（Daemon 下发） | OpenAI Responses |
| Codex 节点「模型来源」 | OpenAI Responses 或 Chat Completions |
| Claude Agent SDK | Anthropic Messages |
| OpenCode V2 | 以上三种任选一种作为主协议 |

**只提供 Chat Completions 的网关**可以在支持切换来源的 Codex 节点上选用。若列表里找不到它，请确认配置已启用，密钥已保存，验证已通过，并且至少选了一个模型。

给 OpenCode V2 远程下发配置需要 `agent-node` 2.5.2 或更高版本。首次使用前，请先了解[本机工具权限](/guide/opencode#limits)。

## 自定义服务商的地址怎么填？ {#custom-endpoint}

手机上点 **设置 → 服务器**。电脑或展开后有侧栏的折叠屏，直接点侧栏的 **服务器**。

打开 **模型服务商**（部分版本叫 **Provider** 或 **Hub Provider**），选择 **自定义**。如果正在编辑已有配置，先点 **新建配置**。

如果先看到密钥输入框，向下滚动到 **高级设置**，在模型 ID 下方找带协议名的地址框。

假设服务商给的接口是 `https://api.test/v1/responses`，就选 **OpenAI Responses**。**接口地址** 只填 `https://api.test/v1`。换成你的网关时，请保留所需的路径前缀。

<dl class="provider-paths" aria-label="示例请求路径">
  <div><dt>OpenAI Chat Completions</dt><dd><code>/v1/chat/completions</code></dd></div>
  <div><dt>OpenAI Responses</dt><dd><code>/v1/responses</code></dd></div>
  <div><dt>Anthropic Messages</dt><dd><code>/v1/messages</code></dd></div>
</dl>

填入服务商提供的模型 ID，再选用已存密钥或填写新密钥。如果返回 404，检查路径里是否重复了接口名或缺少 `/v1`。直接在 OpenCode V2 添加服务商时，也要填全网关要求的前缀。

## 一把密钥能用多个协议吗？ {#multiple-protocols}

可以，前提是同一家服务商允许这把密钥访问所选接口。比如 Codex TUI 和 Claude Agent SDK 共用一把密钥，就要同时开通 Responses 和 Messages。客户端和 Hub 都支持多协议时，才能把两者放进同一份配置。

- **能选多个协议时**，分别核对基础地址，选定主协议。保存后重新打开配置，确认各协议都在。若有「保存并测试」，它只测试主协议。其他协议请逐个测试。
- **只能选一个协议时**，每个协议新建一份配置，使用不同的 ID。若能选择已有 Hub 密钥，两份配置可以引用同一把密钥。

## 从 Hub 下发配置 {#hub-provider}

1. **选择服务商**。在模型服务商页选择预设，或新建自定义配置。核对地址、协议和允许使用的模型。
2. **保存到 Hub**。选择已有的 Hub 密钥，或在密钥输入框填写新密钥。保存后，已有节点仍使用原配置。若页面提供连通性测试，可先检查 Hub 能否访问服务。
3. **选择目标**。为 Codex 选择目标服务器，或为 OpenCode V2 选择兼容节点。OpenCode V2 每次只接入一个主协议，改选主协议后需重新下发。核对名称、目标数量和配置版本后再确认。
4. **逐台查看回执**。若显示「查询回执」，先查询原请求。Codex 主机确认收到后，还需在已有节点上切换模型来源。OpenCode V2 若提示重启，等任务结束再重启该节点。最后发一条简短任务，确认所选模型能回复。

如果找不到目标，先核对网络和管理权限，再检查配置是否已启用、凭据是否存在、[服务器的版本和能力](/guide/support-matrix#verified-pairs)是否满足要求。仅看到模型列表，无法判断账号是否有可用额度。

::: tip 选择连接地址
可信内网可以用 `http://IP:端口` 连接 Hub。建议使用 HTTPS，尤其在传递凭据或跨公网访问时。请把密钥放在专门的输入框或[密钥管理](/guide/agent-node#hub-secrets)中，避免写入聊天、命令历史和代码仓库。
:::

### 从哪台机器测试？ {#connection-source}

**从 Hub 测试**由 Hub 服务器访问服务商。它使用已保存的凭据，部分接口会尝试一次最小模型请求。Hub 在海外、工作站在国内时，两边的结果可能不同。

**从守护节点测试**需要支持此功能的客户端、Hub 和守护节点。网络所有者或管理员可在已保存的配置下展开列表，选协议和机器，或点「测试全部」。只对支持测试的在线机器下发。守护节点直连允许的服务商 HTTPS 域名，不发送密钥、不调用模型，也不修改 Hub 的验证记录。

| 看到的结果 | 怎么判断 |
| --- | --- |
| Hub 超时，节点收到 HTTP 200、401 或 403 | 节点收到了服务端响应。再用目标节点实际发一条任务，核实凭据、模型和额度。 |
| 节点连接服务商超时 | 检查这台机器能否访问所选域名。其他机器的结果仍然有效。 |
| 节点离线或 Hub 未收到回执 | 优先检查[守护节点能否连上 Hub](/deploy/daemon#local-recovery)。此时无法判断到服务商的网络。 |

自定义地址可能不在允许列表中。节点测试访问域名根路径，无法验证特定 API 路径或运行时单独配置的代理。

## 在单台机器上用向导创建 {#create-with-the-wizard}

已登录 Hub 后，在项目目录运行下列命令。按提示选择 Runtime。使用 Claude Agent SDK 时，根据向导选择服务商和模型，然后再启动节点。

```bash
anet node create writer
anet node start writer
```

如果向导跳过了服务商选择，先确认选中的 Runtime 以及终端是否已经配置了 `ANTHROPIC_AUTH_TOKEN` 或 `ANTHROPIC_API_KEY`。只需检查变量是否存在。

## 不同工具的配置位置 {#configure-per-provider}

### 凭据保存在何处 {#where-credentials-go}

本机 CLI 创建的节点可以在私有 `.env` 中保存实际凭据，`config.json` 引用变量名。请把整个 `.anet/` 目录排除在版本控制之外。Hub 下发的项目密钥另有内存与磁盘两种保存策略，详见[节点文件和密钥授权](/guide/agent-node#hub-secrets)。

### Claude {#claude}

使用 Claude Code 订阅时选择 `claude-code-cli`，在运行节点的账号下完成 `claude auth login`。使用 API 服务时选择 `claude-agent-sdk`，提供该服务商的凭据和准确的模型 ID。

### Codex {#codex}

默认使用 `codex login` 的登录态。独立 CLI 也支持 `--provider deepseek`、`--provider minimax` 和 `--provider custom-openai-compat`。这些选项写入 Codex 的 `config.toml`。请提前用受控环境注入对应凭据。下面的例子要求 `DEEPSEEK_API_KEY` 已经就绪，且服务支持 Responses。

```bash
anet node create reviewer --runtime codex-sdk --provider deepseek
```

用 `--api-key-env` 时填变量名。OpenCode V2 则读取已有的 `opencode.json`，要求 `model`、`providers` 以及服务商声明的环境变量一致。[查看 OpenCode 的配置步骤](/guide/opencode)

### 内置的 Messages 服务 {#built-in-anthropic-compatible}

独立 CLI 2.3.6 的向导包含 Anthropic、MiniMax、DeepSeek、书生和小米 MiMo。预填模型只能作为起点，请以当前账号实际可用的模型为准。对话和工具任务需要选择能处理文本、支持工具调用的模型。

## 基础地址如何生效 {#how-anthropic-base-url-works}

`claude-agent-sdk` 默认访问 Anthropic。设置 `ANTHROPIC_BASE_URL` 后，SDK 会在基础地址上拼接 Messages 路径。遇到 404 时检查是否重复填写了 `/v1/messages`，或填入了仅支持其他协议的地址。

## 书生模型的工具调用 {#vendor-adapters}

### 何时启用 {#vendor-adapter-trigger}

节点 2.5.6 会在 `ANTHROPIC_BASE_URL` 匹配 `intern-ai.org.cn` 或 `chat.intern-ai` 时，在系统提示词前加一条指令，要求模型通过结构化 `tool_use` 发起调用，避免只输出一段描述工具调用的文字。

### 对结果的影响 {#vendor-adapter-side-effects}

工具使用倾向可能改变。通过代理或聚合服务访问同一模型时，地址可能不会触发该规则。需要确认操作成功时，请看工具回执和最终产物。

### 能关闭吗？ {#vendor-adapter-opt-out}

该版本没有独立开关。节点的自定义提示词会接在这条指令之后。如需纯文本回复，可以在任务中说明只写报告、无需操作文件。

## 多模型协作 {#mixed-fleet}

例如，用一台运行 Codex 的节点解释测试结果，让另一台使用 Claude 的节点整理用户能看懂的发布说明。给两台节点分别配置账号和目录权限，只传递需要的结论。

## 核对费用与权限 {#model-selection-and-cost}

订阅账号的额度由对应服务管理。自定义 API 的调用、重试和部分测试会按服务商规则计费。先用短任务核对所选服务与用量，再扩大下发范围。

## 相关指南 {#next-steps}

[选择 Runtime](/guide/runtimes) · [管理节点密钥](/guide/agent-node#hub-secrets) · [CLI 参考](/guide/cli)
