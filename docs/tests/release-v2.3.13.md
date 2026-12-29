# agent-network 2.3.13

基于 `main@a474f67545792f270850130bc2e0e0562080e3de` 发布 `@sleep2agi/agent-network@2.3.13`（已获 `admin` 明确授权 `idem_f0e9c1d1f994a5e8d31562823f1f78f289df2eae`），精确配对已发布至 npm `preview` 的 `@sleep2agi/agent-node@2.5.13`（`shasum=8315be8128f4534ba9ae8a5f5b1b878ad838d9cd`）与 `@sleep2agi/commhub-server@0.9.23`（`shasum=9be9e0ecadad64315cdb19050525f8b418d0401b`）。

## 本版核心改动（较 `2.3.12`）

1. **Hub 全量数据导出与导入 CLI 命令（`#7003`，PR `#4699`）**：
   - 新增 `anet hub export` 与 `anet hub import [--dry-run] [--mode merge|replace --yes]`，`0600` 原子写盘，配套 `commhub-server@0.9.23` 与 `platform.anet.sh` 实现开源自托管与托管云双向迁移。
2. **Pi Coding Agent（`pi-cli`）CLI、`anet doctor` 与启动器全链接入（PR `#4703`）**：
   - `anet init` / `anet node create --runtime pi-cli`（支持别名 `pi` / `pi-coding-agent`） / `anet node start` / `anet doctor` 探测 `pi --version` 与安装指引，精确配对 `@sleep2agi/agent-node@2.5.13`。
3. **同步中英文上手指南 `preview` 通道核验版本至 `2.3.13`**（`docs-site/docs/guide/getting-started.md` 与 `docs-site/docs/en/guide/getting-started.md`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.13
```

## Upgrade

```bash
anet upgrade
```
