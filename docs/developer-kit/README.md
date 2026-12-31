# PANGEA 内网开发与扩展接入手册

**langgraph 开发分支 · 2026-12-31**

本文以 Windows 安装版 5.0.10 为基线，包含尚未发布的[流程绑定变更](manual/EXT.md#ext-07)。已发布的 5.0.10 仍显示四项分析配置。

团队开发者拿到完整目录后，先从下表找到工作目标，再复制对应模板。内网 Agent 从 [AGENTS.md](AGENTS.md) 进入。人工查阅可以直接打开 [离线手册](PANGEA-Developer-Manual.html)，按编号、中文、文件名或报错搜索。无需联网或安装应用即可阅读。

## 用一句话交给 Agent

> 读 AGENTS.md，按 BUILD-01 和 BUILD-07 适配现有 CI 与制品库。复用项目已有认证和接口文档，交付完整技能目录、对应测试及验收记录，范围到下载核验为止。

如果只是查一个条目，在解压后的目录运行以下命令。建议 Python 3.12，离线测试使用标准库。Windows 可将 python 换成 py -3.12。

```powershell
python -I -B tools/lookup.py --search 覆盖率
python -I -B tools/lookup.py BUILD-01 BUILD-07
python -I -B tests/run.py
```

最后一条运行离线样本自测。另加 `--verify-archive` 可核对分发 ZIP 内随附的 SHA256SUMS。二次开发时先保留原件，复制需要的子目录到自己的工程，并对生产适配器新增测试。示例自测只验证示例与手册的一致性。

## 从交付目标开始

| 我需要 | 手册 | 首个可用文件 |
|---|---|---|
| 编写普通 Skill 或 MCP 服务 | [EXT · 通用扩展](manual/EXT.md) | [本地工具服务](templates/extensions/mcp_stdio.py) |
| 接入内网覆盖率、缺陷或多仓分析 | [ANA · 分析](manual/ANA.md) | [覆盖率完整包](templates/analysis/coverage-demo/SKILL.md) |
| 对接构建和取包 | [BUILD · 自动构建](manual/BUILD.md) | [可运行构建示例](examples/intranet-build/README.md) |
| 新建或搬迁团队知识仓 | [KB · 知识](manual/KB.md) | [CodeHub 示例](examples/knowledge/codehub/knowledge/feature/linkcheck/check-loopback.md) |
| 扩展真机核验和设备资料 | [LIVE · 真机](manual/LIVE.md) | [核验 Skill](examples/live/linkcheck/SKILL.md) |
| 导入资产和消费结果 | [DATA · 数据](manual/DATA.md) | [需求模板](templates/analysis/requirement.md) |
| 部署内网更新及配置环境 | [OPS · 运维](manual/OPS.md) | [更新目录检查器](templates/ops/inspect_release.py) |

[完整接口索引](INTERFACES.md) · [故障定位](troubleshooting/README.md) · [验收记录](templates/acceptance.md) · [验证范围](VERIFICATION.md) · [维护说明](MAINTAINING.md) · [变更记录](CHANGELOG.md)

## 怎么判断已经接通

1. **能安装和发现。** 安装的文件、脚本、名称和依赖与交付副本一致。不要把整个开发者套件当成一个 Skill 安装。
2. **能绑定。** 对应业务入口允许选择，重新打开后能读回。需要外部 Agent 时确认执行器、模型及工具支持。
3. **发生真实调用。** 记录实际选中的工具、请求标识和结果，区分未触发、未命中、受理、成功和部分成功。
4. **结果被业务使用。** 平台查询要产生可选资产，构建要能回读作业和制品，知识要在目标任务中命中，核验要能回查证据及清理结果。
5. **失败后能恢复。** 同一请求重放不会制造重复业务动作，重新安装或回退后可以在新任务中复验。

## 使用边界

[基线文件](baseline.json) 记录本次核对的 Desktop 源码和三个组件提交。`schemas/` 中包含样例约束、消费端字段子集和引擎结构。逐项阅读 schema 说明与章节中的跨字段条件。JSON 通过结构校验依然需要宿主业务校验。对接现场前，用实际官方平台资料替换演示数据和操作映射。

通用第三方设备采集器、任意交换机插件、自动烧包、给桌面填入外部用例平台 URL、通用结果回传、通知钩子、自定义报告插件目前没有在本手册中作为可直接配置的入口。需要相邻能力时先看 LIVE-05～07、12 和 DATA-06～09。单次覆盖率平台查询选择一个 Skill，可用多个已安装的适配器切换。
