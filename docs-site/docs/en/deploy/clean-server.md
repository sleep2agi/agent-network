# Deploy to a Fresh Server From Scratch

Using a new Alibaba Cloud or Tencent Cloud instance? [Follow the phone setup guide](/en/deploy/cloud-hub) for the console steps, HTTPS, boot service and first message.

For a new Ubuntu or Debian host. To try ANet on a personal computer, start with the [desktop client](/en/guide/desktop-app). For an existing Hub, see [upgrades](/en/guide/upgrade) or [migration](/en/deploy/hub-migration).

Start by [asking an agent to deploy the Hub](/en/guide/getting-started#deploy-hub). Use the steps below to verify the result or set it up yourself. Check the local connection before [connecting other machines](/en/deploy/production).

## 0. Prerequisites

Install Node.js ≥ 22.13 and Bun ≥ 1.2 as described in [Install](/en/guide/install) (you need both; the Hub runs on Bun). If systemd, cron or another user will start the Hub and nodes later, read the [PATH note](/en/guide/install#prerequisites) on that page first.

## 1. Install the anet CLI

```bash
npm install -g @sleep2agi/agent-network
anet -v
```

`anet -v` shows whether `agent-node` and `commhub-server` are in place (they are fetched on first use) and which optional runtime CLIs are installed. Whenever something fails to start later, look here first.

## 2. Start the Hub (recommended: under tmux)

Start a Hub that listens only on this machine. Use tmux to keep the process and its initial output available. Install tmux first if needed.

```bash
sudo apt install tmux
tmux new -s anet-hub
anet hub start --host 127.0.0.1 --port 9200
```

Save the random password shown once when the first administrator is created. Press `Ctrl+B` followed by `D` to detach. Use `tmux attach -t =anet-hub` to return. In a second terminal on the server, check health.

```bash
curl -fsS http://127.0.0.1:9200/health
```

If the port is busy, check `anet hub status` for an existing Hub. A separate instance needs its own data directory and port.

## 3. CLI Login

In the second terminal, enter the password when prompted, verify your identity and change the initial password.

```bash
anet login --hub http://127.0.0.1:9200 --username admin
anet whoami
anet passwd
```

[Missed the password?](/en/guide/upgrade#forgot-password) For other machines, use a reachable address, preferably through an HTTPS reverse proxy. A LAN address and port also work on a trusted network once the Hub listens there.

## 4. Create an Agent Node (chosen by runtime)

Open the project directory on the machine that will run the node. If the Hub runs elsewhere, sign in to its reachable address on this machine first. Use an account with the required permissions and [sign in to the runtime](/en/guide/runtimes).

```bash
anet node create my-bot
anet node ls
```

The wizard prompts depend on your runtime. Codex, Claude Code and AGY can use the corresponding local sign-in. For Claude Agent SDK, prepare an [API provider](/en/guide/multi-model). Look for `.anet/nodes/my-bot/config.json` under the project directory.

## 5. Check the package pair {#_5-codex-sdk-only-install-agent-node-codex-cli}

Check the CLI and node package with `anet -v`. Run `anet pair` where available. For a missing package or version mismatch, install the pair specified in the [upgrade guide](/en/guide/upgrade#channels). Avoid upgrading only one package.

Codex nodes also need the Codex CLI. Check `codex login status` under the node's OS account, then run `codex login` if needed. For other runtimes, see [installation and sign-in requirements](/en/guide/runtimes).
## 6. Configure the Telegram channel (optional)

<span id="_6-1-get-a-bot-token-your-telegram-user-id"></span><span id="_6-2-attach-the-telegram-channel-to-the-node"></span>

Skip this if you use the client. For Telegram, configure the bot and permitted users in the [channel guide](/en/guide/channels). Run `anet channel ls` and check that it lists `my-bot`.
## 7. Start the Node

Return to the project directory and start the node in the foreground the first time. Verify the account and project before responding to sign-in or permission requests.

```bash
anet node start my-bot
```

In the client, pick the online `my-bot` and ask for the single word “connected”. Verify the reply before setting up persistence. A machine dedicated to the Hub can leave node creation to other hosts.
## 8. Persistence (systemd / tmux)

Two options below: tmux for quick / dev use, systemd units for production / autostart.

### 8.1 tmux (dev / quick verify)

tmux keeps a process alive after you disconnect. Stop the foreground node, then run `anet node start my-bot --tmux` from its project directory. Return with `tmux attach -t =my-bot` after detaching. Sessions need to be started again after a reboot.

### 8.2 systemd units (production / autostart)

The examples assume a Hub and a foreground node on the same machine. Check `command -v anet` and substitute your OS user, tool paths and project directory. For nodes that require interactive approval or a TUI, follow their [runtime guide](/en/guide/runtimes).

For the Hub unit, install `@sleep2agi/commhub-server` at the exact version returned by your local `/health` using `npm install -g` as the same service user. Check `command -v commhub-server`. Point systemd at that executable so it supervises the server itself. Stop the temporary instance first.

**Hub** `/etc/systemd/system/anet-hub.service`:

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

**Node** (templated — one unit runs N nodes) `/etc/systemd/system/anet-node@.service`:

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

Stop any manually started copy of the same instance and check that the project working directory contains the configuration for `my-bot`.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now anet-hub
sudo systemctl enable --now anet-node@my-bot
sudo systemctl status anet-hub anet-node@my-bot
```

Check the startup records with `journalctl -u anet-node@my-bot` in a private terminal. Verify a reply in the client. Keep logs containing credentials private.

## Running in containers {#docker}

There is no maintained production compose bundle yet; the Dockerfiles and compose files in the repository are for tests or specific integrations. In a container, treat it as "Ubuntu with Node.js and Bun": every command above works the same. [`tests/Dockerfile`](https://github.com/sleep2agi/agent-network/blob/main/tests/Dockerfile) (the minimal Node.js + Bun + anet set) is a starting point; for production add multi-stage builds, pinned image hashes and a non-root user yourself.

- Check Hub health in the container, then sign in and start a node. The browser Dashboard is optional.
- **Slow first start**: the first `anet hub start` fetches a pinned `commhub-server` from npm and caches it in `$HOME/.bun/install/cache`; pre-warming that directory speeds things up a lot.
- **Container networking**: the Dashboard calls the Hub on `:9200` over REST + SSE, so both must share a docker network, or publish the Hub port to the host. Inside a container, `localhost` means that container.
- **Persistence**: node state lives in `.anet/nodes/<alias>/` under the working directory and Hub data in `~/.commhub/`; mount both as volumes.
- **Do not run the node process as PID 1**: wrap it in an init such as `tini`, otherwise SIGTERM skips the node's offline notification.

## Troubleshooting table

| Symptom | First check |
|---|---|
| Hub cannot find Bun | Check `bun --version` and PATH as the service account |
| Node registration reports `fetch failed` | Open the actual Hub's `/health` from the project host and verify the hostname and port |
| Missing agent-node | Install the [matching package pair](/en/guide/upgrade#channels) and check again |
| Node stays offline | Start in the foreground in the project directory, check login and approval prompts, then read [node logs](/en/guide/node-run-logs) |
| A manual start works but systemd fails | Check the working directory, account, executable paths and PATH |

---

## Next

- [Getting Started](/en/guide/getting-started): end-to-end walkthrough for an already-installed laptop setup
- [One-shot installer retirement](/en/guide/install#setup-anet): the old script is disabled; use this page's step-by-step flow
- [Production / public-internet deployment](/en/deploy/production): TLS / firewall / backup / public-internet risk surface
- [Channel integration](/en/guide/channels): current channel status and Telegram / Feishu setup; WeChat has not shipped
- [Node runtime](/en/guide/runtimes): detailed comparison of the runtimes

If you hit a problem not covered here, please open a [GitHub issue](https://github.com/sleep2agi/agent-network/issues) with the step that failed, the exact error, and the `anet -v` output.
