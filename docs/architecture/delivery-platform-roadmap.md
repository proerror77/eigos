# 商业交付底座架构与演进路线（数据管线、跨层治理、AI FDE 与 Apollo）

本文承接 [Ontology 架构](ontology.md)、[Palantir 对标计划](palantir-parity.md) 与 [动态感知本体演进蓝图](dynamic-perception-ontology.md)，补充 EIGOS / MDN Foundry / MandoForge 生态从“中段业务执行引擎”迈向“可重复交付给第二个及更多客户”的四块核心底座：**上游数据工程与血缘（D1）**、**跨层变更联合验收（D2）**、**受治理的 AI FDE 实施闭环（D3）**，以及**多客户解决方案打包与 Apollo 持续运维（D4）**。

设计原则沿用项目约束：复用既有发布模型、权限体系、查询内核、Wasmtime 函数宿主与索引事务，不新增平行引擎或领域专用运行协议；每项能力均明确 Palantir 官方对标依据与当前实现边界。

## 一、现状盘点：基于 Foundry `0.9.0` 的可复用底座与真实缺口

截至 2026-11-29，MDN Foundry 已演进至 `0.9.0`（`c2991173`，EIGOS v62 接入分支 `feat/palantir-shared-graph-incremental-projection` / `bbbaf74d`；`origin/main` 为 `0.8.1` / `c84a150`）。平台中段能力（含组织共享图谱与增量投影）已超出早期评估基线，但上游数据加工、跨组件发布验收与下游多客户交付仍为主要瓶颈。

| 能力域 | Foundry `0.9.0` / EIGOS 已有底座（直接复用） | 当前真实缺口（本路线补齐） |
| --- | --- | --- |
| **数据接入与连接** | `Indexing`（批/流事务、monotonic offset、幂等与重试）、`InboundListeners`（Webhook HMAC/Bearer、限流、`dead_letter`、`submitStreamBatch`）、`ComponentSourceEgress` / `Secrets` / `OAuth`（DNS-pinned 出站策略与凭据引用） | 通用来源登记（文件与关系型数据库）、Schema 探测、全量/增量水位与可重放输入版本（Input Snapshot） |
| **数据加工 / Pipeline Builder** | Wasmtime `ComponentFunctions`（`eigos:function/handler@0.2.0`、SHA-256 组件存储与资源上限）、Rust DataFusion Query Kernel、增量投影、发布 `dataSource` 映射 | 多步声明式/函数转换管线 DAG、构建记录（Build Run）、Data Expectations 质量断言、**行级坏数据隔离（Quarantine）**与局部重跑 |
| **组织隔离、血缘与实体归并** | `Organizations`（`org:<id>` 与 `shared:public` 作用域、`admin`/`editor`/`viewer` 角色、`ScenarioScopeContext`）、`EntityResolution`（`entity_bindings` 与不可变绑定历史）、`edit_history` / `link_history` / `change_commits`、`Materializations`、`replay-check`、90 天 Parquet 归档 | “来源行/字段 → 转换版本 → 输出字段 → Ontology 属性 → 下游 Function/Rule/Agent/UI”的字段级血缘、影响分析与定向重算 |
| **跨层分支与发布治理** | Ontology 定义分支、候选投影、指纹审阅失效、`rebase`、`catchUp`、显式迁移校验、`release-evaluation` 同步门禁 | 覆盖管线 + Ontology + Wasm 组件 + Agent 配置 + 应用的 **Candidate Bundle 清单**、异步评测回执校验、固定历史样本新旧结果对比 |
| **AI FDE 与 AIP 运营** | `ExecutionTrace`（`taskId`/`requestId` 因果链、授权/模型/出站/Action 证据）、`ModelEgress` 策略、`eval:agent` 本体差量评估 | 面向独立 Foundry 的 AI FDE 实施工具集（受治理采样 → 生成管线/映射草案 → 预览对比 → 提交分支提案）、MandoForge Run ID 与 Foundry Trace 贯通、版本化评测集与发布门槛 |
| **产品打包与 Apollo 运维** | `ontology-packages`、`installation` 清单（`ontology-installation-v1`）、`deploy.mjs`（固定 SHA-256 归档、单客户 `dev→staging→prod` 晋级、目标锁、VM/ACK 适配、`verify` / `recover`） | 解决方案参数化与客户覆盖项（可向两个独立客户安装同一行业包）、跨客户 Fleet Registry（期望版本、上报版本、健康态、Release Channels、暂停晋级与召回标记） |

