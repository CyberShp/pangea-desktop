# 内部 Agent 任务书 · PANGEA 构建 Skill 动态参数适配

请在内网现有的 Python 构建 Skill 上完成以下改造，交付可安装的目录包、字段映射和脱敏联测记录。保留现有鉴权、真实构建和取包能力。不要执行烧包、发布或锁版。

## 1. 先确认平台实际支持的字段

查看受控的流水线定义、现有提交接口及一份脱敏的成功作业记录。列出每个字段的界面名称、Skill 键、平台实际字段、类型、可选值、缺省行为和回执证据。以下键是 Desktop 的约定，平台字段名需在内网核实。未确认能传到流水线的选项先不开放，并在交付记录注明缺口。

| 输入 | 含义与处理 |
| --- | --- |
| `repositories[].repo_id / branch / commit` | 每个业务仓的已推送分支和完整提交号，由打桩出包清单提供，只读。必须固定到相应提交。分支后续前进时不得悄悄改用新提交。 |
| `parameters.manifest_branch` | MANIFEST 基线分支。例如业务仓为 `qa/nvmf_tcp`，基线仍可选 `release/storage-12`。用短分支名，单独映射到清单仓。 |
| `parameters.build_variant` | 本次构建的变体。确认平台是按变体编译还是一次产出多种包。前者映射到启动接口，后者按本次选择唯一筛出主包，并准确说明用途。 |
| 其他参数 | 产品型号、并行数、采集日志均为示例。只保留确有对应能力的字段。可选项留空时省略，保留有效的 `false` 和 `0`。 |

## 2. 声明表单

在现有 Skill 根目录的 `pangea.json` 增加顶层 `parameters` 数组。下例是完整演示文件。合入时保留自己的名称、版本和动作映射，按项目调整字段、默认值与选项。`master` 和 `hitest` 仅供演示。基线必须由用户选定时删除该字段的 `default` 并保留 `required: true`。

```json
{
  "name": "company-build",
  "version": "1.0.0",
  "capability": "build",
  "protocol": "pangea-build-v1",
  "actions": {
    "start": "scripts/start.py",
    "status": "scripts/status.py",
    "artifacts": "scripts/artifacts.py",
    "cancel": "scripts/cancel.py"
  },
  "parameters": [
    {
      "key": "manifest_branch", "label": "构建基线分支", "type": "branch",
      "required": true, "default": "master", "options": ["master", "release/next"],
      "description": "MANIFEST 仓，可选择或输入其他分支。"
    },
    {
      "key": "build_variant", "label": "构建变体", "type": "select",
      "required": true, "options": ["debug", "hitest", "product", "asan"], "default": "hitest"
    },
    {
      "key": "product", "label": "产品型号", "type": "text", "placeholder": "可选，留空沿用流水线配置"
    },
    {
      "key": "parallelism", "label": "并行数", "type": "integer",
      "min": 1, "max": 16, "default": 4
    },
    {
      "key": "collect_logs", "label": "收集构建日志", "type": "boolean", "default": false
    }
  ]
}
```

- 共 1–32 个字段。每项必须有 `key`、`label`、`type`。键唯一，匹配 `^[A-Za-z][A-Za-z0-9_]{0,63}$`。避开协议字段、对象原型属性和凭据字段。标签最多 64 字符。可选 `description`、`placeholder` 及文本值最多 256 字符。
- 认证测试开关可用 `enable_auth_test` 或 `enable_token_stats`（boolean），数量可用 `token_count`（integer），认证方式可用 `auth_mode`（select，列出选项）。请勿把凭据作为参数、默认值或选项。声明与系统字段冲突或可能接收凭据时，安装提示会指出参数序号。
- `branch` 可给建议列表并允许输入其他合法 Git 短分支名。需要限定固定候选时，普通字段用 `select`。`manifest_branch` 必须用 `branch`，项目授权和分支存在性在内网复核。
- `select` 必须提供 1–64 个互不重复的字符串选项。`build_variant` 必须为必填单选，选项仅从 `debug`、`hitest`、`product`、`asan` 中取实际支持的子集。
- `integer` 允许设置整数 `min`、`max`。`boolean` 用 JSON 布尔值。`text` 用非空字符串。默认值与提交值按同一类型、范围校验。
- 字段和提交值会在本地保存、展示。凭据继续使用原有安全来源。不要用表单传令牌、命令、脚本或本地文件路径。用明确的字段映射调用平台 API，禁止把任意输入拼入命令。
- 旧 Skill 无需表单时省略整个 `parameters` 键。旧 Skill 和 MCP 的请求格式保持不变。保留可选的 `scripts/fetch.py`，不要将它列入 `actions`。

