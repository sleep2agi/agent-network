# agent-node 2.5.3

基于 `main@290f3691` 发布补丁版 `@sleep2agi/agent-node@2.5.3`（已获 `admin` 明确批复「可以的 可以的」，`idem_1909b0683dad5b0eba043984ad0657ca40aa3ad2`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.3"`。

## 本版核心改动（较 `2.5.2`）

1. **`claude-agent-sdk` 接入全局 Hub Provider 与多运行时斜杠模型名硬化（PR `#4152` / `#6099`）**：
   - 新增 `claude-hub-provider.ts`，支持将 `protocol === "anthropic-messages"` 的全局 Hub Provider 原子写入节点私有 `0600` 配置并通过 Vault `secretKeyRef`（`_envRef`）零明文落盘与热轮换；
   - 完整接线至 SSE 同步分发门铃（`cli.ts` → `opencode-v2-provider-dispatch.ts`）、启动/预启动 Vault 同步/心跳快照与 `HotSecretController.refreshConfigEnv`，运行中热绑定或轮换密钥免重启实时生效；
   - 补齐 `models[]` 含命名空间斜杠 `org/model` 与写盘失败原子回滚、零明文日志泄漏端到端单测。
2. **修复 OpenCode V2 Vault 节点 `secrets.env` 的 `_envRef` 引用解析（PR `#4048` / `#5944`）**：
   - 修复使用 Hub Vault 托管密钥的 OpenCode V2 节点在解析 `secrets.env` 中 `_envRef` 时的报错问题。
3. **同步共享探针白名单镜像（PR `#4153` / `#6098`）**：
   - 保持 `agent-node/src/shared/probe-host-allowlist.ts` 与 `server/src/shared/probe-host-allowlist.ts` 字节一致（14 个受控厂商域名白名单与严格 HTTPS/443 校验）。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.3
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.3
```
