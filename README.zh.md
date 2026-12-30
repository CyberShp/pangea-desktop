# PANGEA Desktop

[内网开发者手册与 Agent 接入工具包](docs/developer-kit/README.md)

PANGEA Desktop 5.0.10 使用 DSH 0.3.0-rc.5 和独立的 dsh-pangea-acp。工作台统一提供分析、讨论、资产、代码打桩、真机核验和环境入口。会话、工作区、MCP 与 Skills 由 DSH 原生管理。外部 Agent 沿用各自的登录和模型配置。

## Windows x64

双击 `PANGEA-Desktop-Setup-5.0.10-x64.exe` 为当前用户安装。通过桌面或开始菜单打开工作台。首次安装可分别选择程序和工作数据目录。升级自动沿用两个目录，卸载保留工作数据。已发布的 5.0.0 使用固定目录，新向导从后续构建开始提供。

在“设置 → 版本与升级”检查内网 HTTPS 更新、选择共享目录清单或导入正式版 Setup.exe。详见[安装、升级和自检](rc4/windows/README.md)。

## 开发与组装

[构建说明](rc4/README.md)介绍 macOS 环境、独立工作目录和锁定版本。开发、预览、命令行和 Windows 打包入口使用同一套宿主。根目录为构建工具，运行依赖由 [宿主清单](rc4/native/package.json) 和对应锁文件管理。仓库内 rc4 是保留的源码目录名，实际版本取自[组件清单](rc4/components.json)。

分析按每个 Run 冻结的组件、技能、资产和规则执行。新任务默认不启用模型复审，深度分析可显式开启。历史结果按原有证据显示，任务完成不等于质量审核通过。

[Windows 流水线](.github/workflows/release.yml)在 langgraph 每次推送时构建并验收全新安装包。仅手动选择该分支的 release 才会签名清单、发布验收通过的安装程序。
