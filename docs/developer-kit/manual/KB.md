# 团队知识接入

要新建团队仓，从 KB-01 开始。手里只有一批手册，先按 KB-09 拆解，再选 KB-02 或 KB-03。要让真机任务实际读到指南，最后走 KB-07。每次交付写清已验证的层级，分别记录文件自检、草稿、已发布、核验已引用。

下文源码定位以 `dsh-pangea/plugins/dsh-pangea-companion/src/` 为起点。`action` 均指宿主内部请求名，供定位和适配使用。常规接入通过仓库文件或界面即可完成。示例全用虚构环境，执行命令的工作目录为本开发包根目录。

<a id="kb-01"></a>

## KB-01 CodeHub 知识仓

**接入级别** 开放扩展

**用途与入口**　用 Git 分支承载全组可读的正式指南。复制 [示例仓的 knowledge 目录](../examples/knowledge/codehub/knowledge/feature/linkcheck/check-loopback.md) 到知识仓根目录，在「设置 → 团队知识库」选择 CodeHub。填表可参照 [知识源配置](../templates/knowledge/codehub-settings.json)，此 JSON 供字段对照，不需要覆盖用户配置文件。

| 输入 | 规则 |
| --- | --- |
| `enabled`、`url` | 启用时为 true。SSH 或 HTTPS 克隆地址可带普通用户名，密码与令牌交给本机 Git 凭据管理器。 |
| `branch`、`directory` | 默认 `master`、`knowledge`。填实际发布分支和仓内相对目录。分隔符用正斜杠，避开 `..` 和 `.git`。 |
| `intervalMinutes` | 整数 0–1440，默认 15。0 关闭定时同步。 |
| `webUrl` | 可省略，由 Git 地址推导。SSH 别名与网页主机不同时填写实际项目网页。 |
| `apiUrl`、`project` | 可选。GitLab 兼容服务用 `/api/v4` 和项目路径或数字 ID。CodeArts Repo 用 `/v4` 和数字仓库 ID。无 API 时可走网页 MR。 |

**调用与异常**　先在同一用户环境以 `git ls-remote --heads <仓库地址> <分支>` 读取分支，再保存配置。宿主调用 `codehub-configure` 读取仓库，输出当前提交、同步时间和变更数。Git 成功但 MR 失败时单独查 API 账号权限及令牌配置。宿主使用 `PANGEA_CODEHUB_TOKEN`，跨主机 API 需核对 `PANGEA_CODEHUB_API_URL` 与实际 API 根地址。两种凭据分别管理。401 查登录态，403 查项目权限，证书失败查 Git 信任链。

**验证与交付**　交付仓地址、发布分支、根目录、提交号和示例文章链接。换一个干净的测试配置，同步后应能在「特性知识 → linkcheck」找到「检查回环接口状态」。不能只验证 Git 能克隆。

**源码定位**　`team-codehub.js` 的 `normalize`、`configuredKnowledge`，`team-codehub-git.js` 的 `validateCodeHubGit`，`team-codehub-mr.js` 的 `settings`。

<a id="kb-02"></a>

## KB-02 知识文档

**接入级别** 开放扩展

**用途与入口**　让内部 Agent 直接生产可同步的正文。首选 `<分类>/<专题>/<文件名>.md` 配同名 JSON。对照 [示例正文](../examples/knowledge/codehub/knowledge/feature/linkcheck/check-loopback.md) 和 [元数据](../examples/knowledge/codehub/knowledge/feature/linkcheck/check-loopback.json) 编写。路径从 KB-01 的目录开始计算。

| 目录 | category | 适用内容 |
| --- | --- | --- |
| `feature` | 特性知识 | 业务操作、协议和特性判据 |
| `hardware` | 硬件与组网 | 卡件、端口、拓扑 |
| `tools` | 测试工具 | 工具命令、版本和回显 |
| `common` | 公共操作 | 多个领域共用的准备、清理与恢复 |

**输入输出**　正文须非空、无 NUL，最多 20,000 个 JavaScript UTF-16 码元。`topic` 长度 1–64，`title` 1–100，`model` 最多 80，`version` 最多 48。`deployment` 填空串、集中式或分布式。未填分类、专题、标题时，依次使用分类目录、第二段路径、正文一级标题或文件名。型号、版本、部署留空表示不限定，范围确实通用时再留空。输出为带 `articleId`、`revision`、`digest` 和 Git 来源的发布记录。

