---
description: Follow a request from your phone to the project computer and learn which account, tool and credentials each step uses.
---

# Core concepts

You ask from your phone, “How do we run the tests? Read the files only.” Codex checks `package.json` on your office computer and sends the command back. Three parts make this work.

## From request to reply {#server-vs-client}

1. The **client** is where you send messages. Connect your phone, computer or browser to the same Hub to continue a conversation your account can access.
2. The **Hub** routes tasks and replies to the right recipient and stores conversations.
3. A **node** handles the request on the machine with the project. Its working directory and local permissions determine what it can read.

[Follow a task](/en/guide/introduction) · [Send your first message](/en/guide/getting-started#first-message)

### Where does the Hub run? {#what-is-commhub}

Try the built-in Hub in the desktop app. Teams can deploy on a private network or a cloud platform such as Alibaba Cloud, Tencent Cloud, AWS or Huawei Cloud. Other devices need a reachable address. Prefer HTTPS, especially across networks.

### How is a node related to a server? {#what-is-an-agent-node}

Your laptop can be a server. One computer can run a website node and a separate node for the desktop app. To create a node remotely from a client, that computer needs a background service (daemon) connected to the Hub with permission to create nodes.

### How do I tell nodes apart? {#what-is-an-alias}

Give a node a recognizable name, such as “Website review”. The CLI refers to a node by its `alias`. If two machines run Codex, check the network, node and project directory before sending a task.

## Which tool runs the task? {#what-is-a-runtime}

A runtime connects a node to a tool such as Codex, Claude Code or OpenCode. Two machines on the same Hub may offer different tools depending on their OS, installed software and sign-in state. [Choose a runtime](/en/guide/runtimes)

### When do I need CLI or MCP? {#what-is-cli}

The **CLI** is a command-line interface. Use `anet` to administer Hubs and nodes from a terminal. If you have an online node, you can simply select it in the client.

<span id="what-is-mcp"></span>

**MCP** is a protocol for connecting AI tools to external functions. ANet exposes [tools for reading tasks and sending replies](/en/api/mcp-tools) through MCP. The node’s identity, permissions and runtime determine which tools it can use.

## Where do I sign in? {#login-what-am-i-logging-into}

<span id="quick-reference-table"></span>

| Goal | Where to sign in |
| --- | --- |
| Join a team and open a chat | Use the team’s Hub address and account in the client |
| Use `anet` on the project computer | Run `anet login` there, then check `anet whoami` |
| Give a tool access to models | Sign in to that tool on the node host or configure a supported API key |

<span id="_1-anet-login-agent-network-login"></span><span id="_2-dashboard-login-web-browser-login"></span><span id="_1-dashboard-cli-account"></span>

Ask your administrator for your team’s Hub address and account. If you install a Hub, keep the password shown at initialization. See [sign-in and password recovery](/en/guide/getting-started#login).

<span id="_3-codex-login-openai-account-not-related-to-agent-network"></span><span id="_4-claude-anthropic-account-not-related-to-agent-network"></span>

Tools such as Codex, Claude Code and Antigravity can use an existing subscription when their authentication method and your plan allow it. You still need to authorize the tool on the node host after signing in to the Hub.

## Keys and tokens {#where-do-accounts-and-api-keys-come-from}

<span id="_2-ai-model-api-keys-where-to-get-them"></span><span id="_3-where-are-keys-stored"></span>

- An **API key** comes from a model provider. With a Hub, grant access to the nodes that need a secret or reference an existing secret in a Provider configuration. Check targets and results after saving. [Model configuration](/en/guide/multi-model)
- <span id="what-are-tokens"></span>An **access token** proves the caller’s identity, for example when a node connects to the Hub. The word “token” can also refer to a unit of text in model billing.

Keep passwords, API keys and access tokens out of messages, screenshots and project files.

## Next steps {#next-steps}

<span id="summary-what-do-i-do-first"></span>

Have a team address? [Sign in to the client](/en/guide/desktop-app). Setting up your own network? Give an Agent on the target machine [these two tasks](/en/guide/getting-started#ai-driver) to deploy the Hub and create a node.