## 3. 修改入口和持久化逻辑

每个动作各用一个独立 Python 进程。读取 stdin 的单份 JSON，成功仅向 stdout 写一份 JSON，失败非零退出，stderr 只写一行固定错误码。检查环境变量 `PANGEA_BUILD_STATE_DIR` 指向已存在的绝对目录，否则返回 `INVALID_STATE_DIR`。执行目录是临时副本，不要依赖上个进程的内存或改写共享的 `platform.json`。

### 启动与重放

仅声明参数的 Skill 的 `start.py` 接收嵌套对象 `parameters`。示例中的编号、提交号和参数为联测数据。

```json
{
  "version": 1,
  "build_id": "build-001",
  "request_id": "request-01",
  "repositories": [
    {
      "repo_id": "nvmf_tcp",
      "branch": "qa/nvmf_tcp",
      "commit": "0123456789abcdef0123456789abcdef01234567"
    }
  ],
  "parameters": {
    "manifest_branch": "release/storage-12",
    "build_variant": "asan",
    "product": "NVMe-TCP",
    "parallelism": 2,
    "collect_logs": false
  }
}
```

1. 更新入口的字段白名单和类型校验。未知键、缺少必填值、非法短分支、错误枚举或类型越界，返回 `INVALID_BUILD_PARAMETERS`，不得提交到平台。不能新增顶层 `branch` 或 `build_variant` 启动字段。
2. 在提交前，按操作者、项目和 `request_id` 原子登记完整输入。保留类型，规范化对象键顺序，记录本次的选包规则和有效参数。平台接收后绑定 `job_id`。并发或中断重放时，同号同输入返回同一作业，任何输入变化均报 `REQUEST_CONFLICT`。响应丢失先用原请求号查回执，无法确认则暂停人工核对，禁止盲目重发。
3. 成功示例为 `{"build_id":"build-001","request_id":"request-01","job_id":"job-9001","state":"queued"}`。同一出包明确重建时沿用 `build_id`，由 Desktop 分配新 `request_id`。独立保存各次作业，避免改写旧包及核验记录。

### 状态、主包与检出证据

`status.py`、`artifacts.py`、`cancel.py` 仍只接收 `build_id`、`request_id`、`job_id`。核验身份后读取该作业保存的参数。禁止重新读取工作区默认值决定取哪个包。

- 四个构建动作各限时 30 秒。进度由 `status` 查询，只有 `succeeded` 才取产物。以平台真实终态区分 `failed` 和 `cancelled`。收到 stop 后继续查状态，平台报失败就记录失败。
- 声明动态 `build_variant` 后，Desktop 不再同时下发绑定级静态主包规则。请在 Skill 内按已保存的变体映射到已核实的制品类型或包含、排除规则。零个或多个候选均返回 `ARTIFACT_AMBIGUOUS`，禁止默认取最新包。无动态变体时保持原有规则。
- `artifacts` 回传三编号、真实 `repositories` 和 `artifacts`。主包排第一，含 `package_id`、`artifact_ref`、64 位小写 `package_sha256`，尽量给出 `file_name` 和 `total_bytes`。有平台证据时，在主包记录返回 `build_variant`。只有请求值时省略回执变体，避免把用户选择伪装为平台证明。
- 业务仓证据取自该作业的 CloudBuild SCM 或构建时生成的 checkout manifest，返回逐仓实际 `repo_id`、短分支及完整提交号。若平台仅有清单仓，则只返回 `repo_id` 为 `MANIFEST` 的一条记录，给出真实提交号，能确认分支时一并返回。Desktop 会显示「未核对业务仓」。禁止照抄请求充当实测。已知分支、提交或变体冲突时阻止登记并报 `CHECKOUT_MISMATCH`。