**调用与异常**　也可在根目录提供 `manifest.json`，取数组或 `{"guides":[...]}`，每项填相对 `file` 和以上元数据。清单中的整项优先于同名 JSON，两者不会拼接。`body_sha256` 可省略，填写时须与实际正文相符。显式 `articleId` 是小写 UUID。未指定时由稳定 `id` 或文件路径派生，建议从第一版保留稳定 ID。已有文章移动时保持标识。更换专题、型号、部署或固件适用范围请建新条目。路径大小写或 Unicode 规范化后相同会冲突。

**验证与交付**　提交正文与元数据，同步后逐项比对范围、命令缩进、末尾换行及标题。专门用一篇型号不符的文章验证不会误选。使用清单时再测一次缺文件或错误摘要能否被发现。

**源码定位**　`team-codehub.js` 的 `manifestRows`、`CodeHubSource.apply`，`team-knowledge.js` 的 `article`、`scopeOf`。

<a id="kb-03"></a>

## KB-03 批量目录导入

**接入级别** 开放扩展

**用途与入口**　适合分批生产后由专家审稿。在「团队知识库 → 学习工作台 → 批量导入指南」选择包含 [清单](../examples/knowledge/batch/manifest.json) 与 [正文](../examples/knowledge/batch/guides/CheckLoopback.md) 的 `batch` 目录。导入只生成草稿，发布走 KB-05/06。

**输入输出**　一次选一个批次目录。顶层 `manifest.json` 必须为非空数组，或改用同列的 `fields.csv`。两者同时存在优先 JSON。清单上限 16 MiB。CSV 一行一条，含逗号的值用双引号包围，内嵌双引号写两次。字段全部以字符串提供，空值也保留键。参考 [清单结构](../schemas/kb-batch.json)。

| 字段 | 生成规则 |
| --- | --- |
| `id`、`batch`、`file` | 两个标识以 ASCII 字母开头，后续字母、数字、下划线或短横线，总长不超过 40。路径必须为 `guides/<id>.md`。批内 ID 忽略大小写去重。 |
| `category`、`topic`、`title`、`deployment`、`model`、`version` | 沿用 KB-02 的规则，此处须显式给出分类、专题、标题。 |
| `action`、`articleId`、`base` | `new` 时后两项为空。`revise` 时填写原文 UUID 与当前有效发布版 digest。不要用正文哈希代替发布摘要。 |
| `body_sha256`、`ver` | 均为 64 位小写十六进制。前者取 UTF-8 无 BOM 正文字节的 SHA-256，保留换行。后者为生产侧任务版本标识，宿主检查格式。随附脚本用除 ver 外该行的排序紧凑 JSON 生成版本。 |

**调用与异常**　用 [导出脚本](../templates/knowledge/export_batch.py) 从成对的 Markdown 和 JSON 生成一个新目录。脚本只处理这种成对格式，要求每篇有 `id` 和显式分类、专题、标题。修订时在生产侧 JSON 补 `action`、`articleId`、`base`。导出目录须放在输入目录外。以下命令不会连接设备或知识服务器。

```sh
python templates/knowledge/export_batch.py examples/knowledge/codehub/knowledge output/Demo02 Demo02
python -B tests/test_knowledge_live.py
```

宿主用 `import-guide` 逐篇处理。正文另有 80,000 字节上限，Windows 转换 LF/CRLF 后摘要会变化，应按最终文件重新导出。新增按忽略大小写的 `id` 识别，修订按 `articleId + base` 识别，更换批号不会解除冲突。相同草稿跳过，改过的草稿保留并报冲突。原文已停用、基版过期、带精准学习记录时先核对最新原文，普通草稿不能覆盖精准记录。

**验证与交付**　首次导入样例预期 `created=1`，原目录重选预期 `skipped=1`。中途停止可重选同一目录。交付批次、导出目录、`created/skipped/conflict/failed` 统计及逐项问题。失败项修好后复验，禁止把冲突数合进成功数。

**源码定位**　`knowledge-import.js` 的 `guideImportRow`、`importGuideFolder`，`team-knowledge.js` 的 `#importGuide`、`#save`。

<a id="kb-04"></a>

## KB-04 增量同步

**接入级别** 配置支持

**用途与入口**　在团队知识库点击「同步目录」，或按 [知识源配置](../templates/knowledge/codehub-settings.json) 设置定时同步。输入为仓库、分支与知识目录，输出关注 `commit`、`lastSync`、`changed`、`warning`。

