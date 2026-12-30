# 真机核验与设备接入

先按目标选路径。让 Agent 学会操作，走 LIVE-01、02、08 或 [团队知识](KB.md)。要让桌面端认出一台设备和具体端口，走 LIVE-04 至 07。已有会话需要上报执行结果，走 LIVE-09 至 12。三个阶段的验证记录分别保存，文件能被解析不代表真机已经执行。

源码位置中的 Companion 指 `dsh-pangea/plugins/dsh-pangea-companion/src/`，Desktop 指 `pangea-desktop/rc4/plugins/dsh-pangea-product/`，Verify 指独立仓 `pangea-verify/`。凡标为内部接口的调用，均由工作台或集成它的宿主发起。随附样例不携带凭据。`examples/live/transcript.json` 是模拟数据，严禁当作真实设备证据提交。

<a id="live-01"></a>

## LIVE-01 真机核验 Skill

**接入级别** 开放扩展

**用途与入口**　为新的业务域提供可检索的操作说明。复制 [目录模板](../templates/live/linkcheck/SKILL.md)，同步修改目录名、`name` 和 `description`。按 [可用示例](../examples/live/linkcheck/SKILL.md) 和 [引用页](../examples/live/linkcheck/references/operstate.md) 保持目录结构。通过「Skills」安装目录包，在「设置 → 流程绑定 → 真机核验」选中并保存。

**输入输出**　目录中放 `SKILL.md`。名称以字母或数字开头，推荐后续只用字母、数字、下划线和短横线。头部用两行 `---` 包裹，`name` 与目录同名，`description` 写业务域、对象、动作。正文先说明适用条件和禁止动作，再给操作、观察、清理与失败判据。输出是指定核验目标可用的指引及关联资料，设备命令通过 LIVE-09 调用。

**调用与异常**　流程选择限定候选集，宿主再按目标业务域、名称及描述匹配。目标缺业务域时从标题、核验目标等提取词。正文可提到另一技能名称，跟随一层。目录包首篇取最多约 4,800 字符，按正文 Markdown 相对链接加载关联资料，连主页最多八页。常见后缀包括 `md/txt/rst/py/sh/csv/json/yaml/yml`。单文件 Skill 无法授权读取相邻引用页。链接脚本只为阅读，不会自动执行。

**验证与交付**　[示例批次](../examples/live/batch.json) 的 `domain=linkcheck` 应命中示例 Skill 与字段说明。再换为无关业务域，确认没有误用。无匹配时检查绑定、是否启用、声明名及业务域。交付完整目录、绑定位置、命中片段与未命中对照。要验证团队知识自动选取，另开未命中同域手工 Skill 的任务。

**源码定位**　Desktop `flow-bindings.js` 的 `liveGrants`，Companion `live-skill-context.js` 的 `scanSkills/selectSkills/skillPages`。

<a id="live-02"></a>

## LIVE-02 项目 Skill 学习

**接入级别** 内部接口

**用途与入口**　适用于有版本要求的工具手册或自动化资料。宿主通过 `dsh-pangea-companion/skill-library` 冻结所选文本，再让学习会话和复核会话处理。同域已存在匹配的手工 Skill 时可直接返回 `manual`。

**输入输出与调用**　使用 [项目材料示例](../examples/live/materials.json)。`domain`、`version` 必填，`sourceId` 可选。`materials` 为 1–128 份 `{kind,name,text}`。类型选 `manual`、`tool`、`team`，同类名称忽略大小写去重，使用逻辑名或相对路径。每份 UTF-8 纯文本最多 1 MiB，合计最多 8 MiB，PDF、LFS 指针先转成实际资料。下例中 `input` 为示例 JSON，其余参数由已集成的宿主提供。

```js
import { freezeSkillLibrary, learnProjectSkills } from 'dsh-pangea-companion/skill-library'

const library = await freezeSkillLibrary({ ...input, dataRoot })
const review = await learnProjectSkills({
  dataRoot, cwd, libraryId: library.id,
  environment: { firmware_version: input.version },
  providerId, model, learn, signal,
})
```

