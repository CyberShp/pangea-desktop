# 通用扩展与执行环境

从交付物选择入口。教 Agent 一种工作方法用 Skill，需要可重复调用的工具用 MCP。流水线需要真实的任务号、轮询和产物登记时优先查 [BUILD](BUILD.md)。本章源码路径默认相对 `pangea-desktop/rc4/plugins/dsh-pangea-product/`，涉及其他仓库时另标。

<a id="ext-01"></a>

## EXT-01 普通 Skill

**接入级别** 开放扩展

**目标和入口**　用单文件提供文字指引。在「Skills → 单文件技能」选 [triage-note/SKILL.md](../templates/extensions/triage-note/SKILL.md)，安装、启用。使用「设置 → 流程绑定 → 讨论助手」检查自动调用候选，或在会话中输入 `/triage-note`。风险分析、真机核验须检查各自候选列表。

**字段**　UTF-8、单文件不超过 256 KiB。首行 `---`，随后是 YAML，另一行 `---` 后接非空正文。`name`、`description` 必填，名称建议用小写英文、数字和中间短横线，长度不超过 100 个字符，最终受 DSH 技能名校验。正文写明触发条件、事实来源、操作、输出、资料不足时的处理。涉及 `disable-model-invocation` 或 `user-invocable` 时分别验证模型自动调用和用户调用权限。单文件安装会按宿主逻辑处理元数据，务必回读实际调用入口。

**验证与交付**　提交上述文件和一条输入“P1 DOWN”。预期摘要报告观测状态和待核实原因。输入空白应只提示证据缺口。只安装单个 MD 不会带入同名目录。缺脚本时按 EXT-02 重装。来源 `native-skills.js` 的 `parseSkill`、`writeSkill`，`discussion-bindings.js`。

<a id="ext-02"></a>

## EXT-02 脚本型 Skill

**接入级别** 开放扩展

**交付结构**　复制 [link-summary](../examples/extensions/link-summary/SKILL.md) 整个目录，保留 `SKILL.md`、`scripts/count.py` 和 `sample.json`。将目录名、YAML 的 name 和文中命令改成一致。资料可放 `references/`，资源放 `assets/`。将入口及依赖写入说明。常规目录包允许部分历史名称和缺省头部，推荐沿用单文件命名的可移植子集。目录包说明上限 1 MiB，整批最多 4096 个文件、32 MiB，ZIP 压缩前后都受限。勿包含加密项、链接、大小写重名文件或 Windows 保留名称。

