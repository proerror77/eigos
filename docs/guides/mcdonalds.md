# 麦当劳中国 MCP 接入指南

EIGOS 通过 PA 本机模式接入麦当劳中国官方 MCP（`https://mcp.mcd.cn`）。个人 MCP Token 保存在 PA 本机，不进入 EIGOS 服务端；EIGOS 发布统一的 `McDonalds` Ontology 来源、对象、关系、Function、Action 与 Machinery 状态日志，沿既有 `pa-request` / `respond_to_task` 续接执行。设计参考 [Palantir Ontology MCP](https://www.palantir.com/docs/foundry/ontology-mcp)、[External Functions](https://www.palantir.com/docs/foundry/data-connection/external-functions)、[Function-backed Actions](https://www.palantir.com/docs/foundry/action-types/function-actions-overview)、[Link Types](https://www.palantir.com/docs/foundry/object-link-types/create-link-type) 与 [Machinery](https://www.palantir.com/docs/foundry/machinery/core-concepts)。

## 能力与 Ontology 入口

| Ontology 入口 | 麦当劳官方 MCP 工具 | 说明 |
| --- | --- | --- |
| `readMcDonaldsCampaigns` | `campaign-calendar` | 查询指定日期或当前月营销活动日历 |
| `listMcDonaldsAvailableCoupons` | `available-coupons` | 查询当前可领麦麦省优惠券 |
| `listMcDonaldsMyCoupons` | `query-my-coupons` | 查询账号已持有的优惠券 |
| `listMcDonaldsStoreCoupons` | `query-store-coupons` | 查询指定麦乐送门店可用优惠券 |
| `listMcDonaldsNutritionFoods` | `list-nutrition-foods` | 查询官方餐品营养成分数据 |
| `listMcDonaldsDeliveryAddresses` | `delivery-query-addresses` | 读取麦乐送收餐地址（手机号留在 PA 本机） |
| `listMcDonaldsDeliveryStores` | `delivery-query-stores` | 按 `addressId` 查询可配送门店的 `storeCode` 与 `beCode` |
| `listMcDonaldsMeals`、`readMcDonaldsMealDetail` | `query-meals`、`query-meal-detail` | 查询麦乐送门店菜单、商品编码及可选配料/套餐组成 |
| `listMcDonaldsOrders` | `order-list` | 查询账号近期非商城历史订单 |
| `ClaimMcDonaldsCoupons`、`readMcDonaldsCouponClaim` | `auto-bind-coupons` | 经 PA 人工明确确认后一键领券并记录 `McDonaldsCouponClaim` |
| `PreviewMcDonaldsDelivery` | `calculate-price` | 调用官方麦乐送价格试算（含配送费与打包费），核对门店与商品后记录 `McDonaldsDeliveryOrder` 预览及 `McDonaldsStore` 关联 |
| `SubmitMcDonaldsDelivery` | `create-order` | 在原任务经 PA 复核预览、二次校验价格后提交一次订单；支付链接留在 PA 本机 |
| `readMcDonaldsDelivery`、`readMcDonaldsDeliveryStatus`、`RefreshMcDonaldsDeliveryStatus` | `query-order` | 读取原订单详情或回查官方状态，沿 `McDonaldsDeliveryOrderStateLog` 单向推进状态 |

## PA 本机配置与运行

1. 前往 [麦当劳 MCP 开放平台](https://open.mcd.cn/mcp) 登录中国大陆手机号并激活获取个人 **MCP Token**。
2. 在 EIGOS 发布端授予对应 owner `McDonalds` 来源、相关 Function/Action 及 `McDonaldsDeliveryOrder`、`McDonaldsStore`、`McDonaldsCouponClaim` 与 Link 的权限。
3. 在 PA 终端加载以下环境变量（`0600` 私有配置，勿提交到仓库）：

| 变量 | 取值 |
| --- | --- |
| `EIGOS_PA_URL`、`EIGOS_PA_TOKEN` | PA 已配置的 EIGOS HTTPS 地址及原 owner 令牌 |
| `MCD_MCP_TOKEN` | 麦当劳开放平台获取的个人 MCP Token |
| `EIGOS_MCDONALDS_PA_CONNECTION` | 本次 PA 安装的稳定随机 64 位十六进制 ID |
| `EIGOS_MCDONALDS_PA_DIRECTORY` | 由原 PA 用户持有的私有绝对目录（`0700`） |

构建后在 PA 终端处理等待中的任务：

```sh
# 只读查询、价格试算预览与订单状态回查
node dist/scripts/mcdonalds-pa.js TASK_ID

# 领券确认（交互输入「确认领券」）
node dist/scripts/mcdonalds-pa.js TASK_ID --confirm-coupons

# 麦乐送下单确认（展示门店、地址、餐品、配送费与应付金额，输入「确认下单」）
node dist/scripts/mcdonalds-pa.js TASK_ID --confirm-order
```

## 安全与幂等边界

- **凭据与隐私边界**：`MCD_MCP_TOKEN`、优惠券凭证、收餐手机号及官方支付链接（仅接受 `https://*.mcd.cn` / `https://*.mcdonalds.com.cn`）全部留在 PA 本机，不写入 EIGOS 数据库或任务结果。
- **单次派发与未知结果保护**：下单和领券前，PA 先在私有目录以 `O_EXCL`（`wx`）写入 `.dispatched` 锁文件再调用远端工具。回执丢失时拒绝自动重试；EIGOS 回传丢失时重放本地已落盘的同一回执。
- **价格漂移拦截**：确认下单后提交前自动复算一次 `calculate-price`，报价变化或超时则中止下单并返回 `changed`；若下单后实际金额与预览不符，保留原单号并标记为 `price_changed`，同时隐藏支付链接。
- **状态单调推进**：`RefreshMcDonaldsDeliveryStatus` 仅允许沿 `McDonaldsDeliveryOrderStateLog` 声明的有效状态边前进，乱序或迟到回报不会倒退状态。
