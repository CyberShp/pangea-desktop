# PANGEA v16 · Windows x64 验证包

将未签名的验证包完整解压到独立的短路径，双击 `PANGEA.exe` 打开工作台。首次运行创建新实例。正常重开始终使用 `%LOCALAPPDATA%\PANGEA-v16\instances\workbench`，宿主退出后的会话和任务也从这里恢复。程序不扫描旧目录，不导入历史副本。启动器拒绝不受支持的参数或多余参数，退出码为 2。

启动器不通过系统 PATH、用户目录或注册表查找外部 Agent。可通过专用环境变量 `PANGEA_RC4_ACP_CONFIG` 传入自研 ACP 的 version 1 配置，命令使用绝对路径。默认无模型登录态。请勿在配置、日志或命令行中写入密钥。

## 包内验证

双击 `PANGEA-Check.exe` 运行自检，或在解压目录用 PowerShell 执行以下命令。每次自检都创建独立的 `check-*` 目录，使用包内的宿主、Python 和 Electron 验证锁、会话回读、MCP、Skills 和断点恢复。自检使用本地受控 ACP，不调用付费模型。

~~~powershell
$root = Join-Path $env:LOCALAPPDATA 'PANGEA-v16'
$started = [DateTime]::UtcNow
$p = Start-Process -FilePath .\PANGEA.exe -ArgumentList '--check' -Wait -PassThru
$p.ExitCode
Get-ChildItem $root -Filter 'status-*.jsonl' |
  Where-Object { $_.CreationTimeUtc -ge $started } |
  Sort-Object CreationTimeUtc -Descending |
  ForEach-Object {
    $first = Get-Content -LiteralPath $_.FullName -First 1 | ConvertFrom-Json
    if ($first.mode -eq '--self-test') { Get-Content -LiteralPath $_.FullName -Encoding UTF8 }
  }
~~~

核对本次自检的新回执。退出码应为 0，最后一行的 `ok` 和 `windows` 应为 `true`。没有本次回执时不能判定通过。
