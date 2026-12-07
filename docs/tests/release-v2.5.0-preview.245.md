# agent-node 2.5.0-preview.245

配套 CLI `agent-network 2.3.0-preview.282`（按「先 node 后 CLI」先发 `agent-node 2.5.0-preview.245` 并同步 `PAIRED_AGENT_NODE_VERSION`，随后紧跟发配对 CLI `2.3.0-preview.282`；已获 `admin` 明确批复「都批准你 合入 发版」，`idem_681eb317`）。

## Why

- **远程等待态与实时步骤推送（PR `#4081` / `#6007`）**：修正 `grok-build-acp`（Antigravity）与 `opencode-acp` `onConsumed` 触发时机（收到首条非回放实时 `session/update` 即触发，消灭「正在启动 8 分钟」）；新增 ≥1.5s 节流 + 去重 + 纵深脱敏的轻量步骤上报至 Hub `POST /api/tasks/:id/stage`，精准区分老 Hub `404` 与新 Hub `404 task_not_found`，老 Hub 静默降级不刷错。
- **Local 体验 ⑩｜Antigravity（`agy acp`）常驻热保活与会话复用（PR `#4079` / `#6005`）**：15m 空闲 TTL 常驻复用，消灭每轮 10–30 秒冷启动，默认尾包安全窗降至 `50ms`（告别固定 15s 收尾空等），支持关闭排空拒孤儿与异常自动失效重建。
- **Local 体验 ⑨｜OpenCode V2 共存 + Codex App-Server 接入本机 IPC 实时流（PR `#4080` / `#6004`）**：OpenCode V2 共存（真实历史锚点隔离人类 TUI + 严格前缀增量吐字）与 Codex App-Server 接入 `localStreamBus` 实时思考与正文输出流。
- **Local 体验 ⑦｜弱网启动容错与重连加固（PR `#4076` / `#6000`）**：弱网启动 `register()` 重试、SSE 重连补注册重试、`rules-file` 退避摘要与生存日志本地时区统一。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.245
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.245
```

升级后重启目标节点进程即可生效，向后兼容既有 `config.json` 与会话（升级范围遵循管理员指定名单，禁止全量擅自升级）。
