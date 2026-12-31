# RFC-044 · 跨 Hub 联邦通信 / Cross-Hub Federation

**状态 · 提案，PR1 仅提供安全底座。** 本次升级不会开放端口、创建身份或连接其他 Hub。

## 30 秒加好友 / Pair in 30 seconds

目标是在双方管理员都在线时，像加好友一样完成连接。连接码有效期为 15 分钟。

1. 海港 Hub 的管理员在「跨 Hub 联邦」点「生成连接码」，通过可信私聊交给山谷 Hub 管理员。连接码只用一次，不要贴到任务、日志或工单。
2. 山谷管理员粘贴代码，看见海港的域名和公钥指纹。界面自动核对由可信渠道独立取得的指纹，双方确认对方身份。山谷把对方备注为 `harbor`。指纹不符就停下，过期则请对方重新生成。
3. 刚连接时，双方都看不到对方的节点。海港在一个指定网络中勾选开放「翻译」，山谷在自己的网络勾选允许发起任务的「编辑」。双方分别保存授权。
4. 编辑给 `翻译@harbor` 发任务「把这段说明译成英文」。只有对端确认落库才显示「已送达」。超时显示「结果未知」，不自动重复执行。暂停连接会阻止后续投递。

**English summary.** Exchange a single-use code, confirm the peer fingerprint independently, then select the nodes each side permits. Address a remote node as `alias@peer_name`. A connection grants no access by itself. Only a durable remote acknowledgement means delivered.

`peer_name` 是本地唯一备注，不能包含 `@`。普通本地别名继续按原规则解析。跨 Hub 目标缺失、歧义或被拒时，不回退到本地同名节点。调用方只得到必要的错误，不获得对方全网名册。

## 六层安全边界 / Six safeguards

1. **双边身份 / Mutual trust**。节点只连接自己的 Hub，不领跨站凭据。双方由有权管理对应网络的 owner/admin 使用人类身份确认，节点令牌一律拒绝。每个 Hub 有稳定随机 ID 和独立 Ed25519 密钥。指纹为 SPKI DER 的 SHA-256 全长小写十六进制。握手须验证双方对新鲜挑战的签名，将双方身份、地址和挑战绑定。自签连接码只能证明完整性，不能独自证明对方是谁。轮换要有原密钥授权和新密钥持有证明，前一公钥只在明确截止时间前可验签。泄露时立即吊销并重新配对。
2. **请求真实性与出站保护 / Authenticity, replay and SSRF**。每次请求通过 HTTPS，最低 TLS 1.2。按下文规范对原始字节验签，拒绝超时和重放。每次拨号重新校验全部解析结果，固定连接到已通过校验的 IP，保留原始主机名作为 TLS 验证名和 Host。禁用自动重定向、二次解析和未经校验的代理。无法固定目标即拒绝。
3. **最小授权 / Explicit ACLs**。先查活动对端，再按对端 ID、方向与本地网络核对发送者和接收节点。仅允许任务和回复，禁止管理、Vault、Provider、规则写入和节点枚举。空列表、缺行、解析错误都拒绝。回复必须绑定原任务及反向端点。
4. **来源隔离 / Provenance**。由本地网关从验签身份写入 `origin_type="federated"` 和 `origin_hub_id`，覆盖来包自称的来源。外部内容标为不可信输入，不授予本地用户、owner 或管理员身份，不透传密钥、授权头或工具执行权。策略在调用工具前强制执行，不能仅靠提示词。
5. **防环与诚实投递 / Delivery**。签名体包含双方 Hub ID、消息 ID、发送者、目标、`hop_count` 与 `visited_hubs`。拒绝目标错配、重复访问和超过两跳。每个对端独立限流，请求体最多 64 KiB。收件按来源和消息 ID 幂等落库后才 ACK。传输 Nonce 不能代替业务幂等键。
6. **审计与熔断 / Audit and revocation**。双方记录关联 ID、对端、方向、策略结果、时间与状态到 `audit_log`。不记录载荷、连接码、令牌、签名或密钥。挂起或吊销时立即拒绝新请求，已排队的投递也必须重新检查。恢复挂起需显式授权，吊销后必须重新配对。

