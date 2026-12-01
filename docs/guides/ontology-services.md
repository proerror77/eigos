# Ontology 运行服务

Gateway 通过 HTTP `POST /ontology/services/<operation>` 和 MCP `ontology_<operation>` 提供相同服务。请求体是对应操作的参数。MCP 工具目录公开完整参数 Schema。对象集计算也作为 Agent 工具提供，任务可以直接返回集合或聚合结果。

| 职责 | 操作 |
| --- | --- |
| 对象集 | `evaluate_set`、`aggregate_set`、`save_set`、`get_set`、`list_sets`、`delete_set` |
| 来源索引与推送接入 | `submit_index`、`index_status`、`retry_index`、`cancel_index`、`create_inbound_listener`、`list_inbound_listeners`、`revoke_inbound_listener`、`inbound_listener_deliveries`、`submit_stream_batch`、`change_consumer_lag` |
| 变化订阅与围栏触发 | `subscribe_changes`、`list_change_subscriptions`、`cancel_change_subscription`（支持 `geofence` 显式 CRS `enter`/`exit`/`enter_or_exit` 围栏条件，唤醒消息不回传坐标） |
| 编辑与物化 | `edit_history`、`edit_policy`、`materialize`、`read_materialization`、`materialized_links`、`read_as_of`、`follow_as_of` |
| 时序与时空轨迹 | `ingest_time_series`、`read_time_series`（Wasm 组件 Function 通过 `eigos:function/ontology@0.2.0` 的 `read-time-series` 直读，遵循对象权限与点数限额） |
| 语义与决策闭环 | `semantic_configure`、`semantic_index`、`semantic_status`、`semantic_enable_auto_index`、`semantic_disable_auto_index`、`mark_decision_ready`、`confirm_decision_outcome` |
| [组织公共地点](shared-public-places.md) | `list_public_places`、`publish_public_place`、`withdraw_public_place` |
| 发布治理 | `project`、`assign_project`、`create_branch`、`get_branch`、`list_branches`、`update_branch`、`prepare_branch`、`review_branch`、`merge_branch`、`rebase_branch`、`catch_up_branch` |
| 逻辑与副作用 | `function_versions`、`effect_status`、`retry_effect` |
| 真实可用能力目录 | `list_operational_capabilities`（回读各供应商能力的环境、证据等级 `synthetic` / `pa_reported` / `provider_receipt`、查询/预订/取消/支付细粒度授权状态、账号或连接绑定指纹、最后验证时间与更换绑定后的失效标记、超时对账与补偿策略） |

读取通常需要 `ontology:read`，修改需要 `ontology:write`，各模块继续检查资源级授权。指定的运营者 MCP 连接可配置 [Machinery 只读入口](machinery.md)。管理接口还要求相应项目或本体的定义权限，使用能够写治理表的管理服务数据库账号。普通 Gateway/Worker 账号按所需表授权，权限配置表由管理角色维护。

## 对象与属性安全

`npm run access:configure -- /absolute/path/permissions.json` 支持 `subjects`、`properties`、`policies` 和 `memberships`。`policies` 每项包含对象 `type` 和 `policy`。`policy.read` 控制整行，`policy.properties` 控制单元格，`policy.markingsProperty` 指定保存标记数组的属性。

策略表达式包含 `all` 与 `any` 条件数组。`equals` 比较属性与固定标量，`subject` 比较属性与已验证身份，`member` 检查属性中的字符串或字符串数组是否包含调用者所属组织或组。`memberships` 每项以 `subject` 指定身份，`groups` 与 `markings` 配置成员关系和可访问标记。`group:<组名>` 可以作为资源授权的 subject，将同一资源授权赋予组成员。

对象仍有 owner 数据分区。组成员关系用于该分区中对象的行与属性策略。保存集合的 `readers` 分享查询定义，计算结果沿用读取者的数据权限与 owner 范围。

SQL 过滤、Interface 属性映射、关系导航、聚合、历史读取和物化读取应用同一策略。编辑现有对象需要读取实例，修改隐藏字段与删除包含隐藏字段的对象会失败。Action 读取带安全标记的数据后，写出的对象必须保留这些标记。任务缓存与副作用投递会重新检查读取依赖，包含控制可见性的对象数据。

Action 凭据和编辑历史分别保留数据所属身份与执行者。认证协议调用使用已验证令牌的 OAuth 客户端身份（若提供），Agent、定时任务、Workflow 和 Indexer 使用运行时确定的身份。任务 ID 和请求 ID 可关联两份记录。旧记录缺失的执行者字段保持空值。

### PostgreSQL owner 隔离