冻结返回 `id/domain/version/source_id/fingerprint/count`。学习或复用返回 `status`、`names` 和 `reviewed`。已复核的项目库由宿主在 `startCases` 的 settings 中指定 `skill_library_id`。每篇项目页不超过 4,800 个 UTF-16 码元，每次最多八篇，生成纯文本。旧 Run 的独立脚本机制不适用于此入口。

**异常、验证与交付**　将资料版本 `DEMO-1` 与环境版本对齐，通过 `getSkillLibrary` 查描述，再将环境改为 `DEMO-2` 应拒绝。各目标均须声明一致业务域。资料变化重新冻结，阵列型号影响复核缓存。交付指纹、库 ID、学习状态和未验证事项。未配置学习器时只能读取已复核结果，不能声称完成学习。

**源码定位**　Companion `live-skill-materials.js` 的 `projectSnapshot`，`live-skill-library.js` 的 `checkScope/prepare/learnProjectSkills`。

<a id="live-03"></a>

## LIVE-03 SSH MCP

**接入级别** 配置支持

**用途与入口**　在「环境管理 → 设备管理」保存连接后，进入「设置 → MCP → SSH MCP」选择环境并测试。供分析或讨论助手查询当前环境。真机核验执行会话有独立的 `liveverify` 工具集，无需另建同名 MCP。

**输入输出与调用**　配置选择对应 `environmentId` 和 `environmentUpdatedAt`。仅 SSH 方式只暴露 `exec`，目标为当前允许的 `host` 或 `array`。例如 `{"target":"host","commands":["cat /sys/class/net/lo/operstate"]}`。命令按顺序执行，每条最多 30 秒，出错停止，逐条检查实际输出和退出状态。任务专属的 `case_key`、`step` 在此方式下不能传。连接示例见 [环境字段](../templates/live/environment.json)。

**异常、验证与交付**　环境变更后重新选择，连接失败先逐角色核对管理地址、端口和登录方式。设备忙时查正在持有锁的工作，不重复启动。交付主机与阵列各自的测试结果、一条只读查询的脱敏摘要和停用验证。选择「不使用 SSH」后用新会话复查。不要保存或复制会话令牌。

**源码定位**　Desktop `client.js` 的 `select-ssh` 与 `ssh-extension.js`，Companion `ssh-targets.js`、`live-verification-mcp.mjs` 的 `sshOnly`。

<a id="live-04"></a>

## LIVE-04 主机接入

**接入级别** 配置支持

**用途与入口**　在「环境管理 → 设备管理」新增 Linux 测试主机，先测试 SSH，再采集物理网口。按 [环境示例](../templates/live/environment.json) 的 `host` 对照字段。该文件说明宿主结构，桌面端通过表单保存，示例地址及密钥路径须替换。

**输入输出**　连接需要 `ip`、`username`、`port`（默认 22，范围 1–65535）、`auth_kind`。密码方式填密码，密钥方式用 `key_path` 和必要的口令。宿主可记录 `default_workdir` 和 `probe_tools`。`protected` 记录管理地址、管理网卡、系统盘。`test_resources` 记录指定的数据网卡、数据地址、块设备、路径等。分别列出实际对象，避免把管理口放进业务范围。

**调用与异常**　主机采集内置读取 `ip -o -d link show`、`ip -o addr show` 及 sysfs，补充 PCI、驱动、DMI 和链路信息。可选工具缺失时保留已获得的地址与接口证据。逻辑口、VLAN、bond 与物理口分开看，不能用接口后缀推算插槽。缺地址不等于物理口不存在。

**验证与交付**　对照同一时点设备输出交付「网卡名、物理槽位、MAC、链路、所属逻辑接口」清单。确认管理口被排除，至少核对一个无业务 IP 的物理口。字段缺失时附原始命令状态与缺失原因，避免把未采集写成 DOWN。

