# 安装

**只想给在线节点发任务？** [下载客户端](/download)，登录团队的 Hub 就能开始。也可以在桌面端选择[本地工作区](/guide/getting-started#desktop)试用内置 Hub。

要在自己的电脑上运行节点，可以[让 Agent 帮你配置](/guide/getting-started#ai-driver)，或按照下面的步骤安装命令行工具。

## 按操作系统安装 {#prerequisites}

[Windows](#windows)　·　[macOS / Linux](#linux-macos)

需要 **Node.js ≥ 22.13.0** 和 **Bun ≥ 1.2.0**。下面的安装命令已包含 Bun。已安装 `anet` 的用户请先[核对版本和通道](/guide/upgrade#channels)。

**先选通道。** 下文 Windows 步骤使用支持原生 Windows 的 `preview`，macOS 和 Linux 默认安装 `latest`。版本号带有 `-preview.N` 的包也可能属于 `latest`。选包前请核对[通道版本表](/guide/support-matrix#release-channels)。

## Windows · PowerShell {#windows}

在 Windows 上运行 Codex，无需 Linux、WSL 或 tmux。以下步骤安装预览通道的 CLI 和配套节点。

**1. 检查 Node.js**。输入 `node --version`。版本达标可跳过安装。若找不到命令或版本太低，运行下方命令，完成后重新打开 PowerShell。

```powershell
winget install OpenJS.NodeJS.LTS
```

**2. 安装 CLI，查看配套版本。**

```powershell
npm.cmd install -g bun @sleep2agi/agent-network@preview
anet.cmd pair
```

**3. 安装节点。** 复制并运行上一步输出的安装命令。若 PowerShell 拦截 `npm.ps1`，把开头的 `npm` 换成 `npm.cmd`。执行 `anet.cmd -v`，确认列出了 CLI 和 `agent-node` 的版本。

要接入 Codex，若还没有 `codex` 命令，先运行 `npm.cmd install -g @openai/codex`。然后按 [Windows 上使用 Codex](/guide/codex-copresence#windows) 检查权限、登录并创建共存节点。原生 Windows 请选 `codex-cli`，不支持无头 `codex-sdk`。

## macOS / Linux · 终端 {#linux-macos}

在终端运行 `node --version`。若未安装或版本太低，可用 [nvm](https://github.com/nvm-sh/nvm) 安装合适的版本。首次安装默认使用 npm 的 `latest` 通道。

```bash
npm install -g bun @sleep2agi/agent-network @sleep2agi/agent-node
bun --version
anet -v
```

看到 CLI 和节点版本后，继续[连接第一个节点](/guide/getting-started#cli)。若安装报 `EACCES`，用当前用户的 Node.js 版本管理器安装，避免用 `sudo npm` 修改系统目录。

## 安装了什么 {#packages}

- **命令行**。`@sleep2agi/agent-network` 提供 `anet` 命令和 [Client SDK](https://github.com/sleep2agi/agent-network/blob/main/docs/sdk/npm-packages-and-sdk.zh.md)。
- **节点**。`@sleep2agi/agent-node` 在项目目录中运行 Agent。请另行安装并登录要使用的 AI 工具。
- **Hub 和控制台**。使用已有 Hub 时无需安装。`anet hub start` 会按需获取 `@sleep2agi/commhub-server`，`anet hub dashboard` 会按需获取 `@sleep2agi/agent-network-dashboard`。

服务启动时找不到命令？请用运行服务的账号核对 `PATH`。如果机器无法安装 Node.js，请先了解[单文件构建的限制](/guide/standalone-binary)。

## 发布通道 {#发布通道}

默认通道是 `latest`。需要预览功能时，先安装预览版 CLI，再运行 `anet pair` 查配套节点版本。Windows 用户按[上面的 PowerShell 步骤](#windows)操作即可。下方命令适用于 macOS 和 Linux。

```bash
npm install -g @sleep2agi/agent-network@preview
anet pair
```

运行输出的精确安装命令，再用 `anet -v` 核对。两个包的预览标签可能在不同时间更新，分别指定 `@preview` 会有版本不匹配的风险。`opencode-cli` 要求全局安装配套节点，不会自动用 `npx` 补齐。

当前 CLI 没有 `pair` 命令？先查看[发布通道与版本配对](/guide/upgrade#channels)，确认是否需要切换通道。

## 旧的一键安装脚本已退役 {#setup-anet}

`setup-anet.sh` 已停止安装。请勿运行以前保存的副本，旧脚本可能影响同一台机器上的其他服务。

## 下一步

[跑通第一个节点](/guide/getting-started) · [在服务器上部署 Hub](/deploy/clean-server) · [升级指南](/guide/upgrade)
