# 分析资料、用例和结果交换

内网 Agent 先确定数据流向。送入分析引擎的原始资料走 DATA-01～05，读取或校验已有分析结果走 DATA-06～09。将内部系统的字段名、单位、枚举和缺失值映射到对应模板，保留原始 ID 与版本以便追溯。模板中的 DEMO 数据只用于隔离验证。

本章源码前缀为 Agent `pangea-agent/src/pangea_agent/`、Catalog `dsh-pangea/plugins/dsh-pangea-asset-catalog/src/`、Companion `dsh-pangea/plugins/dsh-pangea-companion/src/`。命令在套件根目录运行。`pangea` 需要已安装配套分析引擎的环境，可用 `python -m pangea_agent.cli.main` 替代。仅有桌面端时使用界面。

### 六类资产的共同流程

| 导入类型 | 原始材料与文件格式 | 后续处理 |
| --- | --- | --- |
| `requirement`、`design`、`historical_defect`、`reference` | MD、TXT、PDF、DOCX、XLSX | 先导入，再由绑定的提取执行器生成结构化条目。历史缺陷另需审核。 |
| `test_case_example` | 上述格式及 PY、SH、BASH | 可批量导入。合并成单个示例资产仅支持 MD、TXT、PY、SH、BASH。 |
| `coverage` | XLSX、combined JSON | 引擎直接解析，跳过语义提取。 |

1. 在资产库选择类型、文件和需要的提取执行器。桌面上传按 24 MiB 限制准备单文件，合并示例时检查合并总量。原文明确版本、模块和出处。批量导入保留每个文件的成功或失败回执。
2. 查看 `asset_id` 和 `status`。`imported` 为已入库，`extracting` 为处理中，`awaiting_review` 等待审核。`available` 才能供分析选用。遇到 `no_items` 先看能否读出文字、类别是否正确，遇到 `failed` 看提取记录。已归档资产不进入新选择。
3. 对照 [结构化提取 Schema](../schemas/data-asset-extraction.schema.json) 复核 `asset_id/summary/items/warnings`。每条提供 `item_type/item_id/source_references`，引用包含 `path/location`。实际提取任务会把 Schema 收窄到一种类型，执行器应读取本任务的 `result_schema_path`，只向绑定的 `result_path` 写结果。类型或资产编号错误时由原执行器更正。
4. 新建分析选用相应资产，检查任务记录里的版本。若预览后资料已更新，重新选取。已冻结任务按历史输入恢复。验收要区分“导入成功”“有有效条目”“被本次任务选用”“被结论引用”四种状态。

下面的脚本演示入库与回读，使用临时数据目录。直接调用 `assets extract` 对非覆盖率资产只会准备提取任务，需要相应宿主调度执行器。普通资料端到端联调优先使用界面。返回值先查进程退出码和 `ok` 再读取 `result`。

```powershell
$data = Join-Path ([System.IO.Path]::GetTempPath()) ("pangea-data-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $data | Out-Null
$receipt = pangea assets import --data-root "$data" --type requirement --path templates/analysis/requirement.md | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $receipt.ok) { throw "导入失败，请查看 CLI 错误回执" }
$id = $receipt.result.asset_id
pangea assets get --data-root "$data" --asset-id "$id"
```

共用实现见 Catalog `client.js` 与 `extraction-queue.js`、Agent `assets.py` 的 `import_asset/prepare_asset_extraction/analysis_asset_inputs`、`models/asset.py`、`cli/json_api.py`。

<a id="data-01"></a>

## DATA-01 需求资产

**接入级别** 开放扩展

**用途和入口**　将需求平台的条目转为 [需求模板](../templates/analysis/requirement.md)，以 `requirement` 导入资产库。按需求编号、适用版本、输入、期望输出、约束、验收条件分段。时间和数量写明单位、上下限是否包含等号。结构化结果对应 `requirement_id/inputs/outputs/constraints/acceptance_criteria`，缺失的规则保留未知。

