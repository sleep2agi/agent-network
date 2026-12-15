# 实验性决策插件

安装单位为网络。网络所有者、管理员或 Hub 管理员在「Hub Provider → 实验插件 → 决策助手」安装，首次安装使用本地关键词匹配，总开关和四项开关均关闭。打开需要的场景和总开关后，成员可在相应界面主动请求建议。模型不可用时，原有手选、群聊和任务流程仍可用。

| 入口 | 输入 | 结果 |
| --- | --- | --- |
| 新建任务，负责 Agent 为空 | 任务标题 | 推荐节点，采用只填写草稿 |
| 群聊中的一条消息 | 主动选择的文字 | 可联系节点，群消息不会自动转发 |
| 节点对话中的任务 | 任务文字 | 已发布技能，无安装权限 |
| 节点对话中的回复 | 验收条件与结果摘录 | 证据提示和复核人选，排除原节点 |

本地模式在 Hub 内按关键词排序，不能验证任务是否完成。节点候选按网络、成员授权、收件白名单、当前订阅和可用角色筛选。给节点填写不含内部标识的公开职责标签，外部判断只使用有标签的候选。技能候选仅限本网络已发布的目录项。只有一个候选时直接列出供人确认。验收仍可单独评估证据。

## 外部模型

切换到外部模式前，先确认网络允许向厂商传输所选摘录、候选标签或已发布技能的名称和简介。按成员点击才请求，发送前检查摘录，避免放入凭据、内部资料或个人信息。服务端过滤部分常见敏感格式，无法代替人工检查。不要把秘密放进节点标签和技能介绍。推荐结果均待人工确认。

- [Jev](https://docs.typesafe.ai/introduction/quickstart) 使用专用 API Key，POST 到固定的 TypeSafe System One 端点。模型为 `jev-latest`。
- [Gemini Decision 2](https://docs.cloud.google.com/gemini/platform/models/capabilities/decisions/developer-guide) 使用 Google Cloud 项目 ID 和带预测权限的短期 OAuth access token。固定走 global Decisions API。令牌过期后管理员需更新。预览期避免在有数据驻留要求的网络启用。
- 网络内单进程每分钟最多 30 次外部请求，1.5 秒超时。一次请求只调用所选服务，不跨厂商重试。结果无效或不明确时保留手选。插件没有自动执行、发送、安装、改卡、发布或审批工具。

## 接口和恢复

用户流握手中的 `decision_access` 只向可用成员标记权限。`admin` 可管理，`member` 可使用已启用的建议。只读用户和旧 Hub 不显示插件入口。`decision_revision` 和 `decision_plugin_changed` 用来撤销过期结果。

复用现有 Hub 服务、启动脚本、TLS 入口和用户事件流，无新进程、端口或 Runtime。建议通过 HTTPS 管理配置。用户令牌调用 `/api/plugins/decisions?network_id=…`。GET 读取状态，PUT 携带当前 revision 执行 install、configure、toggle、uninstall。POST 带版本、场景和用户选择的文字。外部调用另需指定 confirm_engine。变更时立即拒绝旧版本，请求一旦已经到达厂商，停用无法撤回已发出的内容。

数据库表 `network_decision_plugins` 按网络存放独立配置与加密凭据，复用 Hub 的 `ANET_HUB_SECRET_VAULT_KEY`。不向节点分发凭据。灾备需要数据库备份和同一把外部保存的主密钥。不要把密钥写入启动仓库。停用保留配置，卸载删除该网络的插件记录。备份按原有保留策略处理。

按 [Hub 发布与部署流程](./hub-release-deploy.md) 切换已合入 main 的版本。用成员账号验证开关、SSE 重连、手选与原有会话。回滚时先停用，再切回上一版本。旧 Hub 忽略新增表，旧客户端忽略未知事件。
