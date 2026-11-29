# 即时配送服务

EIGOS 通过统一的即时配送领域模型发布 [淘宝闪购](taobao-instant-delivery.md) 和 [盒马](hema.md)。两家共用供应商中立的 Interface（`LocalDeliveryInquiry`、`LocalDeliveryCartEditing`、`LocalDeliveryOrdering`）与统一领域对象（`LocalDeliverySearch`、`LocalDeliveryCartChange`、`LocalDeliveryCheckout`、`LocalDeliveryOrder`，归属 `LocalDelivery` TypeGroup，由 `provider` 与 `channel` 区分），同时保持各自独立的账号绑定、来源权限、配送地址、交易审批与供应商限额。闪购搜索中出现的盒马门店商品归属于闪购商品目录和订单。

## 安装本机 MCP

从 [dsh-waimai](https://github.com/vb2250158/dsh-waimai) 下载并固定提交 `006f3e06df22cb01b6baf6627f9ca09dd46a6777`（0.9.1）。源码目录运行 `npm install --ignore-scripts --no-audit --no-fund`。建议为两个服务各自启动一个回环实例，使用独立端口、私有状态目录和令牌文件。扫码、短信验证码、地址和支付凭据都在对应的私有页面完成。 [独立 MCP 说明](https://github.com/vb2250158/dsh-waimai/blob/006f3e06df22cb01b6baf6627f9ca09dd46a6777/docs/standalone-mcp.md)

- 在每个实例的 `/mcp` 用公开令牌调用 `list_connections`，取出对应平台的 `accountRef`。
- EIGOS Gateway 和 Worker 必须与相应的 dsh-waimai `/host` 处在同一网络命名空间。各自设置下列文件，文件权限为 `0600`，由运行进程的账号持有。每个文件只接受对应服务的记录。
- 发布定义后，向实际使用者分别授予服务来源、Action、Function、结果对象和关系可见权限。槽位未配置或失效时，对应服务返回授权错误。
- `tokenSha256` 对去掉首尾空白的私有 Host 令牌计算。绑定文件只保存令牌路径和指纹。绑定内容、供应商账号、通讯录联系人和收银台凭据保存在对应本机私有目录。

| 服务 | 独立配置 | 来源权限 |
| --- | --- | --- |
| 淘宝闪购 | `EIGOS_TAOBAO_INSTANT_DELIVERY_CONNECTION_FILE` | `Eigos/source/TaobaoInstantDelivery` |
| 盒马 | `EIGOS_HEMA_CONNECTION_FILE` | `Eigos/source/Hema` |

## 常用地点与实际收货地址

在用户明确要求记住地址时，调用 `SavePersonalPlace` 保存用户确认的「家」或「公司」。从 Ontology 查询 `PersonalPlace` 可取得该地点的引用和当前版本。首次保存传 `expectedRevision: 0`，更换地址传当前版本。地址保存在不可变的 `PersonalPlaceVersion`。更换地址时切换 `currentVersion`，旧版本和旧绑定留作历史。新版本需要重新确认对应的供应商地址。个人地点按 owner 隔离。Agent 可读取角色和引用来做配送查询。详细地址、供应商地址列表和保存或绑定操作需要符合[模型数据出境](model-egress.md)的机密数据权限，也可由已授权 PA 直接调用。更换地址沿个人地点与版本的关系执行。

`listTaobaoInstantDeliveryAddresses` 和 `listHemaDeliveryAddresses` 读取已授权账号的地址、标签和当前选择。用户核对后，使用 `BindTaobaoInstantDeliveryAddress` 或 `BindHemaDeliveryAddress`，传地点引用、当前版本及所选 `addressKey`。Action 将当时的常用地点版本与供应商地址快照建立 `PersonalDeliveryAddress` Link（`PersonalPlaceVersion.deliveryAddresses` ↔ `ProviderDeliveryAddress.personalPlaceVersions`）。绑定不会修改供应商账号里的默认地址。

闪购和盒马统一通过 `LocalDeliveryInquiry.searchAt`（实现类型 `LocalDeliverySearch`，`provider` 为 `TaobaoInstantDelivery` 或 `Hema`）发起带地址查询。送到家或公司时传 `destination: { source: "personal", place: <地点引用> }`。用户要用平台当前收货地址时传 `destination: { source: "selected" }`。搜索前后校验当前供应商地址。使用个人地点时，当前选择必须匹配已确认的 Link。用 `readLocalDeliveryAddressedSearch` 读取查询结果和 `deliveryAddress`。搜索通过 `deliveryAddress` 与 `personalPlaceVersion` Link 记录实际使用的供应商地址和对应的常用地点版本，不再在属性中重复保存伪外键。结算独立记录 `deliveryAddress` Link，沿原搜索结算时同时记录 `personalPlaceVersion` Link；原单沿 `checkout` 回查这两个 Link。结算会按 owner、供应商、绑定、渠道、门店及购物车修订找回已记录的购物车变更。唯一匹配时沿用原搜索和地址版本，多个候选时要求提供原购物车变更引用。独立结算也直接关联实际采用的供应商地址。地址变化时重新查询。

「我附近」由原 PA 提供任务内定位，「家附近」使用 `searchNearbyPersonalPlace`。若想配送到当前位置，先在对应平台确认实际收货地址。现有 `LocalDeliveryInquiry.search` 调用继续使用供应商当前地址。 [地图与天气](maps-and-weather.md) · [Interface Action 约束](https://www.palantir.com/docs/foundry/interfaces/interface-action-type-constraints)

## 已确认结果和自动回查

统一领域对象链为 `LocalDeliverySearch` → `LocalDeliveryCartChange` → `LocalDeliveryCheckout` → `LocalDeliveryOrder`（经由 `LocalDeliverySearchCart`、`LocalDeliveryCartCheckout`、`LocalDeliveryCheckoutOrder`），每条记录均保存 `provider`、`channel` 与 `bindingId`。购物车变更或结算能带上原对象引用时，Action 会校验同一供应商、绑定、商品或购物车版本后建立关联。来源已确认该次供应商订单后才建立原单对象。网络中断仅核对原单，未确认的状态继续保留。

`LocalDeliveryOrdering` 将供应商特有的可选操作声明为可选 Interface Action（`required: false`）：淘宝闪购的 `pay`（`PayTaobaoInstantDeliveryOrder`）和盒马的 `selectWindow`（`SelectHemaDeliveryWindow`）。

下单 Action（`SubmitLocalDeliveryOrder`）会在记录原派发的同一事务登记对应的只读回查（`RefreshLocalDeliveryOrder`），按原单 `provider` 严格校验对应来源权限和绑定。首次约一分钟后读取，正常每五分钟继续，暂时读不到则退避，默认最长四小时。已支付的订单仍会跟踪配送，明确送达、取消或关闭后结束。可通过 `StopLocalDeliveryOrderObservation` 停止观察。 [持续关注](continuous-observation.md)

通过 `complete_with_action` 的原 PA 任务执行购物车变更、下单与付款时，回传 `{ "decision": "approve", "termsDigest": "原请求摘要" }` 前需向用户展示并确认对应条款。每次交易授权分别取得、绑定原账号和原金额。取消、退款和独立运单轨迹在 dsh-waimai 0.9.1 中没有可调用接口。 [Function-backed Actions](https://www.palantir.com/docs/foundry/action-types/function-actions-overview) · [Link Types](https://www.palantir.com/docs/foundry/object-link-types/create-link-type) · [Machinery](https://www.palantir.com/docs/foundry/machinery/core-concepts) · [Automate](https://www.palantir.com/docs/foundry/automate/overview)

物流观察的开始、完成、停止、超时和来源不可用沿结算的 `observationLogs`（`LocalDeliveryCheckoutObservationLog`）查询。结算状态（`LocalDeliveryCheckoutStateLog`）和原单物流状态（`LocalDeliveryOrderFulfillmentLog`）各自保留 Machinery 过程日志。
