# OpenCode V2

想在终端里继续和手机上同一条任务对话，可以选择 **OpenCode V2 共存**。V1 和 V2 都使用 `opencode-cli`。创建时要明确选择 V2，默认仍是 V1。

::: warning 只接收可信任务
V2 仍为预览版。启用后会开放本机工具，工作目录不能隔离文件系统。需要限制访问范围时，请使用独立容器或虚拟机。无法接受这项权限时，保留 V1 的默认权限设置。
:::

| | V1（默认） | V2 |
|---|---|---|
| 上游包 | `opencode-ai`，pin `1.18.34`（过渡期还接受 `1.18.1`） | `@opencode/cli`，只接受 `2.0.22` |
| 模式 | headless 或共存 | 只接受共存。headless 会被拒绝 |
| 安全 | 默认关掉本机工具 | 没有可执行的安全预设。必须 `--opencode-unsafe-tools`，本机工具全开，只用于可信任务 |
| 创建 | `anet node create <名字> --runtime opencode-cli` | 还要 `--opencode-generation v2 --opencode-unsafe-tools` |

两个包装出来的命令都叫 `opencode`，不能装进同一个 npm 前缀。不要为了试 V2 覆盖正在用的全局 V1。

## 安装与前置 {#install}

先在项目电脑上核对 CLI 和节点程序。支持 `anet pair` 的 CLI 会给出它要求的精确版本和配套安装命令。旧版若没有此命令，请按[升级指南](/guide/upgrade#channels)查配套版本。遇到版本不匹配时，按它的输出安装，避免把两个包分别升级到可能不配套的版本。

```bash
anet -v
anet pair
```

以下命令适用于 Linux 上的独立 CLI，需要 `tmux`。如果这台机器已有 V1，给 V2 单独的安装目录，避免覆盖原来的 `opencode`。

```bash
npm install -g --prefix "$HOME/.local/anet-opencode-v2" @opencode/cli@2.0.22
export PATH="$HOME/.local/anet-opencode-v2/bin:$PATH"
opencode --version
```

输出应包含 `2.0.22`。这次修改的 `PATH` 只在当前终端及其子进程生效。通过 daemon 创建时，另行检查后台服务实际发现的版本。

使用下方 CLI 示例创建节点前，请先在这台机器上配置模型和服务商。已有节点尚未选模型时，可直接看[启动后选模型](#deferred-model)。

- 全局 `~/.config/opencode/opencode.json`
- 项目 `opencode.json`，或 `.opencode/opencode.json`（后写的覆盖先写的；同一目录里 `.opencode` 覆盖旁边的直接文件）

`model` 是 OpenCode 自己的 `provider/model`（恰好一个斜杠）。有对应 `providers.<id>` 时，创建把这一条原样复制进节点。

::: details Windows 上怎么用？
在原生 Windows 上，独立 CLI 仅能连接本机已经运行的 V2 共享服务。需要提供 `--opencode-shared-server-url`（`http://127.0.0.1:端口`）和 `--opencode-shared-server-password-file`（密码文件的本机绝对路径），或预先配置该机器的共享服务。请勿把密码放进命令或聊天。

下面的 Linux 启动命令依赖 tmux。Windows 本机 daemon 的创建列表另受平台限制。没有共享服务时，可以登录 Hub，选择已有的远程节点。[查看本机支持情况](/guide/getting-started#local-runtimes)
:::

## 创建节点 {#create}

在已经写好 OpenCode 配置的目录里：

```bash
anet node create opencode-v2 \
  --runtime opencode-cli \
  --opencode-generation v2 \
  --opencode-unsafe-tools \
  --model '<与本机 OpenCode 相同的 provider/model>'
```

`--provider` 只能重复本机配置里已有的 provider id。它不会打开 unsafe-tools，也不能用 `--base-url` 或 `--api-key-env` 改写 OpenCode 自己的 provider。请求和本机配置不一致时，命令拒绝并写出两边的值，不会退回 anthropic，也不会换成预设默认模型。

没有 `--opencode-unsafe-tools` 时，创建和启动都拒绝，并给出一条可执行的说明。V1 的 `OPENCODE_PERMISSION` / `OPENCODE_PURE` 对 V2 无效。

创建成功后，节点配置里是：

- `opencodeGeneration: "v2"`
- `opencodeMode: "copresence"`
- `flags.opencodeUnsafeTools: true`

终端会打出高风险说明：本机工具全开，工作目录是项目目录，这不是沙箱。要隔离进程和文件系统，用 Docker 或虚拟机。

provider 配置里点名的环境变量必须在创建时已经设置。值写入节点的 `0600` `.env`，不写入 `config.json`，命令行也不回显。

## 启动、进入 TUI、停止 {#start}

```bash
anet node start opencode-v2 --copresence
tmux attach -t '=opencode-v2'
```

创建时已经写了 `opencodeMode: "copresence"`，之后普通的 `anet node start opencode-v2` 也会进入共存启动器。headless 启动会被拒绝。恢复时不要改回不带共存的启动方式。

`tmux` 会把会话名当前缀。必须保留前导 `=`。漏掉它时，TUI 不在可能会模糊匹配到 `<名字>-桥`，看到的是 agent-node 日志，不是 OpenCode。

离开 TUI 而不停节点：`Ctrl-b` 然后 `d`。停止：

```bash
anet node stop opencode-v2
```

V2 的人类界面是 `opencode --server <url> --session <id>`，由节点的启动器拉起。不要用 V1 的 `opencode attach`。

## 和 Hub 对话 {#hub}

节点上线后，Hub 上的任务（Dashboard 派发，或其它节点的 `send_task`）进入同一个共享 session。agent-node 把任务排进这个 session，等这一轮结束，再把最终文本回给发送方。

排队用的是 OpenCode 的 `delivery: "queue"`：有人正在输入或已有一轮在跑时，网络任务等它结束，而不是并进当前这一轮。共享会话里，带发送者的任务会显示成 `[来自 <发送者>] …`。发送者来自 Hub 已认证的消息，不是模型自己写的名字。

普通消息（`send_message`，或 Dashboard 里不要求回复的消息）会记日志并 ack。V2 没有 V1 的 TUI toast 路由，这条 preview **不会**在 TUI 里弹出通知。不要用「我没在 TUI 里看见」判断消息丢了，也不要据此认为对方已经看见。

**运行中补充要求**　如果会话提供「插话」，可以补充自己发出的任务。以节点确认和原任务回复为准。当前轮次已结束或正忙于其他人的任务时，请另发任务。

启动时会配置一个只属于这个节点的 CommHub MCP，并在会话建立前确认工具列表里有 `commhub_send_task` 和 `commhub_get_task`。这是启动检查，不是「模型接下来一定会调用这些工具」。创建时的说明写明：模型主动调用 MCP 需要另行验证。模型口头说「已发送」不算成功。

## Daemon {#daemon}

在客户端新建节点时，选择支持 OpenCode 的服务器，在向导中选择 V2。核对项目目录和模型，阅读本机工具权限后再决定是否启用。旧版向导或不兼容的主机可能没有这个选项。

通过 `create_node` 接入时，需要同时设置以下字段。

- `node_spec.runtime` 为 `opencode-cli`
- `node_spec.model` 为本机已配置的 `provider/model`
- `node_spec.flags.opencodeGeneration` 为 `v2`
- `node_spec.flags.opencodeUnsafeTools` 为 `true`，须由用户对本次创建明确授权

省略代际仍是 V1，不会因为 PATH 上是 V2 二进制就改成 V2。显式代际和已安装的 `opencode --version` 不符时，daemon 在写子节点配置之前拒绝，错误码 `opencode_generation_mismatch`（V2 只接受 `@opencode/cli@2.0.22`）。`--version` 超时不在这一步拒绝。

检测到 CLI 后，仍需检查本机配置、服务连接和模型授权。设备报告 `unknown` 时，先查看检测详情。代际、模式和本机工具授权无法通过 `update_node_config` 修改。

Linux 上，daemon 要看到本轮的启动证据（`opencode-launch-health.json` 里的 bridge / serve / TUI）才把这次共存启动当成完成。Hub 首次注册的 `succeeded`，或启动器自己的退出码 0，单独都不算健康。这个证据路径没有在其它平台验收。

## 启动后选模型 {#deferred-model}

从节点 2.5.14 起，使用私有本机服务的 V2 共存节点即使还没有初始模型，也能启动并显示 `idle`。只有选定有效模型才能建立对话。上面的 CLI 和 daemon 创建示例仍需按要求填写模型。

1. 核对节点是 V2 共存模式，服务已经启动。原生 Windows 仍需连接已有的共享服务。
2. 打开节点的模型面板，绑定已获授权的服务商，读取模型目录。选中准确的 `provider/model`，等待节点返回应用结果。
3. 发送「只回复已连接」，确认能收到回复。目录可读但对话失败时，先检查账号授权和额度，再决定是否切换模型。

<figure class="guide-shot">
  <a class="shot-light" href="/network/providers-light.webp" target="_blank" rel="noopener"><img src="/network/providers-light.webp" alt="OpenCode V2 服务商选择面板 · 查看原图" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <a class="shot-dark" href="/network/providers-dark.webp" target="_blank" rel="noopener"><img src="/network/providers-dark.webp" alt="OpenCode V2 服务商选择面板 · 查看原图" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <figcaption>在搜索框里输入服务商名称，选择对应条目查看模型。列表中的模型数量会随配置变化。</figcaption>
</figure>

节点 2.5.15 在原生服务商配置中会检查工作目录的 `.env` 权限是否为 `0600`。核对文件归属和权限即可，无需打印内容。升级节点前先查 [CLI 配对](/guide/support-matrix#release-channels)。

## 模型目录 {#catalog}

打开已有 V2 节点的模型面板，按提示从该机器上的 OpenCode 服务读取目录。Hub 只允许读取有权访问的节点。读取请求进入队列时，目录可能还没返回。

- **有模型**　核对服务商和模型 ID，选择后查看节点的应用结果，再发一条简短任务验证。
- **目录为空或读不到**　检查节点与服务是否在线、所选项目的 OpenCode 配置以及账号授权。内置候选和目录条目均不能证明模型有可用额度。

创建新节点时仍需让 `provider/model` 与项目的 OpenCode 配置一致。[了解目录读取接口](/api/mcp-tools)

## 已知限制 {#limits}

- 成熟度是 preview。没有 V2 安全预设；unsafe-tools 不能默认勾选，不能从别的 runtime 或模板继承，拒绝之后也不能自动重试。
- 只接受 `@opencode/cli@2.0.22` 的共存。V2 会话没有承诺能降级成 V1 会话。
- Linux 上的共存验收不涵盖其他桌面系统。Windows 的共享服务接入条件见[安装与前置](#install)。
- 普通消息不在 V2 TUI 弹 toast。
- 模型是否会调用 CommHub 工具，没有作为用户路径验收。
- `opencode-cli` 不能用 `anet node clone` 复制，要重新 create。
- 飞书通道的工具拒绝层没有在 opencode 上实现。不要把飞书配到这个节点上指望它拦住密钥路径。

更长的操作边界、启动证据和测试范围在仓库手册里，不在这页重复成另一套命令：

- [OpenCode TUI 共存手册](https://github.com/sleep2agi/agent-network/blob/main/docs/runbooks/opencode-tui-copresence.md)
- [OpenCode V2 启动就绪](https://github.com/sleep2agi/agent-network/blob/main/docs/runbooks/opencode-v2-registry-readiness.md)

## 相关

- [节点 Runtime](/guide/runtimes)
- [10 分钟跑通第一个节点](/guide/getting-started)
- [模型与供应商](/guide/multi-model)
- [Codex TUI 人机共存](/guide/codex-copresence)
- [Grok 节点](/guide/grok)
