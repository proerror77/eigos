# Peer A2A 跨用户 Agent 互联与聚餐协调

EIGOS Peer A2A 让不同用户的个人 Agent 在**最小暴露隐私**与**双向显式同意**的前提下协同安排多方聚餐，同时为尚未拥有个人 Agent 的外部好友提供 30 秒免注册的 `/c/:token` 网页回退通道。

## 1. 统一 Ontology 对象模型、Foundry Organization 与隐私隔离边界

EIGOS Peer A2A 已完全统一到 **EIGOS Ontology v69**（零业务 shadow-SQL 表），所有业务状态均通过受治理的 Ontology Action（`Actions.apply`，完整留存 `edit_history` 与 `execution_trace`）写入，并复用 MDN-Foundry v0.20.0 的协作 Organization、原生 Property Security Policy（PSP）、Machinery 状态机与跨用户 ML 排序闭环：

| Ontology 对象 / 表 | 作用域（Scope）与隔离机制 | 隐私与存储约束 |
| --- | --- | --- |
| `PeerProfile` | `scope: 'owner'`（单人私有 `eigos.owner` 隔离）；跨用户仅通过 fail-closed `SECURITY DEFINER` 辅助函数按已 `accepted` 好友、活跃同会话非拒绝参与者或 `discoverability = 'contacts_only'` 精确 `@handle` 查询返回安全卡片 | 绝不暴露邮箱、手机号、原始日程或精确门牌号；坐标量化至小数点后 2 位（约 1.1 km）；`defaultDietaryPrefs` / `defaultArea` 受 `PII` / `LOC` 隐私隔间保护 |
| `PeerConnection` | `scope: 'organization'`，限定在确定性协作组织 `org:pair_<hash>` 内（仅 `ownerA` / `ownerB` 两个成员，第三方完全不可见） | 双向状态机（`pending` / `accepted` / `declined` / `blocked` / `revoked`）；已拉黑后禁止被拉黑方覆写 `requesterAccountId` |
| `CoordinationSession` | `scope: 'organization'`，限定在专属协作组织 `org:coord_<sessionId>` 内，实现 `NetCommitment` 接口并生成 `CoordinationSessionStateLog` Machinery 状态日志与 Automate 过期 SLA 规则 | 共享 `proposalsJson` 仅保留聚合通勤指标（`<3` 人提供坐标时省略 `midpoint`，不存他人 `approxKm`）；共享 `handoffsJson` 仅存餐厅交接，**绝不持久化任何参与者的出发城区或 `rides[]`** |
| `CoordinationParticipant` | `scope: 'organization'`（通过 `CoordinationSessionParticipants` Link 关联至 `CoordinationSession`），安装原生 Foundry **PSP（`object_policies`）** | `freeWindows`（`strictObject` 拒绝 `summary`/`title`/`description`/`attendees`）、`dietaryPrefs` 与 `approxArea`（拒绝门牌号并量化至 0.01°）对同会话其他成员严格脱敏为 `null`，且阻塞谓词探测与越权修改；仅本人与受治理的最小权限求解主体（`system:peer-a2a-solver`）可读取求解，访客仅可通过薄 BFF（`system:peer-a2a-guest` + `clientId = guest:<participantId>`）读写自身记录 |
| `peer_auth_tokens`（仅存认证密钥） | 最小化严格私有表（`ENABLE` + `FORCE ROW LEVEL SECURITY` + `RESTRICTIVE` 策略，零运行时 DDL）；仅放行创建者、精确 `eigos.peer_invite_hash` / `eigos.peer_guest_token_hash` 匹配，以及该会话组织 `admin` 或 `system:peer-a2a-solver` | 仅持久化一次性好友邀请码与 `/c/:token` 访客令牌的 SHA-256 摘要（不存明文）；旧版 4 张 shadow-SQL 业务表在 v68 激活后的 `afterActivation` 原子事务中迁移并下线 |

> 关键不变量：任何未受邀的第三方用户（User C）无法进入 `org:pair_*` / `org:coord_*`，对 `PeerConnection`、`CoordinationSession`、`CoordinationParticipant` 与 `peer_auth_tokens` 的可见行数均为 0；同会话成员（含多访客场景）互相不可见对方的私密空闲时段、饮食偏好、粗略出发地或他人 `token_hash`；每个查看者（认证成员或 `/c/:token` 访客）的滴滴出行交接（`rides` / `myRideHandoff`）均在读取时仅基于本人经 PSP 授权的 `approxArea` 动态派生。

### Machinery 生命周期与 Automate 过期 SLA

