# agent-node 2.5.0-preview.244

配套 CLI `agent-network 2.3.0-preview.280`（本轮按「先 node 后 CLI」先发 `agent-node 2.5.0-preview.244` 并同步配对常量，紧跟发配对 CLI `2.3.0-preview.281`；已获 `admin` 明确批复「可以」，`idem_67fabdb3`）。

## Why

- **Local 体验 ④ 本机私有 IPC v1（PR `#4065` / `#4068`，`#5995`）**：新增 `0600` Unix Domain Socket / Named Pipe 本机私有 IPC，支持桌面端实时过程流与本机直连打断控制；无客户端订阅时零缓冲、零脱敏、懒订阅零额外开销。
- **Local 体验 ① 断网/休眠低 CPU 秒级自愈（PR `#4057` / `#4058`，`#5986`）**：补齐 SSE 15s 建连超时 + 可配置/自适应 read-idle 看门狗，休眠唤醒与网卡切换立即打断退避、无网静默降耗。
- **安全硬化（PR `#4069`）**：节点文件读取统一隐藏 `.anet` 下的 `config.json*`、`secrets.env*`、`vault-grants.json*` 与 `local-ipc.json*`。
- **Hub Skills 节点执行面（PR `#4059` / `#4062` / `#4063`，`#5991`）**：支持 SkillHub 技能受管热安装/卸载与全网同步。
- **macOS 内存与稳定性修复（PR `#4064` / `#4012` / `#4014` / `#4029`）**：macOS `vm_stat` 纳入可回收内存避免误报；OpenCode V2 密钥与启动加固。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.244 @sleep2agi/agent-network@2.3.0-preview.280
```

## Upgrade

已装旧版的机器：

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.244
anet pair   # 随后配合 CLI 2.3.0-preview.281 使用
```

节点进程重启后生效，向后兼容既有会话与配置。
