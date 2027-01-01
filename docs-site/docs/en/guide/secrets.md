---
pageClass: core-guide
description: Scope and revoke node credentials, diagnose access issues and handle blocked attachments.
---

# Manage secrets and attachment permissions

Identify the node that needs access and who can send it work before granting credentials. Keep plaintext values out of conversations, screenshots, tickets and logs.

## Choose a scope {#scope}

| Situation | Action |
|---|---|
| One local node | Use `anet node secret`. Supply the value through standard input or `--from-env` to keep it out of command history |
| Multiple nodes on one daemon | Use `anet daemon secret` with `--node` to select the target. Choose `--all` only when every child needs access |
| A team node | Check edit access in the node’s environment secrets panel. If the write form is hidden, follow the prompt to contact the owner or a department administrator with edit access |
| A personal secret on a private node | Hub 0.9.24 supports a personal vault. You must own the node and its inbox allowlist must admit only you. Use separate team grants on shared nodes |

Personal grants are revoked automatically when inbox access broadens, ownership changes or the member is removed. Review which tasks will need fresh authorization before transferring a node.

## Verify and revoke {#access}

1. Run `anet node secret list <node>` to check local key names. Check Hub grants in the relevant panel. Never ask a model to print environment values.
2. Send a minimal read-only request and check the outcome. If access is denied, verify the account, network, node owner and grant scope. Waiting will not grant access.
3. Revoke grants when no longer needed. Remove a local key with `anet node secret unset <node> <KEY>`. If exposure is suspected, revoke and rotate the credential with the provider too.

See [node and daemon environment secrets](/en/guide/cli#node-and-daemon-environment-secrets-preview) for the full command reference.

## Why was an attachment blocked? {#attachments}

<figure class="guide-shot">
  <a class="shot-light" href="/network/files-light.webp" target="_blank" rel="noopener"><img src="/network/files-light.webp" alt="Project files in the desktop sidebar · Open full size" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <a class="shot-dark" href="/network/files-dark.webp" target="_blank" rel="noopener"><img src="/network/files-dark.webp" alt="Project files in the desktop sidebar · Open full size" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <figcaption>The Files panel (文件) lists project files. A listed file can still be blocked from automatic upload.</figcaption>
</figure>

Starting with node 2.5.13, automatic uploads block sensitive configuration, environment files, private keys, databases and backups. Examples include `opencode.json`, `config.toml`, `.env` and `.pem`. Some text files are also checked for credential patterns.

For troubleshooting, write a separate minimal report with the version, error type and necessary redacted fields. Avoid renaming or archiving the original file to retry. Review every attachment even if upload succeeds.

[Find another symptom](/en/troubleshooting#quick-checks)
