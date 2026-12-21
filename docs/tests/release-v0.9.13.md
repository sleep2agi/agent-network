# commhub-server 0.9.13

基于 `main@8e47295c7528d37a2928f3c1b5ba9a64f71173d2` 发布 `@sleep2agi/commhub-server@0.9.13`（已获 `admin` 明确批复「发布呗，发布呗？发布，发布，发布。」，`idem_8f04a8a3277fb055fba6d44b6ed3bd9b0df33d20`）。

## 本版核心改动（较 `0.9.12`）

1. **实时语音电话秒级流式分句对答与口头拍板双门禁落单（`#6564` / PR `#4447`）**：
   - 新增 `POST /api/voice/realtime`（并在 `GET /api/voice/config` 声明 `voice_realtime_v1: true`），复用 `hub_provider_configs` 低延迟流式对话模型（优先 `qwen-plus` / `deepseek-chat`，自动排除 `reasoner` / `thinking` 慢推理模型），按索引 `<10ms` 读取目标节点、最近 12 条往来与在途高优需求脱敏快照，首分句 `event: sentence` 即刻 SSE 推送以支撑客户端首音 ~1s 并发 TTS 播放，客户端打断断开即刻 `abort` 上游流；
   - 实施口头确认双硬门禁（服务端明确肯定词校验 + 模型 `confirm_and_dispatch` 工具调用）才原子落 `priority: "high"` 后台任务并推送 `event: task_dispatched` 回执。
2. **受控语音任务高优插队与存量节点免升级口语快答协议（`#6563` / PR `#4446`）**：
   - `/api/voice/tasks` 创建的通话单标记 `priority: "high"` 与 `voice_call: true`，在 `get_inbox` 出队时排在普通单与 `scheduler` 定时巡检单之前优先投递；
   - 仅在 `get_inbox` 投递给节点时动态注入 `[实时语音通话模式]` 短句人话快答与先口头确认再执行的协作提示，`tasks.content` 落库与客户端聊天气泡保持 100% 干净原文。
3. **豆包 V3 大模型超拟人 TTS 接入（`#6556` / PR `#4444`）**：
   - `/api/voice/models` 新增火山引擎豆包 V3 大模型单向流式超拟人语音合成（`seed-tts-2.0` / `volc.service_type.10029`），服务端重组返回干净 MP3 音频流并无缝兼容存量 `0.2.760+` 客户端。
4. **按授权签发 Grok Voice 临时会话连接凭证（`#6569` / PR `#4448`）**：
   - Hub 支持对已获授权成员签发短时效 Grok Voice 客户端临时会话密钥（`grok_voice_v1`），API 主密钥不出服务端。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.13
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.13
```