**源码定位**　Companion `execution/environment.js` 的 `normalizeEndpointForStorage`，`execution/host-collect.js`、`execution/host-topology.js`。

<a id="live-05"></a>

## LIVE-05 阵列接入

**接入级别** 配置支持

**用途与入口**　在设备管理保存阵列连接，重采卡件和端口。按 [阵列字段](../templates/live/environment.json) 的 `array` 填写，连接通用项沿用 LIVE-04。宿主可记录 `default_process`、`default_log_paths`、`probe_tools` 和 `test_resources.port_slots`。若需限定版本，核对环境 `firmware_version`。

**输入输出与调用**　内置 Dorado 采集器在同一 SSH 连接读取 `/proc/osp/bsp` 判定控制器，使用 `anytest intfboardallinfo`、`anytest sysshowport` 获取卡件、端口和链路。通过 `slot-port`、`portid`、`Name` 关联 Linux 网卡和 MAC。例 `A1-0` 对应 `A.IOM1.P0`，`eth-s4` 仅为网卡名。`anytest show port` 不可用时重点查 `Name` 和系统网卡资料。

**异常、验证与交付**　对照一个 UP 口和一个含 `unknown speed` 的 DOWN 口，核实速率多词未导致尾列错位或整行丢失。检查 VRF 从口未被当成 bond 成员。交付控制器、槽位、卡件、物理口、网卡名、MAC、链路及原始证据。要增加全新厂商格式需适配内置采集和解析器，安装 Skill 不会替换它们。

**源码定位**　Companion `execution/dorado-collect.js`、`execution/dorado-output.js`、`execution/array-nics.js`、`execution/direct-probe-policy.js`。

<a id="live-06"></a>

## LIVE-06 交换机接入

**接入级别** 配置支持

**用途与入口**　按 [交换机字段](../templates/live/switch.json) 在设备管理中保存连接名称与 `switch` 端点，指定管理地址、端口、用户名与密码或密钥方式。已有交换机登录条件时采集端口，只有邻居证据时记录可核实的连线，缺失端口保留待确认。

**调用与输出**　现有采集适用于兼容下列命令和表格格式的设备。接口先尝试交互终端，处理分页，支持相应的 SSH exec 路径。采集结果供拓扑匹配使用。

| 内置命令 | 对应观察 |
| --- | --- |
| `display interface brief` | 物理端口及状态 |
| `display lldp neighbor`、`display lldp local` | 邻居与本机端口标识 |
| `display mac-address dynamic` | 动态 MAC 与端口对应关系 |
| `display eth-trunk`、`display port vlan`、`display interface` | 扩展采集聚合、VLAN 和统计 |

**异常、验证与交付**　检查分页截断、命令权限、聚合口及同一 MAC 多位置。LLDP 缺失时不能据此断言未连接。交付端口列表、一条可核对的邻居或 MAC 记录和冲突清单。新增厂商命令集需开发采集器和回显解析测试，桌面端没有可替换命令集的配置文件。

**源码定位**　Companion `execution/switch-profiles.js`、`execution/switch-collect.js`、`execution/switch-output.js`、`execution/switch-details.js`。

<a id="live-07"></a>

## LIVE-07 环境组网

**接入级别** 配置支持

**用途与入口**　在环境组网中选择设备，手动连到具体物理口或通过「自动发现拓扑」核对候选，保存后供真机任务选择。直连主机与阵列也可建网。只需要静态核对时优先读取已有证据，不启动主动发包或抓包。

**输入输出与调用**　桌面端记录设备、端口、连线、组网标识与修订号。核验按 `environment_id` 和所选 `network_selection` 解析实际主机、阵列及连接版本。版本过期、端口已删除、连接已变更时刷新并重新选择。虚线候选、手工记录和设备实测要分别标明来源。

