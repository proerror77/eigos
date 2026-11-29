# 商业交付底座 D1：最小数据管线、血缘与 Apollo Fleet 实施方案

本文是 [商业交付底座架构与演进路线](../delivery-platform-roadmap.md) 与 [路线图](../roadmap.md#线五商业交付底座d1d4) 中 **D1 阶段**的详细工程规范。

- **设计基线**：MDN Foundry `0.9.0`（`c2991173`，含 `Organizations` 组织作用域、`Indexing`、`EntityResolution`、`ComponentFunctions`、`ComponentSourceEgress` / `Secrets`、`DataFusion Query Kernel` 与 `deployment/deploy.mjs`）。
- **Palantir 官方依据**：
  - [Data Connection Overview](https://www.palantir.com/docs/foundry/data-connection/overview)
  - [Pipeline Builder Overview](https://www.palantir.com/docs/foundry/pipeline-builder/overview)
  - [Data Expectations Overview](https://www.palantir.com/docs/foundry/data-expectations/overview)
  - [Organizations and Spaces](https://www.palantir.com/docs/foundry/security/orgs-and-spaces)
  - [Apollo Core Overview](https://www.palantir.com/docs/apollo/core/overview)
- **首个消费方与端到端标尺**：MDNCompany CRM + “第二个客户陌生 CRM”的 D1 验收子集（100 行输入 → 93 正式对象 + 4 `EntityResolution` 身份归并 + 3 `quarantined_rows` 坏行隔离 + 修复后局部重放 + 保留 `user_wins` 人工编辑 + 两套独立安装 Fleet 实时版本展示）。

---

## 一、模块分工与非目标

| 归属 | 负责内容 | 明确不做（留给 D2–D4 或按需触发） |
| --- | --- | --- |
| **MDN Foundry（通用数据工程模块）** | `packages/runtime/data-sources.ts`（连接登记与 Schema 探测）、`input-snapshots.ts`（输入快照）、`pipelines.ts`（转换定义、DataFusion/Wasm 执行、Data Expectations、行级隔离与局部重放）、`lineage.ts`（字段级血缘图查询） | 拖拽式可视化画布、分布式多机 Spark/湖仓存储、跨层 Candidate Bundle 评测门禁（D2） |
| **MDN Foundry（Apollo Fleet 模块）** | `deployment/fleet-report.mjs`（Spoke 只读签名状态快照生成）与 `deployment/fleet.mjs`（Hub Fleet Registry SQLite + 查询/漂移对比 CLI） | 自动无人值守滚动升级、多区域控制面高可用、Release Channel 自动晋级（D4） |
| **业务 Solution（MDNCompany / 客户 B 夹具）** | 声明 CRM 来源连接配置、清洗/去重/归并规则、Data Expectations 规则与 Ontology `dataSource` 映射 | 在业务脚本中绕过 `pipelines.ts` 直接写 `objects` 表 |

---

## 二、数据模型（PostgreSQL Schema，归属 Foundry `initializePipelines`）

所有表遵循 Foundry 既有规则：位于 `${db.schema}`，启用 PostgreSQL RLS 按 `owner` 隔离（兼容个人 `owner` 与 `0.9.0` 的 `org:<id>` 组织作用域），所有 JSON 契约由 Zod `strictObject` 校验。

### 1. 来源登记与输入版本

```sql
-- 通用数据源登记（仅保存非敏感连接配置与凭据引用名，密钥仍在 ComponentSourceSecrets）
CREATE TABLE IF NOT EXISTS data_connections (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  ontology text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('file_csv', 'file_parquet', 'postgres_readonly')),
  config jsonb NOT NULL,                 -- 文件路径策略/编码，或只读 Postgres host/db/table/query 模板
  secret_ref text,                       -- 指向 ComponentSourceSecrets，严禁存明文密码
  classification jsonb NOT NULL,         -- { sensitivity, compartments[] }
  sync_mode text NOT NULL CHECK (sync_mode IN ('snapshot', 'incremental')),
  watermark_column text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner, ontology, name)
);

-- 不可变输入快照（可寻址、可校验、可重放）
CREATE TABLE IF NOT EXISTS input_snapshots (
  id uuid PRIMARY KEY,
  connection_id uuid NOT NULL REFERENCES data_connections(id),
  owner text NOT NULL,
  ontology text NOT NULL,
  snapshot_digest text NOT NULL,         -- 原始文件内容或标准化 Parquet 快照的 SHA-256
  schema_json jsonb NOT NULL,            -- 探测得到的列名、类型、可空性
  row_count bigint NOT NULL,
  watermark_from text,
  watermark_to text,
  observed_at timestamptz NOT NULL,
  storage_uri text NOT NULL,             -- 仓库外/对象存储受控路径（按 owner-hash 分目录）
  classification jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connection_id, snapshot_digest, observed_at)
);
```

### 2. 转换定义（版本化、不可变）

```sql
CREATE TABLE IF NOT EXISTS pipeline_definitions (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  ontology text NOT NULL,
  name text NOT NULL,
  version text NOT NULL,                 -- 语义化版本，发布后不可变
  definition_digest text NOT NULL,
  definition jsonb NOT NULL,             -- 有向无环步骤列表 + Data Expectations + 输出到 Ontology dataSource 映射
  target_datasource text NOT NULL,       -- 对应 Ontology 已发布的 dataSource 名称
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner, ontology, name, version)
);
```

`definition` JSON 结构限定为声明式算子集合（由 DataFusion 执行表级算子，Wasm Component Function 执行行级复杂逻辑）：
- `inputs`: `[{ alias, connectionName }]`
- `steps`: 有序 DAG 节点，首期支持 6 类确定性算子：
  1. `filter`：布尔表达式过滤（附带记录过滤原因 `dropReason`，保证行数守恒可解释）；
  2. `normalize`：字段裁剪、大小写/Unicode 规范化、日期与货币解析、枚举映射；
  3. `join`：基于键的 `left` / `inner` 关联（自动合并两侧 `Classification` 密级上界）；
  4. `deduplicate`：按业务键分组并声明胜出策略（如最新 `observed_at`）或输出到 `EntityResolution` 身份归并；
  5. `split`：按条件将流拆分至不同目标或异常通道；
  6. `wasm_row_transform`：调用已发布且固定 `sha256` 的 Wasm Component Function（复用 `ComponentFunctions` 宿主与 fuel/内存上限）。
- `expectations`（对标 Palantir Data Expectations）：
  - `primary_key`（非空且批内唯一）
  - `not_null` / `enum_in` / `regex` / `range` / `row_expression`
  - `row_count_bounds`（构建级守卫，防止上游空表误删）
  - 每条规则声明 `onFailure: 'quarantine_row' | 'abort_build'`：
    - 缺主键或行级格式错误设为 `quarantine_row`，不阻塞合格行；
    - 批级灾难异常（如 0 行输入或失败率超阈值）设为 `abort_build`，中止整次构建且不触发 `Indexing`。

### 3. 构建记录、行级隔离与血缘边

```sql
CREATE TABLE IF NOT EXISTS pipeline_builds (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  ontology text NOT NULL,
  release text NOT NULL REFERENCES releases(digest),
  pipeline_id uuid NOT NULL REFERENCES pipeline_definitions(id),
  input_snapshot_ids uuid[] NOT NULL,
  parent_build_id uuid REFERENCES pipeline_builds(id), -- 局部重放时指向原构建
  mode text NOT NULL CHECK (mode IN ('full', 'incremental', 'replay_quarantined')),
  state text NOT NULL CHECK (state IN ('running', 'succeeded', 'aborted', 'failed')),
  input_rows bigint NOT NULL DEFAULT 0,
  dropped_rows bigint NOT NULL DEFAULT 0,
  merged_rows bigint NOT NULL DEFAULT 0,               -- 经 EntityResolution 归并的行数
  quarantined_rows bigint NOT NULL DEFAULT 0,
  emitted_rows bigint NOT NULL DEFAULT 0,
  expectation_report jsonb NOT NULL,                   -- 每条断言的通过/失败计数
  index_tx_ids uuid[] NOT NULL DEFAULT '{}',           -- 关联的标准 Indexing.submitNext 事务
  output_classification jsonb NOT NULL,
  started_by text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

-- 行级坏数据隔离（位于 Indexing 之前）
CREATE TABLE IF NOT EXISTS quarantined_rows (
  id uuid PRIMARY KEY,
  build_id uuid NOT NULL REFERENCES pipeline_builds(id),
  owner text NOT NULL,
  ontology text NOT NULL,
  datasource text NOT NULL,
  input_snapshot_id uuid NOT NULL REFERENCES input_snapshots(id),
  row_locator text NOT NULL,                           -- 如 csv:line=42 或 pk_hint
  raw_row jsonb NOT NULL,
  reason_code text NOT NULL,                           -- 如 missing_primary_key / invalid_date
  reason_detail text NOT NULL,
  classification jsonb NOT NULL,                       -- 继承输入快照密级上界
  state text NOT NULL CHECK (state IN ('open', 'replayed', 'dismissed')) DEFAULT 'open',
  replayed_build_id uuid REFERENCES pipeline_builds(id),
  resolution_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

-- 字段级与对象级血缘边
CREATE TABLE IF NOT EXISTS lineage_edges (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  ontology text NOT NULL,
  build_id uuid NOT NULL REFERENCES pipeline_builds(id),
  source_kind text NOT NULL CHECK (source_kind IN ('input_field', 'pipeline_step', 'output_field')),
  source_ref text NOT NULL,                            -- 例如 snapshot:<id>:col:company_name
  target_kind text NOT NULL CHECK (target_kind IN ('pipeline_step', 'output_field', 'ontology_property')),
  target_ref text NOT NULL,                            -- 例如 object:Customer:prop:legalName
  transform_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

> **行级解释守恒公式**：对任意 `succeeded` 构建，必须满足 `input_rows = emitted_rows + merged_rows + dropped_rows + quarantined_rows`（或按 `split` 显式拆分计数），确保任何一条输入行都有可查询的去向记录（对象 ID + `index_tx_id`、归并目标 + `entity_binding_history` ID、过滤步骤与原因，或 `quarantined_rows.id`）。

---

## 三、与既有 Foundry `0.9.0` 引擎的接缝

1. **写入主干零平行路径**
   - 构建产出的合格行拆分为每批 ≤ 1000 行，调用标准 `Indexing.submitNext(access, model, { source, stream, mode, observedAt, rows, deleted })`（附带 `provenance: 'pipeline_build:<buildId>'`）。
   - 现有 `Objects.ingestBatch` 的 `user_wins` / `latest_value` 冲突合成、`edit_history`、`change_commits`、`ChangeSubscriptions`（Funnel 05.4）与 DataFusion Query Kernel 增量维护自动生效，无需修改任何下游消费方。
2. **实体归并直连 `EntityResolution`**
   - 当 `deduplicate` / 身份映射命中已确认绑定时，调用 `EntityResolution.resolve(graph, source, externalId, fallbackId)` 拿到规范对象 ID，并在 `pipeline_builds.merged_rows` 与行去向索引中记录对应的 `entity_bindings` 版本；若发现同名冲突且无已确认绑定，不静默强并，按规则进入 `quarantined_rows`（`reason_code = 'ambiguous_entity_identity'`）等待人工确认并写入 `EntityResolution.bind` 后再重放。
3. **权限与密级校验矩阵**

| 操作 | 必须满足的权限 | 组织作用域（`0.9.0`） |
| --- | --- | --- |
| 登记连接 / 创建管线定义 | `edit_definition` + 对应 `datasource` 的 `ingest_source` | 私有 owner 或 `org:<id>` 的 `admin`/`editor` |
| 触发构建 / 局部重放隔离行 | `ingest_source` + 来源 `read_source` | 私有 owner 或 `org:<id>` 的 `admin`/`editor` |
| 读取预览样本 / `quarantined_rows` | `read_source` + 当前主体满足 `classification` 密级与 `compartments` | 私有 owner 或 `org:<id>` 的 `admin`/`editor`/`viewer` |
| 查询血缘图与构建计数 | `ontology:read` + `view_definition`（不泄露无权查看的原始样本值） | 同上 |

---

## 四、核心 API / CLI 契约（D1 最小闭环）

| 能力 | 服务 / CLI 入口 | 输入 / 输出摘要 |
| --- | --- | --- |
| 来源登记与探测 | `DataConnections.register` / `probeSchema` | 校验只读连接或受控文件源，返回 `schema_json`、行数与密级声明；Postgres 连接使用 `default_transaction_read_only = on` |
| 创建输入快照 | `InputSnapshots.capture` | 计算 `snapshot_digest`（内容相同幂等返回既有快照），记录 `observedAt` 与水位区间 |
| 预览与试跑（Dry-Run） | `Pipelines.preview(pipelineId, snapshotIds, { sampleLimit })` | 不写 `Indexing`、不改正式对象，返回预期 `emitted / merged / dropped / quarantined` 计数、断言报告与受密级过滤的脱敏样本 |
| 正式构建 | `Pipelines.run(pipelineId, snapshotIds)` | 执行算子 + 断言 → 写 `quarantined_rows` → 经 `Indexing.submitNext` 入库 → 写 `lineage_edges` 与 `pipeline_builds` |
| 失败行定位与局部重放 | `Pipelines.listQuarantined(buildId)` / `Pipelines.replayQuarantined(rowIds, { patch? \| pipelineId? })` | 仅重算指定 `quarantined_rows`；重放成功后原行标为 `replayed` 并链接 `replayed_build_id`，不重复写入此前已成功的 93 个对象 |
| 血缘反查 | `Lineage.traceObject(ref)` / `Lineage.traceProperty(type, prop)` | 返回来源 `input_snapshot_id`、`row_locator`、`build_id`、`transform_version`、`index_tx_id` 与字段级上游链 |

---

## 五、并行交付：Apollo 最小 Fleet 状态清单

保留现有 `deployment/deploy.mjs` 作为单客户安全执行器（不修改其目标锁、`qualify` 晋级与 `verify`/`recover` 语义），在 `deployment/` 下新增两个轻量组件：

### 1. Spoke 安装回执（`deployment/fleet-report.mjs`）

每个客户安装通过只读命令（基于 `/etc/eigos/installation.env` 与现有健康探针）生成规范 JSON 并由安装密钥签名：

```json
{
  "format": "mdn-fleet-report-v1",
  "installationId": "cust-b-prod",
  "customer": "customer-b",
  "stage": "production",
  "reportedAt": "2026-11-29T13:30:00Z",
  "actual": {
    "solution": "mdn-crm",
    "solutionVersion": "1.2.0",
    "archiveDigest": "<sha256>",
    "foundryVersion": "0.9.0",
    "ontologyRelease": "<digest>",
    "pipelineDigests": { "crm_customers": "<digest>" },
    "projectionFingerprint": "<digest>"
  },
  "health": {
    "status": "healthy",
    "lastVerifiedAt": "2026-11-29T13:29:40Z",
    "checks": { "gateway": "ok", "worker": "ok", "indexer": "ok", "kernel": "ok" }
  },
  "blockedReason": null
}
```

### 2. Hub Fleet Registry（`deployment/fleet.mjs`）

在受信任发布主机维护独立 SQLite（与各客户单机的 `deploy.mjs` 数据库解耦）：
- `fleet_installations(installation_id PRIMARY KEY, customer, stage, channel, desired_solution_version, desired_archive_digest, paused, pause_reason, updated_at)`
- `fleet_reports(id, installation_id, reported_at, actual_json, health_status, blocked_reason, signature_valid)`
- CLI 子命令：
  - `fleet.mjs register-installation ...`（登记客户 A / 客户 B 独立安装与期望版本）
  - `fleet.mjs ingest-report <report.json>`（验签并入库）
  - `fleet.mjs status [--customer=...]`（输出每套安装的 **期望版本 vs 最近上报版本、漂移状态、最后健康时间、阻断原因**）
  - `fleet.mjs pause / resume <installationId> --reason=...`（阻断后续 `deploy.mjs plan` 为该安装生成新计划）

---

## 六、D1 验收用例与 PR 拆解建议

### 自动化验收用例（均使用 `synthetic` 数据与隔离 PostgreSQL 容器）

1. **100 行 CRM 守恒与隔离测试**：构造 100 行 CSV（含 4 行已绑定可归并记录、3 行缺主键/非法字段），运行 `Pipelines.run` → 断言产出 93 个正式对象、`merged_rows = 4`、`quarantined_rows = 3`，逐行可查去向。
2. **修复重放与 `user_wins` 保留测试**：手工编辑 2 个正式对象的业务属性 → 修复 3 条 `quarantined_rows` 并调用 `replayQuarantined` + 重复运行同批输入快照 → 断言总对象升至 96、零重复、既有 2 条人工编辑完全保留、`replay-check` 零差异。
3. **权限与密级边界测试**：验证跨 owner / 跨 `org:<id>` 无法读取快照与隔离行；缺少 `read_source` 或密级不足的 `viewer` 读取 `quarantined_rows` 被拒绝；Join 两个不同密级输入时输出自动提升至密级上界。
4. **双安装 Fleet 状态测试**：模拟客户 A（`1.1.0`, `healthy`）与客户 B（`1.2.0`, `blockedReason: "health_check_failed"`）上报回执，`fleet.mjs status` 准确展示两套环境的期望/实际版本漂移、健康时间与阻断原因，且暂停客户 B 不影响客户 A。

### 建议 PR 拆解（Foundry 仓 3–4 PR + EIGOS/Solution 仓 1 PR）

| 序号 | 仓库 | 范围 |
| --- | --- | --- |
| PR-1 | MDN Foundry | `data_connections` + `input_snapshots` 表、CSV/Parquet/只读 Postgres 探针、RLS 与 `Classification` 继承 |
| PR-2 | MDN Foundry | `pipeline_definitions` + `pipeline_builds` + `quarantined_rows` + DataFusion/Wasm 算子执行 + `Indexing.submitNext` & `EntityResolution` 接缝 |
| PR-3 | MDN Foundry | `lineage_edges` + 反查 API + `replayQuarantined` 局部重放 + 100 行守恒与权限测试 |
| PR-4 | MDN Foundry | `deployment/fleet-report.mjs` + `deployment/fleet.mjs`（与 PR-1~3 可并行推进） |
| PR-5 | 消费方 Solution（MDNCompany / EIGOS） | 升级锁定含 D1 的 Foundry 发行版，落地首个 CRM 管线定义与双客户合成验收测试 |
