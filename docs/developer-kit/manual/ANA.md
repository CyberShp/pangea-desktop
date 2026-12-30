# 分析与覆盖率接入

准备一个内网平台适配器，先查 ANA-01、07、08。准备离线资料，先查 ANA-02、09、12 和 [数据格式](DATA.md)。改变分析取证范围，查 ANA-03～06、10、11。各处的“冻结”表示当前分析任务（Run）保存所选版本，之后更改绑定不会自动改变该任务的输入。

源码定位用下列仓库前缀。Desktop 指 `pangea-desktop/rc4/plugins/dsh-pangea-product/`，Companion 指 `dsh-pangea/plugins/dsh-pangea-companion/src/`，Agent 指 `pangea-agent/src/pangea_agent/`。示例命令在本套件根目录执行。`python` 使用 Python 3.10 以上版本。`pangea` 指已安装配套分析引擎的命令行环境，也可在该环境使用 `python -m pangea_agent.cli.main`。桌面用户可以直接走界面，无须另装命令行工具。

### 四种分析共用的配置

新建分析时按 [任务字段示例](../templates/analysis/task-input.json) 对照界面填写。这个片段用于解释字段，不能直接提交给 `runs create`。实际仓库、可选模型、来源和预览回执由宿主获取。主仓选定后预览源码，确认实际文件再开始。标准型 `depth` 在引擎支持时可选模型复审，速度型 `speed` 不启用该项。目标按界面可选项选产品行为或接口契约。

在「设置 → 流程绑定」按场景单独配置。必需 MCP 加载失败会阻断启动，可选 MCP 失败应记录缺失证据。恢复原任务沿用已保存扩展版本。变更服务地址或脚本后，用新任务验收。交付时保留场景、版本、目标、主仓和范围、所用资产编号、Run 编号以及一条能从结果追到来源的证据。共享源码为 Desktop `analysis-extensions.js`、`flow-bindings.js`，Companion `analysis-scenes.js`、`workbench-api.js`，Agent `analysis_scenarios.py`。

<a id="ana-01"></a>

## ANA-01 平台覆盖率查询

**接入级别** 开放扩展

**目标和入口**　把一个内网覆盖率目录的函数、行和分支缺口转成可选资产。复制 [coverage-demo](../templates/analysis/coverage-demo/SKILL.md) 整个目录，改名并同步 YAML 的 name，保留 [scripts/coverage_query.py](../templates/analysis/coverage-demo/scripts/coverage_query.py)。用公司平台的只读查询和字段转换替换脚本中的演示分支。先在隔离目录验收，再通过「Skills」安装目录或 ZIP，在「设置 → 流程绑定 → 覆盖率查询」选择它。新建分析 → 添加覆盖率 → 平台查询。选择技能后无需把目录命名为 `coverage-query`，但脚本相对路径固定。只有 `SKILL.md` 的单文件包缺少入口。显式选择失效时重新绑定。未显式指定时旧版命令行仍可能按环境变量下的旧目录查找。

**先跑通离线例子**

```powershell
python -B tests/test_analysis.py -v
$skill = (Resolve-Path templates/analysis/coverage-demo).Path
python "$skill/scripts/coverage_query.py" combined --product DEMO --version C01 --scope src/queue --recursive --limit 100 --offset 0
python "$skill/scripts/coverage_query.py" combined --product DEMO --version C01 --scope src/queue --recursive --limit 100 --offset 100
```

以下命令额外使用配套引擎，临时目录与现有任务隔离。脚本 stdout 直接返回 combined 对象。引擎 CLI 外层返回 `api_version`、`ok`、`result` 或 `error`。`ok=true` 只代表 CLI 完成处理，仍须检查 `result.status`、`asset.status` 和 `record_count`。

```powershell
$data = Join-Path ([System.IO.Path]::GetTempPath()) ("pangea-analysis-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $data | Out-Null
pangea assets query-coverage --data-root "$data" --coverage-skill-root "$skill" --product DEMO --version C01 --scope src/queue
```

**调用约定**