**独立引擎示例**　若任务是转换既有 Topo 文件，使用 Verify 的 `topo-adapt` 或 `topology_adapt`。复制 [转换器](../templates/live/adapter.mjs)，在 `adaptTopology(rawInput, context)` 中把现场数据转成 [规范结构](../examples/live/topology.json)。示例支持规范 JSON 或外加一层 `profile`。每个节点配置角色与至少一条 SSH 或 HTTP 通道，可用 `jump_via` 指向跳板。独立引擎节点角色包括 `host/controller/switch/bmc/jump`。桌面端的 `array` 端点和该结构分开处理。

在有配套 Verify 源码和依赖的环境运行下例。工作目录为开发包根目录，`$verify` 替换为独立仓路径。不传 `--save true` 只做解析与规范校验。

```powershell
$verify = 'D:/work/pangea-verify'
node "$verify/bin/cli.mjs" topo-adapt --adapter templates/live/adapter.mjs --raw-file examples/live/topology.json
```

**验证与交付**　桌面端重开组网检查端口落点，再试旧修订能否被识别。独立示例应返回 `saved=false`、`topology_id=lab-demo` 和 `test-host`。分开提交桌面组网清单与独立转换器记录，后者不会自动登记到桌面设备管理。

**源码定位**　Companion `execution/manual-topology.js`、`execution/verification-networks.js`。Verify `bin/cli.mjs`、`src/topology.js`、`src/mcp-server.js`。

<a id="live-08"></a>

## LIVE-08 测试工具接入

**接入级别** 配置支持

**用途与入口**　需要 Agent 查工具源码时，在新建分析的「测试工具代码参考」选择仓库及相对路径。需要稳定复用工具规则时，采用 LIVE-01 的 Skill 或 LIVE-02 的版本化材料。只有实际传给核验网关的受支持调用才产生设备回执。

**输入输出与调用**　分析端 `test_tool_sources` 中每项使用 `repo_id` 与 `paths`。预览操作为 `preview-test-tools`。分析 Run 冻结已选材料，核验按目标相关性提供片段与来源。已有 Run 可由宿主调用 `freezeRunSkillLibrary({dataRoot,runId,domain,version})`，读取冻结手册与标记为 `test_tool_reference` 的资料。用 [项目材料示例](../examples/live/materials.json) 对照手动整理的格式。

**异常、验证与交付**　冻结范围外的文件、失效路径、二进制和缺失正文不得当作已阅读。只提供片段时核对警告和版本。脚本作为资料上传不会成为可随意执行的设备工具。交付工具仓提交号、相对路径、支持版次、提取依据和一条从原文到任务引用的对照。

**源码定位**　Companion `test-tool-picker.js`、`live-skill-context.js` 的 `findReferences`、`live-skill-materials.js` 的 `freezeRunSkillLibrary`。

<a id="live-09"></a>

## LIVE-09 核验执行协议

**接入级别** 内部接口

**用途与入口**　桌面端对分析 Run 的用例进行单条或批量核验，通过 `prepare_case` 与 `start_case` 重新读取 Run、原始标识、变体和摘要。集成方可使用 `dsh-pangea-companion/case-parser` 的 `parseCaseBatch` 无设备预解析。外部来源由宿主适配，当前桌面流程不能直接填写任意用例 API 地址。

| `source.kind` | 输入与处理 |
| --- | --- |
| `analysis` | 来源 ID 为 Run，宿主还原并核对 `cases`。只有此路径附带原 Run 冻结引用。 |
| `import` | `workbook` 为 XLSX 字节，可选 `settings.sheet`。拒绝旧 XLS、宏、公式、外链或合并单元格。 |
| `paste` | `text` 接受表头数据、CSV、TSV、JSON、栏目或简写，多个文本块用独立一行 `---` 分隔。 |
| `api` | `payload` 或宿主注入的 `fetchCases({id,signal})` 二选一。汇总完整分页，`total/count` 与数据量一致。 |

