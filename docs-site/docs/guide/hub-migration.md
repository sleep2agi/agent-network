---
pageClass: core-guide
description: 从源 Hub 导出网络数据，在目标 Hub 预演、导入并核对任务和权限。
---

# 迁移 Hub 数据

从 Hub 0.9.23 起，可把一个网络的需求、组织信息等逻辑数据迁到另一个已有网络。下面以先在空白测试网络验证、再迁入目标网络为例。要恢复整台服务器，请另做数据库和文件备份。

## 确认范围与权限 {#access}

在源端和目标端分别用[用户身份](/api/rest)认证。单网络操作需要对应网络的 owner、admin 或 Hub 管理员权限。节点和网络凭据会返回 `user_token_required`。在两端分别记录网络 ID，先备份目标端，迁移期间暂停相关写入。

## 导出一个网络 {#export}

向源 Hub 发送 `POST /api/hub/export`，请求类型为 `application/json`。将示例中的 ID 替换为源网络 ID。

```json
{
  "scope": "network",
  "network_id": "SOURCE_ID",
  "include_tasks": true,
  "gzip": true
}
```

将响应按二进制保存为 `.anet-hub.json.gz` 文件。任务默认最多导出 10,000 条，`max_tasks` 上限为 50,000。若无需历史任务，设 `include_tasks` 为 `false`。导出包可能含私有对话和项目资料，请限制访问。

仅 Hub 管理员可用 `scope: "hub"` 导出整个 Hub。导入仍按网络进行，多网络包需在导入查询参数里指定 `source_network_id`。

## 先预演，再写入 {#preview}

1. 向目标 Hub 发送下列请求，将 `TARGET_ID` 换成目标网络 ID。请求体直接放导出文件的原始字节，类型为 `application/gzip`。
2. 确认结果中 `dry_run` 为 `true`，检查 `target_network_id`、`plan.to_import`、`plan.to_skip`、`conflicts` 和 `warnings`。数量不符时先停下，核对网络与任务范围。
3. 在测试网络验证后，换成正式目标 ID 再预演。确认后仅将 `dry_run=1` 改为 `dry_run=0`，用同一个文件提交。正式导入在单个事务中完成。

```http
POST /api/hub/import?network_id=TARGET_ID&mode=merge&dry_run=1
Content-Type: application/gzip
```

::: warning 省略 dry_run 会实际写入
日常迁移使用默认的 `merge`。模式 `replace` 会先清除目标网络中的需求、任务、规则等数据。请勿用它处理尚未查明的冲突。
:::

## 验收与排错 {#verification}

核对 `imported` 和 `skipped`，抽查一张需求卡及其评论，确认成员权限。密码哈希、登录令牌和密钥明文不会随包恢复。按 `secret_keys_to_refill` 在目标端[重新配置凭据](/guide/secrets#scope)，再发送一条只读测试任务。验收完成后再切换团队连接。

<dl class="provider-paths" aria-label="导入错误与处理方法">
  <div><dt><code>network_id_required</code></dt><dd>明确指定本次操作的网络 ID</dd></div>
  <div><dt><code>source_network_id_required</code></dt><dd>从 <code>available_networks</code> 选择一个源网络</dd></div>
  <div><dt><code>checksum_mismatch</code></dt><dd>重新导出并完整传输文件，不要手工修改包内容</dd></div>
  <div><dt><code>HTTP 413</code></dt><dd>默认压缩前后均限 50 MiB。缩小导出范围后重试</dd></div>
</dl>

[按现象排查其他问题](/troubleshooting#quick-checks)
