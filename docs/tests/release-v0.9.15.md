# commhub-server 0.9.15

基于 `main@e448a1f904de8d69996391daaeee6646e6efa733` 发布 `@sleep2agi/commhub-server@0.9.15`（已获 `admin` 明确批复「可以 切切」，`idem_21d4344bccdc416ed2d5fa0df75804b5852482d2`）。

## 本版核心改动（较 `0.9.14`）

1. **实时语音电话首音 ~1s 极速短分句、上游 TLS Keep-Alive 连接复用与一步异步后台任务派发（`#6630` / 父卡 `#6629`，PR `#4455`）**：
   - `POST /api/voice/realtime` 新增按 origin 隔离的有界（32 origin）`https.Agent({ keepAlive: true })` 连接池并集成 `isForbiddenIp` + `createPinnedProbeLookup` DNS 重绑定防护，省去连续追问的重复 TCP+TLS 握手开销；
   - `index: 0` 首句启用子句级早吐（遇 `，、。！？!?；：:` 且有效字数 `>= 6`，或无标点累计 `>= 18` 字立即 flush 首帧 `event: sentence`），配合精简现场快照（6 条近期任务 / 3 条在途 / 5 条在制）与 `max_tokens: 180`，显著压缩首音等待；
   - 默认支持 `direct_async` 一步异步后台派单（模型先回 1 句简短口语回执触发首音播报，Hub 通过 `setImmediate` 异步落库投递并推送 `event: task_dispatched { ..., async: true }`），高危破坏性指令（删库/切生产/撤包/全量升级等）与 `confirm_only` 模式严格保留二次口头确认门禁；每用户并发实时流上限放宽至 `active=4 / count=45`，连续追问不再触发 `429`。
2. **Hub `POST /api/voice/models`（`channel: "asr"`）去风噪高通滤波、人声信噪比门控与主说话人能量过滤（`#6634` / 父卡 `#6632`，PR `#4456`）**：
   - 新增纯 TS 零外部依赖 `voice-denoise.ts`（5 秒 16kHz PCM16 WAV 中位耗时 `1.54ms`）：支持可选 `options`（`denoise_level`、`primary_speaker_only`、`min_speech_snr_db`、`client_speaker_verified`、`client_speaker_score`），120/150Hz 一阶高通抑制低频风噪与喷麦轰鸣，纯噪音或非本人门控未过快速返回 `422 no_speech` / `422 speaker_filtered` 防噪底幻觉，Doubao ASR 开启 `enable_ddc` / `show_utterances` 按片段 RMS 能量提取主说话人并回传 `speech_meta`。
3. **官网桌面更新回退清单同步 `0.2.763` / `0.2.764`（PR `#4453`、`#4454`）**。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.15
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.15
```