### 构建和下载分属两个服务时

在构建端照常登记产物。制品端单独交付一份取包 Skill，包含同名目录下的 `SKILL.md`、`pangea.json` 和 `scripts/fetch.py`。可附带自己的 `platform.json` 和 Python 模块。独立技能声明示例为

```json
{"name":"company-fetch","version":"1.0.0","capability":"fetch","protocol":"pangea-build-v1","actions":{"fetch":"scripts/fetch.py"}}
```

纯取包技能只声明上面的下载入口。原一体化构建技能继续使用 `capability=build`，其可选下载脚本仍不列入构建动作。独立取包端必须能根据原回执定位制品，不能依赖构建端的进程、私有状态目录或仓库路径。构建端是 MCP 时同样适用。

在「Skills」点击「安装为构建或取包技能」，在「设置 → 流程绑定 → 构建包获取」选择「指定独立取包 Skill」并保存。分别验证主包、附属包、切换到仅人工放包、恢复后续传、同名技能替换后不回退，核对全过程没有重复发起构建。

### 取包与错误

`fetch.py` 的输入仍是三编号、`package_id`、`package_sha256`、`artifact_ref`、`offset`。不重启构建，不重新选包。目标只从环境变量 `PANGEA_FETCH_TARGET` 获取，须为绝对路径、已预建的普通单链接非符号链接 `.part` 文件，当前长度必须等于偏移，否则报 `INVALID_FETCH_TARGET`。仅追加原对象的字节，回传累计长度、总长度和完成标记，例如 `{"bytes_written":4096,"total_bytes":8192,"complete":false}`。

- 取包超时和取消独立于构建。中断后按实际文件长度续传。对象变化报 `ARTIFACT_CHANGED`，非零偏移不支持续传报 `RANGE_NOT_SUPPORTED`，远端过期报 `ARTIFACT_EXPIRED`。整包重下后仍由宿主复算 SHA-256 再发布。
- 不做磁盘空间预检。实际写满才报 `ENOSPC`，不删除已有包。
- 网络和临时查询异常用 `PLATFORM_NETWORK`、`ARTIFACT_QUERY_FAILED`、`CHECKOUT_QUERY_FAILED`、`FETCH_NETWORK`，交宿主有限重试。绑定错误、请求冲突、选包歧义及证据冲突都停止自动重试。

## 4. 联测与交付

先在测试项目禁用 Agent 自动启动。处理完旧版在途任务，安装更新后的完整 Skill 目录或 ZIP，重新选择绑定。示例仓库提供离线 Python 实现，内网交付必须接入真实接口，禁止失败时退回模拟数据。

| 验收场景 | 通过条件 |
| --- | --- |
| 设置 → 流程绑定 → 打桩自动构建 | 看到声明的字段，能保存工作区默认值。手动模式可暂缺必填项，打开 Agent 启动前补齐。 |
| 代码打桩 → 内网构建 → 流水线 | 业务仓只读。临时改基线和变体后，平台实际作业与本次输入一致，工作区默认值不变。 |
| 缺必填、非法分支、未声明参数 | 不能发起作业。可选值留空被省略，布尔假值和合法的零值保留。 |
| 超时、并发重放、重启前修改默认值 | 平台只生成一个作业，沿用原输入和规则。同号改参数报冲突。 |
| 重建与换包 | 可沿用上次参数、恢复默认或临时调整。新请求独立，历史核验仍指向原包。 |
| 仅有 MANIFEST、提供完整检出证据、主包错误 | 区分未核对、逐仓核对通过、明确冲突。错误包不进入烧包流程。 |
| 取包断线、忽略 Range、远端过期、文件被改 | 保留原引用续传或整包复核，过期给出原因，文件篡改不能通过烧包前复核。 |
| 兼容回归 | 未声明参数的旧 Skill 和 MCP 仍可启动。自动启动只使用已保存的默认值。 |

请交付完整 Skill 包、字段映射表、各场景的脱敏输入与回执、实际作业数量和测试结论。单列尚缺的 SCM 证据与平台限制。将离线测试、平台联测和真机核验分开记录。
