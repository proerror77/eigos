# 高德出行观察

每次查询通过已发布的 Interface Action，返回一个可读回的观察对象。高德只接收查询请求。EIGOS 保存实际输入、观察时间和结果摘要，并用 Link 连接起终点、区域与结果。

| Interface Action | 实现 | 关联 |
| --- | --- | --- |
| `MapAddressResolution.geocode` | `ResolveAmapAddress` | 观察记录关联高德返回的候选 `Location`（`AmapQueryPoint`） |
| `MapRoutePlanning.plan` | `PlanAmapRoute` | 观察记录关联起点、终点（`Location`）和各条路线方案 |
| `MapDistanceMeasurement.measure` | `MeasureAmapDistances` | 观察记录关联共同终点（`Location`）和各条测距结果，每条结果关联其原始起点 |
| `MapTrafficInspection.inspect` | `InspectAmapTraffic` | 观察记录关联矩形查询区域（`AmapTrafficArea`） |
| `DrivingEstimate.observe` | `ObserveAmapDrivingTime` | `AmapDrivingEstimate` 实现 `DrivingEstimate`，关联起终点 `AmapQueryPoint` |

调用后用 `readAmapObservation` 读回同一引用。`complete_with_action` 可把 Action 返回值绑定到 `observation`。`AmapQueryPoint` 使用统一 `Coordinates`（`{ lat, lng }`）与 `coordinateSystem: "gcj02"` 并实现 `Location` Interface，与滴滴 `Place` 共用多态地点查询。有多个地址候选时先由用户选择一个。规划、测距和 `ObserveAmapDrivingTime` 可直接引用这个 `AmapQueryPoint`（或带显式 `gcj02`/`wgs84` 坐标系的 `Location`），或传入显式 GCJ-02 坐标 `{ lat, lng, coordinateSystem: "gcj02" }`。公交路线要求两端的高德城市代码，例如上海 021。行政区代码可选，两种代码均可来自地址解析。所有 `Amap*` 对象类型归入 `Maps` TypeGroup。

这组 Action 使用现有高德 Web 服务凭据。路线使用路径规划 2.0，测距支持直线、驾车和步行，路况是对角线在 10 公里内的矩形区域。读回保留米、秒、观察时间和来源摘要。已有的地图 MCP Function 可以继续单独调用。[高德 Web 服务](https://lbs.amap.com/api/webservice/summary) · [路径规划 2.0](https://lbs.amap.com/api/webservice/guide/api/newroute) · [测距](https://lbs.amap.com/api/webservice/guide/api/direction/#distance) · [交通态势](https://lbs.amap.com/api/webservice/guide/api-advanced/traffic-situation-inquiry)

受邀账号需要独立的地图业务授权。激活包含这四个 Action 的 Ontology 后，可由管理角色运行 `npm run account -- grant-amap-observations` 明确开通。共享高德连接使用已有有效期和账号验证。底层建模沿用 [Function-backed Actions](https://www.palantir.com/docs/foundry/action-types/function-actions-overview)、[Interface Link](https://www.palantir.com/docs/foundry/interfaces/interface-link-types-overview) 和 [Link Types](https://www.palantir.com/docs/foundry/object-link-types/create-link-type)。

## 高德打车估价

以乘客本人的高德账号申请 Web 服务 Key。Gateway 和 Worker 使用 `EIGOS_AMAP_RIDE_CONNECTION_FILE` 指向单独的私有连接文件，格式沿用高德地图连接的 `owner`、`active`、`expiresAt`、`keyFile` 和 `keySha256`。发布后可以用 `npm run account -- grant-amap-ride <owner|email>` 给已批准的乘客账号授权。绑定与授权均按账号验证。 [创建 Web 服务 Key](https://developer.amap.com/api/webservice/create-project-and-key) · [高德打车 MCP](https://developer.amap.com/api/skill/ready-to-use/amap-ride-hailing-skill)

用 `complete_with_action` 调用 `RidePlanInquiry.estimate`，实现类型为 `AmapRidePlan`。输入 `origin`、`originCity`、`destination`、`destinationCity`，城市使用行政区全称。读回用 `readAmapRideEstimate`，结果参数为 `plan`。高德返回多候选时展示候选名称和地址，请用户给出具体地点后重新询价。报价金额以人民币分保存，展示时使用供应商给出的价格区间以及观察时间。同一个 `requestId` 读回同一次观察，重新询价使用新的请求 ID。

该 Action 使用 `get_taxi_service` 做行前询价，读取有效规划的实际起终点和车型价格，保存来源类型和观察时间。供应商的确认令牌不会进入可读结果。 [高德打车工具契约](https://github.com/AMap-Web/amap-ride-hailing-skill/blob/main/references/tool-contracts.md) · [Interface Action 约束](https://www.palantir.com/docs/foundry/interfaces/interface-action-type-constraints) · [Function-backed Actions](https://www.palantir.com/docs/foundry/action-types/function-actions-overview)
