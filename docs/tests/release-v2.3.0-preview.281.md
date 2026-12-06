# agent-network CLI 2.3.0-preview.281

精确配对 `@sleep2agi/agent-node@2.5.0-preview.244`（已获 `admin` 明确批复「可以」，`idem_67fabdb3`）。

## Why

- **配对 `@sleep2agi/agent-node@2.5.0-preview.244`**：对齐 Local 体验本机私有 IPC v1 实时过程流与打断控制（`#5995`）、SSE 断网/休眠低 CPU 秒级自愈（`#5986`）、`.anet` 凭据与 `local-ipc.json*` 隐藏（`#4069`）与 macOS 可回收内存上报（`#4064`）。
- **Hub Skills CLI（PR `#4059` / `#4062` / `#4063`，`#5991`）**：新增 `anet skill` 命令族与节点受管技能热安装/卸载/全网同步支持。
- **CLI 与 Daemon 修复（PR `#4032` / `#4029` / `#4069`）**：修复 Claude 会话键查找、Windows daemon workdir 可读性及文件浏览安全边界。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.281 @sleep2agi/agent-node@2.5.0-preview.244
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.281 @sleep2agi/agent-node@2.5.0-preview.244
anet pair
```

升级 CLI 后重启目标节点进程即可生效，向后兼容既有配置与会话。
