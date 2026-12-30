# 打桩、自动构建、取包与真机核验

先按要交付的东西选入口。已有内网工具时，沿用它能稳定返回的数据。任何模式都需要用实际流水线记录证明提交和制品归属。

| 本次任务 | 先读 | 从这里复制 |
| --- | --- | --- |
| 接入编译平台，需展示分支、变体等表单 | BUILD-01、04、05、06 | [完整 Python 包](../examples/intranet-build/skill/company-build/)、[带参数清单](../examples/intranet-build/pangea.parameters.example.json) |
| 公司已有 MCP 构建服务 | BUILD-02、05、06，下载另看 07 | [MCP 示例程序](../examples/intranet-build/mcp/server.py)及其上级目录里的 skill 依赖 |
| 复用能调用内网 CLI 的普通 Skill | BUILD-03、05、06，按需看 07 | [普通 Skill](../templates/build/agent-ci/SKILL.md)及同目录脚本 |
| 只替换下载器或增加续传 | BUILD-07、08、09 | [独立取包 Skill](../examples/intranet-build/skill/company-fetch/) |
| 从源码到核验全链路 | 10 → 11 → 01、02、03 三选一 → 05 → 06 → 07 或 08 → 09 → 12 | [接入记录模板](../templates/build/acceptance.md) |

**共用规则**

- [接入示例](../examples/intranet-build/README.md)中的 Python 和 MCP 使用离线模拟库，ZIP 只有演示标记。改接公司平台时替换模拟提交、进度、制品和下载逻辑。正式适配不得在接口故障时返回模拟成功。普通 Skill 模板默认未接内网。
- [完整协议与错误码](../examples/intranet-build/CONTRACT.md)给出各动作 JSON。协议脚本读 stdin 并写 stdout，MCP 使用 arguments 和 structuredContent，普通 Skill 接收动作和输入并返回单个 JSON。不要将三种调用外壳混用。
- 出包号 `build_id` 关联已推送清单。一次启动使用一个 `request_id`，平台受理后分配 `job_id`。下文称这三个值为“三编号”。查询、取消、读产物都使用同一组三编号。重建保留出包号，另建请求。恢复跟踪沿用原请求。
- 示例中的标识、提交与摘要均为虚构值。只在隔离环境试跑。内网凭据由获授权的适配器或平台取得。手册、表单、回执和脱敏记录不保存密钥。
- 从开发包根目录执行 `python -I -B tests/test_build_adapter.py` 可离线检查新模板。运行 `python -I -B examples/intranet-build/tests/test_build.py` 可验证配套模拟服务。离线、桌面实际绑定、内网 CI、真机各自给出结论。每项按[接入记录](../templates/build/acceptance.md)交付，保留成功和异常各一份证据。
- 定位路径采用两个仓库前缀。**Desktop** 表示 `pangea-desktop/rc4/plugins/dsh-pangea-product/`，**Companion** 表示 `dsh-pangea/plugins/dsh-pangea-companion/src/`。离线接入无需源码。源码中的宿主事件、内部存储和插件路由仅供排查，不能当作公开接入协议。

<a id="build-01"></a>

## BUILD-01 自动化构建 Skill

**接入级别** 开放扩展

**用途与入口**　让宿主逐动作运行 Python。复制 [company-build](../examples/intranet-build/skill/company-build/)，改名时同步目录、SKILL.md 文件头及 pangea.json 的 name。在「Skills → 安装为构建或取包技能」选此完整目录或其 ZIP。在「设置 → 流程绑定 → 打桩自动构建」刷新、选择、检查并保存。用「代码打桩 → 内网构建 → 流水线」启动已推送的测试出包。