**输入输出与调用**　每批只取一个来源，也可传已标准化的 `cases`。外部目标给唯一 `target_key`、标题、业务域、`steps` 数组，每步优先填 `action/expected`。文本步骤必须另有 `expected_results`。可加前提、约束、变体、清理。限制 10,000 条和 8 MiB 标准化快照。预解析返回来源、计划及耗时。执行由 `LiveVerificationService.startCases(batch,settings)` 发起，`dataRoot/cwd/environment_id/provider_id/agent_model` 由宿主配置，禁止外部用例自带工作区和连接。参考 [完整批次](../examples/live/batch.json)。

**任务内调用顺序**

1. 读取任务输入与本次工具列表。开始前记录基线。若提供 `work_plan`，按 `case_key` 和 `kind=plan/retry/evidence/blocked` 同步进展，计划本身不会执行命令。
2. 只读用 [exec 参数](../examples/live/exec.json)。目标 `host/array`，`commands` 按顺序执行，首错即停，保留已成功项。`interactive` 接收 `exchanges` 中的 `send/expect/timeout_seconds`。后台使用 `bg_start` 返回的 `job_id` 调 `bg_read/bg_stop`。
3. 状态变更前在 `register_cleanup.items` 为实际对象登记对应的 `target/description/command`，按当前会话允许的路由填写。先确认登记成功再变更。宿主逆序清理，需核对回收回执与基线。缺乏可行恢复时停止关联步骤。
4. 仅当工具列表含 `array_command` 时传 `route` 与单行子命令列表。`pgd` 由宿主加 anytest，`nas/ntt/xnet/nof` 使用进程代号 12，`fru` 使用 21，`process` 另填正整数 `process_id`。不重复拼接入口。这里的进程代号与操作系统的 PID 含义不同。
5. 结果用 `submit_result` 的 `result` 字段包装，按 LIVE-10 或 11 提交。格式错误仅修正结果，不能重放已执行的操作。

**异常、验证与交付**　测试重复 ID、缺预期、分页不全、要求打桩的普通用例及首错中止。交付原始输入、预解析结果、关联任务 ID、逐步回执与清理状态。预解析阶段不接触设备。

**源码定位**　Companion `index.js`、`live-case-parser.js`、`live-case-request.js`、`live-verification.js`、`live-verification-mcp.mjs`、`live-array-command.js`。

<a id="live-10"></a>

## LIVE-10 核验回执

**接入级别** 内部接口

**用途与入口**　普通用例使用 [业务结果结构](../schemas/live-case-result.json) 和 [示例结果](../examples/live/result.json)。[模拟回执](../examples/live/transcript.json) 是离线判断所需的最小字段，实际任务只能引用本次网关实录。

**输入输出与调用**　输出 `schema_version=live-case-result-v1` 和 `items`，每个原目标恰好一项。`business_outcome` 取 `met`（满足，含符合预期的拒绝）、`not_met`（已观察到不符）、`inconclusive`（已尝试但证据不足）或 `not_run`（未执行）。未决或未执行给出原因。`steps` 逐步填从 1 开始的原编号 `step_index`、`observation` 和本次 `evidence_command_ids`。`met` 要覆盖原用例所有步骤。阻断后续步骤时不虚构回执，原因写入 `notes`。

**异常与判据**　预检、被拦截、超时、仅启动后台进程、清理回执不能单独证明业务成功。不同目标不得借用证据。`cleanup_verified` 只有回读后才能置真。覆盖状态 `hit/not_hit/unverified/not_required` 单独判定。只有独立计数回执逐行覆盖全部目标且全正或全零时才报告命中或未命中。业务回执不可充当覆盖计数，外部未关联的覆盖点保持未证实。

**验证与交付**　在开发包根目录运行 `python -B tests/test_knowledge_live.py -v`，应接受所给模拟结果，拒绝本样例中错误会话、缺失证据和错配步骤。该自测针对单一只读例子，真实产品以宿主校验为准。交付结果 JSON、指向原回执的标识、未决原因与恢复状态，报告中标明模拟或实测。

