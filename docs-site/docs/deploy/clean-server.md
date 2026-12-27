# 干净服务器从零部署

准备在阿里云或腾讯云上部署？[按云服务器图解操作](/deploy/cloud-hub)，从选镜像、设防火墙到开机自启和手机登录。

适用于新装的 Ubuntu 或 Debian。只想在个人电脑上试用时，直接用[桌面客户端](/guide/desktop-app)。已经有 Hub 的团队请看[升级](/guide/upgrade)或[迁移](/deploy/hub-migration)。

建议先[让 Agent 部署](/guide/getting-started#deploy-hub)。以下步骤用于核对结果或自己搭建。先在本机验证，再按[生产部署](/deploy/production)接入其他机器。

## 0. 前置

按[安装](/guide/install)装好 Node.js ≥ 22.13 和 Bun ≥ 1.2（两个都要装，Hub 由 Bun 运行）。之后要用 systemd、cron 或另一个用户启动 Hub 和节点时，先看安装页里关于 [PATH 的说明](/guide/install#prerequisites)。

## 1. 安装 anet CLI

```bash
npm install -g @sleep2agi/agent-network
anet -v
```

`anet -v` 会列出 `agent-node`、`commhub-server` 是否已就位（首次使用时自动拉取），以及本机装了哪些可选 runtime CLI。后面任何启动出错，先看这里。

## 2. 起 Hub（推荐 tmux 挂着）

先在服务器上启动一个仅本机可访问的 Hub。用 tmux 保留进程和首次启动输出。如果还没有 tmux，请先安装。

```bash
sudo apt install tmux
tmux new -s anet-hub
anet hub start --host 127.0.0.1 --port 9200
```

首次创建管理员时会显示一次随机密码，请当场妥善保存。按 `Ctrl+B` 再按 `D` 分离会话。用 `tmux attach -t =anet-hub` 返回。打开另一个终端，在服务器上核验健康状态。

```bash
curl -fsS http://127.0.0.1:9200/health
```

如果端口被占用，先用 `anet hub status` 确认是否已有 Hub。另起实例时请使用独立的数据目录和端口。

## 3. CLI 登录

在第二个终端登录。出现提示后输入密码，确认身份并修改初始密码。

```bash
anet login --hub http://127.0.0.1:9200 --username admin
anet whoami
anet passwd
```

[错过初始密码？](/guide/upgrade#forgot-password) 跨机访问请配置可达的地址，推荐通过 HTTPS 反向代理连接。可信内网也可用已监听的局域网 IP 和端口。

## 4. 建 Agent 节点（按 runtime 选）

在项目机器上进入要操作的项目目录。如果它和 Hub 分开部署，请先在该机器上登录实际 Hub 地址。使用拥有必要权限的账号，按[选择 Runtime](/guide/runtimes)完成相应工具的登录。

```bash
anet node create my-bot
anet node ls
```

创建向导会根据所选 Runtime 询问不同的信息。已登录的 Codex、Claude Code 或 AGY 可以复用相应账号。使用 Claude Agent SDK 时，按[服务商配置](/guide/multi-model)准备 API 服务。当前目录下应出现 `.anet/nodes/my-bot/config.json`。

## 5. 检查配套程序 {#_5-codex-sdk-专属-额外装-agent-node-codex-cli}

用 `anet -v` 查看 CLI 与节点程序。支持 `anet pair` 的版本可直接检查配对。若提示缺包或版本不匹配，请按[升级指南](/guide/upgrade#channels)安装对应版本。避免单独升级其中一个包。

选择 Codex 的用户还需要本机 Codex CLI。用运行节点的账号检查 `codex login status`，需要登录时执行 `codex login`。其他 Runtime 请查看各自的[安装和登录要求](/guide/runtimes)。
## 6. 配 Telegram channel（可选）

<span id="_6-1-拿-bot-token-你的-telegram-user-id"></span><span id="_6-2-给节点加-telegram-channel"></span>

用客户端收发任务时可直接跳过。若要使用 Telegram，请按[绑定已有节点](/guide/channels#_2-绑定已有节点)配置 Bot 和允许的用户。运行 `anet channel ls`，确认目标是 `my-bot`。
## 7. 启动节点

回到创建节点的项目目录，首次在前台启动。遇到工具登录或权限确认时，核对账号和项目后再决定。

```bash
anet node start my-bot
```

在客户端选择在线的 `my-bot`，发送「请只回复已连接」。收到回信后，再设置长期运行。只运行 Hub 的机器无需在本机创建节点。
## 8. 持久化（systemd / tmux）

下面给两条可选路径：tmux 临时挂、systemd 单元长期跑。

### 8.1 tmux 临时挂（开发 / 验证）

tmux 能让进程在终端断开后继续运行。先停止前台节点，再从项目目录运行 `anet node start my-bot --tmux`。分离后用 `tmux attach -t =my-bot` 重新打开。机器重启后需要重新启动会话。

### 8.2 systemd unit（生产 / 开机自启）

下面的示例适用于 Hub 和一个前台节点在同一台机器上的情况。请先用 `command -v anet` 确认安装位置，把 `youruser`、工具路径和项目目录换成本机的值。需要交互确认或依赖 TUI 的节点请使用相应的[运行时指南](/guide/runtimes)。

Hub 常驻时，用原来启动 Hub 的账号执行 `npm install -g` 安装与本机 `/health` 返回版本完全一致的 `@sleep2agi/commhub-server`。用 `command -v commhub-server` 找到绝对路径，交给 systemd 直接托管。切换前先停掉临时实例。

**Hub** `/etc/systemd/system/anet-hub.service`：

```ini
[Unit]
Description=Agent Network Hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=youruser
WorkingDirectory=/home/youruser
Environment="PATH=/home/youruser/.nvm/versions/node/v22.13.0/bin:/home/youruser/.bun/bin:/usr/local/bin:/usr/bin:/bin"
ExecStart=/home/youruser/.nvm/versions/node/v22.13.0/bin/commhub-server --host 127.0.0.1 --port 9200
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
```

**Node**（templated，一份 unit 跑 N 个节点）`/etc/systemd/system/anet-node@.service`：

```ini
[Unit]
Description=Agent Network Node %i
After=anet-hub.service
Requires=anet-hub.service

[Service]
Type=simple
User=youruser
WorkingDirectory=/home/youruser/project
Environment="PATH=/home/youruser/.nvm/versions/node/v22.13.0/bin:/home/youruser/.bun/bin:/usr/local/bin:/usr/bin:/bin"
ExecStart=/home/youruser/.nvm/versions/node/v22.13.0/bin/anet node start %i
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
```

启用前先停止同一实例的手动进程，确认项目工作目录中已有 `my-bot` 的配置。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now anet-hub
sudo systemctl enable --now anet-node@my-bot
sudo systemctl status anet-hub anet-node@my-bot
```

用 `journalctl -u anet-node@my-bot` 在受控终端检查启动记录。用客户端验证回信。请勿公开带有凭据的启动日志。

## 在容器里跑 {#docker}

仓库目前没有受维护的生产 compose 套件，仓库里的 Dockerfile 和 compose 文件用于测试或特定集成。在容器里跑时，把容器当成「带 Node.js 和 Bun 的 Ubuntu」，上面每一步的命令都一样。可以参考 [`tests/Dockerfile`](https://github.com/sleep2agi/agent-network/blob/main/tests/Dockerfile)（Node.js + Bun + anet 的最小集）起步，生产上自行加多阶段构建、镜像 hash 固定和非 root 用户。

- 在容器里先验证 Hub 的健康状态，再登录并启动节点。浏览器管理界面可选。
- **首次启动慢**：第一次 `anet hub start` 会从 npm 拉固定版本的 `commhub-server`，缓存在 `$HOME/.bun/install/cache`，预热这个目录可以显著提速。
- **容器间互通**：Dashboard 通过 REST + SSE 调 Hub 的 `:9200`，两者要在同一个 docker network，或把 Hub 端口发布到宿主机。容器里的 `localhost` 指容器自己。
- **持久化**：节点状态在工作目录下的 `.anet/nodes/<alias>/`，Hub 数据在 `~/.commhub/`，都要挂成 volume。
- **不要让节点进程当 PID 1**：用 `tini` 这类 init 包一层，否则 SIGTERM 会跳过节点的离线通知。

## 故障排查表

| 现象 | 先查什么 |
|---|---|
| 启动 Hub 提示找不到 Bun | 用运行服务的账号检查 `bun --version` 和 PATH |
| 注册节点出现 `fetch failed` | 从项目电脑访问实际 Hub 的 `/health`，核对主机名和端口 |
| 提示缺少 agent-node | 按[配套版本](/guide/upgrade#channels)安装后重新检查 |
| 服务启动后节点仍离线 | 在项目目录前台运行，查看登录和授权提示，再查[执行日志](/guide/node-run-logs) |
| 手动启动成功，systemd 启动失败 | 核对工作目录、运行账号、可执行文件绝对路径和 PATH |

---

## 下一步

- [上手指南](/guide/getting-started)：已经装好 anet 的端到端走查（笔记本场景）
- [一键安装脚本退役说明](/guide/install#setup-anet)：旧脚本已停用，请使用本页的分步流程
- [生产部署 / 公网部署安全](/deploy/production)：TLS / 防火墙 / 备份 / 公网风险点
- [Channel 接入](/guide/channels)：当前渠道状态与 Telegram / 飞书接入；微信尚未发布
- [节点 Runtime](/guide/runtimes)：runtime 详细对比

如果踩到本页没覆盖的坑，欢迎到 [GitHub Issues](https://github.com/sleep2agi/agent-network/issues) 开一条，写明哪一步、什么报错，附上 `anet -v` 输出。