**输入输出**　[清单](../examples/intranet-build/skill/company-build/pangea.json)声明三段版本号、`capability=build`、`protocol=pangea-build-v1`。actions 包含 start、status、artifacts，按平台能力选配 cancel。脚本放 scripts 直属目录，脚本文件名用英文字母或下划线开头，主名最多 96 个字母、数字或下划线，后缀 .py。每个文件最多 256 KiB，最多 64 个 Python 文件，合计不超过 2 MiB。可另带一份 platform.json。用[清单 Schema](../schemas/build-manifest.schema.json)和[启动输入 Schema](../schemas/build-start.schema.json)预检结构，脚本存在性、跨字段匹配和权限另由宿主核对。

**调用与示例**　把 [backend.py](../examples/intranet-build/skill/company-build/scripts/backend.py) 的 dispatch 接到内网。start 接收 [示例对象](../templates/build/agent-start.json)的 **input 内层**，包含 version=1、出包号、请求号、各仓 repo_id、branch 和完整 commit。已声明表单时再传 parameters。受理即回 [queued 与作业号](../templates/build/agent-start-reply.json)。服务按操作者、项目、请求号原子去重，输入含参数及其类型。同号同输入返回原作业，同号异输入报 REQUEST_CONFLICT。

**异常与恢复**　宿主以独立 Python 进程执行 `-I -S -B -X utf8`，工作目录每次重建。用 `PANGEA_BUILD_STATE_DIR` 保存跨调用状态，别依赖交互终端、pip 包或上次调用的临时文件。成功只向 stdout 输出 UTF-8 JSON 对象并退出 0。失败向 stderr 写一个固定错误码并非零退出。构建动作每次最多 30 秒，标准输出与错误合计不超过 256 KiB。已知网络错误按原请求有限重试，结果未知时先查平台。协议包损坏会提示不兼容，不自动改走普通 Skill。

**验证与交付**　检查绑定后手动跑一次，再模拟同请求重放并在平台查作业数量。交付完整技能包、字段映射、返回的三编号及去重证据。「检查连接」只核对服务和工具，尚未验证流水线。定位 Desktop `build-skill.js`、`build-candidates.js`，Companion `fault-injection-workbench.js` 的 buildSkillRequest、`build-automation.js` 的 step。

<a id="build-02"></a>

## BUILD-02 自动化构建 MCP

**接入级别** 开放扩展

**用途与入口**　在「MCP 服务」添加已实现的构建服务，启用并确认已连接。在「设置 → 流程绑定 → 打桩自动构建」刷新后为各动作选不同工具。已有工具可以映射，名称不必与示例相同。推荐单独部署构建服务，绑定后普通会话无法直接调用已映射工具，新的 ACP 分析也会排除这台构建服务器。

**输入输出与示例**　[stdio 示例](../examples/intranet-build/mcp/server.py)依赖同一接入包下的 `skill/company-build/scripts/backend.py`。命令选择本机 Python。参数逐行填 `-I`、`-B`、server.py 绝对路径、`--state-dir`、独立可写的状态目录绝对路径。映射 start → build_start、status → build_status、artifacts → build_artifacts，可选 cancel → build_cancel。为各工具声明 inputSchema 和 outputSchema。读取 `params.arguments`，成功返回 `result.structuredContent` 对象。沿用 BUILD-01 的业务字段，省略 parameters。

**调用与异常**　构建操作每次最多 30 秒。工具执行异常回 isError=true 与固定错误码。平台真实编译失败仍是有效查询结果，回 state=failed。列表为空时查连接、是否按需加载、是否完整列出工具和结构化输出。纯文本回复即使看着像 JSON 也不够。MCP 构建只登记产物，下载另选 BUILD-07 或人工放包。

**验证与交付**　通过工具发现、启动、查询、读产物和可选取消逐步验证。留存脱敏 schema、启动参数、动作映射和实际作业记录。检查解绑后其他流程的工具可用性。定位 Desktop `build-providers.js` 的 mcpProviders、invoke 及 Companion `build-automation.js` 的 selection。

<a id="build-03"></a>

## BUILD-03 普通 Skill 构建

