# Choose a model and provider {#multi-model-configuration}

**Already signed in to Codex, Claude Code or Antigravity on this machine?** Start with [your existing subscription](/en/guide/agent-node#subscriptions). For a team API configuration shared across machines, use [**Server → Model providers**](#custom-endpoint) in the client.

## Which protocol do I need? {#supported-providers}

Choose the protocol for your setup, then ask your provider for the corresponding base URL.

| Setup | Protocol |
|---|---|
| Codex TUI via a daemon | OpenAI Responses |
| Codex model source picker | OpenAI Responses or Chat Completions |
| Claude Agent SDK | Anthropic Messages |
| OpenCode V2 | Any of the three as primary |

**A Chat Completions-only gateway** can appear in the model source picker on supported Codex nodes. If it is missing, check that the configuration is enabled and verified, has a saved credential and lists at least one model.

Remote configuration for OpenCode V2 requires `agent-node` 2.5.2 or later. Review [local tool permissions](/en/guide/opencode#limits) before you start.

## Set a custom base URL {#custom-endpoint}

On a phone, open **Settings → Server**. On a computer or an unfolded device with a sidebar, select **Server** in the sidebar.

Open **Model providers** (also labeled **Provider** or **Hub Provider**) and choose **Custom**. If you are editing an existing configuration, select **New configuration** first.

If the key field appears first, scroll down to **Advanced settings**. Look below the model IDs for the URL field named after the protocol.

If the endpoint is `https://api.test/v1/responses`, select **OpenAI Responses** and enter `https://api.test/v1` as the **Base URL**. Substitute your own gateway and keep any path prefix it requires.

<dl class="provider-paths" aria-label="Example request paths">
  <div><dt>OpenAI Chat Completions</dt><dd><code>/v1/chat/completions</code></dd></div>
  <div><dt>OpenAI Responses</dt><dd><code>/v1/responses</code></dd></div>
  <div><dt>Anthropic Messages</dt><dd><code>/v1/messages</code></dd></div>
</dl>

Enter the model ID, then select a saved key or enter a new one. For a 404, check the request path for a repeated endpoint name or a missing `/v1`. When adding a provider directly in OpenCode V2, include any prefix the gateway requires.

## Can I use one key for several protocols? {#multiple-protocols}

Yes, if the same provider accepts your key for each endpoint. For example, sharing a key between Codex TUI and Claude Agent SDK requires access to both Responses and Messages. To keep them in a single configuration, both your client and Hub must support multiple protocols.

- **If you can select multiple protocols**, check each base URL and select a primary protocol. Reopen the saved configuration to confirm all protocols are listed. Where available, **Save and test** checks only the primary protocol. Test the others individually.
- **If you can select only one**, create a separate configuration with a distinct ID for each protocol. If the client offers a saved Hub secret picker, you can select the same key for both.

## Distribute a configuration from the Hub {#hub-provider}

1. **Choose a provider.** On the Model providers page, select a preset or create a custom configuration. Check the endpoint, protocol and allowed models.
2. **Save to the Hub.** Choose a saved Hub secret or enter a new key in the credential field. Existing nodes still use their previous configuration. If a connection test is available, use it to check access from the Hub.
3. **Choose targets.** For Codex, select servers. For OpenCode V2, select compatible nodes. Each OpenCode V2 node uses one primary protocol per configuration. Send the configuration again after changing the primary protocol. Check names, target count and configuration revision before confirming.
4. **Check each receipt.** If the client offers a receipt lookup, check the original request first. After a Codex host confirms receipt, switch the model source on the existing node. If OpenCode V2 requests a restart, wait for the current task to finish and restart that node. Send a short task to confirm a reply from the chosen model.

Missing target? Check your network and administrative permissions, then verify that the configuration is enabled, credentials are present and the [host version and capabilities](/en/guide/support-matrix#verified-pairs) match. A model listing alone gives no indication of remaining quota.

::: tip Connecting to a Hub
A trusted private network can use `http://IP:port`. Prefer HTTPS, especially for credentials or public access. Use the designated field or [secret manager](/en/guide/agent-node#hub-secrets) to keep keys out of chat, command history and source control.
:::

## Create a single node with the wizard {#create-with-the-wizard}

After signing in to the Hub, run these commands in the project directory. Choose a runtime when prompted. For Claude Agent SDK, pick a provider and model before starting the node.

```bash
anet node create writer
anet node start writer
```

If you skip past the provider menu, check the selected runtime and whether `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` is present in the shell. Keep the values private.

## Where each tool reads its configuration {#configure-per-provider}

### Credential storage {#where-credentials-go}

Nodes created with the local CLI can store credentials in a private `.env` and refer to variable names in `config.json`. Exclude the entire `.anet/` directory from version control. Hub grants have separate memory and disk policies. See [node files and secret grants](/en/guide/agent-node#hub-secrets).

### Claude {#claude}

For a Claude Code subscription, select `claude-code-cli` and run `claude auth login` as the node's OS user. For API access, choose `claude-agent-sdk` and supply the provider credentials and exact model ID.

### Codex {#codex}

By default, Codex uses your `codex login` session. The standalone CLI also accepts `--provider deepseek`, `--provider minimax` and `--provider custom-openai-compat`. These options configure Codex's `config.toml`. Inject the relevant credentials through a controlled environment. This example assumes `DEEPSEEK_API_KEY` is already available and the endpoint supports Responses.

```bash
anet node create reviewer --runtime codex-sdk --provider deepseek
```

Pass a variable name to `--api-key-env`. OpenCode V2 reads the existing `opencode.json` and requires its `model`, `providers` and declared environment variables to agree. See [OpenCode setup](/en/guide/opencode).

### Built-in Messages providers {#built-in-anthropic-compatible}

The standalone CLI 2.3.6 wizard includes Anthropic, MiniMax, DeepSeek, Intern and Xiaomi MiMo. Check model access under the account you intend to use. For chat and tools, choose a model that handles text and tool calls.

## How the base URL works {#how-anthropic-base-url-works}

`claude-agent-sdk` uses Anthropic by default. If you set `ANTHROPIC_BASE_URL`, the SDK appends its Messages path to that base. For a 404, check for a duplicate `/v1/messages` or an endpoint that only handles a different protocol.

## Intern tool calls {#vendor-adapters}

### When the adapter runs {#vendor-adapter-trigger}

When `ANTHROPIC_BASE_URL` matches `intern-ai.org.cn` or `chat.intern-ai`, node 2.5.6 prepends an instruction to the system prompt. It asks the model to emit a structured `tool_use` block for a tool call and avoid describing the call in plain text.

### Effects {#vendor-adapter-side-effects}

This may change how often the model calls tools. A proxy or aggregator can change the URL and leave this rule inactive. To check that an action succeeded, inspect the tool receipt and output.

### Can I turn it off? {#vendor-adapter-opt-out}

This version has no separate switch. The node's custom prompt follows the extra instruction. If you need a text response, ask for a report with no file operations.

## Work across models {#mixed-fleet}

For example, ask a Codex node to explain the test results and a Claude node to write release notes for users. Configure each node's account and project permissions separately and pass along only the findings needed.

## Check costs and access {#model-selection-and-cost}

Subscriptions follow the account's plan. Custom API calls, retries and some tests may incur charges under the provider's terms. Verify the service and usage with a short task before expanding to more hosts.

## Related guides {#next-steps}

[Choose a runtime](/en/guide/runtimes) · [Manage node secrets](/en/guide/agent-node#hub-secrets) · [CLI reference](/en/guide/cli)
