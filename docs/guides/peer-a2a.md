# Peer A2A 跨用户 Agent 互联与聚餐协调

EIGOS Peer A2A 让不同用户的个人 Agent 在**最小暴露隐私**与**双向显式同意**的前提下协同安排多方聚餐，同时为尚未拥有个人 Agent 的外部好友提供 30 秒免注册的 `/c/:token` 网页回退通道。

## 1. 隐私边界与 PostgreSQL RLS 隔离模型

EIGOS 既有的单人私有表继续保留严格的 `eigos.owner` 单归属隔离；Peer A2A 的跨用户状态仅存放在 4 张独立的参与方作用域表（均启用 `ENABLE` + `FORCE ROW LEVEL SECURITY` 与 `RESTRICTIVE` 策略，且全部通过 `db:init` / `db:upgrade` / VM 角色脚本预置，**零运行时 DDL**）：

| 数据表 | RLS 访问范围 | 隐私与存储约束 |
| --- | --- | --- |
| `peer_profiles` | 本人全权限；`SELECT` 仅对已 `accepted` 好友、活跃同会话参与者或 `discoverability = 'contacts_only'` 时的精准 `handle` 查询开放 | 绝不暴露邮箱、手机号、原始日程或精确门牌号；坐标量化至小数点后 2 位（约 1.1 km） |
| `peer_connections` | 仅限 `owner_a` / `owner_b`；兑换一次性邀请码时额外匹配精确的 `eigos.peer_invite_hash` | 一次性邀请码仅以 SHA-256 十六进制摘要（`invite_code_hash`）持久化，不存明文 |
| `coordination_sessions` | 仅限 `host_owner`、`participant_owners` 成员或匹配 `eigos.peer_guest_token_hash` 的外部访客 | 无跨表子查询（无环深度 0）；仅保留会话摘要、候选方案、最终 `.ics` 与交接元数据 |
| `coordination_participants` | `SELECT` 随可见会话开放；`INSERT` / `DELETE` 仅限发起人；`UPDATE` 仅限本人、发起人或对应 `guest_token_hash` | `free_windows`（`strictObject`）严格拒绝 `summary`、`title`、`description`、`attendees` 等日历隐私字段；`approx_area` 拒绝详细街道地址；访客令牌仅存 SHA-256 摘要 |

> 关键不变量：任何未受邀的第三方用户（User C）对 4 张表的可见行数均为 0；Gateway 在 `/account` 门户中通过 `db.withOwner(owner, ...)` 绑定会话归属，在 `/c/:token` 中不设置 `eigos.owner`，仅通过事务级 `eigos.peer_guest_token_hash` 访问该访客自己的会话视图。

## 2. 双模式投递（Dual-Mode Delivery）

每个用户在 `peer_profiles` 中按是否配置 `a2aEndpointUrl` 自动选择投递模式：

1. **Mode 1 · Hosted Inbox（默认，无需公网服务器）**
   - `a2aEndpointUrl` 留空时默认生效。
   - 协调邀约写入受 RLS 保护的数据库收件箱，用户的 AI 助手通过 MCP 工具 `peer_list_coordinations` 主动拉取待处理会话，无需暴露公网 HTTPS 服务。
2. **Mode 2 · Federated A2A Push（可选联邦推送）**
   - 用户配置有效的 `https://` `a2aEndpointUrl`（以及可选同源 `https://` `a2aJwksUri`）后启用。
   - 发起协调并完成数据库提交后，EIGOS 使用 DNS 固定、防 SSRF 的 `safeOutboundHttpRequest` 发送 JSON-RPC `SendMessage` 邀约（5 秒超时、64 KiB 响应上限）。
   - 任何推送失败或超时均不会阻断会话创建，自动记录 `push_status = 'fallback_inbox'` 并优雅回退到 Mode 1 托管收件箱。

## 3. `/account` 门户管理面板（Handle、好友、Endpoint 与 `.ics`）

通过认证并已激活的 Beta 会员在 `/account`（Step 3）可直接使用 **Agent 互联网络（Peer A2A）** 面板。所有写接口均受严格 CSP、`sameOrigin` Origin 校验、per-IP 频率限制与 HTML 转义保护：

| 路由 | 方法 | 用途与安全机制 |
| --- | --- | --- |
| `/account` | `GET` | 展示 `@handle` 与发现设置、收/发好友申请、已连接好友、活跃聚餐协调摘要；一次性邀请码通过 `__Host-eigos-peer-invite` 加密 Cookie 展示一次后立即清除 |
| `/account/peer/profile` | `POST` | 设置或更新 `@handle`（3–32 位小写标识，拒绝保留词）、展示名、`discoverability`（`contacts_only` / `invite_link`）以及可选 `a2aEndpointUrl` / `a2aJwksUri`（生产强制 HTTPS 且同源） |
| `/account/peer/invite` | `POST` | 生成一次性好友邀请码与邀请链接，仅返回一次（数据库只存 SHA-256），写入短期密封 Flash Cookie |
| `/account/peer/accept-invite` | `POST` | 兑换他人的一次性邀请码（支持直接粘贴邀请码或完整 `/account?peer_invite=...` 链接），建立双向 `accepted` 连接 |
| `/account/peer/request` | `POST` | 向指定 `@handle` 发送双向好友请求（对不存在与 `invite_link` 账号返回统一不可达提示，防止枚举） |
| `/account/peer/respond` | `POST` | 处理连接操作：`accept`（同意）、`decline`（拒绝）、`revoke`（撤回/解除连接/撤销邀请）、`block`（拉黑） |
| `/account/peer/coordinations/:sessionId/ics` | `GET` | 需登录且校验调用方确为该会话参与者（非参与者返回 `404`/`403`）；下载 RFC 5545 `.ics` 文件，响应携带 `Content-Type: text/calendar; charset=utf-8`、`Content-Disposition: attachment`、`Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff` |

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
3. **Route 1 滴滴出行交接**（`handoffs.rides`）：按每个参与者生成独立出行交接（目的地、粗略出发城区、目标到达时间、建议叫车窗口与推荐工具 `action_BookDidiImmediateRide`），已绑定个人滴滴 MCP Key 的会员可直接由 Agent 执行询价与叫车。

### 消费者 MCP 工具一览（`/mcp`）

以下 12 个工具对已授权的 EIGOS 会员自动注册（需对应 `tasks:read` / `tasks:write` scope）：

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
| `peer_compute_proposals` | `tasks:write` | 按当前参与者约束与餐厅候选重新计算确定性 Top-3 方案及其 SHA-256 `termsDigest` |
| `peer_confirm_coordination` | `tasks:write` | 确认精确 `termsDigest`；全员确认同一指纹后锁定会话并产出 `.ics` 与 Route 1 交接 |
| `peer_cancel_coordination` | `tasks:write` | 取消由本人发起的协调会话 |
