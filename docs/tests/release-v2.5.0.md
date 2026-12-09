# agent-node 2.5.0

基于 `main@854f4bb9` 发布首个干净 SemVer 正式版 `@sleep2agi/agent-node@2.5.0`（已获 `admin` 明确批复「都上」，`idem_55dfb327`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.0"`。

## 本版核心改动（较 `.247` 及历史 `latest` `.187`）

1. **OpenCode V2 owned 节点免手配发文件全链路闭环（PR `#4104` + `#4106`，`f6437143` + `b3fd864c`）**：
   - Owned OpenCode V2 节点自动挂载本地 `commhub_upload` MCP bridge（复用 `{env:ANET_OPENCODE_COMMHUB_TOKEN}`，不写明文 token；shared V2 / V1 不受影响）；
   - 仅当 `uploadServer` 实际注入时，在 `ANET-COMMHUB.md` 追加 `commhub_upload` / `upload_file` 工具引导（保持 `#1946` 首行契约与 V1 / shared V2 / 无 `upload` 场景逐字节不变），解决模型不会主动发本地文件而反问 HTTP 上传端点的问题。
2. **134 条凭据脱敏规则跨端对齐（PR `#4096` / `#6012`，`2ef7e9e7`）**：
   - `agent-node` 与客户端共享 134 条凭据脱敏夹具逐字节一致（SHA-256 `0dc8707f...`）。
3. **包含 `.187` → `.247` 期间全部已验证能力**：
   - Antigravity (`agy`) 周额度与 5 小时剩余额度零 token 采集与上报（`#6022` / `#4098`）；
   - 本机节点文件双向直传与新老 Hub 严格 fail-closed 归属权协商（`#6012` / `#4094` + `#4097`）；
   - 断网/休眠低 CPU 秒级自愈、远程过程步骤流、Hub Skills 热安装与 OpenCode V2 共存加固。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.0
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.0
```