- `CoordinationSessionStateLog` 记录 `collecting` → `proposed` → `confirmed` / `canceled` / `expired` 以及响应变更触发的 `proposed` → `collecting` 状态迁移。
- 若任意参与者在 `proposed` 阶段更新回复（新增过敏原、修改时段或拒绝），`RespondCoordination` 会原子清空旧提案与旧确认并回退到 `collecting`；`ConfirmCoordinationProposal` 要求至少 **2 名未拒绝的活跃参与者（含至少 1 名非发起人）** 全员确认同一 `termsDigest` 才可锁定，杜绝单人自锁。
- 发起会话时通过 `ensureCoordinationSessionExpiryRules` 在 `org:coord_<sessionId>` 下自动配置 Palantir Automate 进程驻留规则（`ExpireCoordinationSession`），并在每次 `collecting ↔ proposed` 真实状态迁移前在 `object_rules FOR UPDATE -> lockEdits` 原子事务中复核实时会话状态/版本后重新锚定目标规则至原始 `session.expiresAt` 剩余时长（附 +1s 缓冲），杜绝并发迁移误撤防自动过期或重置计时器；到期后自动将未锁定会话转为 `expired` 并撤销全部活跃访客令牌。

### 1.1 跨用户聚餐推荐 ML 排序与结果反馈闭环（`eigos-peer-dinner-ranker`）

- **严格 PSP 隐私边界**：在 `system:peer-a2a-solver` 内部读取 PSP 保护的参与者约束、生成候选（时段 × 餐厅）后，仅由内部求解主体或显式授权的 `org:peer_dinner_ml` 运营方通过 `rankCoordinationDinnerProposals` 与 `ctx.compute.invoke('eigos-peer-dinner-ranker', ...)` 发送 **10 维完全脱敏聚合特征**（`overlap_participant_ratio`、`mean_commute_km`、`max_commute_km`、`commute_fairness_std`、`dietary_match_ratio`、`allergy_conflict_count`、`budget_fit_score`、`venue_rating_norm`、`venue_review_volume_log`、`time_slot_prime_score`）与 `sessionId` / `termsDigest`；绝不向 `compute_invocations.request_payload` 写入任何原始 `freeWindows`、`approxArea` 坐标或城区文本、`dietaryPrefs`、`allergies`、用户标识或两方中点/单人通勤距离，也绝不在共享 `CoordinationSession` 上持久化任何特征向量。`rankCoordinationDinnerProposals` 不授予消费者账号组且不暴露于消费者 `/mcp`。
- **共享模型注册表与零新增隧道**：`eigos-peer-dinner-ranker` 托管于运营商专属组织 `org:peer_dinner_ml`（消费者 token 严格隔离，仅运营方与 `system:peer-a2a-solver` 可访问），复用单进程 `apps/compute-ml`（`127.0.0.1:3271`）与单一 Cloudflare Tunnel（`https://compute.eigos.mandonothing.com`）上的 `/v1/models/peer-dinner-ranker/{predict,reload,healthz}`，与 `eigos-multileg-replan-ranker` 互不干扰；未注册/未绑定端点时 `ComputeCoordinationProposals` 自动回退至确定性离线排序。
- **权威业务结果反馈与增量重训**：`ConfirmCoordinationProposal`（`consensus_rank_1` / `consensus_lower_rank`）、`RespondCoordination` 提案失效（`proposal_invalidated_by_response`）、`CancelCoordinationSession`（`session_canceled`）与 `ExpireCoordinationSession`（`session_expired`）在事务内经跨会话与跨函数防伪校验后自动写入 Foundry `ml_prediction_outcomes`，可通过 `scripts/ml/train-peer-dinner-ranker.ts --from-outcomes` 与 `scripts/ml/bootstrap-peer-dinner-ml-loop.ts retrain` 按 `invocationId` 分组 5 折交叉验证产出不可变 `v1.1.0` 并原子热切换或回滚。

## 2. 双模式投递（Dual-Mode Delivery）

每个用户在 `PeerProfile` 中按是否配置 `federatedEndpointUrl`（`a2aEndpointUrl`）自动选择投递模式：

1. **Mode 1 · Hosted Inbox（默认，无需公网服务器）**
   - `a2aEndpointUrl` 留空时默认生效。
   - 协调邀约写入受 RLS 保护的数据库收件箱，用户的 AI 助手通过 MCP 工具 `peer_list_coordinations` 主动拉取待处理会话，无需暴露公网 HTTPS 服务。
