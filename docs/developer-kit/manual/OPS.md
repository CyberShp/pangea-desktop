# 部署、更新与故障定位

适用于 Windows x64 安装版。除另行注明外，源码位置以 pangea-desktop 为根。不要把历史便携版的 ZIP、latest.json 和 update.json 混入安装版发布目录。本章的演练只读本地副本，不发起发布、安装或设备操作。

<a id="ops-01"></a>

## OPS-01 内网更新服务器

**接入级别** 开放扩展

**入口**　在「设置 → 版本与升级」核对当前更新源。静态文件形式如 `https://repo.example.invalid/stable/installed-latest.json`，挂载服务形式如 `https://repo.example.invalid/download?path=stable/installed-latest.json`。示例域名需替换。索引路径必须指向 JSON，path 参数最多出现一次，同源 HTTPS 跳转最多 5 次。系统需信任企业证书，客户端不携带网页登录 Cookie。还可从共享目录选绝对路径的 `release.json`。

**放置顺序**　取已批准发布的原文件。例如索引给出 5.0.9，先将 `PANGEA-Desktop-Setup-5.0.9-x64.exe` 和同名 .sha256 放入 `stable/5.0.9/`，再放 `release.json` 与 `release.json.sig`。从暂存地址回读，核对后最后发布索引。直链和 path 接口都按索引所在目录追加版本号和文件名。共享目录只使用配套的清单、签名和安装程序。

| 验收动作 | 服务应返回 | 异常处理 |
|---|---|---|
| 请求索引、清单、签名 | 200，每份不超过 65536 字节 | 不要返回登录 HTML |
| 首次请求安装包 | 200，原始 EXE 字节，若有 Content-Length 应等于清单大小 | 禁止对安装包动态 gzip 或 br |
| 已有 N 字节，发送 `Range: bytes=N-` | 206，`Content-Range: bytes N-M/总长`，片段为 M−N+1 字节 | 代理忽略范围返回合法 200 时整包重写。416 会从头开始 |
| 断流后再次下载 | 续传得到相同完整摘要 | 客户端限制单次空闲 60 秒，持续传输可以更长 |

**示例与交付**　当前客户端对安装包请求 identity。服务验收还应模拟允许 gzip 的首次 GET，覆盖旧客户端。分别保存首段和续传响应头、总字节数、客户端验签回执。检查错误版本、跨源跳转、错误范围、压缩响应均能识别。在授权的测试源验证，勿拿正式源做错误注入。来源 `src/main/installed-update-network.ts`、`src/main/installed-update.ts`。

<a id="ops-02"></a>

## OPS-02 更新清单

**接入级别** 配置支持

**数据流**　[索引示例](../examples/ops/installed-latest.json) 提供目标版本。客户端按该版本下载配套文件。签名覆盖 release.json 原始字节，即使是换行变化也会影响验签。将原始 .sig 及清单原样复制。客户端读取的[字段子集](../schemas/ops-release.schema.json)如下。

| 字段 | 值及约束 |
|---|---|
| schema_version / product | 数字 1、`PANGEA Desktop` |
| channel / platform / arch / profile | `stable`、`win32`、`x64`、`installed` |
| version | 三段十进制整数，每段 0–65535，不加前导零，和索引一致，升级需高于本机 |
| package.name | `PANGEA-Desktop-Setup-<version>-x64.exe` |
| package.size / package.sha256 | 1 至 2147483647 字节的整数，64 位小写十六进制摘要 |

**离线预检**　把已批准的目录树复制到测试暂存区，运行 [inspect_release.py](../templates/ops/inspect_release.py)。只读目录，成功返回 JSON，失败退出 2。

```powershell
python -I -B templates/ops/inspect_release.py "D:\Stage\stable" --current 5.0.8
```

输出 `signature_verified=false` 是刻意保留的边界。脚本只检查布局、签名编码、版本、长度与摘要。可信性由原生客户端使用内置 Ed25519 公钥验证。不能根据脚本通过批准上线。单文件导入可使用具备内嵌证明的正式 Setup。如果同目录已有外部清单或签名，则两份都要匹配。导入不会修改在线源。检查通过、下载完成、退出交接、重启确认是独立状态。