**接入级别** 开放扩展

**用途与入口**　复用外部 Agent 已可操作的内网工具。复制[完整目录](../templates/build/agent-ci/)，在 [SKILL.md](../templates/build/agent-ci/SKILL.md) 补齐每项实际调用和字段映射。通过「Skills → 安装技能」安装并启用，无需 pangea.json。刷新「打桩自动构建」，选择 Agent 执行方式的 Skill 和已检测的外部 Agent，使用该 Agent 默认模型。可用执行器见 [EXT](EXT.md) 的 EXT-05。此模式不要求开启内置 Agent Runtime。

**输入输出**　每次外部 Agent 接收 `{action,input}`，下载时另有 target。技能及附件每次复制到独立临时目录。启动返回作业号和 queued，后续回执见 BUILD-05 至 07。宿主可补齐已知标识，主动回传时必须一致。普通 Skill 不接收动态表单。模板不调用真实平台，未适配的动作返回 BUILD_AGENT_FAILED。

**调用与异常**　一次构建动作最多 120 秒。Agent 未确认提交时停止自动重提，先在平台按 request_id 查重。「检查绑定」不会运行 Agent。能出现在候选中只说明说明文件和执行器可用。若未发现，打开「不可用项与扫描提示」，逐项核对名称、正文、脚本、启用状态、user-invocable 和外部 Agent。正文或附件改变后重新核对绑定。

**两个开关**　选择执行 Agent 决定由谁操作工具。「允许 Agent 在出包推送后自动发起构建」控制关联讨论助手可否请求 start。关闭后仍可手动发起并由选中的外部 Agent 执行。讨论助手的 `pangea_intranet_build` 支持 list、status 和获准的 start，status 查本地记录。跨分析 Run 的出包或已有构建历史的重建在界面确认。

**示例、验证与交付**　从开发包根目录运行下列命令。第一份 JSON 是本轮输入，第二份是候选回执。预检只验证成功回执的字段、身份和下载后的长度，不验证 CI 真实性、实际检出或文件摘要。

```sh
python -I -B templates/build/agent-ci/scripts/check_receipt.py templates/build/agent-start.json templates/build/agent-start-reply.json
```

将候选回执副本的 request_id 改为其他值后应失败。交付实际操作已填全的技能、可用动作表、执行器及模型、一次真实作业和一次未确认启动的处置证据。定位 Desktop `build-candidates.js`、`build-agent.js`、`build-providers.js`，Companion `build-automation.js` 的 stopUnconfirmedStart。

<a id="build-04"></a>

## BUILD-04 动态构建参数

**接入级别** 开放扩展

**用途与入口**　仅协议构建 Skill 支持。参照[五种字段示例](../examples/intranet-build/pangea.parameters.example.json)修改根目录 pangea.json。在「打桩自动构建」保存工作区默认值。流水线的手动启动或重建可临时调整，允许助手发起时须补齐必填默认值。

**输入输出与示例**　parameters 声明 1–32 项，每项有唯一 key、label、type。text 是非空文本，integer 支持 min 和 max，boolean 传真布尔，select 限定在 1–64 个选项中，branch 可输入候选以外的短分支名。manifest_branch 用 branch，build_variant 用必填 select，从 debug、hitest、product、asan 选实际支持项。只有 start 增加如下嵌套字段。

```json
{"parameters":{"manifest_branch":"release/next","build_variant":"hitest","parallelism":2,"collect_logs":false}}
```

**调用与异常**　保留 false 和 0，未填的可选值省略。按实际字段映射到 CI 并存储本次参数，查询和重试均沿用原请求。表单不能改写业务仓 branch 或 commit。声明动态 build_variant 后不再使用静态主包变体覆盖。非法声明或提交值检查 INVALID_BUILD_PARAMETERS，先查提示的参数序号、保留名、选项和类型。