**调用与异常**　宿主 `codehub-sync` 比对远端提交，按主线历史更新受影响的正文、元数据和停用项。无变更时返回零。`changed` 反映目录序列的变化，不应直接等同 Git 变更文件数。历史被改写时保留上次同步版并报 `CODEHUB_REWIND`，先查发布分支，别靠清缓存掩盖分叉。读到历史缓存不能证明当前远端可用。

**示例、验证与交付**　在隔离测试仓按顺序同步基版、无改动、修改一个标题、停用一版，交付四次提交号与对应文章状态。删除一篇且没有同标识的有效替代文件，会停用该文章历史版本。只停用某一版应走 KB-06。不要在生产仓做删除试验。

**源码定位**　`team-codehub.js` 的 `CodeHubSource.sync/apply`，`team-codehub-git.js` 的 `history` 和 `CODEHUB_REWIND`。

<a id="kb-05"></a>

## KB-05 知识贡献

**接入级别** 配置支持

**用途与入口**　贡献者将新稿或修订交给维护者。可按 [正文模板](../templates/knowledge/guide.md) 保存草稿，或从 KB-03 导入。修订从现有发布版发起，附上适用条件与具体变动。

**输入输出与调用**　`save` 产生草稿 `id` 与 `etag`。`submit` 使用 `draftId`、`etag`，返回提案标识。CodeHub 路径推送到 `pangea/knowledge/<提案标识>`，再创建 MR。未配置 API 时进入 `manual`，使用返回的网页入口。已推送但建单失败时通过界面重试建单，宿主按原提案执行 `codehub-retry`。

**异常、验证与交付**　若出现基版过期，拉取最新版人工对照后再修订。示例采用「补充 lo 返回 unknown 的判据」。核对变更只含目标文档及其元数据，发布分支在合并前应保持原状。交付提案 ID、分支、提交号、MR 链接或手工待办状态，避免重复推送。

**源码定位**　`team-knowledge.js` 的 `submit`，`team-codehub.js` 的 `files/submit/retry`，`team-codehub-mr.js` 的 `create`。

<a id="kb-06"></a>

## KB-06 知识审核

**接入级别** 配置支持

**用途与入口**　维护者在团队知识库或 CodeHub 网页复核贡献信息。输入 MR 的 `iid`、本次查看的 `sha`、`decision` 和 `reason`，输出远端当前状态与本次动作。仅配置 Git 时走网页。内网服务使用 KB-08 的提案审核协议。

**调用与异常**　`codehub-list` 查列表，`codehub-diff` 查看变动。`codehub-review` 支持 `approve`、`reject`、`merge`，退回需非空原因，原因最长 2,000 字符。提交变化需重新看差异。差异不完整时去 CodeHub 核实。批准后仍需合并，再同步目录。若合并成功但本机同步失败，只重试同步。停用由 `revoked/<发布摘要>.json` 记录原因，示例内容 `{"reason":"该版判据不适用于当前固件"}`。

**验证与交付**　对照 [正文模板](../templates/knowledge/guide.md) 复核适用范围、原始依据、变更动作与恢复。交付所审 SHA、决定、意见、合并提交和第二个客户端的同步结果。停用后确认新任务不再引用该版本，既有离线副本单独处理。

**源码定位**　`team-codehub-mr.js` 的 `diff/review`，`team-knowledge-view.js` 的 `codehub-review`，`team-codehub.js` 的 `retirement`。

<a id="kb-07"></a>

## KB-07 知识组合引用

**接入级别** 配置支持

**用途与入口**　在真机核验条件中选指南，或让宿主按任务匹配。输入同一业务域下的目标、部署、阵列型号、固件版本与可选的 `articleId/digest` 选择项。输出每目标的正文、绑定摘要、修订号及可用的 Git 来源。

**调用与异常**　普通核验以已发布团队资料为准。本机个人库不参与自动绑定。自动匹配要求同域且没有已匹配的手工 Skill。优先匹配标题对应的实际操作，预期结果、禁止动作和只出现在正文中的词不产生操作请求。公共操作、硬件与组网、测试工具可跨专题。已填的部署和版本须匹配，型号比较忽略大小写。同一操作按限定字段数量择优，等优冲突请手选。手选列表会应用到本批各目标，不同目标需完全不同的手选列表时拆批。

每个目标最多 12 篇，正文合计最多 60,000 个 UTF-16 码元。版本变化、已停用、专用宿主或仅隔离复演条目不能直接用于普通核验。冲突时暂停相关步骤并指出来源。共用准备和清理只做一次，对象与证据仍按目标分别记录。