## PR1 接口约定 / Wire and storage contracts

- `server/src/db.ts` 的 `FEDERATION_SCHEMA_SQL` 可重复执行。`hub_identity` 只允许一行，`hub_peers` 默认挂起，`federation_routes` 双向分开授权，`federation_nonces` 用作用域和摘要作联合主键。所有时间均为整数 Unix 秒。
- `server/src/federation-crypto.ts` 的 `loadOrCreateHubIdentity` 仅由显式启用操作调用。使用数据库外独立保管的 32 字节高熵包装密钥、随机 IV 和 AES-256-GCM 加密 PKCS#8，认证 Hub ID 与 key ID。包装密钥由受管密钥库提供，若用文件则仅服务账户可读写（0600）。解密或匹配失败时停止，不静默重建。备份时数据库与包装密钥分开保护。
- `issueConnectionCode` 对带版本前缀的 Base64url 载荷签名。载荷有 `hub_url`、`hub_id`、`pub_key`、随机 `invite_token` 和 `expires_at`，编码不提供保密性。签发端只保存整码摘要。`decodeConnectionCode` 要求外部可信指纹，不消费邀请码。PR2 仅在双向验证和授权完成后，在写入对端的同一事务内调用 `consumeConnectionCode`，删除成功一行才可提交。
- `signFederationRequest` 与 `verifyFederationRequest` 使用 Ed25519。签名输入为以下五行 UTF-8，以单个 LF 连接，末尾没有换行。方法大写，路径是固定路由的原始绝对路径，不含查询、转义或点段。时间戳为十进制整数，随机 Nonce 为 32 字节。使用原始请求体，无需重排 JSON。签名和 Nonce 都使用无填充 Base64url。

```text
METHOD
PATH
TIMESTAMP
NONCE
SHA256(BODY)
```

- 最后一行是小写十六进制。接收方从本地活动记录选取公钥，允许时钟偏差不超过 60 秒。验签成功后按稳定对端 ID 原子插入 Nonce 摘要，保留 180 秒，轮换不重置窗口。写入冲突或存储不可用时禁止投递。后续网关定期调用 `pruneFederationNonces` 回收过期记录。
- `server/src/federation-ssrf.ts` 的 `federationOrigin` 仅规范化 HTTPS 源并检查字面 IP。真正出站前必须调用 `resolveFederationTarget`，包括发现、握手、轮换与回调。DNS 空结果、混合受限地址和解析异常均拒绝。`COMMHUB_FEDERATION_ALLOW_PRIVATE_CIDRS` 仅允许逗号分隔的 RFC 1918 或 IPv6 ULA 子网，如 `10.8.0.0/16,fd12:3456::/48`。回环、链路本地、IPv4 映射 IPv6 与特殊用途地址不得借此放行。生产还需独立出站防火墙。

## 分步交付 / Rollout

| 阶段 | 范围 | 通过条件 |
| --- | --- | --- |
| PR1 | 本文、四张表、签验与连接码、SSRF 校验 | 密钥持久化、篡改、过期、重放、地址及白名单测试通过 |
| PR2 | `/.well-known/anet-hub.json`、管理员握手、轮换、吊销与路由管理 | 人类身份、双向证明、事务消费、定期清理、TLS 固定拨号和无重定向测试 |
| PR3 | `/api/federation/v1/tasks`、`/api/federation/v1/replies` 与 `send_task` 寻址 | 双 Hub 隔离容器验证真实 ACK、限流、幂等和防环，默认关闭 |
| PR4 | 来源、权限、Vault、提示边界与审计 | 安全专项复核通过前不允许对生产开放 |
| PR5 | 客户端与 Dashboard 管理、来源徽章和熔断 | 人类可独立完成配对、授权、发任务和暂停 |

生产启用另需管理员批准。发生故障先挂起对端并保留审计，禁止退回未签名通道。

参考 / References · [OWASP SSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html) · [Node.js Crypto](https://nodejs.org/api/crypto.html) · [IANA IPv6 Special-Purpose Registry](https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml)