## 二、关键架构决策与边界修正

在把外部分析落为工程方案时，明确以下六条硬边界，防止引入平行架构或低估底层契约冲突：

1. **坏数据行级隔离必须位于 `Indexing` 之前**
   - 现有 `Indexing.submit` / `submitNext` 对每批最多 1000 行执行整批原子入库，任何行级校验失败都会使整个事务进入 `failed` 并阻塞同一 stream 的后续 offset（见 [来源索引指南](../guides/indexing.md)）。
   - 因此，**行级隔离（`quarantined_rows`）必须在 Pipeline Build & Expectation 阶段完成**：通过断言的合格行才进入 `Indexing.submitNext`；缺主键、类型非法或断言失败的行写入隔离表，记录 `buildId`、`inputSnapshotId`、`rowLocator`、`reason` 与继承密级，修复规则或输入后仅重放受影响行，不破坏 `Indexing` 的顺序幂等语义。
2. **转换算子复用 DataFusion + Wasmtime，不另建第三套计算引擎**
   - 第一版不建设拖拽画布，也不在 Node/PostgreSQL 中手写通用分布式 Join 引擎。
   - 表级算子（过滤、标准化、Join、去重、拆分）优先复用现有 Rust **DataFusion** 执行引擎对输入快照（CSV/Parquet/只读数据库抽取）求值；复杂领域清洗逻辑调用已发布的 **Wasm Component Function**（复用 F1 宿主与资源限额）；构建元数据、断言结果与血缘边持久化在 Foundry PostgreSQL。
   - 身份合并必须写入并查询现有 `EntityResolution`（见 [跨来源实体身份](../guides/entity-resolution.md)），禁止建立第二套主键归并表。
3. **跨层验收采用“异步评测回执 + 同步门禁校验”，并升级主键为 Candidate Bundle**
   - Foundry 现有的 `requireReleaseEvaluation` 在数据库激活事务内**同步**执行 `bindings.evaluateRelease(model)`，且 `release_evaluation_receipts` 以单个 Ontology `release` 摘要为主键。
   - 因此不能把耗时的管线试跑、历史样本对比或 LLM Agent 回归直接塞进激活事务；也不能只绑定 Ontology `release`（否则管线版本或 Agent 配置变更不会使旧回执失效）。
   - 正确契约：引入不可变的 **Candidate Bundle Manifest**，其摘要覆盖 `{ ontologyRelease, pipelineBuildDigest, componentDigests, agentConfigDigest, solutionConfigDigest, projectionFingerprint }`；异步评测器完成管线样本 diff 与 Agent 回归后写入持久化回执，`merge` / 激活前的同步门禁只核验对应 Bundle 摘要下的必需回执是否全部有效且未过期。
4. **数据集、预览与失败行的权限必须严格继承密级、Owner 隔离与 `Organizations` 作用域**
   - 所有输入快照、中间产物、预览输出与 `quarantined_rows` 均强制纳入 owner 隔离（含 Foundry `0.9.0` 的 `org:<id>` 组织作用域与 `admin`/`editor`/`viewer` 角色边界）以及 `Classification`（`PUBLIC / INTERNAL / CONFIDENTIAL / RESTRICTED` + `compartments`）。
   - 多来源 Join 产出物自动计算密级上界（最高敏感度 + compartments 并集）；读取失败行须同时满足对应数据源的 `read_source` 与密级许可，修复重放须具备组织 `editor`/`admin`（或私有 owner 本人）及 `ingest_source` 权限。
   - AI FDE 读取原始样本前必须经过受治理的采样/脱敏接口并受 `ModelEgress` 策略审计，严禁绕过策略直接访问原始文件或数据库。