**示例、验证与交付**　用 [linkcheck 用例](../examples/live/batch.json) 和 KB-02 的文章。单独测自动匹配时别同时绑定同名手工 Skill。再加一篇无关动作，核对仅需要的正文进入该目标。交付 `target_key → articleId / revision / digest` 对照、未匹配原因与任务中实际读取原文的核对结果。

**源码定位**　`live-team-guide.js` 的 `routeGuides/bindTeamGuide`，`live-skill-context.js` 的 `needsSkillLearning/buildLiveSkillContext`。

<a id="kb-08"></a>

## KB-08 知识服务

**接入级别** 内部接口

**用途与入口**　供部署维护者配置现有共享目录或双向证书服务。普通 CodeHub 接入无需部署此服务。本机缓存路径由 Desktop 实例管理，不需要自行指定。共享目录通过 `PANGEA_TEAM_KNOWLEDGE_DIR` 配合团队 ID `PANGEA_TEAM_KNOWLEDGE_ID` 和角色 `PANGEA_TEAM_KNOWLEDGE_ROLE` 接入。服务模式使用 `PANGEA_TEAM_CONNECTION` 指向客户端配置绝对路径。两种来源互斥。

**输入输出与调用**　[服务端示例](../templates/knowledge/server.json) 与 [客户端示例](../templates/knowledge/client.json) 展示配置字段，证书、私钥和真实标识由管理员另配。示例仅监听回环，实际部署需按受信服务地址对齐监听、证书和客户端 origin。

1. 在新目录调用 `initializeTeam(directory,name)` 初始化，记录实际团队 UUID。服务端 `source` 指向该目录，`state` 为独立运行目录。两端 `schema=1`、`teamId` 一致，`ca/cert/key` 可相对配置文件。
2. `members` 文件为数组，各项写 `member`、`role` 与客户端叶证书 DER 的小写 SHA-256 字段 `sha256`。成员名匹配 `^[a-z0-9][a-z0-9_-]{0,62}$`，名称和证书均唯一。以 `startKnowledgeService(绝对配置路径)` 启动已部署服务。客户端 `origin` 只填 HTTPS 源，不加路径或结尾斜杠。
3. 受管客户端经 `POST /v1/<action>` 发送 JSON `{teamId,member,role,params}`。响应核对 `team.id/member/role` 后取 `data`。reader 可查 `catalog/object` 和已开启的 `rehearse`。contributor 增加 `submit/receipt`。maintainer 再有 `inbox/proposal/review/revoke`。`separateReview=true` 时发布人与投稿人必须不同。

**异常、验证与交付**　403 查证书指纹、角色与团队，409 查基版及提案状态，413 查响应体积。30 秒超时后先核对回执再决定是否重试。交付脱敏的配置字段、各角色的读写验收记录和审计结果。勿附真实私钥。该协议用于受管宿主，浏览器直接调用会被拒绝。

**源码定位**　`knowledge-administration.js`、`knowledge-connection.js`、`knowledge-service.js`，`team-knowledge.js` 的 `knowledgeHubFromEnv`。桌面端注入位置见 `pangea-desktop/rc4/native/knowledge-env.cjs`。

<a id="kb-09"></a>

## KB-09 知识生产规范

**接入级别** 开放扩展

**用途与入口**　让内部 Agent 从工具文档、自动化仓和已核实的记录分批生产知识。输入资料版本、专题、目标设备范围、生产批次及允许的验证方式。输出按 KB-02 或 KB-03 交付。以下分工是推荐生产方法，产品不会额外要求某种标题格式。

**调用与示例**　先列操作清单，再按 [模板](../templates/knowledge/guide.md) 拆成能单独检索的动作。例如「检查回环接口状态」和「检查链路聚合成员」分两篇，在专题中引用公共准备步骤。记录对象身份、参数来源、成功判据、预期失败、异常后的最后确定状态和回收动作。内容以原始证据为准。资料只有脚本调用而无设备输出时，明确标成待验证。

**异常、验证与交付**　建立生产台账，每条保留稳定 ID、来源版次、批次、正文摘要、核对状态、草稿 ID、MR 与发布摘要。中断后按台账续作，未变内容跳过，冲突单列。台账放在导入目录之外。普通 Markdown 与精准学习产生的可执行附件分开管理，后者保留原工程对照及质量记录。交付前按 KB-03 自检，再抽一篇走完同步、检索、绑定。离线测试仅能证明样例格式与选定规则。

**源码定位**　`team-knowledge.js` 的 `article/#publicationFields`，`knowledge-import.js`，`live-team-guide.js` 的 `matchTitle`。