**调用和异常**　用本章导入示例回读记录。提取完成后，检查“5 秒内恢复为 1”与“重复请求不会增加名额”能否分别定位到来源。正文只有图片时先查提取文本和附件。交付原始导出编号、转换文件、资产 ID、验收条件与引用位置。见 Agent `models/asset.py` 的 `RequirementItem` 与 `rubrics/builtin/asset_extraction.md`。

**另一个入口**　操作背景、术语和约束说明可按 [参考资料模板](../templates/analysis/reference.md) 作为 `reference` 导入，提取 `topic/key_facts/applicable_modules`。对照产品版本和来源检查其适用性，缺少明确依据时不提升为验收门槛。

<a id="data-02"></a>

## DATA-02 设计资产

**接入级别** 开放扩展

**用途和入口**　以 `design` 导入 [设计模板](../templates/analysis/design.md)。写清模块、接口、状态、主干、业务分支、错误与恢复路径。输出字段为 `modules/interfaces/states/main_flows/branch_flows/error_flows/recovery_flows`，各为列表。与需求关联时保留原编号，避免只按同名标题拼接。

**验证与交付**　检查正常回调、超时、迟到回调三条路径和终态。设计未描述迟到回调时记录资料缺口，避免自行生成设计约束。交付原文、提取清单、设计章节到实现入口的对应表。见 Agent `models/asset.py` 的 `DesignItem`、`documents/extract.py`。

<a id="data-03"></a>

## DATA-03 历史缺陷资产

**接入级别** 开放扩展

**用途和入口**　已有缺陷复盘材料按 [历史缺陷模板](../templates/analysis/historical-defect.md) 导入 `historical_defect`。看 [结构化结果示例](../examples/analysis/defect-result.json)，它属于提取阶段，原始文件选择框使用前面的 Markdown。除公用字段，还要有标题、`symptom/trigger/root_cause/propagation/defect_mechanism`。传播链至少一项，可用 `exclusion_conditions` 写明排除条件。

