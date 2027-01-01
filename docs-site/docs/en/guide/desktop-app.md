---
description: Join a team Hub or create a local workspace, connect your project computer and send a first request from your phone.
---

# Desktop and mobile clients

[Download the client](/en/download). If your team has a Hub address, have it handy. To try ANet on your own computer, start with a local workspace.

## First launch {#accounts-and-hubs}

- **Join a team.** Choose the existing Hub sign-in option, enter the team’s address and use your own account. If you see an online node, [send a message](#chat-and-files).
- **Start on this computer.** Create a local workspace. The desktop app prepares its built-in Hub, checks the local background service and installs it when needed. Follow any prompts for missing components, then open the Agent list.

Unsure what to do first? Choose a template in [Guided setup](/en/guide/getting-started#first-plan) to create a task and checklist, or [connect your own model](/en/guide/getting-started#local-model). If your installed version lacks the guide, try the message below.

Switch accounts under **Settings → Accounts and Hubs**. On desktop, open an account in a new window to work in two workspaces at once. Check the active Hub and network after switching.

### Save the initial password {#local-password}

From [desktop 0.2.836](https://github.com/sleep2agi/agent-network-app/releases/tag/desktop-v0.2.836), a dialog shows the initial password and local address once after a local account is first created. Save the password in a password manager before closing the dialog. Avoid sharing a screenshot.

To [continue on your phone](#dashboard-shells), use a reachable Hub address. A loopback address connects to the device you enter it on. If you missed the dialog, check the account and Hub first. Only the administrator of that Hub should [reset access](/en/guide/upgrade#forgot-password).

Need help before creating a node? Open the [AI assistant](/en/guide/ai-assistant). For an attachment error, check [upload restrictions](/en/guide/secrets#attachments).

## Send your first message {#chat-and-files}

<figure class="guide-shot">
  <a class="shot-light" href="/network/chat-light.webp" target="_blank" rel="noopener"><img src="/network/chat-light.webp" alt="Desktop conversation with the selected agent · Open full size" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <a class="shot-dark" href="/network/chat-dark.webp" target="_blank" rel="noopener"><img src="/network/chat-dark.webp" alt="Desktop conversation with the selected agent · Open full size" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <figcaption>Select a node on the left. Type in the box below the conversation. Open the image for full size.</figcaption>
</figure>

Open an online node’s chat and send this request.

```text
Find the test command in this project. Give me the file path and the command. Only read files. Do not run commands or change code.
```

Compare the reply with the project file. If the agent needs a file, attach it in the chat. Open or save incoming attachments from the reply.

## No node available? {#servers-and-the-local-daemon}

Run the node where your project lives. An Agent with access to that project can [set up the node for you](/en/guide/getting-started#connect-node). You can also select **＋** in the Agent list, then choose the machine, tool and project folder.

| What you see | What to try |
| --- | --- |
| Machine missing | Check the local daemon under Servers and rescan. A remote machine must connect to the same Hub |
| Machine online, creation unavailable | Check your permissions and whether the host allows node creation. Ask an administrator if your access is read-only |
| Tool missing or unavailable | Finish installation and sign-in on the project computer, then check again. [Compare Windows and macOS](/en/guide/getting-started#local-runtimes) |
| Node online, no reply | Ask it to reply with “connected”. If it still stays silent, [check the logs](/en/guide/node-run-logs), model sign-in and quota |

On Windows you can send tasks to Codex on another computer even if the local creation menu only lists Claude Agent SDK. For a local Codex subscription, follow the [Windows setup guide](/en/guide/codex-copresence#windows).

## Continue on your phone {#dashboard-shells}

Connect both devices to the same Hub and open the conversation with the same account. The phone needs no coding tools. Keep the project computer and node online while they work.

::: tip Can’t reach the Hub from your phone?
On a phone, `127.0.0.1` refers to the phone itself. On the same Wi-Fi, use the [phone connection helper](/en/guide/getting-started#hub-address) to build a URL. Use your team’s Hub address. A reachable HTTP IP address and port work on a trusted LAN, but HTTP transmits data in plain text. Prefer HTTPS. For access across networks, see [deployment](/en/deploy/production).
:::

The [download page](/en/download) lists the available installers. For a browser client, open your Hub’s [Dashboard](/en/guide/dashboard).

## Settings and updates {#settings-window}

### Change language {#language}

Under **Settings → Appearance → Language**, follow the system language or choose 中文 or English.

### Interface zoom and text size {#zoom}

In the desktop app, open **Settings → Appearance → Interface zoom**. The zoom level ranges from 80% to 150% in 10-point increments and persists after you restart.

| Action | Windows | macOS |
| --- | --- | --- |
| Zoom in | `Ctrl` + `+` or `=` | `⌘` + `+` or `=` |
| Zoom out | `Ctrl` + `-` | `⌘` + `-` |
| Reset to 100% | `Ctrl` + `0` | `⌘` + `0` |

To resize just the text, including on phones, use the font size controls under **Appearance**. On the web, use your browser’s zoom. If the desktop app lacks the zoom setting, check for updates.

### Check for updates {#updates}

Find Software Update in Settings. Save your work first as installation may restart the app. The desktop app, a remote Hub and nodes on other machines have separate versions. Check which component an upgrade prompt names.

## Related guides {#related}

[Tasks](/en/guide/tasks) · [Schedules](/en/guide/schedules) · [Users and permissions](/en/guide/multi-user) · [Troubleshooting](/en/troubleshooting)
