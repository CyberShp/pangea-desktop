# PANGEA Desktop

PANGEA Desktop 是面向 Windows 的便携式 PANGEA 分析产品。一个 ZIP 同时包含 DSH Desktop 外壳、PANGEA 工作台插件、固定版本的 `pangea-agent` Runtime 和内置 Python。

三个实现仓库仍然独立维护。[`pangea.components.json`](./pangea.components.json) 记录来源分支、已确认的准确提交和 Runtime 下载。云端发布会把这些锁定提交放进临时目录，并将它们写入包内清单。升级组件与创建新安装包版本是两个独立操作。

当前组件组固定运行 `codetalks-skill 1.2.0` 和 PANGEA Asset Management 2.0。每个 Run 都冻结自己的 Skill 副本、选定资产和启用的方法论，工作台只从持久化 Run 状态展示冻结版本和当前步骤编号。

## 在 Windows x64 构建

准备 Git、Node.js、npm、PowerShell 5.1 或更高版本，并确保构建机能访问代码仓、Python.org 和 PyPI。

```powershell
git clone ssh://git@ssh.github.com:443/CyberShp/pangea-desktop.git
cd pangea-desktop
node .\scripts\generate-update-key.mjs --output .\.pangea-keys\update-private.pem
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-pangea-desktop.ps1 `
  -UpdatePrivateKeyPath .\.pangea-keys\update-private.pem
```

构建结果：

```text
dist\pangea-desktop-<version>-windows-x64-portable.zip
dist\pangea-desktop-<version>-windows-x64-portable.zip.sha256
dist\pangea-desktop-<version>-from-<base-version>-windows-x64.patch.zip
dist\pangea-desktop-<version>-from-<base-version>-windows-x64.patch.zip.sha256
```

把 ZIP 解压到可写目录，直接运行 `PANGEA Desktop.exe`。工作区固定在安装根的 `launch-root`，个人技能固定在 `local-skills`。旧版已经建立的目录联接点继续指向原来的 `pangea-data-<路径哈希>`，备份时要同时保留真实数据。首次 PC 验证见 [Windows 验证说明](./docs/windows-validation.md)。

## DSH 内导包升级

在线更新仅使用内置内网源，无需配置地址；保留离线升级包导入。详见 [内网更新说明](docs/intranet-online-update.md)。

完整 Portable ZIP 和增量 Patch ZIP 都可以作为升级包。把云端构建得到的包搬到内部共享位置；用户下载后，在 DSH 设置区域选择“导入升级包”，应用会自动识别包类型。补丁只接受指定基线版本，校验通过即可重启升级；不满足基线时请改用完整包。PANGEA Desktop 会校验包内置的 Ed25519 签名和逐文件清单。

升级时可以保留以安装目录为工作目录的外部 DSH 和终端。新版程序单独存放，打开原工作区并通过健康检查后才设为默认版本。升级中断时优先双击原入口。详见 [Windows 便携版升级与恢复](./docs/portable-update-recovery.md) 和 [发布说明](./docs/release-runbook.md)。

## 运行目录

- 当前版本的 `resources/pangea-runtime` 存放产品运行时，`resources/pangea-python` 存放内置 Python。首次升级后，当前版本由安装根下的 `.pangea-switch/current.json` 指向 `versions` 中的独立目录。
- 工作区和个人技能始终从安装根下的 `launch-root` 和 `local-skills` 进入。
- 待分析仓库：`launch-root\pangea-data\repositories`。
- Run、资产和报告：`launch-root\pangea-data`。
- 应用配置、Harness profile 与升级记录：`%APPDATA%\pangea-desktop`。