**交付**　目录清单、源版本、目标版本、预检输出和真实桌面验签状态。失败时保留原文件并定位差异，重新取正式发布产物。来源 `scripts/release-fresh.mjs`、`src/main/installed-update.ts`、`rc4/native/installed-update.mjs`。

<a id="ops-03"></a>

## OPS-03 安装及数据目录

**接入级别** 配置支持

首次安装时分开选程序和数据目录。默认分别为 `%LOCALAPPDATA%\Programs\PANGEA` 和 `%LOCALAPPDATA%\PANGEA-Data`。浏览选择父目录会追加对应名称。两个最终目录不得相同、互相包含、包含分号或指向盘符根、重定向目录。已安装实例升级沿用原路径。卸载保留工作数据。

| 相对工作数据目录下 `instances\workbench` | 用途 |
|---|---|
| `dsh\skills` | 工作台单文件及专用构建/取包技能 |
| `local-skills` | 默认个人目录包，外接根见 OPS-04 |
| `work\pangea-data` | 项目分析数据与任务记录 |
| `knowledge` | 本机知识状态与缓存 |
| `updates` | 更新源选择、暂存和交接文件 |

**示例与验收**　隔离机程序放 D 盘、数据放 E 盘。在测试实例安装 EXT-01 并建立一个可识别的测试项目。重启后核对设置、任务号、技能可见性和存储目录。切换工作区不等价于切换应用实例。旧版导入另用空工作区，关闭旧版，在「版本与升级 → 导入旧版数据」选择旧来源，退出并重开当前工作台后核对预览，再执行复制导入。个人技能只复制文本资料，带脚本的 Skill 另行安装完整目录。异常时先核实实际数据目录再处理，不能删除 profile 进行试错。交付路径表和前后数量对照。来源 `rc4/windows/README.md`、`rc4/native/isolation.mjs`。

<a id="ops-04"></a>

## OPS-04 环境变量

**接入级别** 配置支持

以下名称省略共同前缀 `PANGEA_`。在启动应用的环境配置，彻底退出工作台后重开。先记现值和作用域，验证后还原。本表覆盖安装版明确转交的知识、技能和执行相关变量，实际业务启用条件还取决于所用流程。

