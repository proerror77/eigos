# 网络契约草案

二期让用户的 PA、EIGOS 和商户 agent 用同一套 Ontology 契约协作。对话可以用自然语言，承诺必须是 Interface Action，带类型化参数并返回回执。第一版草案定义在 `packages/ontology/network-contract.ts`，作为独立的 `EigosNetwork` v1 文档发布。业务定义从 v46 起固定导入 v1 为 `Net`，由 `TableCheckReservation` 实现 `NetTableReservation`。

## 依据

- Interface 描述对象类型的形状和能力。工作流面向 Interface 编写，不依赖具体实现。[Interface 概览](https://www.palantir.com/docs/foundry/interfaces/interface-overview)
- Interface 声明 Action 约束，每个实现类型把约束映射到自己类型上的具体 Action。例如 Ticket 的“创建工单”约束由 Bug 类型的“创建 Bug”满足。必需约束每个实现都要映射，可选约束可以跳过，约束沿 Interface 继承传递。约束本身不能直接调用，要先按实现映射解析，再执行具体 Action。[Interface Action 约束](https://www.palantir.com/docs/foundry/interfaces/interface-action-type-constraints)

## 契约内容（`EigosNetwork` v2）

| Interface | 属性 | Action |
| --- | --- | --- |
| `Commitment` | `state`、`termsDigest`、`expiresAt`（可选）、`receipts` | `hold`（可选）、`confirm`、`cancel`、`reconcile` |
| `TableReservation`，继承 `Commitment` | `restaurant`、`city`、`branch`（可选）、`date`、`time`、`partySize`（1–20）、`seating`（可选） | 全部继承 |
| `HotelStay`，继承 `Commitment` | `hotelName`、`city`、`checkIn`、`checkOut`、`rooms`、`guests`、`roomType`（可选）、`amountMinor`（可选）、`currency`（可选） | 全部继承 |
| `RideCommitment`，继承 `Commitment` | `originName`、`destinationName`、`city`、`pickupAt`（可选）、`vehicleClass`（可选）、`estimatedAmountMinor`（可选）、`currency`（可选） | 全部继承 |

- `state` 的取值为 `offered`、`held`、`confirmed`、`fulfilled`、`canceled`、`expired`、`unknown`。报价、保留和确认是同一对象的不同状态，不是三种对象。
- `termsDigest` 是确切条款的摘要，用户批准（`approval.termsDigest`）和每张回执都绑定它。商户要改条款，只能给出新的 `offered` 对象。
- `confirm` 需要 `approval`（批准的条款摘要和批准时间）和 `contact`。联系方式只在确认时披露，可以是 EIGOS 的转接号码。三期把 `approval` 换成 AP2 的封闭式 Checkout Mandate。
- `reconcile` 用于回复丢失之后，按原单查回结果，不重新提交。
- 回执分两种：
  - `merchant_signed`：必须带签名，验签公钥随商户的 Agent Card 发布；
  - `merchant_confirmed`、`connector_receipt`、`pa_reported`、`synthetic`：EIGOS 观察到的结果，不带签名。

  两种回执用 `anyOf` 组合，实现方可以只声明自己会产生的那一种，例如订位试点只产生 `synthetic`。发布校验无法证明对象之间 `oneOf` 互斥，所以没有用 `oneOf`。
- 可订时段查询暂不放进契约。现有两个查询 Function 的参数不同（网页渠道没有门店参数），统一的查询参数和返回结构与 A2A 扩展一起确定。

## 引用方式

导入方通过现有的 `imports` 固定版本和摘要，并指定命名空间：

```ts
imports: [{ ontology: 'EigosNetwork', version: '1', digest, namespace: 'Net', document: networkContract }]
```

导入后，内部名称变为 `NetCommitment` 和 `NetTableReservation`，继承关系和 Action 约束里的对象参数类型也一起改名。摘要不符或命名空间重复时，拒绝加载。

## 同一契约的多个实现

调用方只使用 `NetTableReservation.confirm`，由 `Actions.resolve` 按对象类型选择映射到的具体 Action：

| 供给方 | 实现类型 | `confirm` 执行什么 | 回执 |
| --- | --- | --- | --- |
| 商户有自己的 agent | 新增类型，例如 `MerchantAgentBooking` | 经 A2A 发给商户 agent | `merchant_signed` |
| TableCheck Distribution | `TableCheckReservation` | `ConfirmTableCheckReservation` | `connector_receipt`，测试为 `synthetic` |
| 都没有 | 指向 EIGOS 托管 agent 的预订类型 | 店员在托管后台确认 | `merchant_confirmed` |

为此，发布校验调整了一条规则。

- **原规则**：Interface Action 的每个对象参数都要接受该 Interface 的全部实现类型。一旦加入第二个实现，各自只接受本类型对象的 Action 就无法发布。
- **新规则**：约束中如果只有一个参数能放入实现对象本身，这个参数只需接受该实现类型；其他对象参数仍须接受全部实现。如果有两个这样的参数，无法判断哪个是选中的对象，仍按原规则检查。

执行时，`Actions.checkInput` 仍会核对每个对象引用的类型。通过实现类型调用时，如果传入其他类型的对象，调用会被拒绝。

## TableCheck 实现

`TableCheckReservation` 关联原 `RestaurantVisitOption` 和 `RestaurantSourceVenue`。准备操作记录确切供应商门店、当地日期、时间、人数和时段对应的绝对时间。确认 Action 用原条款摘要校验授权，使用 Distribution 在已批准门店锁位并提交。确认和取消分别记录外部操作，独立回查同一供应商预订。回执不完整时保留 `unknown`，用 `reconcile` 查原单。见[餐厅服务](../guides/restaurant-services.md)。

## 订位试点已对齐契约（EIGOS v54）

`tests/36-network-contract.test.ts` 与 `tests/58-dynamic-perception-wave4.test.ts` 逐项验证。`DiningReservation` 已补齐全部四处并正式实现 `NetTableReservation`：

1. 条款字段（`restaurant`、`city`、`branch`、`date`、`time`、`partySize`）与 `termsDigest`（`canonicalTermsDigest` 规范化 SHA-256）、`receipts` 已成为顶层映射属性。
2. `state` 对齐契约枚举：`offered`、`unknown`、`confirmed`、`canceled`。
3. 新增 `CancelDiningTestReservation` 映射到 `NetTableReservation.cancel`。
4. `SubmitDiningTestReservation` 接收 `approval` 与 `contact` 并校验 `approval.termsDigest`。

## A2A 扩展、JWS/Ed25519 回执验签与商户注册准入门禁

- **Agent Card 扩展**：Gateway `GET /.well-known/agent-card.json` 按 A2A v1.0 `capabilities.extensions`（`https://eigos.ai/extensions/ontology-contract/v1`）声明活跃本体固定导入的 `EigosNetwork` v2 摘要与 Interface 列表。
- **结构化 Interface Action 调用**：A2A `SendMessage` 识别 `kind: 'ontology.interface_action_call'` 数据部件，核对 `contractDigest` 与 `approval.termsDigest` 后通过既有 `Tasks` / `Actions` 治理链路解析并执行。
- **JWS/Ed25519 回执验签与审计**：`verifyCommitmentReceipt` 基于 `jose` 校验商户 JWKS 公钥源、算法白名单（`EdDSA`/`ES256`）、`exp`、`termsDigest` 与 `contractDigest`，并通过 `recordReceiptVerificationTrace` 写入只追加 `execution_trace`（`kind: 'commitment-receipt'`）。
- **商户注册准入门禁**：`RegisterMerchantAgent` 将外部商户初始标记为 `pending_verification`（`routable: false`）；`VerifyMerchantAgentAdmission` 拉取商户 Agent Card 核对 `EigosNetwork` v2 摘要，并用 synthetic 数据依次跑通 `hold` → `confirm` → `cancel` → `reconcile` 并逐张验签回执，全部通过才转为 `verified`（`routable: true`），否则标记 `rejected` 并拒绝路由 `MerchantAgentBooking`。
- **仍留待三期**：AP2 封闭式 Checkout Mandate 授权凭证替换现行 `approval` 结构。