**调用和异常**　提取后状态应为 `awaiting_review`。核对原始证据后执行审核，有条目且通过才转为 `available`。拒绝后为 `rejected`，修改结构化结果会重新进入审核。要沉淀方法论，引用完整 `candidate_id`。例如资产 `asset-261230-001` 和条目 `D1` 对应 `asset-261230-001:D1`。若只想按故障模式导入并启停卡片，走 [ANA-09](ANA.md#ana-09)。

**验证与交付**　分别检查审核前后能否被选用。用缺失条目编号导入方法论应失败。交付资料、提取和审核状态、可复用条目键及排除条件。见 Agent `assets.py` 的 `_accept_extraction_result/review_asset` 和 `methodology.py` 的 `_approved_historical_items`。

<a id="data-04"></a>

## DATA-04 示例用例资产

**接入级别** 开放扩展

**用途和入口**　以 `test_case_example` 导入 [示例用例模板](../templates/analysis/test-case-example.md)。保留标题、前置条件、步骤、预期、适用模块及关联问题。脚本作为资料供提取，不触发执行。导出已有案例库时，可按场景分别导入，或将同一脚本和说明合并为一份。

**验证与交付**　检查 `preconditions/steps/expected_results/applicable_modules/related_problems` 是否来自同一案例，核实脚本参数和环境前提。PDF 或工作簿如需与脚本一起导入，取消合并并分别提交。选用示例只为新分析提供参考，不能据此声明已执行。交付原始文件、合并规则、来源定位和供分析选用的编号。见 Catalog `client.js` 的 `mergeActive`、Agent `assets.py` 的 `MERGEABLE_EXAMPLE_SUFFIXES` 与 `models/asset.py`。

<a id="data-05"></a>

## DATA-05 覆盖率资产

**接入级别** 开放扩展

**用途和入口**　接收平台查询、文件导入与已有资产三种来源。内网转换器应交付 [combined JSON](../examples/analysis/combined.json) 或按 [表头](../templates/analysis/coverage-columns.csv) 生成的 XLSX。字段、分页与异常见 [ANA-01](ANA.md#ana-01) 及 [ANA-02](ANA.md#ana-02)。以下命令接续本章临时目录。

```powershell
$cov = pangea assets import --data-root "$data" --type coverage --path examples/analysis/combined.json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $cov.ok) { throw "覆盖率文件导入失败" }
pangea assets extract --data-root "$data" --asset-id "$($cov.result.asset_id)"
pangea assets get --data-root "$data" --asset-id "$($cov.result.asset_id)"
```

**输出和验证**　样例应有 4 条记录，分别为函数、行、零计数分支、未知分支。回读 `result.records`、`warnings` 和适用时的 `acquisition`。任务消费时生成 `<asset_id>:C0001` 等覆盖记录键。`success/partial` 的 combined 文件即使缺口数组为空也可能为 `available`，还需核对查询来源、版本、目录、实收数量、未知记录和可定位数量。XLSX 无有效记录时为 `no_items`。交付字段映射、原始计数与匹配诊断。见 Agent `assets.py` 的 `prepare_asset_extraction` 与 `documents/coverage.py`。

<a id="data-06"></a>

## DATA-06 测试用例数据

**接入级别** 内部接口

**用途和边界**　从用例板块选原始分析用例进行单条或批量核验。宿主从对应 Run 读取用例、校验内容版本，再准备执行目标。内部解析器还支持工作簿、粘贴文本、JSON 和注入的取数函数。当前核验入口未提供任意远端用例平台地址绑定。外部团队可先写离线转换器，对照 [示例](../examples/analysis/cases.json) 和 [交换格式子集](../schemas/data-cases.schema.json) 验证。新增远端拉取和执行入口需要改宿主。

**输入和输出**　内部 `prepareCaseInput` 接收 `source={kind,id}` 和一种内容。`kind=api` 可带 `payload` 或使用注入的 `fetchCases`，`import` 接工作簿，`paste` 接文本，`analysis` 使用由宿主解析的原始用例。示例 JSON 外层 `cases` 为完整数组，`total` 如提供需等于数组长度。每条给唯一 `target_key`、标题、前置、`steps=[{action,expected}]`、观察点和清理。字符串步骤需要另给明确的 `expected_results`。输出为含 `targets`、`case_source.revision` 的执行请求，预览不代表执行。

**验证与交付**　用 [反例](../examples/analysis/negative.json) 中的 `case_missing_expected/incomplete_batch` 以及重复编号测试。缺步骤、分页不完整、未知字段或超过 10000 条与 8 MiB 限制时先转换或分批。需要打桩时转对应构建复测。交付内网字段映射、完整性对账、离线样本和未接通的执行环节。见 Companion `live-case-parser.js`、`live-case-request.js`、`index.js` 的 `prepare_case/start_case`。

<a id="data-07"></a>

## DATA-07 分析结果

**接入级别** 内部接口

**用途和入口**　理解分析执行器的结果，排查流程缺失、引用错位或用例结构错误。以当前任务冻结的 `record_contracts` 为准。已绑定执行器使用宿主下发的 `data_root/run_id/action_id/task_id` 和当前结果版本。外部消费端优先读取导出包，不向运行中的目录写记录。

| 记录 | 写入结构和示例 |
| --- | --- |
| `flow` | [流程 body](../examples/analysis/flow-body.json) 用 `behavior-flow-v1`，节点 ID 唯一。边的 `source_step_key/target_step_key` 和路径的 `node_ids` 指向已有节点。布局由宿主处理。 |
| `test_case` | [用例 body](../examples/analysis/result-case-body.json) 用 `behavior-test-case-v1`，每步含动作与预期。`external_observations` 必须是数组，可空。可选 `variants` 每项含 `input/expected`。 |
| 风险与检查项 | 风险场景按本次冻结的 `blueprint/check/risk` 版本填写，保留证据与排除条件。其他场景按职责决定是否输出正式风险。 |

**调用和验证**　示例仅为记录主体，不含写入封装。执行器在已绑定任务中通过 `task-open` 读取合同，按任务指示用 `result-write` 写入、`result-read` 回读，用 `work-finish` 提交本轮。缺字段或引用不存在时按返回错误由原执行器修正。若任务绑定或结果版本已变化，交由宿主恢复。交付记录 ID、修订、关联项和警告。见 Agent `cli/main.py`、`flow_schema.py`、`test_case_schema.py`、`risk_v2_schema.py`。

<a id="data-08"></a>

## DATA-08 报告导出

**接入级别** 配置支持

**用途和入口**　把结果交给本地复核者或下游系统。用例页选择全部、当前筛选或已勾选，导出 Excel 或 CSV ZIP。报告页可导出离线图文 ZIP。下游按表头和清单读取，保留版本和来源。不要用标题作为跨任务唯一键。

| 交付物 | 预期结构 |
| --- | --- |
| Excel | “测试用例”“执行条件与依据”，有关联操作说明时增加“共用操作说明”。主表八列为用例 ID、标题、类型、前置条件、操作步骤、预期结果、观察点、清理动作（环境恢复）。 |
| CSV ZIP | `cases.csv`、`case-evidence.csv`、可选 `operation-notes.csv`、`manifest.json`。按 UTF-8 BOM 与 CSV 引号处理多行单元格。结合 `case_order`、依据表的用例身份与单元 ID 核对顺序。 |
| 离线图文 ZIP | `report.html/report.md/facts.json/manifest.json/diagnostics.json`，可能含原始文字报告、流程图和 `sources/` 中的补充调查源码。按内部资料处理。 |

**验证与交付**　以一条含两步的用例为例，导出后应能逐一还原操作和预期。筛选导出核对条数、依据和用例身份。解压离线报告后在断网环境打开 `report.html`，核对任务编号、交付状态和图示。可把文件放到当前目录，执行 `python -B examples/analysis/inspect_export.py cases.zip`。该 [离线检查脚本](../examples/analysis/inspect_export.py) 只读 ZIP，检查关键文件和 CSV 数量，不能替代正文比对。交付导出包、读取程序、字段映射和核对结果。见 Companion `export.js`、`offline-report.js`、`client.js` 的 `exportCurrentCases`。

<a id="data-09"></a>

## DATA-09 诊断数据

**接入级别** 配置支持

**用途和入口**　排查中断、进度异常和执行耗时，在报告页选“导出脱敏诊断包”。文件名形如 `pangea-diagnostic-<runId>.zip`。`manifest.json` 的 `format_version` 为 `pangea-diagnostic-bundle-v1`，包含平台、插件版本、Run 编号和可用的汇总。`progress.json`、`fault-injection-summary.json` 按可读性和数据情况附带。

**调用和异常**　将测试包另存为 `diagnostic.zip`，运行 `python -B examples/analysis/inspect_export.py diagnostic.zip`，应识别为 `diagnostic`。如有进度记录，定位 `action_id/stage/status/execution_elapsed_ms/has_error`。字段缺失或为空表示未取得信息，不能换算成零耗时或零错误。并行执行耗时不可简单相加当作用户等待时间。

**验证与交付**　用 [检查脚本](../examples/analysis/inspect_export.py) 检查包内文件名，再人工核对内容是否只含预期摘要，不含源码、原始工具输出、环境变量和凭据。离线图文包的 `diagnostics.json` 只是一份报告诊断，不能直接替代脱敏包。交付版本、Run 编号、重现步骤、关键时间点及经核对的诊断包。见 Companion `diagnostic-bundle.js` 的 `sanitizeProgress/buildDiagnosticBundle`。
