---
pageClass: core-guide
description: Open the assistant, choose the wizard or a model, and troubleshoot the floating button and connections.
---

# Use the in-app AI assistant

[Client 0.2.839](https://github.com/sleep2agi/agent-network-app/releases/tag/desktop-v0.2.839) introduced a floating assistant for questions about ANet. If you have no online nodes, start with the built-in setup wizard.

## Show or hide the assistant {#toggle}

1. Open **Settings → Appearance** to toggle the AI assistant (on by default when introduced in 0.2.839; off by default starting in 0.2.840, toggle on as needed, or turn off to hide the floating button).
2. Drag the button to the edge of the screen and tap it to open the conversation.
3. Try asking “What should I check before sending a task from my phone to a node on my computer?” The button disappears when ANet moves to the background. Return to ANet to continue.

## Choose how to get help {#providers}

| Goal | Steps |
|---|---|
| Set up ANet without a node | Use the built-in wizard to check the local environment and connection settings |
| Ask a cloud model | Select OpenAI or Anthropic in the assistant settings and supply your own API configuration. Test with a question that contains no project data |
| Use a local model | Start Ollama, prepare a model and enter a service address reachable from this device. Loopback on a phone points to the phone itself |

When the assistant proposes a client configuration change, check the target and the proposed changes on the confirmation card. Approve only after reviewing the impact, then verify the result in settings. Keep passwords, tokens and entire configuration files out of prompts.

## Troubleshoot {#assistant-help}

- **No button** — Check the client version and appearance setting, and bring ANet to the foreground.
- **The wizard opens but the model does not reply** — Check the endpoint, model access and quota. For Ollama, first test the model on its host.
- **Need an agent to work on files?** Open a [node conversation](/en/guide/desktop-app#chat-and-files), specify the project and scope, then choose the attachments.

[Find another symptom](/en/troubleshooting#quick-checks)
