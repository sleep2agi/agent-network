---
pageClass: cloud-hub-guide
outline: [2, 3]
description: Set up an ANet Hub on Alibaba Cloud or Tencent Cloud, secure it with HTTPS, and send a task from a phone to an agent on your computer.
---

# Run a Hub on Alibaba Cloud or Tencent Cloud

**Send a task from your phone to an agent on your computer.** The cloud Hub stores and routes messages. Your computer can keep the project files and run the AI tools.

<nav class="cloud-paths" aria-label="Jump to">
  <a href="#aliyun">Alibaba Cloud</a>
  <a href="#tencent">Tencent Cloud</a>
  <a href="#phone">Phone sign-in</a>
  <a href="#trouble">Troubleshoot</a>
</nav>

Have a team URL? [Sign in directly](/en/guide/getting-started#join). To try ANet on one computer, [start a local workspace](/en/guide/getting-started#local-workspace) and skip cloud costs.

## 1 Choose a fresh server {#server}

You need a domain you can configure and a **new** instance with a public IPv4 address. Pick the plain Ubuntu 24.04 LTS x86_64 (AMD64) OS image. For a small Hub, consider 2 vCPUs and 2 GB of RAM to start. Allow enough disk space for uploads. Check the region, traffic limits, price and renewal terms.

For mainland China, check the provider’s ICP filing requirements and plan eligibility before purchase. [Alibaba Cloud](https://help.aliyun.com/zh/simple-application-server/user-guide/apply-for-an-icp-filing-for-a-domain-name) · [Tencent Cloud](https://cloud.tencent.com/document/product/1207/45756)

::: warning Fresh instances only
These steps install Caddy and create a dedicated account and system service. For a machine with an existing site, reverse proxy, Hub or team data, use the [production guide](/en/deploy/production) or [migration guide](/en/deploy/hub-migration). Use an account with sudo access. Read along on a phone and paste the longer blocks from a desktop browser if convenient.
:::

### Alibaba Cloud · Simple Application Server {#aliyun}

1. Open the [console](https://swas.console.aliyun.com/) and create a server with an **Ubuntu 24.04 x86_64 system image**. When it is running, copy the **public IP** from its card. [Creation guide](https://help.aliyun.com/zh/simple-application-server/getting-started/quickly-create-a-server-using-a-system-image/)
2. Check the server’s [firewall](https://help.aliyun.com/zh/simple-application-server/user-guide/manage-the-firewall-of-a-server) against the next table.
3. On the server card, select **Remote Connection** and sign in with Workbench. If the account lacks sudo access, use the [connection guide](https://help.aliyun.com/zh/simple-application-server/user-guide/connect-to-linux-server-remotely) to sign in with an authorized account. Continue to step 2.

### Tencent Cloud · Lighthouse {#tencent}

1. Open the [console](https://console.cloud.tencent.com/lighthouse), create an instance with an **OS image**, and copy its **public IPv4** when running. [Creation guide](https://cloud.tencent.com/document/product/1207/44548)
2. Open the instance [firewall](https://cloud.tencent.com/document/product/1207/44577) and check the inbound rules below.
3. Choose **Log in** to open [OrcaTerm](https://cloud.tencent.com/document/product/1207/44642). Use Automation Tools for passwordless login when available. SSH proxy login needs access from the provider’s documented source ranges.

## 2 Point a domain at the server {#network}

**Cloud console** · Pick just one provider. Keep your management session connected while changing inbound rules.

| TCP port | Inbound rule |
| --- | --- |
| 80 and 443 | Allow public access for certificates, redirects and HTTPS |
| 22 | Keep trusted admin sources or required provider ranges for your login method. Test a second connection before tightening access |
| 9200 and 3000 | Keep private. Check for rules allowing all ports |

If the OS firewall is active, allow 80 and 443 there too. Keep the firewall and your management access working.

At the domain’s authoritative DNS provider, create one record for a new subdomain such as `hub.example.com`. Use your own domain throughout.

| Field | Value |
| --- | --- |
| Host | `hub` |
| Type | `A` |
| Value | Public IPv4 address copied earlier |
| TTL | Default |

[Alibaba Cloud DNS](https://help.aliyun.com/zh/dns/pubz-add-parsing-record/) · [Tencent Cloud domains](https://cloud.tencent.com/document/product/1207/81332). Start with direct DNS. Choose an unused subdomain if a name already points to a CDN or another machine, including through an AAAA record.

## 3 Install the tools {#install}

**Remote server terminal** · Use the copy button above each block to paste it in full, one block at a time. Wait for the prompt. If a command fails, stop at that step. A sudo prompt refers to the server login account.

```bash
. /etc/os-release
echo "$ID $VERSION_ID $(uname -m)"
sudo ss -ltn '( sport = :80 or sport = :443 or sport = :9200 )'
```

Expect `ubuntu 24.04 x86_64` and just the header of the listener table. Create the dedicated service account `anethub`. It needs no sudo privileges.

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

Install Node, Bun and both ANet packages under that account. This checks the [official Node checksum](https://nodejs.org/dist/v22.23.4/SHASUMS256.txt). The versions below were tested together. When changing versions, check the checksum and [upgrade guide](/en/guide/upgrade).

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

**Check for** `OK`, `v22.23.4`, `1.3.14`, `0.9.19` and `anet v2.3.10`. On a Hub-only machine, you can skip the optional agent runtime tools.

## 4 Start the Hub on boot {#service}

**Remote server terminal** · systemd runs `commhub-server` directly on loopback. `COMMHUB_REGISTRATION=closed` permits the first account and closes public signup after that. Keep the Hub behind loopback until you finish setting the password.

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

Check the service and its local endpoint.

```bash
sudo systemctl is-active anet-hub
curl -fsS --retry 4 --retry-connrefused http://127.0.0.1:9200/health
```

Look for `active` and JSON containing `"ok":true`. If either is missing, [troubleshoot](#trouble) before initializing the administrator.

## 5 Create the administrator and change the password {#account}

**Remote server terminal** · Use a private session. Pause recording and screen sharing. Passwords may appear on screen. Run these commands separately and enter passwords only at their prompts.

```bash
sudo -iu anethub anet hub start --host 127.0.0.1 --port 9200
```

`already running` means the CLI found the service. When you see `Admin account created`, save the random value on the `password` line in a password manager. Ignore the other example commands. If an administrator already exists unexpectedly, investigate before continuing.

```bash
sudo -iu anethub anet login --hub http://127.0.0.1:9200 --username admin
```

Enter the initial password at `Password`. Wait for `Logged in as admin`.

```bash
sudo -iu anethub anet passwd
```

Enter **initial password → new password → new password again**. Generate a unique long password. After `Password changed successfully`, save the new password, close the terminal and reconnect. The cloud account, Linux account and Hub administrator have separate credentials.

## 6 Back up and enable HTTPS {#https}

**Server terminal and cloud console** · Stop the Hub before taking a private system disk snapshot. Snapshots may incur fees. You can use an existing encrypted backup process instead. Limit access to backups containing credentials and test recovery regularly.

```bash
sudo systemctl stop anet-hub
```

**After the snapshot completes**, start the service again.

```bash
sudo systemctl start anet-hub
curl -fsS --retry 4 --retry-connrefused http://127.0.0.1:9200/health
```

Wait for `"ok":true`. Paste the block below. When asked, type your own lowercase hostname only, without a scheme, port or path. Type `yes` only if the address shown matches the new server’s public IPv4 exactly. Press Enter without typing to stop.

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

[Caddy obtains and renews certificates automatically](https://caddyserver.com/docs/automatic-https). Once ready, switch your phone to cellular data. Open the **Test** URL from the terminal in a browser. Check for `"ok":true` and a valid certificate. Resolve any certificate warnings before entering credentials.

## 7 Sign in and send your first task {#phone}

[Download ANet](/en/download) and open the sign-in form. The screenshot shows the web client at phone width with an example URL.

<img src="/network/cloud-hub-login.png" alt="Chinese ANet sign-in example with an HTTPS Hub URL, username admin and a blank password field." width="280" loading="lazy" />

| Where | Example |
| --- | --- |
| Phone browser | `https://hub.example.com/health` |
| Hub URL in the app | `https://hub.example.com` |
| Credentials | `admin` and your new password |

1. Copy the **ANet** URL into the phone app and sign in. Omit `/health`, `:9200` and `:3000`. On a phone, `127.0.0.1` refers to the phone itself.
2. On the computer running the AI tools, sign in with an existing Hub and use the same URL, account and network.
3. If no agent is online, select **+** in the agent list, connect the local service, pick a configured tool and a project folder, then create a node. [Platform guide](/en/guide/getting-started#new-node)
4. Keep the computer online. On the phone, open the agent and send “Reply with just Connected.” Check that **both devices show the same reply**.

Give teammates their own accounts and permissions. Keep admin credentials private and public registration closed.

## Troubleshooting {#trouble}

| Symptom | First check |
| --- | --- |
| Sudo denied, wrong architecture or port in use | Use an authorized account or a clean x86_64 instance. Preserve existing services |
| Download timeout or checksum failure | Check access to nodejs.org and npm. Retry only the tools block with checksum verification enabled |
| Local health fails | Check status and logs below. Verify the local listener on 9200 |
| Timeout, DNS or certificate warning | Check A and AAAA records, both firewalls, filing status and Caddy logs |
| HTTP 502 | Caddy received the request. Return to step 4 and check the Hub |
| Sign-in fails | Check the HTTPS base URL, `admin` and the new password. For [password recovery](/en/guide/upgrade#forgot-password), use the `anethub` account on the server |
| Empty list after sign-in | Confirm the same network and create or start an agent with model access on the computer |

```bash
sudo systemctl is-active anet-hub caddy
sudo journalctl -u anet-hub -u caddy -n 30 --no-pager
```

Keep logs private. Redact credentials and internal addresses before sharing. To withdraw the public route, first revoke the cloud firewall rules you added for ports 80 and 443. Then restore the saved Caddy configuration.

```bash
sudo cp -p /etc/caddy/Caddyfile.before-anet /etc/caddy/Caddyfile &&
sudo systemctl reload caddy
```

**Maintenance** · Keep `/etc/systemd/system/anet-hub.service` and `/etc/caddy/Caddyfile` with your deployment records. Stop the service before backing up `/var/lib/anethub/.commhub` (database) and `/var/lib/anethub/.anet` (settings, credentials and attachments in `server/uploads`). Restrict and encrypt off-host copies. To restore, isolate the host, install the same versions, restore files and ownership, and check local health, identity and HTTPS. [Migration](/en/deploy/hub-migration) · [Production checklist](/en/deploy/production)