5. **Apollo 演进拆分为“客户回执协议 + Fleet Registry”，不把单机 `deploy.mjs` 硬改成巨石控制器**
   - 现有 `deploy.mjs` 按单客户单条晋级链（本地 SQLite + SSH/K8s adapter）设计。
   - 最小 Apollo 扩展不破坏现有推模式执行器，而是增加两层：
     - **安装状态回执（Spoke Report）**：每个客户环境暴露只读签名快照（`installationId`、`solutionVersion`、`foundryVersion`、`ontologyRelease`、`pipelineDigest`、`healthStatus`、`lastVerifiedAt`、`blockedReason`）；
     - **Fleet Registry（Hub 目录）**：维护各环境订阅的 Release Channel（`dev` / `rc` / `release`）、期望版本、兼容矩阵与召回/暂停标记（`paused` / `recalled`），按单客户生成与审核 `deploy.mjs plan`，支持不同客户安全停留在不同版本。
6. **存储策略延迟重资产决策**
   - 第一版不强行自建湖仓：文件输入按内容摘要固化快照并记录来源元数据；客户已有数仓优先保留原位查询或增量抽取，由 Foundry 统一登记输入版本、构建记录、质量断言与投影结果。仅在来源不可重放、合规留存或吞吐成为实测瓶颈时，再为特定来源引入独立快照存储。

## 三、多仓职责边界

| 仓库 / 角色 | 拥有职责 | 不负责什么 | 首个验收问题 |
| --- | --- | --- | --- |
| **MDN Foundry（通用平台）** | 来源登记与输入版本、声明式/Wasm 转换构建（DataFusion 算子）、Data Expectations 与行级隔离、字段级血缘与影响分析、Candidate Bundle 联合门禁、Apollo Fleet Registry 与 Release Channel | 客户行业词汇、特定业务身份裁决、LLM 对话编排 | 工程师仅通过 API / CLI，能否完成新来源接入、定位 3 条坏行、修复重跑并证明既有 `user_wins` 人工编辑未被覆盖？ |
| **MandoForge / AIP（Agent 平台）** | AI FDE 交互与受限工具范围、模型与 Harness 调度、管线/映射/本体提案生成、版本化 Eval 套件、Agent Run 与 Foundry `execution_trace` 跨系统关联 | 直接绕过分支写生产数据、自行保存第二份 Ontology 状态 | 将脱敏样本与业务目标交给 Agent（不提供原同步脚本），它能否提出可运行管线与映射、标出歧义交人确认，并用保留样本验证？ |
| **客户 Solution（如 EIGOS / MDNCompany / 客户 B）** | 领域对象/Interface/Action 定义、业务身份规则、来源参数与凭据绑定、SOP、可复用界面配置、领域回归评测集 | 通用管线执行器、跨客户部署调度 | 能否清晰界定该客户的“客户”“订单”“完成”语义，并用可复现样本独立验收？ |
| **Apollo 控制面（部署控制器 + Fleet Registry）** | 消费 Candidate Bundle 与联合验收回执、管理多客户环境清单、Release Channels、期望/实际版本漂移、健康观察、暂停晋级与恢复核验 | 数据库内部业务对账、外部供应商资金/订单补偿 | 两个客户运行不同版本时，能否一眼看清各自所处版本、阻断原因，且仅升级其中一个而不影响另一个？ |

### 存量部署纳管与客户业务安装

交付先覆盖已经运行的系统。运维方报告的首批盘点范围包括香港服务器、本地运行环境和东京 EIGOS。地点仅作为发现线索；每处的用途、客户归属、安装数量与运行版本待现场核验。盘点期间维持现有服务，差异可以登记，升级另行立项。客户名称、主机地址、凭据和现场回执放在受控运维目录，本文只规定结构。

