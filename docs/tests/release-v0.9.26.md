# commhub-server 0.9.26

基于 `main@815d41d46fa6f68c520ec5b8cd5ccc28db3c56ed` 发布 `@sleep2agi/commhub-server@0.9.26`（已获 `admin` 本人直接授权 `idem_f26434f2add85484af4fc7b4022d46498575ad58`）。

## 本版核心改动（较 `0.9.25`）

1. **受限成员下载 Agent 回复文件链接修复（`#110` / PR `#4806`）**：
   - 修复受限成员访问 Agent 通过 `upload_file` 上传并仅以 Markdown 链接写入 `tasks.result` 的文件时返回 404 的问题；
   - 仅限网络节点令牌触发 `reply_attachments` 回填，`tasks.result` 兼容扫描跳过 `to_name === username` 与 `fed_*` 并使用受限索引 + `ORDER BY created_at DESC LIMIT 50` 保持零信任边界。
2. **受限节点主人只读查看名下节点项目文件（`#111` / PR `#4807`）**：
   - 为 `list_node_files`、`read_node_file`、`get_rules_file_result` 建立 MCP/REST 共享的细粒度节点主人鉴权（`nodes.owner_user_id === userId`），`viewer` 保持拦截、拒绝不产生副作用、转让负责人立即生效且无存在性侧信道。
3. **企业级模型集中管理、员工共享额度与节点级授权（`#91` / PR `#4786`、`#4789`）**：
   - 新增默认关闭（`ANET_PLAN_ENABLED` / 企业模型开关默认关闭）的员工共享额度查询与网络级 Provider 凭据管理接口。
4. **跨 Hub 联邦、账号认证与终态防护增强（PR `#4764`、`#4768`、`#4771`、`#4773`、`#4777`、`#4782`、`#4783`）**：
   - 签名联邦发现与人类消息路由、GitHub/飞书 OAuth PKCE 与注册/会话治理、OAuth 限流审计与撤销终端断开、显式终态撤回与迟到回复抑制、Grok ACP 切换回执投影与 effort 校验。

## 隔离预验与验证边界

- `main@815d41d46fa6f68c520ec5b8cd5ccc28db3c56ed` 隔离预验通过：`scripts/check-hub-launcher-pin.py`（`preview.47` 未动）、`plan-employee-http.test.ts`（1/1，166 断言）、`restricted-reply-file-links-110.test.ts`（4/4，59 断言）、`node-owner-project-files-111-http.test.ts`（3/3，93 断言）、`restricted-files-partial-index-6407.test.ts`（3/3，72 断言）、`npm pack --dry-run` 及独立临时端口 `env -i` 冒烟（`/health` 200、企业模型接口默认 404）。
- 明确边界：本批预验覆盖 SQLite 与隔离冒烟，未覆盖 PostgreSQL 双栈实测与真实上游模型推理；`adev.hub.anet.sh` 升级由 `云运维鸽` 单独执行，默认保持企业模型开关关闭，待升级后在实机上继续验收 `#91` 与 `#109`。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.26
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.26
```
