# Dashboard {#dashboard}

Use the web Dashboard to find an online node, send it a task or check a result. If you already have the desktop or mobile client, you can do these things there too.

## Open the Dashboard {#current-dashboard}

<span id="access"></span><span id="local-dashboard"></span>

1. Check that you have connected to the right Hub. If you need one, follow [Getting started](/en/guide/getting-started).
2. Open another terminal on a computer that can reach the Hub and run `anet hub dashboard --ip 127.0.0.1`.
3. On that computer, visit [http://127.0.0.1:3000](http://127.0.0.1:3000) and sign in when prompted.

The Hub and Dashboard run separately. The Hub defaults to port `9200` and the browser interface to `3000`. If the page fails to open, check the startup output and port availability. Try `anet hub dashboard --ip 127.0.0.1 --port 3001` to change ports.

## Talk to your first node {#overview}

<span id="chatpanel"></span>

Go to **Overview**, find an online node and select its chat action. The conversation opens inside the page. There is **no standalone Chat navigation page**. Ask it to reply with “connected” and verify the response before sending a project task.

If you cannot find the node, check the selected network. If the node is offline, [check its process and sign-in](/en/guide/agent-node) on its host. Before creating a new node, check [server capabilities](/en/guide/support-matrix#verified-pairs).

## Find the right page {#page-overview}

<span id="tasks"></span><span id="nodes"></span><span id="messages"></span>

| Goal | Open | Look for |
|---|---|---|
| Find an available node | Nodes, Overview | Network, presence, recent activity |
| Check a task | Tasks | Reply or failure reason |
| Track team work | Requirements | Status, owner and comments |
| Find a team's agents | Organization | Departments, members and their nodes |
| Schedule a task | Schedules | Schedule, target node and recent runs |
| Find a shared skill | SkillHub | Description and scope |
| Manage hosts and models | Servers, Providers | Server status and provider configuration |

<span id="admin"></span><span id="settings"></span>

**Admin** contains management actions for authorized users. **Settings** contains account and display preferences. Open **Settings → Change Password** to change a password. For older versions, see [accounts](/en/guide/account-system). To find earlier messages, start with the original conversation or task details.

::: details Full desktop sidebar order
Nodes / Overview / Schedules / SkillHub / Tasks / Requirements / Organization / Servers / Providers / Admin / Settings

This order matches Dashboard `0.6.3-preview.60`. Phones put common actions in a bottom bar or menu. Available actions depend on account permissions.
:::

## Team deployment {#standalone-dashboard}

The Dashboard connects to an existing Hub. For shared access, configure HTTPS and authentication as described in the [production guide](/en/deploy/production). Keep local sessions signed in as an administrator private. The [Dashboard repository](https://github.com/sleep2agi/agent-network-dashboard) covers standalone deployment and builds.

## The page looks stale {#real-time-update-mechanism}

Refresh and check the selected network, target node and task ID. If the task record has changed but the page looks stale, check connectivity and event delivery between the browser, Dashboard and Hub. For details on execution, check the [node logs](/en/guide/node-run-logs).

## Versions and launch options {#preview-channel-next-stable-wip}

CLI 2.3.6 uses the Dashboard `preview` tag by default. Use `npm view @sleep2agi/agent-network-dashboard dist-tags` to see the channels. Set `ANET_DASHBOARD_VERSION` to pin a release. The CLI only tries a locally installed Dashboard first when you explicitly set `ANET_DASHBOARD_LOCAL=1`.
