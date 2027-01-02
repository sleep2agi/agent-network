# 企业员工接入与模型额度（#91）

## 计划与验收标准

1. 企业开关默认关闭。开关两态下旧节点仍能读取原收件箱，通用 Plan 令牌仍可使用原模型。管理员须为每个节点显式授权。复用 Hub 的 Token Plan 网关。网络管理员给活跃员工分配 UTC 自然月预算和模型白名单，员工可查询本人剩余额度。没有计划、无权限、跨网或未授权的请求均不得访问模型。
2. 员工使用个人账号登录并选择企业网络。在项目目录创建企业模式节点，首个接入的 Runtime 为 Claude Agent SDK。节点按需领取短期虚拟凭据，企业上游密钥只由 Hub 使用。员工无需填写供应商密钥。其他 Runtime 和旧 Plan 令牌保持兼容。
3. 同一员工在多台电脑共用月额度。预扣计入在途请求，结算后归还差额，失败退款，过期释放，跨月按发起时间归属。额度不足在请求上游前返回 402。撤销授权、禁用账号或解除节点绑定后拒绝新调用。
4. 用隔离 SQLite、真实 Hub HTTP、合成凭据和模拟模型服务验证授权、并发预扣、月切、故障、身份隔离和兼容性。运行文档守门并记录复现步骤。生产部署、付费调用和发布另行安排。

## 企业接入步骤

```text
员工电脑上的 Claude Agent SDK → 企业 Hub 的 /api/plan/v1/messages → 管理员指定的模型服务
           一小时虚拟凭据          员工预算 + 网络钱包             企业上游密钥
```

### 运维准备

1. Hub、anet CLI 和 agent-node 都要包含本次更新。为 Hub 配置 HTTPS。员工电脑只需能主动访问 Hub。单项目接入不需要给 Hub 开放电脑的入站端口或授予整机管理权限。
2. 建立企业网络并邀请员工。普通员工用独立的 active 账号，角色选 member，Agent 访问范围须为 all。当前 Hub 仅允许具备完整 Agent 访问权限的成员创建节点。若团队不能接受该权限范围，请先按项目隔离网络，勿放宽原网络权限。
3. 在 Hub 配置 Vault 主密钥 `ANET_HUB_SECRET_VAULT_KEY`，在目标网络的 Vault 里保存专用企业供应商密钥，示例键名 `TEAM_MODEL_UPSTREAM`。不要将其通过节点授权、环境变量同步或其他 Provider 绑定分发。独立备份 Vault 主密钥，限制备份和服务配置访问。
4. 同时设置 `ANET_PLAN_ENABLED=1` 和 `ANET_ENTERPRISE_MODEL_ENABLED=1`。第二个开关缺省关闭，仅接受 `1` 启用。在 Hub 的 `ANET_PLAN_UPSTREAMS_JSON` 中为企业网络固定服务地址与凭据来源。替换示例中的网络 ID、域名和模型。Vault 读取失败或网络不匹配时返回 503。不要同时填写 `apiKey`。此配置和定价表由运维管理，变更后按现有 Hub 维护流程生效。

```json
{"company":{"baseUrl":"https://models.example.com/v1","networkId":"net_example","vaultKey":"TEAM_MODEL_UPSTREAM"}}
```

5. Hub 启动时自动增建 `plan_employee_grants`、`plan_employee_nodes` 和 `plan_employee_keys`。企业专用 Vault 上游只对已批准的员工租约开放。保留已有通用 Plan 上游及定价，给企业上游使用独立的模型 ID，避免覆盖既有模型。若未配置定价，先在隔离环境审核并导入 `plan_pricing`。下例费率仅演示单位，每百万 token 的价格用微美元表示。模型 ID 全 Hub 唯一，上游须支持 Anthropic Messages、工具调用和流式用量回传。先确认该 ID 未被其他网络占用。

```sql
INSERT INTO plan_pricing
(model_id, upstream_id, upstream_model, protocol, input_per_1m_micro_usd,
 cached_input_per_1m_micro_usd, output_per_1m_micro_usd,
 upstream_in_per_1m_micro_usd, upstream_out_per_1m_micro_usd,
 max_output_tokens, enabled, updated_at)
VALUES ('team-model', 'company', 'example-model', 'anthropic-messages',
 1000000, 100000, 2000000, 1000000, 2000000, 4096, 1, CURRENT_TIMESTAMP);
```

6. 通过既有 Token Plan 为网络钱包充值。Hub 管理员用 `POST /api/admin/plan/vouchers` 设置 `credit_micro_usd` 和 `grant_tier_id`，网络 owner 用 `POST /api/plan/redeem` 提交 `network_id` 和兑换码。确认套餐允许该模型，例如默认 team 套餐。网络钱包是内部预算，供应商余额需单独保证。无需给员工签发网络级通用 Plan 令牌，已有通用令牌不计入员工预算，切换时应盘点并收回。

### 管理员分配额度

