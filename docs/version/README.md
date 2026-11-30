# 版本集中管理（历史归档）

> **历史归档说明（已停止维护）**：本页记录的是 2026-08-14 之前的「bundle 整体版本」快照（`v0.10.15` / `v0.11.0` 等），**不代表当前发布版本**。
> 当前 Agent Network 已改为各 npm 包按需独立发版，请以以下实时入口为准：
> - **npm 发布通道**：`npm view @sleep2agi/agent-network dist-tags` 查看当前 `latest` / `preview`（`@sleep2agi/agent-node`、`@sleep2agi/commhub-server` 同理）
> - **CLI 与 agent-node 精确配对**：CLI `>= 2.3.0-preview.227`（如 `preview` 通道）运行 `anet pair` 获取精确配对命令；旧版或默认 `latest` 通道请用 `anet -v` 查看已装组件版本，或用 `npm view @sleep2agi/agent-network dist-tags` / `npm view @sleep2agi/agent-node dist-tags` 核对同通道版本
> - **变更与升级指南**：见 [更新日志（`/changelog`）](../../docs-site/docs/changelog.md) 与 [升级指南 · 发布通道与版本号](../../docs-site/docs/guide/upgrade.md#channels)
> - **桌面端安装包**：见 [agent-network-app Releases](https://github.com/sleep2agi/agent-network-app/releases)

---

以下内容仅为历史规划归档（最后回填时间：2026-08-14），仅供追溯当时背景，请勿照搬版本号。

## 历史版本矩阵（2026-08-14 归档）

| 整体版本 | 历史状态 | agent-network | agent-node | commhub-server | dashboard | 规划 |
|---|---|---|---|---|---|---|
| **v0.10.15** | 归档（原 stable） | 2.2.21 | 2.4.13 | 0.8.8 | 0.6.0 | —（历史发布） |
| **v0.10.16** | 归档（原热修筹备） | 2.2.22（当时待发） | 2.4.13 | 0.8.8 | 0.6.0 | [plan](./0.10.16/) |
| **v0.11.0** | 归档（2026-08-14 快照） | 2.3.0-preview.39 | 2.5.0-preview.31 | 0.9.0-preview.29 | 0.7.0（当时 0.6.3-preview） | [plan](./0.11.0/) |

## 历史规则（bundle 时期）

0. **正式版本（latest）保证稳定**：只包含功能盘点为 ✅ 的能力；⚠️ 必须在文档明确标坑；❌ 一律圈围在 preview、不进 latest。latest 用户不踩暗坑是底线。
1. **新功能只进"迭代中"的整体版本**，其 plan.md 范围冻结后不再加（新想法 → 下一个整体版本的 candidate 标签）。
2. **热修版本只带单一修复**，绝不夹带功能。
3. 发布时整体版本 tag ↔ 各包版本的映射**必须回填到上表**，且与 CLI 内 PINNED 链一致（`anet -v` 可验）。
4. 各包日常可发 preview 小版本，但**对外口径一律用整体版本**说话。
5. 版本号**怎么读**见 [升级指南 · 发布通道与版本号](../../docs-site/docs/guide/upgrade.md)；通道状态见 [release-plan](../plans/release-plan.md)。