**验证与交付**　按[参数适配清单](../examples/intranet-build/PANGEA-Build-Skill-Adapter.md)测默认、单次覆盖、非法值、重放和平台真实分支。交付参数声明、平台字段对照及构建记录。定位 Companion `build-parameters.js`、`build-parameter-form.js`、`build-automation.js` 的 startParameters，Desktop `build-skill.js`。

<a id="build-05"></a>

## BUILD-05 构建状态查询

**接入级别** 开放扩展

**用途与入口**　由原构建服务提供 [status](../examples/intranet-build/skill/company-build/scripts/status.py) 及可选的 [cancel](../examples/intranet-build/skill/company-build/scripts/cancel.py)。工作台轮询或从「内网构建 → 流水线」点「刷新进度」。绑定设置可选轮询 5–3600 秒和跟踪总时长 1–1440 分钟，单次调用时限另算。

**输入输出与示例**　输入三编号，协议回执保留三编号并附 state，可带 0–100 数字 progress。例如 `{"build_id":"build-001","request_id":"request-01","job_id":"job-9001","state":"running","progress":50}`。queued 和 running 继续查，succeeded 后读取产物，failed 和 cancelled 停止。普通 Skill 的 status 只回上述五种状态。cancel 仅被受理时回 stop，确认取消时回 cancelled。收到 cancel 返回 stop 或 succeeded，宿主会再查一次 status。对仍回 stop 的服务，工作台继续显示运行中，等待最终状态。

**调用与异常**　原请求与作业身份必须一致。确认取消前不能把断线、超时或 stop 记为已取消。调度器对识别出的暂时性故障最多重试三次，受跟踪截止时间约束。暂停后先恢复原服务和绑定，再点「恢复跟踪」。未确认的普通 Skill 启动按 BUILD-03 处理。解绑不会取消平台作业。

**验证与交付**　覆盖成功、真实构建失败、重复取消、取消与完成同时发生、断网后恢复。交付平台状态映射、每次查询三编号和终态证据。定位 Companion `build-automation.js` 的 step、advance 和 `intranet-build-view.js`，Desktop `build-providers.js`。

<a id="build-06"></a>

## BUILD-06 构建产物查询

**接入级别** 开放扩展

**用途与入口**　平台确认成功后，宿主调用 [artifacts](../examples/intranet-build/skill/company-build/scripts/artifacts.py) 读取实际检出和制品，结果见「内网构建 → 构建产物」与历史记录。此动作只登记元数据，文件交给取包流程。

**输入输出与示例**　输入三编号。回执带三编号、repositories、artifacts。以下是主包条目，完整外层见[协议的读取产物部分](../examples/intranet-build/CONTRACT.md)。

```json
{"package_id":"pkg-9001","artifact_ref":"artifact-9001","package_sha256":"9c56cc51b374c3ba189210d5b6d4bf57790d351c96c47c02190ecf1e430635ab","file_name":"demo.bin","total_bytes":8}
```

平台给出 1–64 个唯一包号，主包放首位，其他附件保留在历史中。artifact_ref 是稳定引用，禁止填带签名的下载链接。摘要取自真实制品。主包变体若有证据可回 build_variant。动态变体从原请求读取。静态变体由协议 Skill 的 platform.json 中 main_package.include 和 exclude 控制，匹配语法由适配器实现。必须唯一命中主包。

**调用与异常**　从 CI 实际检出记录读取每仓 repo_id、branch、commit。业务仓缺失、未知或版本冲突停止登记。确实只提供 MANIFEST 时，返回单条真实 MANIFEST 记录，界面会注明未核对业务仓。主包歧义报 ARTIFACT_AMBIGUOUS。多任务逐项登记，已有手工包或核验依据会受到保护。恢复中断登记时沿用已核对的回执，避免重复启动。

