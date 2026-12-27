# PANGEA Desktop

PANGEA v16 使用 DSH 0.3.0-rc.5 和独立的 dsh-pangea-acp。工作台统一提供分析、讨论、资产、代码打桩、真机核验和环境入口。会话、工作区、MCP 与 Skills 由 DSH 原生管理。外部 Agent 沿用各自的登录和模型配置。

## Windows x64

解压完整的 PANGEA 目录，运行 PANGEA.exe。数据写入当前用户的独立目录 %LOCALAPPDATA%\PANGEA-v16，普通启动使用 instances\workbench。首次启动不读取旧版目录或登录凭据。后续重开保留本版数据，符合条件的中断任务按原会话恢复。程序不会自动恢复手动停止的任务。

PANGEA-Check.exe 在单独的临时实例执行自检。当前包仅供隔离验收，未签名。详见[启动与自检](rc4/windows/README.md)。

## 开发与组装

[构建说明](rc4/README.md)介绍 macOS 环境、独立工作目录和锁定版本。开发、预览、命令行和 Windows 打包入口使用同一套宿主。根目录为构建工具，运行依赖由 [宿主清单](rc4/native/package.json) 和对应锁文件管理。仓库内 rc4 是保留的源码目录名，实际版本取自[组件清单](rc4/components.json)。

分析按每个 Run 冻结的组件、技能、资产和规则执行。新任务默认不启用模型复审，深度分析可显式开启。历史结果按原有证据显示，任务完成不等于质量审核通过。

[Windows 流水线](.github/workflows/release.yml)在 langgraph 每次推送时构建并验收全新安装包。仅手动选择该分支的 release 才会签名清单、发布验收通过的 ZIP。
