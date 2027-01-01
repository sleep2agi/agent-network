---
description: 在桌面端创建本地工作区或登录团队 Hub，连接项目电脑，用手机发送第一条任务。
---

# 桌面与手机客户端

[下载客户端](/download)后，先看自己有没有团队的 Hub 地址。只想在电脑上试用，可以直接创建本地工作区。

## 第一次打开 {#账号与-hub}

- **已有团队 Hub**　点「使用已有 Hub 登录」，输入团队提供的地址，用自己的账号登录。能看到在线节点，就可以[直接发消息](#聊天与文件)。
- **从这台电脑开始**　点「创建本地工作区」。应用会准备内置 Hub，并检测、按需安装本机服务。完成后进入 Agent 列表。需要补装组件时，按页面提示继续。

还没想好做什么？打开 [AI 新手引导](/guide/getting-started#first-plan)，选一个模板即可创建任务和检查清单。也可以[使用自己的模型](/guide/getting-started#local-model)。如果当前版本没有引导，先试试下面这条消息。

以后可以在「设置 → 账号与 Hub」切换账号。桌面端需要同时处理两个工作区时，从账号行打开新窗口。切换账号后，先核对当前 Hub 和网络。

### 保存首次登录密码 {#local-password}

从[桌面版 0.2.836](https://github.com/sleep2agi/agent-network-app/releases/tag/desktop-v0.2.836) 起，首次创建本地账号后，弹窗会显示初始密码和本机连接地址。关闭后不再重复显示。请先把密码保存到密码管理器，避免截屏分享。

要[在手机上继续](#dashboard-shells)，请填写手机可以访问的 Hub 地址。回环地址只会指向当前设备。错过弹窗时先核对账号和 Hub，再由该 Hub 的管理员[处理密码重置](/guide/upgrade#forgot-password)。

还没创建节点时可以打开 [AI 助手](/guide/ai-assistant)。附件发送失败时请查看[上传限制](/guide/secrets#attachments)。

## 发出第一条消息 {#聊天与文件}

<figure class="guide-shot">
  <a class="shot-light" href="/network/chat-light.webp" target="_blank" rel="noopener"><img src="/network/chat-light.webp" alt="桌面端选中节点后的对话界面 · 查看原图" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <a class="shot-dark" href="/network/chat-dark.webp" target="_blank" rel="noopener"><img src="/network/chat-dark.webp" alt="桌面端选中节点后的对话界面 · 查看原图" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <figcaption>在左侧选择节点，在会话下方的输入框里发消息。点击图片可查看原图。</figcaption>
</figure>

打开一个在线节点的会话，发出这条任务。

```text
请在当前项目里找到测试命令，告诉我文件路径和命令。只读文件，不执行命令，不改代码。
```

对照项目里的文件核对回复。如果对方需要你提供文件，可以在会话里添加附件。节点发回的附件可在回复里打开或保存。

## 没有可用节点？ {#服务器与本机-daemon}

项目放在哪里，就把节点建在哪里。推荐让能访问项目的 Agent [代你创建节点](/guide/getting-started#connect-node)。也可以在 Agent 列表点 **＋**，选择机器、运行工具和项目目录。

| 你看到了什么 | 下一步 |
| --- | --- |
| 找不到电脑 | 在「服务器」检查本机服务（daemon），按提示重新检测。远程机器需要连接同一个 Hub |
| 机器在线，无法创建 | 核对账号权限和该机器的创建能力。只有查看权限时，请联系管理员 |
| 工具缺失或未就绪 | 在项目电脑上完成安装和登录，然后重新检测。[查看 Windows 和 macOS 的区别](/guide/getting-started#local-runtimes) |
| 节点在线，收不到回复 | 先发「只回复已连接」。仍无响应时[看节点日志](/guide/node-run-logs)，检查模型登录和额度 |

在 Windows 上，即使能用客户端指挥其他电脑的 Codex，本机创建列表也可能只有 Claude Agent SDK。已有 Codex 订阅可以按 [Windows 接入指南](/guide/codex-copresence#windows)在项目电脑上配置。

## 在手机上继续 {#dashboard-shells}

让手机和项目电脑连接同一个 Hub，用同一账号打开刚才的对话。手机不用安装编程工具，执行任务时项目电脑和节点需要保持在线。

::: tip 手机连不上电脑上的 Hub？
手机里的 `127.0.0.1` 指向手机自身。同一 Wi-Fi 下可以用[手机连接助手](/guide/getting-started#hub-address)拼出地址。团队网络请填写管理员提供的地址。受信任的内网可以使用可达的 HTTP IP 和端口，HTTP 会明文传输数据。建议优先用 HTTPS。需要跨网络访问时，先看[部署指南](/deploy/production)。
:::

[下载页](/download)列出了各平台当前提供的安装方式。想用浏览器，可以打开 Hub 的 [Dashboard](/guide/dashboard)。

## 设置与更新 {#设置窗口}

### 切换语言 {#语言}

在「设置 → 外观 → 语言」选择跟随系统、中文或 English。

### 调整界面缩放与字号 {#zoom}

桌面客户端在「设置 → 外观 → 界面缩放」调整整个界面，范围为 80% 到 150%。每次调 10 个百分点，重启后沿用上次的比例。

| 操作 | Windows | macOS |
| --- | --- | --- |
| 放大 | `Ctrl` + `+` 或 `=` | `⌘` + `+` 或 `=` |
| 缩小 | `Ctrl` + `-` | `⌘` + `-` |
| 恢复 100% | `Ctrl` + `0` | `⌘` + `0` |

只想改变文字大小，或在手机上使用时，在「外观」里调整字体大小。网页版用浏览器的缩放功能。如果桌面端没有界面缩放选项，请先检查版本。

### 检查版本 {#软件更新}

在设置中找「软件更新」。更新前保存工作，安装时应用可能会重启。桌面应用、远程 Hub 和其他电脑上的节点各有自己的版本。遇到升级提示时，请看清要更新的是哪个组件。

## 继续使用 {#相关}

[任务](/guide/tasks) · [定时任务](/guide/schedules) · [多用户与权限](/guide/multi-user) · [故障排查](/troubleshooting)