2. **Mode 2 · Federated A2A Push（可选联邦推送）**
   - 用户配置有效的 `https://` `a2aEndpointUrl`（以及可选同源 `https://` `a2aJwksUri`）后启用。
   - 发起协调并完成数据库提交后，EIGOS 使用 DNS 固定、防 SSRF 的 `safeOutboundHttpRequest` 发送 JSON-RPC `SendMessage` 邀约（5 秒超时、64 KiB 响应上限）。
   - 任何推送失败或超时均不会阻断会话创建，自动记录 `push_status = 'fallback_inbox'` 并优雅回退到 Mode 1 托管收件箱。

## 3. `/account` 门户自助管理与聚餐协调面板

通过认证并已激活的 Beta 会员在 `/account`（Step 3）可直接使用 **Agent 互联网络（Peer A2A）** 面板，完成从设置 `@handle`、好友互联、发起聚餐、复制 `/c/:token` 访客链接，到触发高德实时餐厅发现、确认方案与下载 `.ics` 的完整 60 秒闭环。所有写接口均受严格 CSP（零内联事件处理器）、`sameOrigin` Origin 校验、per-IP 频率限制与 HTML 转义保护：

| 路由 | 方法 | 用途与安全机制 |
| --- | --- | --- |
| `/account` | `GET` | 展示 `@handle` 与发现设置、收/发好友申请、已连接好友、自助聚餐协调创建表单及活跃会话卡片（含 Top-3 方案、饮食匹配、避忌与通勤估算）；一次性邀请码（`__Host-eigos-peer-invite`）与新生成的一次性 `/c/:token` 访客链接（`__Host-eigos-peer-coord`，`HttpOnly; Secure; SameSite=Lax; Max-Age=300`）均通过密封 Flash Cookie 展示一次后立即清除 |
| `/account/peer/profile` | `POST` | 设置或更新 `@handle`（3–32 位小写标识，拒绝保留词）、展示名、`discoverability`（`contacts_only` / `invite_link`）以及可选 `a2aEndpointUrl` / `a2aJwksUri`（生产强制 HTTPS 且同源） |
| `/account/peer/invite` | `POST` | 生成一次性好友邀请码与邀请链接，仅返回一次（数据库只存 SHA-256），写入短期密封 Flash Cookie |
| `/account/peer/accept-invite` | `POST` | 兑换他人的一次性邀请码（支持直接粘贴邀请码或完整 `/account?peer_invite=...` 链接），建立双向 `accepted` 连接 |
| `/account/peer/request` | `POST` | 向指定 `@handle` 发送双向好友请求（对不存在与 `invite_link` 账号返回统一不可达提示，防止枚举） |
| `/account/peer/respond` | `POST` | 处理连接操作：`accept`（同意）、`decline`（拒绝）、`revoke`（撤回/解除连接/撤销邀请）、`block`（拉黑） |
| `/account/peer/coordinations` | `POST` | 直接在 `/account` 发起新的聚餐协调（主题、城市、1–3 个候选日期与时段、时长、可选预算区间、可选个人偏好/粗略城区、已连接的 `@handle` 好友，以及 1–12 位以逗号/换行分隔的外部 `guestLabels`）；若包含外部访客，一次性 `/c/:token` 链接通过 `__Host-eigos-peer-coord` 密封 Flash Cookie 展示一次便于直接复制到微信/飞书 |
| `/account/peer/coordinations/:sessionId/compute` | `POST` | 对活跃会话触发 `computeProposals()`：在未显式指定 `venueCandidates` 时自动基于多方中心点与合并饮食/预算约束调用实时餐厅发现，并刷新 Top-3 候选方案 |
| `/account/peer/coordinations/:sessionId/confirm` | `POST` | 由发起人或参与者按精确 64 位 SHA-256 `termsDigest` 确认候选方案；全员确认同一方案后自动锁定并开放 `.ics` 下载与 Route 1 餐厅/滴滴交接 |
| `/account/peer/coordinations/:sessionId/cancel` | `POST` | 仅限发起人取消活跃会话（非发起人返回 `403`，非参与者返回 `404`），关联 `/c/:token` 外部访客链接同步失效 |
| `/account/peer/coordinations/:sessionId/ics` | `GET` | 需登录且校验调用方确为该会话参与者（非参与者返回 `404`/`403`）；下载 RFC 5545 `.ics` 文件，响应携带 `Content-Type: text/calendar; charset=utf-8`、`Content-Disposition: attachment`、`Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff` |

## 3.5 实时高德餐厅发现（Live Venue Discovery）与降级规则