| 方向 | 必须处理的内容 |
| --- | --- |
| 进程 | 宿主使用当前 Python 解释器启动入口。每页一次新进程，命令字 `combined`。资源按脚本位置定位，勿依赖工作目录。 |
| 请求 | `--product`、`--version` 对应产品与 C 版本，`--scope` 是目录，`--b-version` 可缺省。支持 `--recursive` 和 `--no-recursive`。值可能含空格或以短横线开头，后者会用 `--参数=值`。 |
| 分页 | 首次 `--limit 100 --offset 0`。一个文件有多个缺口仍只算一个文件。平台若按记录分页，适配器先聚合到文件并稳定排序，避免文件跨页重复。 |
| 输出 | UTF-8 单个 JSON 对象，允许 BOM。日志放 stderr。可用结果退出 0，脚本异常给出失败原因和非零退出码。宿主默认整次查询共用 300 秒。 |
| 身份 | 返回真实 `product/c_version/b_version`。别名用 `query_resolution.status=matched` 和 `requested/resolved` 身份对象说明。缺字段或别名可能标为待核实，冲突、`not_found` 或 `ambiguous` 不入库。 |
| 范围 | `scope.requested` 回传请求目录，`recursive` 为 JSON 布尔值，`matched_dirs` 为匹配目录列表。每页同一报告的 `snapshot.sources` 写来源与时间戳，`summary.per_source` 填指标，整份 `summary` 应跨页保持一致。 |
| 续页 | `pagination` 包含 `offset/total_files/returned_files/has_more`。有后页给 `continue_with={offset,limit}`，下页偏移等于当前偏移加实收文件数。末页 `has_more=false`，`complete=true`，`continue_with=null`。 |
| 缺口 | `uncovered.functions/lines/branches` 分别是按文件分组的数组。每组给 `source`、`relative_path` 和 `uncovered_functions/uncovered_lines/uncovered_branches` 对应明细。行号从 1 开始。分支使用 `line/block/branch/count`，计数 0 表示未覆盖。未知计数放 `indeterminate.branches[].indeterminate_branches`，`count` 填字符串 `"-"`。 |

完整单页见 [combined.json](../examples/analysis/combined.json)，推荐结构见 [查询 Schema](../schemas/ana-coverage.schema.json)。Schema 只描述本例使用的现代格式。跨页连续、来源一致、目录匹配需另外验。`--source` 是引擎选择来源的参数，当前不传给子脚本。优先来源默认 `summary`，缺失时可降级选择其他来源并给出提示，多个来源分别保留。

**验证与交付**

| 用 DEMO、C01 查询 | 应看到的实际结果 |
| --- | --- |
| `src/queue` | 两页 100 + 1 个文件，104 条记录，含 1 条未知分支。记录数与唯一定位的零覆盖数分开统计。 |
| `src/single` | 单文件 4 条记录。再取消递归，回传 `recursive=false`。 |
| `src/partial` | `partial`，保留可用记录，提示缺失来源。 |
| `src/empty` 或不存在的目录 | `no_data` 或 `scope_not_found`，无可选资产，不能判定为全覆盖。 |
| `src/drift` | 第二页时间戳变化，查询报错，拒绝拼接。分页数量或偏移无法核实时会降为 `partial`，查看 warnings。 |
| 版本改为 `BAD` | `error`，验证错误未产生可选资产。 |

交付完整技能目录、平台字段对应表、版本和范围样本、每页实收数、以上正反例回执。内网验收再任选一个真实函数和分支，对照平台原始报告与资产详情。演示结果不计入实测。排障看 `<数据目录>/coverage/queries/<查询编号>/` 的 `query.json`、`page-*.json`、`query-stderr.log`、`combined.json` 与 `result.json`，失败可能只落部分文件。

源码见 Desktop `flow-bindings.js`、Companion `pangea-api.js` 的 `runCoverageCommand`、Agent `documents/coverage_query.py` 的 `local_query_skill/query_coverage/collect_pages` 与 `documents/coverage.py`。

<a id="ana-02"></a>

