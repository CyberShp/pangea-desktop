# 旧版 Windows 流水线存档

本目录保留切换前的工作流文本，供查阅历史构建及签名约定。文件使用 `.txt` 扩展名，不会被 GitHub Actions 加载。

- `release.yml.txt` 和 `dispatch-stable-3-0-40.yml.txt` 记录旧签名包、增量补丁及一次性发布调度。
- `uiux-internal-test.yml.txt` 和 `release-pipeline-tests.yml.txt` 记录旧开发包和发行目录的验收。

当前入口检查由 [check-entry.yml](../check-entry.yml) 运行。独立 Windows 工具和 Agent 合约测试见 [windows-standalone.yml](../windows-standalone.yml) 和 [portable-updater-tests.yml](../portable-updater-tests.yml)。这些作业不会装配、签名或发布产品。

在已准备的 macOS 集成工程中运行 `npm run package:win -- --out <新目录> --cache <缓存目录>`，两个目录均须位于源码树之外。Windows 端使用 `scripts/start-acp-dev.ps1 -PackageDirectory <解包目录>` 启动。入口检查不能代替成品验证，清单版本检查也不能代替签名校验。