`PeerA2AService` 内置可注入的 `VenueDiscoveryProvider` 接口（`discoverVenues({ city, district, centerLat, centerLng, preferredCuisines, hardExclusions, maxBudgetMinor, currency, limit })`），Gateway 默认在 `/account` 门户、`/c/:token` 自动算案与 `/mcp` 消费者工具中装配 `createLiveVenueDiscoveryProvider`：

1. **调用时机与向后兼容**：
   - 当调用方在 `proposeDinnerCoordination` 或 `computeProposals` / `peer_compute_proposals` 中显式传入非空 `venueCandidates` 时，优先使用显式候选列表（100% 向后兼容）。
   - 当 `venueCandidates` 省略或为空时，系统先计算未拒绝参与者的粗略地理中心点（`centerLat`/`centerLng`）以及严格并集的过敏/忌口（`hardExclusions`）、菜系投票（`preferredCuisines`）与预算上限（`min(maxBudgetMinor)`），再自动调用 `VenueDiscoveryProvider`。
2. **高德 Web 服务安全查询**：
   - 复用 `AmapClient`（固定目标域 `https://restapi.amap.com`、防 SSRF、`redirect: 'error'`、响应体字节上限、拒绝回显 API Key 的响应），默认超时 **5 秒**，单次最多返回 **12 家** 经严格 Schema 校验与字段清洗的餐厅候选。
   - 若具备多方中心点坐标，优先调用 `/v3/place/around`（餐饮类目 `050000`）围绕中心点搜索；无坐标或周边无匹配时回退至 `/v3/place/text`（城市限定）。
   - 解析真实店名、城区、地址、坐标、人均与评分，剔除命中任意参与者过敏/忌口（支持中英文同义词过滤）或超出预算上限的门店，并生成 Route 1 高德门店链接（`https://ditu.amap.com/place/<poiId>` 或 `https://uri.amap.com/marker?...`）。
   - Key 按 EIGOS 既有私有文件机制解析：会员 MCP 与发起人算案优先使用匹配本人 `owner` 的 `EIGOS_AMAP_CONNECTION_FILE`，其余场景使用共享只读的 `EIGOS_BETA_AMAP_CONNECTION_FILE`（校验 `0600` 权限、有效期与 `keySha256`）。
3. **无 Key / 离线 / 超时的优雅降级**：
   - 当本地开发或测试环境未配置高德 Key、高德接口不可达/超时、或所有返回 POI 均被过敏原/预算过滤时，绝不抛出异常或泄漏密钥；默认优雅降级为确定性的城市/区域精选候选（`provider: 'curated_fallback'`，仍严格遵守过敏原排除、预算上限与 Route 1 地图检索链接），或按 `fallbackMode: 'empty'` 返回空列表及明确原因（`amap_unconfigured` / `amap_offline_or_timeout` / `amap_no_matching_pois`）。

## 4. `/c/:token` 外部访客网页回退与安全头

在 `mountPortal`（全局 Bearer 鉴权之前）挂载的 `/c/:token` 路由让没有 EIGOS 账号或个人 Agent 的好友免注册参与聚餐协调：

| 路由 | 方法 | 行为 |
| --- | --- | --- |
| `/c/:token` | `GET` | 展示聚餐主题、城市、发起人称呼、候选时段与参与进度（零私人日历标题、零他人隐私偏好）；支持勾选候选时段或填写自定义时段、菜系/过敏/忌口/预算上限及粗略出发城区；方案生成后展示 Top-3 方案与 `termsDigest` 确认按钮；锁定后展示 `.ics` 下载、Route 1 交接与注册 EIGOS 引导 |
| `/c/:token/respond` | `POST` | 校验 `sameOrigin` 与 per-IP 限流，解析结构化空闲时段/饮食偏好/粗略城区并写入参与者回复；成功后 `303` 重定向回 `/c/<token>?status=<allowlisted>` |
| `/c/:token/confirm` | `POST` | 校验 `sameOrigin`、per-IP 限流与 64 位 SHA-256 `termsDigest`；被篡改或不匹配的 `termsDigest` 会被拒绝且不修改确认状态 |
| `/c/:token/ics` | `GET` | 会话锁定后下载 RFC 5545 `.ics` 日历文件（`text/calendar; charset=utf-8`） |

所有 `/c/*` 响应（含 `404` 与 `429`）强制下发以下安全头与防护：