网络 owner、admin 或 Hub 管理员登录并选择目标网络。用成员的用户 ID 操作，示例为每月 20 美元，可列出多个模型。再次 grant 会替换白名单与额度并保留本月已用量。

```sh
anet network use engineering
anet enterprise grant usr_example 20000000 team-model
anet enterprise status usr_example
```

### 员工在项目目录操作

使用个人账号交互登录。每台电脑使用不同的节点名，同一员工在同一网络内共享预算。

```sh
anet login --hub https://hub.example.com --username alice
anet network use engineering
anet enterprise status
anet node create alice-laptop --enterprise
```

把创建命令输出的节点 ID 交给管理员，勿发送配置文件。管理员核对网络、员工 ID 和节点 ID 后执行以下命令。每台设备单独审批。仅分配员工额度不会授权任何节点。

```sh
anet enterprise allow-node usr_example n_example
anet enterprise status usr_example
```

员工确认 `approved_node_ids` 包含自己的节点后再启动。

```sh
anet node start alice-laptop
```

可以用 `--model team-model` 指定模型，缺省选择授权列表里首个符合当前套餐的 Anthropic Messages 模型。节点在线后发一条短任务，核对回复并再次运行 `anet enterprise status`。检查 `spent_micro_usd`、`held_micro_usd` 和 `remaining_micro_usd`。选用其他 Runtime 的节点保持既有配置方式。

### 权限与计费边界

- `GET /api/plan/employee?network_id=…` 默认只查本人。管理员加 `user_id` 查询指定成员，PUT 提交 `monthly_limit_micro_usd` 与 `models`，DELETE 撤权。授权变更写入审计。客户端使用个人会话，不能用节点身份修改额度。
- 管理员用 `PUT /api/plan/employee/nodes?network_id=…&user_id=…&node_id=…` 携带空 JSON 对象审批节点，用同路径 DELETE 撤销。审批覆盖该节点当时有效的全部普通绑定凭据。新签发或重建后的节点凭据须再次审批，即使节点 ID 未变。`approved_node_ids` 展示审批记录，实际调用仍逐次验证凭据。
- `POST /api/plan/employee/lease` 只接受本人持有的已绑定非委派节点凭据。SDK 子进程仅获模型网关短期凭据，续租提前五分钟在下一轮进行。节点原有登录凭据仍须按本机敏感文件保护。能控制该电脑的人可能使用其剩余额度，节点绑定不提供硬件身份认证。
- 新请求同时检查节点归属、账号、成员权限、模型、员工月预算和网络钱包。月度归属以 UTC 预扣时间为准。按请求字节与输出上限预估，文本较长时可能较早返回 402。上游结算用真实用量，缺少用量时沿用网关估算。多模态等输入的实际成本可能超过预扣，最后一次结算可能超预算。需要严格供应商账单上限时应同时配置供应商限额。
- 403 检查网络角色、节点绑定和白名单。402 检查员工额度、网络余额和日限额。503 检查上游配置与 Vault。404 检查功能开关、Hub 版本和员工授权。

### 撤权与回退

运行 `anet enterprise revoke-node usr_example n_example` 只撤销该节点并使其现有租约失效。运行 `anet enterprise revoke usr_example` 清除员工全部节点审批并拒绝后续请求。已发给上游的请求可能继续完成。丢失设备时同时吊销对应节点令牌。重新授权后重启该员工节点以清空旧租约缓存。紧急暂停时将 `ANET_ENTERPRISE_MODEL_ENABLED` 设为 `0` 并按 Hub 的部署方式重新加载环境。企业管理和领租接口返回 404，员工租约访问网关返回 401，通用 Plan 上游和旧节点不必停用。暂停会保留授权，重新开启时尚未过期的租约仍可生效。需要永久收回权限时请在关停前撤权。保留账本和新表。若需要停用整个网关，可关闭 `ANET_PLAN_ENABLED`，这会同时影响原有 Token Plan 用户。恢复时核对网络 ID、上游、Vault、预算和套餐，再按员工重新授权。

### 可视化管理

- 员工在 ANet 桌面端选择企业网络，打开「设置 → 账号 → 我的额度」。剩余额度已扣除在途预扣。每月 UTC 1 日零点重置，页面换算到设备本地时间。授权设备按节点列出，同一台电脑上的多个节点可分别授权。
- 管理员用个人账号登录 Web Dashboard，选择网络，在「企业模型管理」（`/enterprise`）按用户名筛选，设置月额度（美元）和模型，再逐个授权已绑定节点。撤销额度会同时撤销全部节点授权。消费排行只统计当前网络本月企业租约已结算金额，包含离开网络前的消费，预扣另列。
- 只有 Hub 管理员能启停供应商和写入新密钥。服务地址和定价仍由运维配置。网页密钥用 Hub Vault 主密钥加密，优先于原 Vault 条目，更新不会改写原条目。暂停后保留密钥，重新启用前请核对服务地址。切换上游地址或 Vault 键名后原网页密钥失效，需重新配置。管理接口为 `GET /api/plan/employee/manage` 与 `PUT /api/plan/employee/manage`，均需指定 `network_id`。
