# agent-node 2.5.5

基于 `main` 发布功能与修复升级版 `@sleep2agi/agent-node@2.5.5`（已获 `admin` 明确批复「可以」，`idem_2ac275303245c1b86c827c93dc3c79864889105c`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.5"`。

## 本版核心改动（较 `2.5.4`）

1. **Codex 5h / 周额度采集（PR `#4219` / `#4220` / `#5937`）**：
   - 新增独立 Codex 额度采集器与 `codex_quota` 快照上报（兼容 3 代 Codex CLI `0.133.0` / `0.162.1` / `0.177.4`）。
2. **Codex 动态模型目录、免重启热切模型/思考深度、Steer 与上下文用量（PR `#4210` / `#4211` / `#4212` / `#4216` / `#4218` / `#6162`）**：
   - 支持 `codex-app-server` `model/list` 动态模型目录、`codex_hot_config_capable: true` 免重启热切模型与思考程度、`turn_steer_capable: true` 插话、Codex/Claude 统一 `context_usage` 与全局 Provider 绑定同步。
3. **Grok ACP 增强与单节点 Device Code 登录（PR `#4221` / `#4222` / `#4226` / `#6174` / `#6175`）**：
   - 兼容 `grok 1.0.24` 与最新版 `1.0.112`，支持动态模型目录与逐模型思考档热切（失败自动冷回退）、诚实 `_x.ai/billing` 用量/额度采集，以及隔离 `GROK_HOME` 脱敏登录态与 Device Code 门铃控制。
4. **修复老节点缺失 `config.network_id` 导致静默关闭 Hub 密钥库授权继承（PR `#4229` / `#6178`）**：
   - 统一使用 `resolvedNetworkId`（依次回退 `config.network_id` / `ANET_NETWORK_ID` / 全局配置 / Hub `register` 返回的 `network_id`）驱动 `node_secrets_capable` / `secret_grants_capable` 与 Vault 同步。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.5
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.5
```