**验证与交付**　让受控测试平台返回正确检出、错提交、仅 MANIFEST、两个主包候选四种样本。交付脱敏回执、匹配规则、平台证据、实际登记数和未登记原因。定位 Companion `build-automation.js` 的 checkoutEvidence、normalizedArtifacts、publish 及 Desktop `build-skill.js` 的 platformConfig。

<a id="build-07"></a>

## BUILD-07 独立取包 Skill

**接入级别** 开放扩展

**用途与入口**　适用于 CI 只提供制品编号，或下载由另一平台承担。复制 [company-fetch](../examples/intranet-build/skill/company-fetch/)，通过「安装为构建或取包技能」安装。在「设置 → 流程绑定 → 构建包获取 → 修改取包方式」选「指定独立取包 Skill」。普通 Skill 也可在这里另选执行 Agent，遵循 BUILD-03。

**输入输出与示例**　[独立清单](../examples/intranet-build/skill/company-fetch/pangea.json)声明 capability=fetch，仅保留 actions.fetch 指向 scripts/fetch.py，无 parameters。使用[示例配置](../examples/intranet-build/skill/company-fetch/platform.json)试跑时，将 artifact_directory 指向模拟制品目录的本机绝对路径。真实适配时依据制品索引取包，不依赖另一个 Skill 的私有状态目录。

```json
{"build_id":"build-001","request_id":"request-01","job_id":"job-9001","package_id":"pkg-9001","artifact_ref":"artifact-9001","package_sha256":"9c56cc51b374c3ba189210d5b6d4bf57790d351c96c47c02190ecf1e430635ab","offset":4}
```

**调用与异常**　协议脚本从环境变量 `PANGEA_FETCH_TARGET` 取已有 .part 路径，普通 Agent 从外层 target 取。先查身份和实际文件长度，再从 offset 追加，不能替换、删改或重命名目标。已有 abcd，追加 efgh 后回 `{"bytes_written":8,"total_bytes":8,"complete":true}`。bytes_written 计算累计字节。回传身份必须与请求一致。HTTP 续传核对对象、206 及 Content-Range 起点。服务器忽略偏移时停止追加，报 RANGE_NOT_SUPPORTED，由宿主从零重取。制品过期报 ARTIFACT_EXPIRED，版本改变报 ARTIFACT_CHANGED。协议脚本走 stderr 固定错误码，普通 Agent 通过 error 对象报告失败，支持明确报告 RANGE_NOT_SUPPORTED。

**验证与交付**　先取全包，再测试断线续传、拒绝 Range、错误摘要和原包过期。提交下载脚本、脱敏配置、每次偏移与累计长度、最终摘要和异常记录。定位 Desktop `build-fetch.js` 的 fetchArtifact、`build-agent.js`，Companion `build-package-store.js`。

<a id="build-08"></a>

## BUILD-08 构建与取包一体化

**接入级别** 开放扩展

**用途与入口**　一个 Skill 可同时完成构建和下载。在「打桩自动构建」绑定后，于「构建包获取」选择「跟随构建 Skill」。需要自动下载时再核对 BUILD-09 的开关。

**输入输出与示例**　协议包保留 [company-build 的构建清单](../examples/intranet-build/skill/company-build/pangea.json)，另放 [scripts/fetch.py](../examples/intranet-build/skill/company-build/scripts/fetch.py)。**构建型清单不可在 actions 声明 fetch**，也不可将 fetch.py 复用成某个构建动作。宿主直接发现该文件。前四个构建动作按 BUILD-01、05、06，取包以 BUILD-07 的六个制品身份字段和 offset 执行。普通 Skill 需实现 fetch 操作，跟随时沿用同一 Agent。

**调用与异常**　成功登记后检查显示支持取包。只显示「仅登记产物」时先核对所选服务类型、实际脚本位置和当前绑定。没有下载入口的协议包或 MCP 可改配独立取包。变更脚本、配置或 Agent 前先处理在途作业。切换下载器可能中止原下载，针对同一包点「重新取包」，无需重建。

