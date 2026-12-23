# agent-node 2.5.8

基于 `main` 发布 `@sleep2agi/agent-node@2.5.8`（已获 `admin` 明确批复「发版吧」，`idem_2ef92c3e8caa0293790c716fb2ff9f2f5c107443`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.8"`。

## 本版核心改动（较 `2.5.7`）

1. **同机实时通话零上云视觉关键帧直连（`#6639` / 父卡 `#6637` & `#5985`，PR `#4460`）**：
   - 本机 Local IPC Server（`0600` Unix Domain Socket / Windows Named Pipe）新增 `POST /v1/vision-turn` 与受控临时视觉快照路径白名单校验（`local-attachment-path.ts`），支持同机 Tauri 桌面客户端在通话说话收口瞬间零上云直连投递屏幕/窗口/摄像头 WebP 关键帧并多模态推理，配对客户端 `v0.2.767+` 与 `commhub-server@0.9.16`。
2. **本机探测主机白名单加固（`probe-host-allowlist.ts`）**。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.8
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.8
```
