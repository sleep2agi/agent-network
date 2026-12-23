# commhub-server 0.9.17

基于 `main@f232eef3c1` 发布 `@sleep2agi/commhub-server@0.9.17`（已获 `admin` 明确批复「可以」，`idem_15a3245b5443b6eea92bae39d561d5ab74967106`）。

## 本版核心改动（较 `0.9.16`）

1. **Hub 团队语音识别零配置自愈：豆包极速版 `403` 未开通时自动回退 SAUC V3 2.0 流式识别（`#6681`，PR `#4474`）**：
   - `POST /api/voice/asr` 调用豆包 `volc.bigasr.auc_turbo` 返回 `HTTP 403`（或 `45000030` / `45000010` 资源未授权）时，自动通过原生 `node:tls`（完整保留 SSRF 防护、私网阻断、TLS 1.2+ 与 DNS Pinning）回退连接豆包 SAUC V3 2.0 流式识别（`volc.seedasr.sauc.duration` → `volc.seedasr.sauc.concurrent` → `volc.bigasr.sauc.duration`），并在进程内按凭证摘要 LRU 缓存可用资源 ID（10 分钟 TTL），次轮请求直接命中流式通道免 `403` 往返。
   - 回退识别文本完整复用 `standard` / `aggressive` 降噪、主说话人过滤、`speech_meta` 与零密钥泄露防护；所有走团队语音的新老客户端无需升级即可直接对话。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.17
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.17
```