**验证与交付**　证明 start 和 fetch 最终指向同一 job_id 及主包。下载失败后重试应保持 request_id 不变，CI 作业数不增加。交付一体化目录、构建回执、下载回执和本地摘要。定位 Desktop `build-skill.js` 的 buildDeclaration，Companion `build-automation.js` 的 guardRows、`intranet-build-view.js` 的 FetchSettings。

<a id="build-09"></a>

## BUILD-09 构建包管理

**接入级别** 配置支持

**用途与入口**　「设置 → 构建包管理」设置存储目录、构建成功后自动下载主包和单次取包超时。默认自动取主包，超时默认 30 分钟，可选 1–1440 分钟。取包方式由「流程绑定 → 构建包获取」配置。只选「仅人工放包」会停止在途与排队下载，保留自动下载偏好。

**输入输出与示例**　输入已登记的制品及本机可写目录。默认落在 `<数据目录>/instances/workbench/artifacts/<工作区键>/<请求键>/<包键>/`。新位置只影响后续下载，旧包留在原处。人工放包用「打开放包目录」，把已完成文件放入所选数据根下的 inbox，点「立即扫描」。按 SHA-256 匹配，例如改名后的同一份 demo.bin 仍可匹配。同名不同摘要的文件继续留在原处。人工放包与手工填写包号是不同操作。

**调用与异常**　下载、校验、可用分别反映传输和校验进度。同一调度器同时处理至多两个下载任务。临时网络或超时等可重试错误由取包流程最多重试两次，非零偏移不支持续传时最多从零重取一次。工作台独立计算 SHA-256，校验通过后提供「打开目录」。目录不可用或空间不足时处理实际写入问题，检查旧目录临时文件，再对原记录重试。删除本地包会保留远端登记。不要手工编辑内部索引改变状态。

**验证与交付**　用[离线包验收场景](../examples/intranet-build/README.md)测试自动取主包、关闭自动后手动取包、人工改名、错误摘要、换目录。交付设置、实际文件位置、摘要和来源记录。定位 Companion `build-packages-view.js`、`build-package-store.js`、`build-package-files.js`、`build-package-inbox.js`。

<a id="build-10"></a>

## BUILD-10 Git 仓库配置

**接入级别** 配置支持

**用途与入口**　在项目中添加源码仓，在「代码打桩 → 代码同步 → 仓库配置」或「代码来源与高级设置 → 代码仓库与构建」逐仓核对。普通本地文件夹可先分析，打桩前关联相应 Git 仓。可选已有本地仓或克隆地址，base_ref 为关联分支、标签或提交。使用用户已有的 Git 与 SSH 环境，检查用户配置、主机指纹和非交互凭据可用性。

**输入输出与示例**　下表是界面录入对照，不能将表格直接导入。同步来源来自远端，打桩目标使用个人分支。来源不能与个人分支或目标同名。指定本地仓库根目录，并确保所选远端有唯一的推送地址。

| 界面 | 内部字段 | 示例 |
| --- | --- | --- |
| 个人开发分支 | personal_branch | qa/demo |
| 推送远端 | remote | origin |
| 远端目标分支 | remote_branch | qa/demo |
| 同步来源分支 | sync_branch | master，可换成需要的基线 |
| 打桩前自动同步 | auto_sync | 开启 |

**调用与异常**　刷新远端分支，必要时创建本地跟踪分支后再保存。同步只更新独立副本。合成出包或恢复时才涉及推送。master、develop 开头的分支受保护，不能用作打桩个人目标。关闭自动同步后手工同步，来源变化再次同步。冲突或合成时远端发生变化，应先查差异、处理冲突并重新同步，禁止用强推抹平差异。界面已有流水线链接不能替代自动构建服务绑定。