| 变量后缀 | 值与作用 |
|---|---|
| LOCAL_SKILLS_ROOT | 个人技能包父目录绝对路径，未指定时用实例 local-skills。流程的显式绑定优先 |
| TEAM_CONNECTION | 团队服务连接 JSON 的绝对路径，见 [KB-08](KB.md#kb-08) |
| TEAM_KNOWLEDGE_DIR、TEAM_KNOWLEDGE_ROLE、TEAM_KNOWLEDGE_ID | 共享目录、当前角色、团队编号，按已配置的团队填写 |
| REQUIRE_TERMINAL_PROOF、REQUIRE_VERIFIED_GUIDES | 值 `1` 启用对应的终端证据或指南核验要求。服务模式会另行强制 |
| CASE_SEMANTIC_CLI、CASE_SEMANTIC_MODEL、CASE_SEMANTIC_CACHE | 可选语义预读命令绝对路径、模型名、缓存绝对路径 |
| LIVE_READ_GRANTS | 部署侧已审核的只读规则 JSON 数组。空数组无新增规则，解析失败按空处理 |
| PRECISION_MODEL、PRECISION_OPENCODE | 精准学习模型、指定的 OpenCode 命令 |
| PRECISION_UV、PRECISION_WHEELHOUSE | 依赖工具及内网离线 wheel 目录 |
| RC4_ACP_CONFIG | Windows 启动器将集成方提供的执行器 JSON 文本转交为 `PANGEA_ACP_RUNTIME_CONFIG`，存在时优先于自动发现。普通使用沿用 EXT-05 |

**示例**　在测试 PowerShell 会话设置 `$env:PANGEA_LOCAL_SKILLS_ROOT = 'D:\Demo\skills'`，将 `coverage-demo` 放在此根下，再从该会话启动测试实例。刷新 Skills，按 ANA-01 选择。若位置不可用，检查权限、目录层级、是否仍有旧实例及流程已保存的选择。

`DSH_HOME`、`PANGEA_KNOWLEDGE_HOME`、`PANGEA_DATA_ROOT`、`PANGEA_WORKSPACE_ROOT`、`PANGEA_RUNTIME_ROOT`、`PANGEA_VERIFY_ROOT`、`PANGEA_PYTHON` 由实例构造。不要把它们作为第三方插件的全局必填配置。交付变量名、值类型、使用流程、回读位置和撤销方法。来源 `rc4/windows/launcher_windows.go`、`rc4/native/knowledge-env.cjs`、`isolation.mjs`、`acp-settings.mjs`，companion 的 `team-knowledge.js`、`live-business-engine.js`。

<a id="ops-05"></a>

## OPS-05 Git 与 SSH 环境

**接入级别** 配置支持

项目仓库导入、同步和打桩推送复用用户 Git、SSH 与凭据助手。Windows 优先从启动用户 PATH 解析 Git，找不到时再使用内置版本。外部 CLI 的用户登录配置与后台工作目录分别管理。真机 SSH 另见 [LIVE-03](LIVE.md#live-03)。

**验证示例**　在对应用户终端执行 `git --version` 和 `git config --show-origin --get credential.helper`，再对已授权的只读测试仓执行 `git ls-remote --heads origin`。记录分支及提交前缀，在 Desktop 刷新分支核对。新服务器指纹须通过管理员提供的可信信息确认。遇到 Host key verification failed，核对实际用户、域名、端口和 known_hosts。HTTPS 鉴权失败检查凭据助手和证书链。不要在 URL、命令日志或手册里附带密码。按仓库约定在目标项目按需跳过 LFS 自动下载。

**交付**　脱敏仓库标识、分支、远端、Git 版本及两侧只读结果。同步前后的判断另见 [BUILD-10](BUILD.md#build-10)。来源 dsh-pangea `plugins/dsh-pangea-companion/src/repositories/project-git.js`、`repositories/git-environment.js`。

<a id="ops-06"></a>

## OPS-06 内网依赖管理

**接入级别** 配置支持

优先交付仅依赖标准库的脚本。测试工具包推荐 Python 3.12。Desktop 的内置运行环境和手动测试的 Python 可能不同。Skills 安装只登记依赖信息。脚本可能在隔离模式、临时副本和不同 cwd 中运行，使用相对 `__file__` 的路径，明确每个入口使用的解释器。协议包先对照 BUILD-01 的文件快照和脚本入口要求。

**示例**　独立 MCP 确需依赖时，在授权的内网 Python 环境创建专用虚拟环境。用对应 Windows 架构和 Python 版本的离线 wheel 库及团队锁定的 requirements 文件安装。

```powershell
python -m venv D:\Demo\mcp-env
D:\Demo\mcp-env\Scripts\python.exe -m pip install --no-index --find-links D:\Demo\wheels -r D:\Demo\requirements.txt
D:\Demo\mcp-env\Scripts\python.exe -m pip check
```

MCP 启动命令指向上述解释器。不要向签名应用目录或 Desktop 内置 Python 直接安装包。若某个协议只接受内置解释器，优先改用标准库或已支持的独立服务方式。离线空环境重演安装，故意去掉测试依赖时应明确报告缺少的包。交付依赖版本、来源、安装日志和冷启动结果。来源 `rc4/plugins/dsh-pangea-product/skill-packages.js`、`build-skill.js`，pangea-verify `src/precision-environment.js`。

<a id="ops-07"></a>

## OPS-07 故障诊断

**接入级别** 配置支持

从失败操作开始，记录本地时间与时区、产品与组件版本、工作区别名、流程编号、请求或 Run 编号。先区分“未发现、不能绑定、没有调用、回执未通过、业务未消费”五种情况，再读对应日志。分析导出入口及数据边界见 [DATA-09](DATA.md#data-09)。

**示例**　构建页列表为空时先核实安装入口和 pangea.json，再查服务诊断与外部 Agent 发现状态。若已返回 job_id，不要为了排查反复启动构建。用原任务查询状态，保留单次请求和回执。升级失败时记录状态码、范围和编码，勿转发含凭据的请求头。

**交付**　填 [验收记录](../templates/acceptance.md)，附首个失败点、最小复现、预期、实际、已做恢复和未验证项。隔离副本上重验同一操作，失败时保留结果，避免覆盖原证据。见 [分症状排查](../troubleshooting/README.md)。来源 dsh-pangea `plugins/dsh-pangea-companion/src/diagnostic-bundle.js` 和 `client.js`。