- `Referrer-Policy: no-referrer`：防止路径中的秘密访客令牌通过 `Referer` 泄漏到外链（如餐厅预订页）或站内跳转页。
- `Cache-Control: no-store`：禁止浏览器或中间代理缓存访客链接与内容。
- `X-Robots-Tag: noindex, nofollow`：禁止搜索引擎抓取与索引访客链接。
- `X-Content-Type-Options: nosniff` 与严格 `Content-Security-Policy`（`default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`，零内联脚本与事件处理器）。
- **防探测错误语义**：无效、未知、已过期、已取消或已撤销的令牌统一返回样式化的 HTML **`404`**（绝不返回 `401`），且日志不记录原始令牌。
- **限流与防重放**：对 `/c/*` 按客户端 IP 施加固定窗口限流（触发返回 `429`）；令牌明文仅在发起会话时返回一次，数据库仅保存 SHA-256 哈希。

## 5. `.ics` 日历导出、Route 1 交接与 12 个 MCP 工具

当所有未拒绝（`status !== 'declined'`）的参与者均确认了同一个提案的 `termsDigest` 时，会话原子锁定为 `confirmed`，自动生成：

1. **RFC 5545 `.ics` 日历文件**（`buildDinnerIcs`）：每物理行严格折叠在 75 字节以内，内含锁定的起止时间、餐厅地点、参与者列表与 `Terms Digest`，可通过 `/account/peer/coordinations/:sessionId/ics` 或 `/c/:token/ics` 下载导入任意日历客户端。
2. **Route 1 餐厅预订交接**（`handoffs.restaurant`）：包含门店名、城市/城区/地址、日期时段、人数、预估人均预算、供应商与经过 HTTPS 校验的 `bookingUrl`（可直接跳转或衔接 EIGOS 餐饮预订能力）。
3. **Route 1 滴滴出行交接**（`handoffs.rides` / `myRideHandoff`）：读取时仅按当前查看者本人经 PSP 授权的粗略出发区域动态派生（目的地、本人粗略出发城区、目标到达时间、建议叫车窗口与推荐工具 `action_BookDidiImmediateRide`），绝不在共享会话中存储或向他人暴露其他参与者的出发区域；已绑定个人滴滴 MCP Key 的会员可直接由 Agent 执行询价与叫车。

### 消费者 MCP 工具一览（`/mcp`）

以下 12 个专用 `peer_*` 工具对已授权的 EIGOS 会员自动注册（需对应 `tasks:read` / `tasks:write` scope），内部自动管理 `pair_*` / `coord_*` 协作组织并调用对应受治理 Ontology Action（8 个组织作用域的底层 `action_*` 工具与仅限运营方/求解器的 `function_rankCoordinationDinnerProposals` 不直接暴露给 `/mcp` 消费者，仅保留单人作用域的 `action_UpsertPeerProfile`）：

| 工具名 | 权限 | 说明 |
| --- | --- | --- |
| `peer_register_profile` | `tasks:write` | 注册或更新 `@handle`、展示名、发现策略、共享能力、可选联邦 A2A Endpoint/JWKS、默认饮食与粗略区域 |
| `peer_create_invite` | `tasks:write` | 生成一次性好友邀请码与邀请链接（数据库仅存 SHA-256） |
| `peer_accept_invite` | `tasks:write` | 兑换一次性邀请码并建立双向 `accepted` 好友连接 |
| `peer_request_connection` | `tasks:write` | 按精确 `@handle` 向允许直接申请的用户发起好友连接请求 |
| `peer_respond_connection` | `tasks:write` | 对好友连接执行 `accept` / `decline` / `block` / `revoke` |
| `peer_discover_agents` | `tasks:read` | 按能力或关键词发现已同意互联的好友 Agent Card（仅返回安全字段） |
| `peer_propose_dinner` | `tasks:write` | 发起多方聚餐协调（邀请已连接好友并/或生成一次性 `/c/:token` 外部访客链接；如好友配置联邦 Endpoint 则异步推送） |
| `peer_list_coordinations` | `tasks:read` | 列出当前用户在托管收件箱中活跃或已锁定的协调会话 |
| `peer_respond_coordination` | `tasks:write` | 提交脱敏空闲时段、饮食偏好与粗略出发区域（或标记 `declined`）；全员回复后自动计算候选方案 |
| `peer_compute_proposals` | `tasks:write` | 按当前参与者约束计算确定性 Top-3 方案及其 SHA-256 `termsDigest`；省略 `venueCandidates` 时自动调用高德实时餐厅发现（含离线降级） |
| `peer_confirm_coordination` | `tasks:write` | 确认精确 `termsDigest`；全员确认同一指纹后锁定会话并产出 `.ics` 与 Route 1 交接 |
| `peer_cancel_coordination` | `tasks:write` | 取消由本人发起的协调会话 |
