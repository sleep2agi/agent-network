# 平台与运行时支持矩阵 {#支持矩阵-哪个功能-在哪个-runtime-操作系统上能用}

**先看任务在哪台机器上执行。** 在 Windows、手机或平板上操作客户端，都可以把任务发到 Hub 中有权使用的远程节点。下面的平台限制取决于运行节点的那台机器。

## 发布通道快照 · 2027 年 1 月 2 日（UTC） {#release-channels}

| npm 包 | `latest` | `preview` |
|---|---|---|
| CLI · `@sleep2agi/agent-network` | `2.3.0-preview.221` | `2.3.15` |
| 节点 · `@sleep2agi/agent-node` | `2.5.0-preview.187` | `2.5.15` |
| Hub · `@sleep2agi/commhub-server` | `0.9.0-preview.280` | `0.9.25` |

[桌面版 0.2.855](https://github.com/sleep2agi/agent-network-app/releases/tag/desktop-v0.2.855) 独立编号。支持本地账号和 Hub 分组备注，可在组织树下方只读浏览联邦节点。请在运行节点的机器上执行 `anet -v` 查看本机组件版本。Hub 独立发布，连接团队 Hub 时请向管理员确认服务端版本。

**安装 OpenCode 节点前先查配对。** 使用预览通道的 CLI 运行 `anet pair`，本次发布的两项版本如下。

```text
CLI:        @sleep2agi/agent-network@2.3.15
agent-node: @sleep2agi/agent-node@2.5.15
```

如果仍使用 CLI `2.3.14`，它要求的节点是 `2.5.14`。请按本机 CLI 输出的配对命令安装。表中 `latest` 通道的 CLI 尚无此命令，请查看[安装指南](/guide/install)并[核对 npm 实时标签](/guide/upgrade#channels)。

## 服务器在线，为什么还不能建节点？ {#verified-pairs}

1. **连接**。服务器在线表示 daemon 可以和 Hub 通信。没有创建权限或缺少可执行文件时，仍可能显示在线。
2. **可创建**。确认服务器允许创建节点，且支持你选的 Runtime。原生 Windows 的限制见下表。
3. **可运行**。确认运行 daemon 的账号能找到所需工具并完成登录。发一条「只回复已连接」的任务验证回信，再试项目任务。

下表列出原生 Windows 上通过 daemon 创建节点的限制。旧桌面版一行仅记录当时的自动安装组合。

| 安装方式 | CLI / agent-node | 原生 Windows 上的 daemon 创建 |
|---|---|---|
| [独立 CLI](https://github.com/sleep2agi/agent-network/blob/b3e21dfa09b73aff0323b754cbac1b553ebaaa7a/agent-network/src/opencode-agent-node-pair.ts) | `2.3.0-preview.221` / `2.5.0-preview.187` | 该版不支持在 Windows 启动 daemon |
| [历史记录 · 桌面 0.2.728 和 0.2.729](https://github.com/sleep2agi/agent-network/blob/3c4f88aa2058b5647717811b8125477edd70eb68/agent-node/src/runtime/create-node-daemon.ts) | `2.3.0-preview.242` / `2.5.0-preview.210` | 支持 `claude-agent-sdk` |
| [独立 CLI 2.3.15](https://github.com/sleep2agi/agent-network/blob/8936ea52ea7f906bf3507c4c4a266b46b2e789ef/agent-node/src/shared/windows-runtime.ts) | `2.3.15` / `2.5.15` | 默认支持 `claude-agent-sdk`。`antigravity-acp` 还需要服务器显式启用 `ANET_ALLOW_ACP_WINDOWS=1` 和已登录的 `agy` |

在原生 Windows 上，CLI 2.3.15 另有两种用法。

- [Codex 共存](/guide/codex-copresence#windows)可用 PowerShell 创建。先确认允许的文件和命令范围。
- [OpenCode V2](/guide/opencode#install)仅可连接已有的本机共享服务，需提供回环地址和密码文件路径。

在 Linux、macOS 或 WSL 里，请按[运行时指南](/guide/runtimes)准备工具与登录。共享终端还可能需要 tmux。若服务器未出现在创建列表里，检查[daemon 的配置和可执行文件路径](/deploy/daemon#anet-bin-pin)。

## 以往测试记录 {#怎么读这张表}

以下保留早期版本的测试记录，方便排查升级前后的差异。它们只覆盖当时测过的组合。新版 Windows 支持范围请以上面的发行包表为准。

每一格是三种状态之一，不是两种：

| 记号 | 含义 |
|---|---|
| ✅ | 验证过，可用 |
| ❌ | 验证过，不可用，原因已知（见脚注） |
| ❓ | 还没验证过。不代表「可能可以」，也不代表「大概不行」 |

另有两个辅助记号：⚠️ 表示有已知问题、结论未定，见该格下方的说明；— 表示不适用。

部分 ✅ 带有可靠性级别：

| 级别 | 含义 | 建议 |
|---|---|---|
| ✅L3 | 有自动化测试，在 CI 中持续运行 | 可以依赖 |
| ✅L2 | 在真实机器上验证过，但不在 CI 中 | 能用，升级后建议自行复核 |
| ✅L1 | 只验证过正常用法 | 谨慎使用 |

不带级别的 ✅ 按 L1 理解。遇到 ❓ 时，请在自己的环境里先试一次再依赖它。

升级后请用实际环境复核。
如果你发现某一格与实际不符，欢迎在 [GitHub](https://github.com/sleep2agi/agent-network/issues) 提 issue 并附上复现步骤。

---

## 一、功能 × Runtime

这些结果只覆盖下表里的七个运行时。Antigravity 未参加这轮测试。

| 功能 | claude-agent-sdk | claude-code-cli | codex-sdk | codex-app-server | grok-build-acp | grok-build-cli | opencode-cli |
|---|---|---|---|---|---|---|---|
| CLI 直接创建节点<br>`anet node create --runtime X` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| daemon 代创建节点<br>经 `create_node` | ✅ | ❓ | ✅ | ❓ ^1^ | ✅ | ❓ ^1^ | ❓ ^1^ |
| TUI 人机共存<br>人和 agent 共用一个会话 | — | — | — | ✅ | — | ✅ | ✅ |
| 节点层日志<br>`.anet/nodes/<alias>/logs/` | ✅ | ❓ ^2^ | ✅ | ❓ | ❓ | ❓ | ❓ |
| 飞书 IM 直聊 | ✅ | ❓ ^3^ | ❓ ^3^ | ❓ ^3^ | ❓ ^3^ | ❓ ^3^ | ❓ ^3^ |
| 任务结果正确标记失败<br>坏结果不会被记成成功 | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ | ❌ ^4^ |

**脚注**

- ^1^ 较早的版本上，经 daemon 创建这三个共存 runtime 会被 Hub 以 `runtime_invalid` 拒绝。
  随后版本的 Hub 和 daemon 才接纳了这轮测试里的七个 Runtime
  （[#1298](https://github.com/sleep2agi/agent-network/issues/1298)），但经 daemon 创建的共存节点还没有端到端重新验证。
  另外请注意：这三个 runtime 的用途是「人和 agent 共用一个 TUI 会话」，而 daemon 建出来的是无人值守的后台进程；
  需要它们时，更稳妥的做法是在目标机器上用 `anet node create` 创建。
- ^2^ 较早的版本上，`claude-code-cli` 节点不写节点层日志：该模式下 Claude Code 自己承载 CommHub 通道，
  不会启动 `agent-node` 进程，而节点层日志是 `agent-node` 写的。
  修复（把日志同时写进 `.anet/nodes/<alias>/logs/`）已发布（[#1345](https://github.com/sleep2agi/agent-network/issues/1345)），
  这一格尚未重新验证。
- ^3^ 飞书路径目前只在 `claude-agent-sdk` 上验证过，其余 runtime 是「还没验证」，不是「不支持」。
  见 [#1259](https://github.com/sleep2agi/agent-network/issues/1259)。
- ^4^ opencode 节点可能把未执行的 `<tool_call>` 原文当作任务结果返回，而 Hub 会把它记为正常完成，
  所以只看任务状态发现不了。同类问题是否也影响其他 runtime 尚未验证。
  见 [#943](https://github.com/sleep2agi/agent-network/issues/943)。

---

## 旧版本的操作系统测试 {#二、操作系统-×-能力}

| 能力 | Linux | macOS | Windows |
|---|---|---|---|
| CLI 起节点（`anet node start`） | ✅ | ✅ | ❓ |
| daemon 创建节点（任何 runtime） | ✅ | ✅ | ❌ ^5^ |
| daemon 注册 / 在线 / 收 doorbell | ✅ | ✅ | ✅ ^6^ |
| 外部启动器 / `anet hub start` / 自升级 | ✅ | ✅ | ❓ ^7^ |
| TUI 共存（Codex） | ✅ | ✅ | ❓ ^8^ |

**旧版本的限制**

- ^5^ 早期的路径检查不接受 Windows 可执行文件路径，报 `anet_bin_unsafe_path`。
- ^6^ 当时 Windows daemon 可以注册和收取通知，创建节点仍会失败。新版请看[上面的版本表](#verified-pairs)。
- ^7^ 外部启动器的 `.cmd` 问题已在 [#1137](https://github.com/sleep2agi/agent-network/pull/1137) 修复。
- ^8^ 早期 Codex 共存的间歇性失败记录见 [#1342](https://github.com/sleep2agi/agent-network/issues/1342)。

---

## 三、daemon 生命周期操作

### Linux

| 操作 | 结果 |
|---|---|
| 查看（list nodes） | ✅ |
| 创建（`create_node`） | ✅ |
| 编辑（`update_node_config`） | ✅ |
| 操作（`restart_node`） | ✅ |
| 停止（`stop_node`） | ✅ |
| 删除（`delete_node`） | ⚠️ 见下 |

较早的版本上，对已停止的子节点执行 `delete_node` 可能卡在 `lifecycle_state=deleting`，Hub 侧不收敛。
修复已合入（[#1286](https://github.com/sleep2agi/agent-network/issues/1286)），Linux 上尚未在修复后的版本上重新验证。

### macOS

| 操作 | 状态 |
|---|---|
| daemon 在线（注册 / SSE 连接） | ✅L2 |
| 创建 `create_node` | ✅L2 |
| 编辑 `update_node_config` | ✅L2 |
| 重启 `restart_node` | ✅L2 |
| 停止 `stop_node` | ✅L2 |
| 删除 `delete_node` | ✅L2 |

这里的判据不是 `create_node` 返回 `ok:true`，而是节点真的起来并在 Hub 上注册；
编辑的判据是节点本地的 `config.json` 真的变了；删除走的是「先停止再删除」的路径。

### macOS × Runtime（daemon 创建节点）

| runtime | daemon 创建节点 |
|---|---|
| `claude-agent-sdk` | ✅L2 |
| `codex-sdk` | ✅L2 |
| `codex-app-server` | ❓，见 ^1^ |

### 已知限制：daemon 重启后可能不能再创建节点

如果 daemon 创建节点所需的 `anet` 路径是通过环境变量（`ANET_DAEMON_ALLOW_ENV_BIN=1` + `ANET_BIN_ABS`）临时提供的，
重启 daemon 时没有带上这些变量，它仍会正常注册、在线、收 doorbell，Hub 也返回 `ok:true`，
但节点创建不出来，daemon 日志里会出现：

```text
[WARN] anet_bin_unsafe_path: no ANET_BIN_ABS resolved from /etc/anet-daemon/path.conf
```

「在线」和「能创建节点」是两回事。要让配置跨重启保留，请把路径写进 `path.conf`，
做法见 [让 daemon 能真的创建节点](/deploy/daemon#anet-bin-pin)。

---

## 相关

- [Runtime 安装与认证](/guide/runtimes)
- [让 Hub 常驻：进程守护](/deploy/daemon)