多租户环境可在升级 schema 后由表所有者执行 `npm run db:enable-owner-isolation`，并为 Gateway、Worker 和 Indexer 设置 `EIGOS_ENFORCE_OWNER_RLS=true`。运行与查询角色需拥有职责所需的表权限，并使用普通、非表所有者且无 `BYPASSRLS` 的角色。服务启动时验证角色和策略。发布、数据迁移和策略安装继续由独立管理角色执行。

受保护范围包含正式对象和 Link、来源和编辑状态、编辑历史、Scenario 差量和审批、Action 与回滚凭据，以及物化快照、语义向量、三维文件和实体绑定。网关使用已认证 owner，后台执行进程领取任务后使用该任务的原 owner。每次访问在事务中设定 owner，同一连接随后可安全复用。隔离测试以普通角色直接访问表，验证缺少 owner 时数据不可读，在一个 owner 的事务中不能访问另一个 owner 的业务记录。调度队列由具备相应职责的受信任服务领取，队列授权仍按服务分配。事务 owner 由受信任的服务代码设置，数据库凭据应保留在服务内。[PostgreSQL 行级安全](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)

## 数据与进程

```mermaid
flowchart LR
  Gateway[Gateway 查询与提交] --> Queries[对象集与权限过滤]
  Queries --> QueryDB[(可选只读查询连接)]
  Queries --> Authority[(PostgreSQL 正式存储)]
  Gateway --> Queue[持久来源事务]
  Queue --> Indexer[独立 Indexer]
  Indexer --> Resolved[来源基线与用户编辑合成]
  Resolved --> Authority
  Gateway --> Actions[Action 原子事务]
  Actions --> Authority
  Actions --> Outbox[副作用队列]
  Outbox --> Dispatcher[配置的处理函数]
```

构建后使用 `npm run start:indexer` 启动独立索引与副作用进程。多个实例通过 PostgreSQL 行锁和租约分配工作。Gateway、任务 Worker 和 Indexer 可分别增加实例数。 三个进程使用相同的连接配置字段。Indexer 执行依赖供应商读取的规则或 Workflow 时，也需要相应的连接与授权。索引数据和源 offset 原子提交，Action 编辑、历史及副作用入队也共用事务。

Gateway 可配置 `QUERY_DATABASE_URL` 使用独立只读连接池，包括已有的物理复制只读节点。每次分离查询显式开启只读事务，并核对数据库身份及主库 WAL 位置，副本延迟、身份不符或不可用时在主库只读事务中读取。Action 内部读取保持原事务连接，确保提交前校验与编辑一致。数据库复制、容量和网络由部署环境配置。

`EIGOS_EXTENSION_MODULE` 是受信任部署模块的绝对路径，可导出 `functions` 版本注册数组和 `effects` 处理函数 Map。发布工具、Gateway、Worker、Indexer 使用相同配置。Function 的不可变实现标识和版本共同决定绑定摘要。副作用由已注册名称调用，处理函数接收稳定幂等键和取消信号。远端系统应据此去重，投递采用至少一次语义。

## 升级

管理角色执行 `npm run db:upgrade`，为既有 schema 增加治理、集合、来源基线、编辑历史、提交序号、关系历史、索引和物化表。已有对象首次编辑保留原值作为来源基线。更新运行账号的授权后准备新发布，再激活已验证的候选。

| 账号职责 | 数据库授权 |
| --- | --- |
| Gateway/Worker 读取 | 既有定义和对象表，以及 `object_policies`、`security_memberships`、`ontology_resource_projects`、`edit_policies` 的 SELECT |
| 对象编辑 | `source_values`、`object_edits` 的 SELECT/INSERT/UPDATE/DELETE，`edit_history`、`link_history`、`change_commits` 的 SELECT/INSERT 和序列 USAGE，`change_journal` 的 SELECT，业务对象与关系的相应编辑权限 |
| 对象集 | `object_sets` 的 SELECT/INSERT/UPDATE/DELETE |
| 方案审阅 | `scenario_approvals` 的 SELECT/INSERT/UPDATE |
| 索引生产与消费 | `index_streams`、`index_transactions` 的 SELECT/INSERT/UPDATE/DELETE，`inbound_listeners`、`inbound_listener_buckets`、`inbound_deliveries`、`inbound_stream_batches`、`time_series_points` 的 SELECT/INSERT/UPDATE，加对象编辑权限；业务入站监听（`FlightWebhookFeed`、`HotelWebhookFeed`、`MerchantCallbackFeed`）还需分别授予 `Eigos/listener/<datasource>` 的 `ingest_listener` 与 `Eigos/datasource/<datasource>` 的 `ingest_source` |
| 物化 | `materializations`、`materialized_objects`、`materialized_links` 的 SELECT/INSERT |
| 副作用 | `action_effects` 的 SELECT/INSERT/UPDATE，以及核对提交凭据所需的 `actions` SELECT |
| 发布管理 | 治理与发布表的编辑权限，以及候选对象、关系和来源/编辑状态复制权限 |
| 语义索引发布接续与增量维护 | 发布管理角色对 `semantic_indexes`、`semantic_vectors`、`semantic_index_cursors` 的 SELECT/INSERT/DELETE；Gateway 与 Indexer 对 `semantic_index_cursors` 的 SELECT/INSERT/UPDATE；配置与向量指纹同样参与发布校验 |
| 查询连接 / Query Kernel | 对象、关系、`storage_identity`、`edit_history`、`link_history`、`change_commits`、`time_series_points` 及 Scenario 表的 SELECT，连接强制只读 |

