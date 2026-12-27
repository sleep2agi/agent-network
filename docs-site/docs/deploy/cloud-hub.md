---
pageClass: cloud-hub-guide
outline: [2, 3]
description: 手把手用阿里云或腾讯云的轻量应用服务器搭建 ANet Hub，设置 HTTPS、管理员和开机自启，再用手机登录并验证第一条消息。
---

# 在阿里云或腾讯云搭建 Hub

**目标是在外面用手机给电脑上的 Agent 发任务。** 云服务器负责转发和保存消息，运行 AI 的电脑负责干活。你可以只把 Hub 放到云上，模型和项目文件继续留在电脑上。

<nav class="cloud-paths" aria-label="快速跳转">
  <a href="#aliyun">阿里云入口</a>
  <a href="#tencent">腾讯云入口</a>
  <a href="#phone">手机登录</a>
  <a href="#trouble">遇到问题</a>
</nav>

已有团队地址就[直接登录](/guide/getting-started#join)。只想一台电脑试用，可以[创建本地工作区](/guide/getting-started#local-workspace)，省下云服务器和域名费用。

## 1 选一台新服务器 {#server}

准备一个能管理解析的域名和一台有公网 IPv4 的**全新**轻量应用服务器。选 Ubuntu 24.04 LTS、x86_64（AMD64）纯系统镜像。只跑 Hub 的小团队可以先选 2 核 2 GB，附件多时留足云盘。这是起步建议。先核对地域、费用、流量和续费条件。

使用中国内地地域前，先按云厂商说明核对备案要求和套餐资格。[阿里云备案说明](https://help.aliyun.com/zh/simple-application-server/user-guide/apply-for-an-icp-filing-for-a-domain-name) · [腾讯云备案说明](https://cloud.tencent.com/document/product/1207/45756)

::: warning 这套命令只用于空机
会安装 Caddy、创建专用用户和开机服务。已有网站、宝塔、Nginx、Hub 或团队数据时请停在这里，参考[生产部署](/deploy/production)或[迁移](/deploy/hub-migration)。需要能运行 `sudo` 的账号。手机可对照本页，粘贴长命令用电脑浏览器更方便。
:::

### 阿里云 · 轻量应用服务器 {#aliyun}

1. 进[轻量控制台](https://swas.console.aliyun.com/)，在**服务器**列表创建实例，选**系统镜像 → Ubuntu 24.04 x86_64**。等到运行中，记下卡片上的**公网 IP**。[创建图解](https://help.aliyun.com/zh/simple-application-server/getting-started/quickly-create-a-server-using-a-system-image/)
2. 在该服务器的[防火墙](https://help.aliyun.com/zh/simple-application-server/user-guide/manage-the-firewall-of-a-server)检查入站规则，按下表设置。
3. 回服务器卡片，点**远程连接 → Workbench 一键连接 → 立即登录**。若没有 sudo 权限，请按[连接说明](https://help.aliyun.com/zh/simple-application-server/user-guide/connect-to-linux-server-remotely)用有权限的账号登录。跳至第 2 步。

### 腾讯云 · 轻量应用服务器 Lighthouse {#tencent}

1. 打开[轻量控制台](https://console.cloud.tencent.com/lighthouse)，点**新建**，选**操作系统镜像 → Ubuntu 24.04 x86_64**。等到运行中，复制实例的**公网 IPv4**。[创建图解](https://cloud.tencent.com/document/product/1207/44548)
2. 进入实例详情，打开[防火墙](https://cloud.tencent.com/document/product/1207/44577)，按下表核对入站规则。
3. 点**登录**打开 [OrcaTerm](https://cloud.tencent.com/document/product/1207/44642)。支持自动化助手时可选免密登录。使用 SSH 代理方式时，按官方说明保留所需的代理网段。

## 2 配域名和防火墙 {#network}

**云控制台** · 两家选一家即可。只调整新服务器的入站规则，先确保远程连接可用。

| TCP 端口 | 如何设置 |
| --- | --- |
| 80、443 | 允许公网访问，用于证书、跳转和 HTTPS |
| 22 | 按实际登录方式保留可信管理来源或云厂商指定网段，先验证新连接再收紧 |
| 9200、3000 | 公网保持关闭。检查有没有放行全部端口的规则 |

如果系统防火墙已启用，也需允许 80、443 并保留管理通道。不要关闭整台机器的防火墙。

在域名当前的 DNS 服务商处添加一条记录。假设要把自己的域名加上 `hub` 前缀，效果类似 `hub.example.com`，就这样填。

| 字段 | 填什么 |
| --- | --- |
| 主机记录 | `hub` |
| 类型 | `A` |
| 记录值 | 刚复制的服务器公网 IPv4 |
| TTL | 保留默认值 |

[阿里云解析步骤](https://help.aliyun.com/zh/dns/pubz-add-parsing-record/) · [腾讯云域名步骤](https://cloud.tencent.com/document/product/1207/81332)。先用直连解析。若已有同名记录、CDN 代理或指向其他机器的 AAAA 记录，换个空闲子域名再继续。

## 3 安装工具 {#install}

**服务器终端** · 从这里开始在远程终端按顺序操作。点代码块右上角的复制按钮，整段粘贴。等提示符回来再复制下一段。若提示 `sudo` 密码，使用服务器登录账号的授权方式。中间报错就停在该步。

```bash
. /etc/os-release
echo "$ID $VERSION_ID $(uname -m)"
sudo ss -ltn '( sport = :80 or sport = :443 or sport = :9200 )'
```

第一行应为 `ubuntu 24.04 x86_64`，下方端口表应只有表头。确认后创建专用账号 `anethub`，它只运行服务，无需给它 sudo 权限。

```bash
sudo bash <<'SETUP'
set -eu
. /etc/os-release
test "$ID:$VERSION_ID:$(uname -m)" = ubuntu:24.04:x86_64
test -z "$(ss -Hltn '( sport = :80 or sport = :443 or sport = :9200 )')"
if id anethub >/dev/null 2>&1 || [ -e /var/lib/anethub ] ||
   [ -e /etc/caddy/Caddyfile ] || [ -e /etc/systemd/system/anet-hub.service ]; then
  echo 'Existing user or service. Stop and check.'
  exit 1
fi
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl xz-utils caddy
useradd -m -d /var/lib/anethub -s /bin/bash anethub
chmod 700 /var/lib/anethub
SETUP
```

接着把 Node、Bun 和两个 ANet 包安装到专用账号的主目录。会核验 [Node 官方校验值](https://nodejs.org/dist/v22.23.4/SHASUMS256.txt)。本教程固定一组已验证版本，换版本时请同时核对校验值与[升级说明](/guide/upgrade)。

```bash
sudo -Hu anethub bash <<'TOOLS'
set -eu
cd "$HOME"
umask 077
v=v22.23.4
file=node-$v-linux-x64.tar.xz
curl -fsSL --retry 2 -o "$file" "https://nodejs.org/dist/$v/$file"
echo "1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce  $file" | sha256sum -c -
mkdir -p .local
tar -xJf "$file" -C .local --strip-components=1
export PATH="$HOME/.local/bin:$PATH"
npm install -g bun@1.3.14 \
  @sleep2agi/agent-network@2.3.10 \
  @sleep2agi/commhub-server@0.9.19
node -v
bun -v
commhub-server --version
anet -v
TOOLS
```

**看到这些再继续**　`OK`、`v22.23.4`、`1.3.14`、`0.9.19` 和 `anet v2.3.10`。只跑 Hub 时可以先跳过 agent-node 和模型工具。

## 4 让 Hub 开机自启 {#service}

**服务器终端** · 让 systemd 直接托管 `commhub-server`，只监听本机。`COMMHUB_REGISTRATION=closed` 允许初始化首个账号，之后关闭公开注册。这里还没有把外部请求转给 Hub。

```bash
sudo tee /etc/systemd/system/anet-hub.service >/dev/null <<'UNIT'
[Unit]
Description=ANet Hub
After=network-online.target
Wants=network-online.target

[Service]
User=anethub
WorkingDirectory=/var/lib/anethub
Environment=HOME=/var/lib/anethub
Environment=PATH=/var/lib/anethub/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=COMMHUB_REGISTRATION=closed
UMask=0077
ExecStart=/var/lib/anethub/.local/bin/commhub-server --host 127.0.0.1 --port 9200
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload && sudo systemctl enable --now anet-hub
```

检查服务和本机地址。

```bash
sudo systemctl is-active anet-hub
curl -fsS --retry 4 --retry-connrefused http://127.0.0.1:9200/health
```

应看到 `active` 和包含 `"ok":true` 的 JSON。若没有，先看[排错](#trouble)，不要继续初始化。

## 5 创建管理员并改密 {#account}

**服务器终端** · 请在私密窗口操作，关闭录屏和屏幕共享，终端可能显示密码。下面三条逐条运行，密码只在交互提示里输入。

```bash
sudo -iu anethub anet hub start --host 127.0.0.1 --port 9200
```

看到 `already running` 表示 CLI 找到了正在运行的 Hub。首次出现 `Admin account created` 时，立即把 `password` 那一行的随机密码存入密码管理器。只用这串密码，跳过终端里其他示例命令。若全新机器意外提示管理员已经存在，先核查安装历史。

```bash
sudo -iu anethub anet login --hub http://127.0.0.1:9200 --username admin
```

在 `Password` 提示后输入刚保存的初始密码。看到 `Logged in as admin` 再执行下一条。

```bash
sudo -iu anethub anet passwd
```

按顺序输入**初始密码 → 新密码 → 再输入一次新密码**。用密码管理器生成独立长密码。看到 `Password changed successfully` 后保存新密码，关闭这个终端并重新连接。云控制台账号、Linux 账号和 Hub 的 `admin` 各自独立。

## 6 做一次备份，再打开 HTTPS {#https}

**服务器终端和云控制台** · 先停 Hub，在实例控制台为系统盘创建受限快照，确认成功后再启动。快照可能计费。也可以使用已配置好的加密备份。备份内含凭据，限制访问并定期验证恢复。

```bash
sudo systemctl stop anet-hub
```

**等快照完成后**再运行下面一段。

```bash
sudo systemctl start anet-hub
curl -fsS --retry 4 --retry-connrefused http://127.0.0.1:9200/health
```

确认 `"ok":true`。以下代码先询问域名，核对 IP 才写入 Caddy 配置。只输入小写域名，例如 `hub.example.com`，不要加协议、端口或路径。只有显示的 IP 与新服务器公网 IPv4 完全一致时才输入 `yes`，否则按回车停止。

```bash
sudo bash <<'HTTPS'
set -eu
cd /etc/caddy
test ! -e Caddyfile.before-anet
read -rp 'Hub domain (no https://) > ' host </dev/tty
[[ "$host" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]
[[ "${#host}" -le 253 && "$host" != *.example.com && "$host" != example.com ]]
ips=$(getent ahostsv4 "$host")
echo "$ips" | awk '{print $1}' | sort -u
read -rp 'Matches your public IPv4? Type yes > ' ok </dev/tty
test "$ok" = yes
cat > Caddyfile.anet <<SITE
$host {
    reverse_proxy 127.0.0.1:9200
}
SITE
caddy validate --config Caddyfile.anet --adapter caddyfile
cp -p Caddyfile Caddyfile.before-anet
install -m 644 Caddyfile.anet Caddyfile
systemctl enable --now caddy
systemctl reload caddy
echo "Test   https://$host/health"
echo "ANet   https://$host"
HTTPS
```

[Caddy 自动申请和续期证书](https://caddyserver.com/docs/automatic-https)。等证书就绪后，手机切到移动数据，在浏览器打开终端输出的 **Test** 地址。看到 `"ok":true` 且没有证书警告，说明手机已经能访问 Hub。证书报错时先排查，不要忽略警告或改用明文登录。

## 7 手机登录，发第一条消息 {#phone}

[下载 ANet](/download)。打开手机上的**连接你的工作区**，使用第 5 步的账号。下面是客户端网页在手机尺寸下的截图，地址为示例。

<img src="/network/cloud-hub-login.png" alt="ANet 登录页示例。Hub 地址填 HTTPS 域名，用户名为 admin，密码栏留空等待输入。" width="280" loading="lazy" />

| 位置 | 示例 |
| --- | --- |
| 手机浏览器检查 | `https://hub.example.com/health` |
| App 的 Hub 地址 | `https://hub.example.com` |
| 用户名和密码 | `admin` 和刚设置的新密码 |

1. 把终端 **ANet** 行的地址填进 App，点**登录工作区**。省去 `/health`、`:9200` 和 `:3000`。手机里的 `127.0.0.1` 指向手机自己。
2. 在运行 AI 的电脑上选**使用已有 Hub 登录**，填同一地址，登录同一账号，选同一网络。
3. 没有在线 Agent 时，从电脑的 Agent 列表点 **＋**，连接本机服务，选已配置的工具和项目目录，再点**创建节点**。[按电脑系统选择工具](/guide/getting-started#new-node)
4. 保持电脑开机联网。手机打开在线 Agent，发「请只回复已连接」。**手机收到回复，电脑也看到同一段对话**，就跑通了。

给同事使用时，请由管理员开通独立账号并按需授权。请勿分享管理员密码或为了登录开放所有端口。

## 卡在哪一步？ {#trouble}

| 现象 | 先做什么 |
| --- | --- |
| `sudo` 被拒绝、架构不符、端口有占用 | 换有权限的登录方式或使用空白 x86_64 实例。保留已有服务 |
| 下载超时或校验失败 | 检查服务器到 nodejs.org 和 npm 的网络，修好后只重跑安装工具那一段，保留校验 |
| 本机健康检查失败 | 检查下方服务状态和日志，先让 9200 在本机正常响应 |
| 超时、域名找不到或证书报错 | 核对 A / AAAA、两层防火墙、备案状态与 Caddy 日志 |
| 浏览器出现 502 | Caddy 已收到请求，回到第 4 步检查 Hub |
| 登录失败 | 用 HTTPS 根地址、`admin` 和新密码。遗失初始密码时看[恢复步骤](/guide/upgrade#forgot-password)，在本机以 `anethub` 用户操作 |
| 登录后空列表 | 到电脑确认是同一网络，创建或启动一个有模型权限的 Agent |

```bash
sudo systemctl is-active anet-hub caddy
sudo journalctl -u anet-hub -u caddy -n 30 --no-pager
```

日志仅供自己查看，分享前去掉密码、令牌和内部地址。需要撤回本次外网入口时，先在云防火墙收回本次开放的 80、443，再恢复保留的 Caddy 配置。

```bash
sudo cp -p /etc/caddy/Caddyfile.before-anet /etc/caddy/Caddyfile &&
sudo systemctl reload caddy
```

**后续维护**　服务文件在 `/etc/systemd/system/anet-hub.service`，Caddy 配置在 `/etc/caddy/Caddyfile`。定期在停服窗口加密备份 `/var/lib/anethub/.commhub`（数据库）和 `/var/lib/anethub/.anet`（配置、凭据及 `server/uploads` 下的附件），另存到受限的异机存储。恢复时先隔离入口，在相同版本上还原目录和属主，再复查本机健康、身份和 HTTPS。[迁移与恢复](/deploy/hub-migration) · [公网部署清单](/deploy/production)