| 管理对象 | 权威记录与负责人 | 生命周期 |
| --- | --- | --- |
| 平台环境 | MDN 运维维护稳定的环境 ID、运行位置、托管方、隔离边界、用途和负责人 | 创建、迁移、退役；主机迁移保留环境历史 |
| Ontology 产品与版本 | 领域维护方登记稳定产品 ID、定义源仓库、维护项目、负责人、发行摘要、父版本和依赖；分别标记内部产品、可复用行业包、客户专有扩展 | 基于既有发布建立候选、审阅和迁移；有共同来源的变体先核对差异与归属，再决定哪些变更回流共享包 |
| Solution 发行 | Solution 团队发布可复用清单，引用已验 Foundry、Ontology、Function 与应用版本、制品摘要及迁移条件 | 一次发布可供多套安装采用；沿用 D2 候选与评测回执 |
| 客户业务安装 | 实施方为每次安装分配 ID，关联环境、客户或内部使用方、目标 Ontology、发行、输入映射、权限组、客户扩展与维护窗口 | 安装、绑定、业务验收、升级；同一平台允许多个安装，各安装的访问与数据隔离须单独验证 |
| 现场状态和计划 | 现场适配器上报实况，Fleet 对比安装的目标与实况，环境负责人批准生产执行 | 沿用部署器计划、核验及恢复记录；平台部署与业务安装分别记录结果 |

**D1 先纳管存量。** 逐处枚举平台和业务安装，确认数据与定义归属，区分开发副本、共享产品、客户派生版本及生产实例。分别记录实际 Foundry 版本、Solution 制品摘要、活跃 Ontology 发布、投影指纹和最近核验时间。以运行实例和安装回执为依据。无法读取、回执过期或无法匹配制品时标为未知并保留原因。对已知版本区分已批准的固定版本、待升级与意外漂移。首次登记不得自动将当前版本认定为批准基线。D1 验收覆盖上述三个地点：每个发现项有负责人或待认领状态，每个版本值有证据或明确缺口。

**D2 至 D4 完成客户交付。** D2 关联业务包、平台兼容范围、客户扩展与联合验收回执；D3 的实施方在客户授权范围内完成输入映射、权限配置和业务用例验收；D4 在既有业务安装上推进升级，保留客户绑定、人工编辑和批准的版本例外。发行方管理版本与通道，现场决定升级窗口。共享包、内部自用包和客户专有扩展由各自维护方发布，客户配置留在安装侧。

**独立验收两类变化。** 在同一隔离测试平台安装 A、B 两份业务方案，验证数据与权限隔离，仅更新 B 的 Ontology 与应用，核对 A 的版本及业务结果；另在独立环境演练平台升级失败，恢复数据库、安装状态与代码，记录实际影响范围。若多个安装共用平台，平台升级计划须列出全部受影响安装及其兼容结果。客户要求独占基础设施时采用单独平台环境。