**验证与交付**　记录每仓来源、个人目标及副本对应的提交，核对分析目录未被改动。已获授权的测试出包再核对远端确认提交与 [start 输入](../templates/build/agent-start.json) 的 repositories 一致。交付配置对照、同步差异及冲突处置记录。定位 Companion `repository-settings-view.js`、`repositories/branch-policy.js`、`repositories/git-environment.js`、`fault-injection-sync.js`。

<a id="build-11"></a>

## BUILD-11 打桩执行器

**接入级别** 配置支持

**用途与入口**　从「代码打桩」选择用例、仓库、已发现的外部执行器和打桩模型。选择交付形态 product_package 或 unit_test。整包模式下的目标部署变体 debug 或 hitest 用于核验与补丁复用检查，流水线编译参数另按 BUILD-04 配置。可配置执行器和预算，宿主与执行器间的 v3 结果格式属于内部接口，不能通过上传任意构建 Skill 注册新执行器。

**输入输出与示例**　宿主准备 input.json 或内联任务，含 cases、analysis_context、repositories 和源码副本。执行器按指定路径写 result.json，包含 summary、delivery、points、profiles、edits、limitations。例行检查可选一个测试用例 CASE-01，核对恰有一个 case_key=CASE-01 的 profile，引用的 point_ids 均存在，每条 edit 携带 repo_id、path、point_ids、before 和 after。修改已有文件的 before 要唯一匹配，新增文件用 null。草稿和聊天结束信号都不能代替结果文件。宿主检查并应用修改，执行器直接改源码副本会被丢弃。

**调用与异常**　「代码来源与高级设置 → 本次打桩预算」可设探索时长、工具次数、总时长和无进展超时。基础默认依次为 30 分钟、40 次、60 分钟、10 分钟，多用例可自动增加次数，以当前界面为准。总时长必须大于探索时长。达到探索预算会尝试收尾。结果缺失或失败时先查执行器、模型、预算和结果预检，再处理基线变化或原文无法唯一匹配。生成与推送分开，执行器不自行推送。

**验证与交付**　对照原用例、结果、补丁预览及未提交改动。合成并推送只在获授权的个人分支进行。交付选用的执行器和模型、预算、用例对应关系、补丁验收和[出包记录](../templates/build/acceptance.md)。定位 Companion `fault-injection-view.js`、`fault-injection-agent.js`、`fault-injection-budget.js`、`fault-injection.js` 的 checkInjectionResult 及 applyInjectionEdits。

<a id="build-12"></a>

## BUILD-12 构建包关联核验

**接入级别** 配置支持

**用途与入口**　在打桩任务或融合出包发起真机核验，查看「关联构建包」，选定目标环境并核对来源。自动登记包由任务保存的原回执定位。文件下载、烧包前复核、人工部署登记、真机核验结论分别记录。

**输入输出与示例**　使用 build_id、request_id、job_id、package_id、package_sha256 五项共同匹配。例子中 build-001 后来重新构建产生 request-02，旧任务仍登记 request-01 时应关联 request-01 的包。只手工填入包号或摘要时显示手工登记，不能由此推断已有可复核的本地文件。

**调用与异常**　已校验的本地包可对所选环境执行「烧包前复核」，核对身份、文件和完整摘要。复核本身不会安装软件。实际人工部署完成后才点「确认已部署至…」。已经部署的环境即使本地包缺失也可继续核验。融合成员登记不一致时提示冲突，结果保留在本次核验中，不自动回填到各包。不要按最新文件、包名或目录猜测归属。

**验证与交付**　验证同出包重建、融合冲突、本地文件被修改三种场景。交付[逐项证据](../templates/build/acceptance.md)，分别写明匹配的五项身份、目标环境、复核结果、实际部署和测试结论。模拟 ZIP 仅用于文件链路验证，不能烧包。定位 Companion `live-build-package.js` 的 registeredPackage、combinedPackage、localBuildPackage，`live-verification-view.js` 的 LinkedPackage 及 `live-verification.js`。
