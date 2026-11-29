# EIGOS 动态感知本体演进蓝图（双仓库方案）

本文记录 EIGOS 业务层与上游 [MDN Man Do Nothing Foundry](https://github.com/proerror77/MDN-Man-Do-Nothing-Foundry) 通用引擎协同演进的完整动态感知本体框架（P1–P5），作为 [Ontology 架构](ontology.md) 与 [路线图](roadmap.md) 的延续。

## 设计原则与双仓库边界

1. **严格遵循双仓库职责**：
   - **MDN Foundry（通用引擎）**：维护 Ontology Runtime、PostgreSQL 提交日志与权限引擎、Funnel 05.4 变化中枢、Rust DataFusion Query Kernel、Wasmtime Function Host、A2A/MCP 协议扩展与通用 SDK，通过 `vendor/mdn-foundry/manifest.json` 锁定发行包与 SHA-256。
   - **EIGOS（本仓库）**：维护领域业务定义（`packages/ontology/`、`packages/solutions/eigos/`）、外部来源连接器（`packages/capabilities/`）、`EigosNetwork` 多方业务契约与业务验收测试。
2. **复用既有发布模型与权威存储**：不新增平行引擎或领域专用运行协议，所有感知事件、向量索引、决策复盘、时序/空间/双时态查询均经过统一权限与发布契约。
3. **Palantir 对标依据**：每期 PR 均在描述与文档中写明所对应的 Palantir 官方文档链接与 EIGOS 实现边界。

## 五根支柱全景与已确认决策（2026-11-28）

| 阶段 | 支柱 | Palantir 官方依据 | Foundry 发行版 | EIGOS 业务落点 |
| --- | --- | --- | --- | --- |
| **Wave 1** | **P2 感知与索引中枢统一**<br>**P5A DataFusion 内核覆盖收尾** | [Automate 对象集条件](https://www.palantir.com/docs/foundry/automate/condition-objects) · [OSS 限制](https://www.palantir.com/docs/foundry/ontologies/oss-limitations) · [对象与属性策略](https://www.palantir.com/docs/foundry/object-permissioning/object-security-policies/) | `0.4.0` | 锁定 `0.4.0`；验证 `ObservationInterests` 事件驱动唤醒、`SemanticIndexer` 自动增量向量维护，以及属性级分级/派生单元格策略/文档分块/ProcessLog 在 DataFusion 内核中的严格影子零差异 |
| **Wave 2** | **P1 入站实时推送感知**<br>**P3 决策闭环平台化** | [Push-based Ingestion](https://www.palantir.com/docs/foundry/data-connection/push-based-ingestion) · [Action Log](https://www.palantir.com/docs/foundry/action-types/action-log/index.html) · [Ontology Scenario](https://www.palantir.com/docs/foundry/ontology/overview-ontology-scenario/) | `0.5.0` | 锁定 `0.5.0`；落地 `hmac_sha256`（5 分钟防重放）+ `bearer_token` + `expires_at` + 限流 + `ingest_listener` 的业务入站监听夹具；将 `HotelTransferDecision` 迁入标准 `DecisionRecord` Interface 并扩展至 `ItineraryContinuity` / `EventTrip`（`v52`） |
| **Wave 3** | **P4 时空与双时态感知引擎** | [Time Series Sync](https://www.palantir.com/docs/foundry/time-series/overview) · [Geospatial Properties](https://www.palantir.com/docs/foundry/geospatial/overview) · [Geotemporal Series](https://www.palantir.com/docs/foundry/geospatial/geotemporal-series) · [Object Edit History](https://www.palantir.com/docs/foundry/object-edits/how-edits-applied) | `0.6.0` | 锁定 `0.6.0`；空间能力优先落在 Rust DataFusion 内核（不强依赖 PostGIS）；双时态按类型显式声明 `bitemporal: true`；航班/叫车轨迹接入 `TimeSeriesRef`+`GTSR`，地点/路况接入 `geopoint`/`geoshape`（严守 WGS84/GCJ-02 校验），补齐飞猪酒店订单迟到取消双时态验收（`v53`） |
| **Wave 4** | **P5B 多主体协同网络与规模联调** | [Interface Action Constraints](https://www.palantir.com/docs/foundry/interfaces/interface-action-type-constraints) | `0.7.0` | 锁定 `0.7.0`；`DiningReservation` 补齐 [网络契约草案](network-contract.md#订位试点的差距) 四项差距实现 `NetTableReservation`；扩展 `EigosNetwork` v2（酒店/出行承诺）与商户合成准入门禁（`v54`） |
| **Phase 2（深度落地）** | **F2 Wasm 时序直读 + 围栏订阅 + 全业务域深接** | [Time Series Functions](https://www.palantir.com/docs/foundry/time-series/using-time-series-in-functions) · [Automate Conditions](https://www.palantir.com/docs/foundry/automate/condition-objects) · [Geospatial Properties](https://www.palantir.com/docs/foundry/geospatial/overview) · [Push-based Ingestion](https://www.palantir.com/docs/foundry/data-connection/push-based-ingestion) · [Ontology Scenario](https://www.palantir.com/docs/foundry/ontology/overview-ontology-scenario/) | `0.8.0` | 锁定 `0.8.0`（Function Host `PROTOCOL=5`、`read-time-series`、地理围栏 `ChangeSubscriptions`、`09.x` 100k 压测）；发布 EIGOS `v55`：`RefreshFlightWatch` 与 `CheckDidiRideWatch` 原子落库时序/轨迹点；高德观察 `AmapQueryPoint.location` / `AmapTrafficArea.bounds` 与 `PersonalPlaceVersion.location`（`CONFIDENTIAL`）写原生显式 CRS 空间属性并提供 `findNearbyAmapPoints` / `findAmapPointsInTrafficArea` R-Tree 下推查询；新增 `EventTripDepartureDecisionPolicy` 声明式决策闭环与 `FlightWebhookFeed` / `HotelWebhookFeed`（`bitemporal: true`）/ `MerchantCallbackFeed` 标准业务入站监听与归一化 Function |

## Phase 2（EIGOS `v55` + Foundry `0.8.0`）实现边界

1. **真实业务遥测写入（P4A）**：`RefreshFlightWatch`（单一 `Flightradar24` 精确位置匹配时）在原有 Action 原子事务内写入 `FlightWatch.trackSeries`（`flight-track`、`WGS84`）与 `FlightWatch.altitudeSeries`（`flight-altitude`、`ft`）；`CheckDidiRideWatch`（观测到有效 `etaMinutes` 时）原子写入 `DidiRideWatch.etaSeries`（`didi-ride-eta`、`min`）。复用 `time_series_points` 与 `db.setOwner` 行级隔离，不破坏既有 `v50` 只读契约。
2. **原生空间属性与 Rust R-Tree 查询（P4B）**：`AmapQueryPoint.location`（`GCJ-02` `geopoint`）、`AmapTrafficArea.bounds`（`GCJ-02` `geoshape` Polygon）与 `PersonalPlaceVersion.location`（`CONFIDENTIAL` `geopoint`，通过 `AttachPersonalPlaceLocation` 挂载）全部显式声明 CRS；只读 Function `findNearbyAmapPoints` / `findAmapPointsInTrafficArea` 下推至 Rust DataFusion R-Tree 内核，跨 CRS 查询直接报错拒绝；`readAmapObservation` 与 `SavePersonalPlace` 保持 `v50` 返回契约不变。
3. **地理围栏订阅（P2 + P4B）**：通过统一 `subscribe_changes` / `list_change_subscriptions` / `cancel_change_subscription`（已纳入 MCP 构建服务白名单）声明 `geofence` 条件，仅在显式同 CRS 且当前权限可见的前后快照发生 `enter` / `exit` 边沿穿越时唤醒，且唤醒消息绝不泄露原始经纬度。
4. **`EventTrip` 声明式决策闭环（P3）**：新增 `EventTripDecision`（实现 `DecisionRecord`）、`EventTripOutcomeObservation`（实现 `DecisionOutcomeObservation`）、`EventTripDecisionStateLog`（Machinery）与 `EventTripDepartureDecisionPolicy`，并与 `ItineraryContinuityDecisionPolicy` 互斥分流（含 `EventTrip` 变更的 Scenario 交由前者处理），复盘回执通过 `confirm_decision_outcome` 闭环供后续出发评审自动召回。
5. **标准业务入站监听（P1 + P4C）**：新增 `FlightWebhookEvent`、`HotelWebhookEvent`（`bitemporal: true`）与 `MerchantCallbackEvent` 及其无副作用归一化 Function（`normalizeFlightWebhook` / `normalizeHotelWebhook` / `normalizeMerchantCallback`），所有写入继续走 `InboundListeners` → `Indexing.submitNext` 统一流水线；酒店迟到确认回执自动走 `bitemporal_backfill`，不会覆盖已生效的取消状态，同时可经 `read_as_of(validAt=T1)` 还原历史确认视图。

## 验证与授权边界

- 每期验收覆盖：`npm run check`、`npm run build`、`npm run ontology:check`、`npm test`、`npm run test:e2e:run`、`git diff --check`、容器冒烟与严格影子模式对比。
- 全部工程回归使用 `synthetic` 数据与本机隔离服务；真实供应商 Webhook 注册、真实外部写操作、PR 合并、镜像发布与生产部署均需单独明确授权。