## ANA-02 覆盖率文件导入

**接入级别** 开放扩展

**入口和交付物**　已有平台导出文件时，在「添加覆盖率 → 本地文件」交付 XLSX 或 combined JSON。也可先从资产库导入，再选已有资产。以 [表头与两行示例](../templates/analysis/coverage-columns.csv) 作为制表源，按列保存为真正的 XLSX，首行表头，各行使用数值计数。直接更改 CSV 扩展名会导致解析失败。需要保留平台行号、块号、未知分支时，直接按 [JSON 示例](../examples/analysis/combined.json) 转换。

| XLSX 记录 | 表头及含义 |
| --- | --- |
| 函数 | `module,function,count`。建议增加 `path` 以区分同名函数。 |
| 分支 | `branch_id,function,condition,true_count,false_count`。建议一并提供 `path`。任意一侧为 0 都应检查缺口。 |

**验证与交付**　样表两行应产生两条函数记录和一条分支记录。把首行分支计数改成非数字，应有警告，函数记录仍可解析。交付原始来源、转换代码、输入输出样本以及行数与记录数对账。新建分析前核实资产可选和是否被选中。无有效行检查表头、计数、来源与过滤目录。见 Companion `workbench-api.js` 的 `importCoverageAsset`、Agent `documents/coverage.py` 的 `parse_coverage_xlsx` 与 [DATA-05](DATA.md#data-05)。

<a id="ana-03"></a>

## ANA-03 模块分析

**接入级别** 配置支持

**用途和入口**　新建分析选择 `module-analysis`，关注完整业务路径，允许 MCP，暂未开放自定义 Skill。将示例中的场景改为此值，去掉 `dts_context`。选择 [需求](../templates/analysis/requirement.md) 和 [设计](../templates/analysis/design.md) 资产，覆盖率可选。预期得到结构化流程、业务用例和有依据的轻量风险。

**验证与交付**　以关闭请求为例，核对正常、超时和恢复路径是否连通，用例能否观测恢复。无依据的风险可保留未决。源码预览为空先确认主仓和目录。交付流程、用例及相应源码引用。见 Agent `rubrics/builtin/scene_module.md`、`flow_schema.py`。

<a id="ana-04"></a>

## ANA-04 分支分析

**接入级别** 配置支持

**用途和入口**　新建分析选择 `branch-analysis`，输入业务条件、状态和顺序的关注范围，可选覆盖率和 MCP。自定义 Skill 暂未开放。示例问题为“正常响应、先超时后回调、重复回调各如何影响名额”。输出应包含业务分支、覆盖说明、用例和未能验证的条件。该场景无正式风险账本要求。

**验证与交付**　每个分支给出触发条件、操作、可观察结果和用例编号。预期的超时返回本身不算缺陷。做不到延迟回调时写清缺少的环境能力。交付分支到用例的对照及缺口。见 Agent `rubrics/builtin/scene_branch.md`、`rubrics/builtin/scene_branch_review.md`。

<a id="ana-05"></a>

## ANA-05 覆盖率分析

**接入级别** 配置支持

**用途和入口**　新建分析选 `coverage-analysis`，至少选一份有效覆盖率输入，可由查询、文件或已有资产提供。分析阶段只开放自定义 MCP。查询用 Skill 绑定在 ANA-01。任务输出为匹配诊断、补测用例和无法直接覆盖的原因。

**验证与交付**　用样例 `src/single/q000.c` 的 `release_0` 对照真实或合成源码。路径优先精确匹配，其次后缀匹配。跨仓同名有多个候选时保留歧义。行和查询分支按文件、行号定位，平台分支号不可代替源码分支标识。只将主责范围内可唯一定位的真实缺口列入补测，未知计数单列。交付资产来源、匹配和歧义记录、补测步骤与重新测量计划。验证恢复未更换资产。见 Agent `coverage_diagnostics.py`、`documents/coverage.py`、`rubrics/builtin/scene_coverage.md`。

<a id="ana-06"></a>

## ANA-06 风险分析

**接入级别** 配置支持

**用途和入口**　新建分析选 `risk-analysis`。在风险流程绑定可用 Skill、MCP，并按需指定 DTS、CodeHub 两个角色。服务必须在本流程选择的 MCP 中。输入可带问题单、MR、历史缺陷与覆盖率。使用 [任务片段](../templates/analysis/task-input.json) 填真实数据。输出包括风险排查计划、检查记录、风险证据与验证建议。

**验证与交付**　按异常回滚、时序并发、资源生命周期、内存问题分辨证据。对“超时未归还”先检查当前版本是否已有一次性清理，再看晚到回调是否重复归还。读单失败标明证据缺失，不能把旧问题等同现版本缺陷。交付问题单与修复证据、当前路径、排除条件、可执行验证或打桩需求。见 Agent `rubrics/builtin/scene_risk_blueprint.md`、`risk_v2_schema.py`。

<a id="ana-07"></a>

## ANA-07 DTS 问题单查询

**接入级别** 开放扩展

**用途和入口**　为风险分析提供按单号只读查询。照 [MCP 服务模板](../templates/extensions/mcp_stdio.py) 开发，注册后在风险分析流程将该服务映射到 DTS 读单。任务填写 `dts_context.dts_ids`，单号可换行或逗号分隔。宿主提供角色和服务名，实际工具名及参数由服务的 `tools/list` 声明。模板中的 `read_ticket` 是演示名。

**调用与验证**　先用 [请求序列](../examples/extensions/requests.jsonl) 查 `DTS00000001` 和 `DTS00000002`，应区分命中、未命中。生产实现需替换演示单号规则和数据源，建议返回单号、标题、现象、触发、根因、修复、模块与 MR 链接。无权限、超时分别报错，避免折成查无此单。任务规划时检查实际调用及证据引用，失败可使用已导入的历史记录并写明缺口。交付服务源码、输入输出定义、脱敏回执和角色映射。见 Desktop `analysis-extensions.js`、Companion `source-first-acp.js`、Agent `rubrics/builtin/scene_risk_blueprint.md`。

<a id="ana-08"></a>

## ANA-08 CodeHub MR 差异查询

**接入级别** 开放扩展

**用途和入口**　把风险分析的 CodeHub 角色映射到提供 MR 差异的 MCP。可沿用 [MCP 服务模板](../templates/extensions/mcp_stdio.py) 的协议层，重写工具描述、参数、返回 Schema 和查询方法。先确认内部授权范围及项目标识。此角色只读变更，团队知识库的仓库同步及投稿另行配置。

**调用示例**　任务取 [示例](../templates/analysis/task-input.json) 中的 `dts_context.mr_urls`，每行一个真实 MR 链接。建议工具收 `mr_url`，返回项目、MR 编号、基线和目标提交、文件路径、增删片段、是否截断与后续游标。字段为服务设计建议，PANGEA 没有为所有服务固定方法名。返回前核对所查项目与请求一致，分片时保持同一修订版。

**验证与交付**　选一个已知 MR，逐文件核对修复前后条件。空差异、权限不足、版本变化和截断分别给回执。未取得正文时保留未决与原因。交付服务、样例、分页记录、引用的文件和提交。见 Desktop `flow-bindings.js`、Companion `workbench-api.js`、Agent `dts_patterns.py` 的 `freeze_dts_context`。

<a id="ana-09"></a>

## ANA-09 历史缺陷库

**接入级别** 开放扩展

**用途和入口**　风险分析的“DTS 真实案例反哺”支持离线故障拓扑卡。普通缺陷文档及审核见 [DATA-03](DATA.md#data-03)。将内网导出映射为 [DTS 数组](../examples/analysis/dts.json)，在离线 DTS 文件导入处选择文件。支持 JSON、CSV、XLSX、MD、TXT、diff、patch。命令行可复用 ANA-01 的临时数据目录。

```powershell
pangea dts-patterns ingest --data-root "$data" --path examples/analysis/dts.json
pangea dts-patterns list --data-root "$data"
```

**字段和处理**　优先保留 `dts_id/title/symptom/root_cause/fix/module`，可加 `mr_url/commit/diff_excerpt`。明确归类时 `track` 可为 `error_rollback/concurrency_timing/resource_lifecycle/memory_corruption`。缺少证据时不编写虚构补丁。解析会筛选不相关内容。已经生成的完整结构化卡使用 `dts-patterns import`，原始行数据走 `ingest`。

**验证与交付**　空目录导入示例应新增 1 张卡。检查 `imported/updated/filtered_out/total_enabled`，再导入检查是否重复。停用后在新风险任务核对启用卡范围。交付转换脚本、字段表、过滤明细及仅有文本时的证据限制。见 Agent `dts_patterns.py` 的 `ingest_dts_file`、`cli/main.py`。

<a id="ana-10"></a>

## ANA-10 测试工具源码

**接入级别** 配置支持

**用途和入口**　新建分析 → 分析资料 → 测试工具代码。选择已登记工具仓中的目录（例如 `cli`，展开后验证 `cli/session.py` 在清单中），按 [示例](../templates/analysis/task-input.json) 的 `test_tool_sources=[{repo_id,paths}]` 独立预览，确认匹配数。这里给分析 Agent 查操作方法，选择文件不会执行工具，也不会扩大被测源码范围。

**验证与交付**　以 `cli/session.py` 为例，说明实际存在的命令、参数、运行位置、版本前提、观测和清理，并引用文件位置。将共用说明的真实记录编号关联到用例。工具只能查询时，标注无法制造超时。若文件变动使预览过期，重新预览以获取 `test_tool_preview_id` 与 `expected_test_tool_revision`。交付所选路径、版本、操作说明和用例关联。见 Companion `repositories/scope.js`、`source-first-acp.js`，Agent `inventory/test_tool_sources.py`。

<a id="ana-11"></a>

## ANA-11 多代码仓分析

**接入级别** 配置支持

**用途和入口**　先登记各仓库，再在新建分析选择一个主仓和关联仓。参考 [任务片段](../templates/analysis/task-input.json)，`repository=queue-core`，`source_scope=["src/queue"]`，`related_repositories=["queue-client"]`。使用 `behavior-test-v2` 和 `repository-local-v1`，引擎须声明关联仓能力。关联仓使用已登记的名称，不填本机路径、主仓名称或重复值。

**验证与交付**　保留源码范围预览、主仓和关联仓修订记录。以客户端调用与核心函数各一处为例，核对报告能按仓库还原调用关系。重名文件不得任意选一个。增量任务若拒绝更换关联仓，保留基线，另建任务验证新范围。交付仓库清单、版本与跨仓证据。见 Companion `pangea-api.js` 的 `relatedRepositoryFields`、`workbench-api.js` 与 `repositories/scope.js`。

<a id="ana-12"></a>

## ANA-12 测试方法论

**接入级别** 开放扩展

**用途和入口**　从资产库已批准历史缺陷提炼可复用检查项，或用引擎导入 [方法论候选模板](../templates/analysis/methodology.json)。按 [候选 Schema](../schemas/ana-methodology.schema.json) 准备 UTF-8 JSON。将 `source_item_ids` 替换为真实已批准缺陷的完整候选键 `<asset_id>:<item_id>`（取 `candidate_id`），不能使用资产编号或 DTS 单号代替。更新生成时间和适用条件，在同一份数据目录执行。

```powershell
pangea methodologies import --data-root "$data" --input templates/analysis/methodology.json
pangea methodologies list --data-root "$data" --status candidate
```

**验证与交付**　未替换占位符应提示来源未批准或不存在。首次导入为 `candidate`，在方法论界面确认启用后可供新任务引用。相同 ID、内容不变应保留状态，更新内容后回到待确认。交付候选 JSON、来源条目、启用记录和新任务引用证据。方法论指导检查方向，当前风险结论仍需当前版本证据。见 Agent `methodology.py` 的 `import_methodology_candidates` 和 `pangea-agent/schemas/methodology_candidate.schema.json`。