MCP 和 HTTP 的 `follow_links` 每次最多返回 100 个对象，Agent 的 `follow_links` 每条关系最多 50 个。更大的关系使用带 `from` 的对象查询，按 `cursor` 翻页。运行层需要完整结果时，每条关系最多读取 1000 个对象，超过上限会停止并提示分页。Workbench 的关系浏览同样按 `cursor` 翻页，最多显示 1000 个对象；编辑整组前置活动前必须读完全部关系。本地嵌入队列已满时返回 503，可稍后重试同一请求；供应商返回无法识别的金额按来源失败返回 502。

应用层对象集完整计算和单次物化上限为 10000 个对象，符合下推条件的聚合在 PostgreSQL 计算。物化最多 100000 条关系，单次来源事务最多 1000 个写入和 1000 个删除。超限明确失败。来源生产者负责提供连续 offset 和批次删除列表。

详见 [对象集](object-sets.md)、[索引与编辑物化](indexing.md)、[发布治理与 Function 版本](governance.md)。

## 在线升级矩阵与中断恢复

VM 与受控部署区分 `MDN_MIGRATION_MODE=online`（零停机滚动切换）与 `MDN_MIGRATION_MODE=maintenance`（维护窗口停写备份切换）。各变更类型的准入边界、在途任务行为与恢复方式如下：

| 变更类型 | 允许模式 | 是否需要 Drain / 维护窗口 | 在途任务行为 | 可逆性 | 中断后恢复路径 |
| --- | --- | --- | --- | --- | --- |
| 新增对象/属性/函数等兼容 Ontology 演进（相同 `runtimeId`） | `online` | 否 | `input-required` / `waiting-approval` 任务在契约兼容检查通过后直接跨版本延续；正在提交的事务按共享发布锁完成后切换 | 可直接回滚发布指针 | 若 DB 已提交而本机 `installation.json` 未落盘，执行 `eigos-vm reconcile-receipt`（或 `verify` 自动核验已公证的提交记录）恢复回执 |
| 独立 WASM Function 热更新包（`apply-function`） | `online`（零重启） | 否 | 新请求立即路由至新组件版本；已有运行中调用按原组件完成 | `rollback-component function <product>` 单事务逆补丁（若后续包覆盖同一函数则阻断并拒绝静默覆盖） | 同上，按已公证 `vm_installation` 台账与 `applied_component_packages` 对齐回执 |
| 客户 Overlay 热更新包（`apply-overlay`，含字段映射、DataConnections、额外策略） | `online`（零重启，须通过精确候选 `CandidateBundle` 评测门禁） | 否 | 就地复用 `projection`，连接与策略同事务更新 | `rollback-component overlay <product>` 单事务还原字段映射、`data_connections` 及策略（若后续修改了同一字段或连接则冲突阻断） | 同上，回读连接、策略、业务版本与组件台账保持一致 |
| 含破坏性属性转换 `transform` 的 Schema 迁移 | `maintenance`（或分支候选增量投影 `catchUp` 后合并） | 直接 `eigos-vm upgrade` 需 `maintenance`；在线分支路径经 `prepare_branch` → `catch_up_branch` → `merge_branch` | 锁住旧投影的活跃执行任务排空后切换；历史 `asOf` 与 `time_series_points` 跨投影保留 | 退役前旧投影保留可回退；清理后需从备份恢复 | 维护窗口备份恢复或继续完成已准备候选的激活 |
| Foundry Engine / Solution 代码（`runtimeId` 变化）或数据库破坏性 DDL | `maintenance` | 是（停止写入进程并执行 `backup` 钩子） | 排空或等待 Worker 租约到期后停机切换 | 依赖维护窗口一致性备份还原 | `Apollo deploy.mjs recover` 或从升级前备份恢复并核对 `installation.json` |
| Native Query Kernel / Function Host 协议版本升级 | `maintenance` | 是 | 停止服务切换二进制，启动前强校验 `protocol` 与 `world` 一致 | 切换回上一版已缓存归档并重启 | Spoke 自动回退缓存归档或 `Apollo recover` |