参考 [Apollo 环境与计划](https://www.palantir.com/docs/apollo/core/how-apollo-works)、[Foundry DevOps 产品与安装](https://www.palantir.com/docs/foundry/devops/core-concepts)、[Marketplace 安装与输入绑定](https://www.palantir.com/docs/foundry/marketplace/install-product)。

## 四、四阶段演进路线（D1–D4）与 Palantir 对标依据

本路线作为商业化交付主线，与 [路线图](roadmap.md) 中的中段引擎深化线（查询内核 C5–C6、Scenarios S2–S4、Machinery M2–M3）保持正交：优先打通 D1–D4 端到端交付闭环，中段其余深化项与传统 ML ModelOps 按客户场景和容量实测按需触发。

| 阶段 | 核心交付 | Palantir 官方依据 | 复用与接缝 | 完成门槛（达到后再进下一阶段） |
| --- | --- | --- | --- | --- |
| **D1：最小数据管线 + Fleet 状态清单**（详见 [D1 实施方案](plans/delivery-d1-pipeline-fleet.md)） | 1. **Foundry**：来源登记（先支持 CSV/Parquet 文件与 PostgreSQL 只读库）、不可变输入快照（Input Snapshot）、多步转换定义（过滤/标准化/Join/去重/拆分 + Wasm 清洗）、构建记录（Build Run）、Data Expectations 断言、行级隔离表（`quarantined_rows`）与局部重放。<br>2. **血缘**：记录“输入快照字段 → 转换版本 → 输出列 → Ontology 属性”血缘边。<br>3. **Apollo（并行）**：两个独立安装的只读回执上报与 Fleet Registry（期望版本、上报版本、最后健康时间、阻断原因）。 | [Data Connection](https://www.palantir.com/docs/foundry/data-connection/overview) · [Pipeline Builder](https://www.palantir.com/docs/foundry/pipeline-builder/overview) · [Data Expectations](https://www.palantir.com/docs/foundry/data-expectations/overview) · [Apollo Environments](https://www.palantir.com/docs/apollo/core/overview) | 算子走 DataFusion + F1 Wasmtime；合格输出走 `Indexing.submitNext`；实体归并走 `EntityResolution`；权限覆盖样本、中间结果与 `quarantined_rows`（兼容 `org:<id>`） | 100 行测试输入可逐行解释去向（如 93 对象 + 4 身份归并 + 3 行隔离）；同批重跑幂等无重复；权限阻止越权读原始样本与隔离行；Fleet 清单准确展示两套独立安装的实时版本与健康态 |
| **D2：跨层候选清单与变更联合验收** | 1. 引入 **Candidate Bundle Manifest**，关联管线构建版本、Ontology 候选分支、Wasm 组件、Agent 配置与应用依赖。<br>2. 基于 D1 血缘图实现**影响分析**：修改来源字段或语义时，自动列出受影响的映射、属性、Function、Rule、Agent 用例与界面。<br>3. 固定历史样本双跑对比（旧版 vs 候选版差量视图）与异步评测回执入库；升级 `requireReleaseEvaluation` 同步门禁校验 Bundle 回执。 | [Global Branching](https://www.palantir.com/docs/foundry/global-branching/overview) · [Branching Ontology](https://www.palantir.com/docs/foundry/ontologies/branching-ontology) · [Ontology Edits Evals](https://www.palantir.com/docs/foundry/aip-evals/ontology-edits) | 复用 `Governance` 候选投影、指纹审阅失效、`catchUp` 与显式迁移校验；不另起审批引擎 | 修改某个字段含义（即使字段名与类型未变，如 `ETA` 改义），提案能列出受影响查询与规则、展示新旧业务判定差异、阻断未通过评测的候选；激活后既有 `user_wins` 人工编辑完整保留 |
| **D3：AI FDE 实施闭环与 AIP 运营贯通** | 1. **MandoForge**：为 AI FDE 开放受限工具（读脱敏样本、探测 Schema、生成声明式转换与映射、触发候选试跑、解释差异、提交分支提案），严禁默认直写主干。<br>2. **AIP 追踪与门禁**：打通 MandoForge `agentRunId` 与 Foundry `execution_trace` 及上游 `buildId`；接入版本化 Eval 套件，评测回退直接阻断 Candidate Bundle 晋级。 | [AI FDE](https://www.palantir.com/docs/foundry/ai-fde) · [AIP Observability Trace View](https://www.palantir.com/docs/foundry/aip-observability/trace-view) · [Workflow Lineage Security](https://www.palantir.com/docs/foundry/workflow-lineage/manage-security) | 复用 `ModelEgress`、`ExecutionTrace` 与 `eval:agent` 本体差量评分器 | 向 AI FDE 提供一份未见过的脱敏 CRM 样本与业务目标（不提供原脚本）：能生成可运行的转换与映射提案、显式列出业务歧义待人确认、在保留样本上通过校验；单次 Agent Run 可追溯至具体授权、Action、业务对象与来源构建 |
| **D4：多客户 Solution 打包与 Apollo 持续运维** | 1. **Solution 产品化**：将行业本体包、转换模板、可复用界面配置（列表/详情/操作表单/审批队列/指标视图）、Agent Profile 与回归测试打成版本化 Solution 包，支持客户参数与映射覆盖。<br>2. **Apollo**：补齐 Release Channels（`dev` / `rc` / `release`）、依赖与兼容矩阵校验、健康观察自动暂停晋级、版本召回标记与现场恢复演练。 | [Foundry Marketplace](https://www.palantir.com/docs/foundry/marketplace/overview) · [Apollo Release Channels](https://www.palantir.com/docs/apollo/release-management/release-channels) · [Apollo Product Releases](https://www.palantir.com/docs/apollo/core/products) | 复用 `ontology-packages`、`installation-v1` 清单与 `deploy.mjs` `verify`/`recover` 适配器 | 同一行业 Solution 安装到两套完全隔离的客户环境，仅替换来源映射、凭据与权限配置；单环境升级失败触发暂停与 `recover` 核验时，另一环境维持原版本稳定运行并留存完整审计记录 |

### 按业务触发扩展（明确暂不前置）

以下能力仅在出现明确付费客户或合同 SLO 指标时再启动，不阻塞 D1–D4：
- **可视化画布**：拖拽式 Pipeline Builder 与 Workshop 级可视化应用编排（D1–D4 先以声明式配置 + CLI/API + AI FDE + 可复用工作台视图为主）。
- **传统 ML / ModelOps**：模型注册、训练数据版本、离线基准集、线上漂移与降级切换（与 LLM/Harness 评测分属两套生命周期；在保险 FWA 等依赖专用评分模型的业务落地时建设）。
- **高可用与特殊拓扑**：角色独立扩缩、零停机滚动升级与断网/边缘部署（待客户提出不停机升级或私有化离线要求时推进）。

## 五、北极星端到端验收场景：“第二个客户陌生 CRM”

为避免各层割裂建设，D1–D4 共享同一个端到端纵切验收目标：**将第二个客户的一份陌生脱敏 CRM 数据，经由可审阅的转换管线导入独立 Ontology，由 Agent 回答可核对的业务问题，并在两套隔离环境中独立升级其中一套。**

测试数据必须刻意构造以下六类真实实施痛点，一次性检验完整闭环：

| 验收维度 | 注入的真实异常 / 变更 | 通过标准 | 对应阶段 |
| --- | --- | --- | --- |
| **1. 接入与隔离** | 100 行输入中包含 3 行缺主键/格式非法、4 行可归并重复记录、同名不同企业 | 产出 93 个正式对象；4 行记录可追溯至 `EntityResolution` 绑定理由；3 行进入 `quarantined_rows` 并在修复后局部重放成功，无整批阻塞 | D1 |
| **2. 血缘与编辑保留** | 客户在工作台手工修正 2 个关键客户属性后，重跑同一批及新一批来源数据 | 任意业务数字可反查至 `inputSnapshotId + rowLocator + buildId`；`user_wins` 人工编辑 100% 保留 | D1 |
| **3. 跨层语义变更** | 修改某核心字段业务含义（字段名和类型不变，如 `status` 或 `ETA` 口径变化） | 变更提案自动列出受影响映射、属性、Rule、Agent 用例与视图；历史样本新旧对比显式展示判定变化；未经确认或评测失败无法合并 | D2 |
| **4. AI FDE 实施** | 隐藏既有同步脚本，仅给脱敏样本与自然语言业务目标 | AI FDE 在分支生成转换与映射草案、主动标出“同名企业归并规则”等歧义待人工确认，不直接写主干 | D3 |
| **5. AIP 追踪与问答** | 向 Agent 提问需核对汇总数字与异常客户的业务问题 | 回答与隔离 PostgreSQL 真实对象一致；从 `agentRunId` 可一路追到授权、Action/Query、`execution_trace` 与上游 `buildId` | D3 |
| **6. 多客户隔离与 Apollo** | 将同一 CRM Solution 安装到客户 A 与客户 B，仅升级客户 B 并模拟一次健康检查失败 | 客户 A 与客户 B 本体、数据与凭据完全隔离；客户 B 升级受阻后暂停晋级并通过 `recover` 核验，客户 A 版本与服务全程不受影响 | D1 + D4 |