**安装**　选文件夹或 ZIP → 安装技能。批量安装可选上级目录，文件归最近的 Skill 根。发现依赖清单不代表已安装依赖。特殊构建包走「安装为构建或取包技能」。普通包随选择提供资料，实际脚本调用取决于执行器、流程及可用工具。查询覆盖率的固定入口参见 [ANA-01](ANA.md#ana-01)。

**运行与验收**　在解压根目录的 PowerShell 执行下面的命令。本例约定标准输入为 JSON 数组，标准输出为计数字典，错误写 stderr，退出 2。这个约定仅适用于示例。

```powershell
Get-Content -Raw examples/extensions/link-summary/sample.json | python -I -B examples/extensions/link-summary/scripts/count.py
```

UP、DOWN 和 UNKNOWN 各为 1。重复端口应失败。再到 Skills 详情确认 3 个文件都在，检查缺失引用提示。交付完整目录、解释器版本、命令和两份回执。来源 `skill-import.js`、`skill-packages.js`、`build-candidates.js`。

<a id="ext-03"></a>

## EXT-03 MCP 本地服务

**接入级别** 开放扩展

**最小项目**　复制 [mcp_stdio.py](../templates/extensions/mcp_stdio.py)，保留协议分发层，用内部只读查询替换 `lookup`。示例的 `read_ticket` 只接受 `DTS` 加八位数字，未命中返回 `found=false`。真实服务按公司单号规则更新工具描述、inputSchema、校验和测试。DTS 角色只指向服务，PANGEA 不要求所有团队沿用这个演示工具名。

1. 在 PowerShell 运行下方命令。每行一个 UTF-8 JSON-RPC 消息。初始化、工具列表、两次调用应有 4 条响应，初始化完成通知无响应。标准输出只写协议消息并及时 flush，诊断写 stderr。
2. 在 MCP 页面添加本地服务。服务名 `ticket-demo`，命令为当前用户可用的 Python 绝对路径。参数依次为 `-I`、`-B`、脚本绝对路径，分别作为独立参数传入。不要依赖启动目录。启用后查看工具数。
3. 在风险分析中选择该服务并映射到 DTS 读单。用演示单号新建测试任务，核对工具实际调用和引用证据。模型未选工具时，保留请求日志，不能仅凭已连接判成功。

```powershell
Get-Content examples/extensions/requests.jsonl | python -I -B templates/extensions/mcp_stdio.py
```

**收发格式**　先 `initialize` 协商协议，收到 `notifications/initialized` 后允许 `tools/list` 和 `tools/call`。响应 id 原样回传。脚本同时返回 `content` 文本和 `structuredContent`，声明 `outputSchema`。参数无效返回 -32602，未知方法 -32601，后端失败用 isError 并给出可分享的原因。给生产请求设置超时，区分“接口失败”和“未命中”。[逐帧样本](../examples/extensions/requests.jsonl) 与 [自测](../tests/test_extensions_ops.py) 可复用。

**交付**　服务源码、参数逐项清单、依赖、样本、离线及实际调用记录。前台登录密钥不写入参数或示例。检查 `native-extensions.js` 的 `forwardingReason` 及 `analysis-extensions.js`。自动化构建另读 [BUILD-02](BUILD.md#build-02)。

<a id="ext-04"></a>

## EXT-04 MCP 远程服务

**接入级别** 开放扩展

在 MCP 页选 Streamable HTTP，例如 `https://tools.example.invalid/mcp`。用实际服务 URL 替换，按服务要求配置认证。先用 [EXT-03 请求序列](../examples/extensions/requests.jsonl) 联调服务端的初始化、工具列表和调用。每次 POST 发送单条消息，Content-Type 为 application/json，Accept 同时允许 application/json 和 text/event-stream。按服务协商版本处理会话头和通知。JSONL 文件是测试向量，不能整份作为一个 HTTP 请求。

**工作台与外部分析分开验**　启用且已连接才有机会转发。分析转发会检查配置来源、服务名、OAuth、自定义 env 或 headers、变量占位符、固定 cwd 和地址。含上述认证配置、继承配置、带账号或查询串的 URL、保留的 `ssh`、`liveverify`、`pangea-` 或 `pangea_` 名称均可能使服务仅限工作台。执行器还需声明 HTTP MCP 能力。保留服务原有认证要求，无法转发时记录能力缺口和工作台可用范围。

**验收**　工具清单能读，已授权样本返回结构化数据，未授权请求提示访问失败。再验证断线时必需/可选两种策略。交付脱敏端点、认证方式、协议版本、工具 schema、正反例及适用执行器。来源 `native-extensions.js`、`analysis-extensions.js` 的 `capabilities.http` 分支。

<a id="ext-05"></a>

## EXT-05 外部 Agent

**接入级别** 配置支持

**接入位置**　用当前桌面用户安装并登录相应 CLI，在新建分析中重新检测，选择执行器并刷新模型。Agent Runtime 页面保持关闭。Desktop 自动发现的三个命令与内部标识为下表所列。

| CLI | provider ID | 先验证 |
|---|---|---|
| `nga` | `pangea-nga` | 当前用户可运行、账号可用 |
| `codeagent` | `pangea-codeagent` | ACP 启动及模型读取 |
| `opencode` | `pangea-opencode` | 提供商、模型、当前用户配置 |

检测输入为用户 PATH 和已保存的实例配置，输出包括提供商可用性和诊断。发现 CLI、列出模型、启动 ACP 会话、转交 MCP 是四次独立检查。内置 provider 列表由代码声明，增加第四种执行器属于宿主开发。不能靠写一个任意 provider 名来注册。

**示例与交付**　对选定执行器运行 `Get-Command opencode` 等相应检查，在隔离工程提交只读小任务，要求返回一个已知文件名。再选 EXT-03 服务核对实际回执。列表为空查 PATH，模型为空查登录及模型权限，工具缺失查 EXT-04。留存 CLI 版本、模型 ID、任务号和工具结果。来源 Desktop `rc4/native/acp-settings.mjs`、`agent-path.mjs`，dsh-pangea 的 `plugins/dsh-pangea-companion/src/agent-discovery.js`。

<a id="ext-06"></a>

## EXT-06 讨论助手模型

**接入级别** 配置支持

在「设置 → 讨论助手模型」选择当前安装中提供的模型服务类型。准备接口根地址、模型 ID 和平台要求的认证。只填写页面支持的字段，例如测试网关给出的兼容根地址及精确模型名，不重复拼接推理路径。实际协议、凭据保存和连接由 DSH 模型提供商处理。没有匹配协议时须做提供商适配。

**验证与交付**　新建讨论，先要求“仅返回 DEMO-OK”，再用 EXT-03 的测试单查询验证工具调用。能对话但工具未调用时查模型能力、调用范围和 MCP 状态。另开新分析确认外部执行器未随之切换。交付非敏感字段映射、模型版本和两次独立回执。来源 dsh-pangea `plugins/dsh-pangea/src/client.js` 中的 `settings.section.view` 及同目录 `product-model-adapter.js`。

<a id="ext-07"></a>

## EXT-07 流程绑定

**接入级别** 配置支持

**操作**　先安装或连接，再进入「设置 → 流程绑定」。先确认任务属于哪个流程。表中值是源码定位键，不是要求用户导入的 JSON。

| 流程 | 允许选择 | 验证重点 |
|---|---|---|
| `coverage-query` | 一个已启用、带指定 Python 入口的个人或项目目录 Skill | 新查询产生资产 |
| `module-analysis` | MCP | 检查模块任务记录 |
| `branch-analysis` | MCP | 检查分支任务记录 |
| `coverage-analysis` | MCP | 与平台查询独立 |
| `risk-analysis` | Skill、MCP，可指定 DTS 和 CodeHub 角色 | 追踪单号、差异证据 |
| `live-verification` | 多个适用 Skill | 按实际目标匹配，设备由任务指定 |
| `assistant` | Skill、MCP | 自动调用范围和手工 / 调用分开测 |
| 打桩自动构建 | 协议 Skill、MCP、普通 Skill + 外部 Agent | 工作区构建绑定 |
| 构建包获取 | 跟随构建、独立 Skill、人工放包 | 自动下载开关及目录另配 |

下方 SSH MCP 单独选择已保存环境。分析和讨论场景使用内置通道，不能把它当作任意第三方 MCP 配置。见 [LIVE-03](LIVE.md#live-03)。

**规则**　未配置通常继承默认选择，明确清空代表停用该项，恢复默认重新使用默认发现策略。平台查询未绑定时才尝试旧目录。必需 MCP 不可用会阻止分析启动，可选 MCP 不可用会跳过并留下缺失证据。自动构建占用的 MCP 不可再按普通分析服务转交。新任务采用当前选择，恢复任务核对原快照。

**示例与交付**　把 `ticket-demo` 仅绑定到风险分析，依次验证已连接、停用且可选、停用且必需、恢复。保留绑定矩阵、新旧任务号、实际调用和缺失提示。来源 `flow-bindings.js`、`analysis-extensions.js` 以及 companion 的 `intranet-build-view.js`。

<a id="ext-08"></a>

## EXT-08 扩展生命周期

**接入级别** 配置支持

1. 安装前保存旧版目录、依赖版本、非敏感参数、使用流程和待完成任务。对 EXT-02 的脚本在副本中修改输出提示，整包更新，验证旧脚本不会被错误保留。
2. 确认安装来源与所有权。单文件更新要和已启用项同名。受管包更新可备份旧版。外部挂载目录移除注册时保留源文件。内置项和继承服务的可编辑性以详情为准。专用构建包按 [构建示例说明](../examples/intranet-build/README.md) 换版。
3. 停用后刷新绑定页，新任务不应获得停用项。删除 MCP 前确认使用流程，重新配置同名命令或端点后重新选择服务。遇到“已变化”时刷新详情并比较文件，避免覆盖并发修改。
4. 恢复原包和绑定，用新任务回读结果。旧任务恢复时核对旧版是否仍可用。记录无法恢复的快照，勿把重新运行当作恢复成功。

**交付**　用 [验收表](../templates/acceptance.md) 记录安装、发现、绑定、首次使用、异常、回退。来源 `native-skills.js`、`skill-packages.js`、`native-extensions.js`。离线脚本验证样例协议，实际启停及备份必须在隔离 Desktop 验收。
