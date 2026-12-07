# agent-network CLI 2.3.0-preview.282

精确配对 `@sleep2agi/agent-node@2.5.0-preview.245`（已获 `admin` 明确批复「都批准你 合入 发版」，`idem_681eb317`）。

## Why

- **配对 `@sleep2agi/agent-node@2.5.0-preview.245`**：完整对齐远程等待态 `onConsumed` 修正与脱敏实时步骤上报（`#6007` / `#4081`）、Antigravity（`agy acp`）常驻热保活与 50ms 尾包安全窗（`#6005` / `#4079`）、OpenCode V2 共存与 Codex App-Server 本机 IPC 实时流（`#6004` / `#4080`）、弱网启动重试与 SSE 重连补注册（`#6000` / `#4076`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.282 @sleep2agi/agent-node@2.5.0-preview.245
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.282 @sleep2agi/agent-node@2.5.0-preview.245
anet pair
```

升级 CLI 后重启目标节点进程即可生效，向后兼容既有配置与会话。