**源码定位**　Companion `live-verification-result.js` 的 `validateCaseItem/validateVerificationResult`、`live-verification-cli.mjs` 的 `submitResult`。

<a id="live-11"></a>

## LIVE-11 故障注入核验

**接入级别** 内部接口

**用途与入口**　从已推送的打桩任务或融合构建进入核验。`fault_injection` 使用构建和桩点信息，`direct_risk` 走直接风险核验。普通用例的 `business_outcome` 不能替代风险 `verdict`。

**输入输出与调用**　核对 `run_id`、`fault_injection_task_id`、`fault_injection_build_id` 和目标。融合构建按已保存的构建项还原任务。宿主从交付记录读取 `points/profiles/marker_strings/replace_files`。构建信息不完整时明确选择已推送历史构建，不能任取最新下载文件。按 LIVE-09 保留原始基线、触发观察、命中记录、独立业务观察和恢复回读。

| `verdict` | 使用条件 |
| --- | --- |
| `confirmed` | 真实证据支持原风险描述 |
| `excluded` | 触发条件、相应业务判据及恢复均经核对，可以提出排除结论 |
| `not_triggered` | 尝试过，当前证据显示未触发 |
| `blocked` | 缺少执行条件或无法继续，说明阻塞原因 |

**异常、验证与交付**　参考 [阻塞示例](../examples/live/risk-blocked.json) 和 [风险回执结构](../schemas/live-risk-result.json)。除 blocked 外每个目标至少引用一条本次实际命令回执。`hits` 为文本，`observed_behavior` 保留观察，`notes` 记录限制。排除风险还要复核命中证据、业务回显和清理，只有命令成功或只有桩计数均不充分。预期拒绝需保留实际产品拒绝的证据。交付目标、桩点、构建 ID、命中及业务回执、清理复核和最终确认状态。

**源码定位**　Companion `index.js` 的 `verificationSource` 调用处，`live-verification-result.js`、`live-verification-evidence.js` 的 `validateExclusion`。

<a id="live-12"></a>

## LIVE-12 构建包部署

**接入级别** 配置支持

**用途与入口**　在真机核验的关联构建包区域选择已保存环境与已就绪文件，执行「烧包前复核」。现有流程支持复核和人工部署登记。自动烧包执行器尚未作为可配置 Skill 开放。

**输入输出与调用**　宿主按 `build_id/request_id/job_id/package_id/package_sha256` 五项固定构建身份。同一构建重试可能沿用 build_id，另四项也要核对。记录中的 `auto_request_id/auto_job_id` 在核验侧映射为 `request_id/job_id`。仅有人工标签的包缺少完整身份，不能直接进入受管文件复核。

1. `check-burn` 按已选构建和环境复算 SHA-256，返回 `checked`，带五项身份、`environment_id` 和真实目标 `target_key`。先核对实际端点是否与计划一致。
2. 由现场执行者按获准流程手工部署，并回读设备版本。此时才在原环境确认已部署。`register-deployment` 使用 `confirmed=true` 和上一步目标标识，回执 `deployment.source=manual`。
3. 最后检查关联任务的确认结果与恢复状态。已下载、复核通过、已登记部署、核验通过分别记录。

**异常、示例与交付**　例如同一环境 ID 下临时更换 [主机连接](../templates/live/environment.json)，旧目标标识不再适用。文件被占用、摘要变化、构建重跑或端点改变时停止登记并重新复核。在隔离环境测试错包或换机时旧回执不得沿用，不必真实烧包。交付五项身份、目标标识、复核时间、实际部署版本回读和核验任务 ID。

**源码定位**　Companion `live-build-package.js` 的 `registeredPackage`、`live-burn.js` 的 `withBurnPackage/manualBurn/packageVerification`、`live-verification-view.js` 的 `check-burn`。
