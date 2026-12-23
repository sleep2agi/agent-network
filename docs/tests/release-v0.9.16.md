# commhub-server 0.9.16

基于 `main@c53144aaf2` 发布 `@sleep2agi/commhub-server@0.9.16`（已获 `admin` 明确批复「切吧」，`idem_e8a57704f70c6f605cc48ec2ae63c1f77089e184`）。

## 本版核心改动（较 `0.9.15`）

1. **登录防爆破按 `(username, clientIP)` 隔离、15 分钟静默自动衰减与 `audit_log.ip` 审计落库（`#6663`，PR `#4464`）**：
   - 登录失败计数键由全局单用户名升级为 `(username, clientIP)`，防止单一外网/代理 IP 输错密码误锁其他网络下的合法登录；连续 15 分钟无新失败自动清零历史计数，`POST /api/auth/login` 全分支补齐 `audit_log.ip` 真实来源 IP 记录。
2. **用户「模型显示」偏好存储与跨用户接口模型信息脱敏隐藏（`#6655`，PR `#4463`）**：
   - 新增 `users.show_model_info`（默认开启）与 `GET/PATCH /api/auth/preferences`，关闭后对其他非平台管理员用户跨接口统一隐藏名下节点 `model` 与配额用量字段，配对客户端 `v0.2.769+`（`#6654`）。
3. **语音三通道独立配额桶、豆包 TTS V1 自动降级与陈旧 Keep-Alive 连接自动重发（`#6651`，PR `#4462`）**：
   - 拆分 `tts` / `asr` / `realtime` 独立配额桶防长通话 TTS 饿死 ASR，豆包 V3 遇 403/配额耗尽自动回退 V1，修复空闲后陈旧 TLS Keep-Alive 断连首轮报错。
4. **实时语音通话视觉关键帧协同支持（`#6639` / 父卡 `#6637`，PR `#4460`）**：
   - `POST /api/voice/realtime` 支持 `vision_frame` / `vision_context` 关键帧多模态推理与异步附图派单，配对客户端 `v0.2.767+`。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.16
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.16
```
