# PANGEA Desktop 5.0.10 全新安装与构建

DSH 0.3.0-rc.5 和独立 ACP 是唯一产品组合。目录名 rc4 和旧脚本别名继续可用，所有入口使用同一份宿主锁。Windows 应用版可导入带签名清单的 Setup.exe。工作台只在首次启动创建数据，以后打开同一工作目录。测试实例与日常工作台分开。

## 隔离目录

在 macOS arm64 的独立父目录中准备 desktop、dsh-pangea、pangea-agent 三个源码仓，另备 node/bin/node 和 npm、runtime/env/bin/python、runtime/electron、runtime/verify。版本见 [components.json](components.json)。核验组件从已核对的 pangea-verify 提取 bin、skills、src、tools。Node 为 24.24.0，Python 为 3.12.10，Electron 为 43.4.0。不要引用个人配置、凭据或旧版数据。

以 desktop 为当前目录，在独立集成分支执行下列命令。若回放分支名为 langgraph，先在这一隔离副本导出 PANGEA_RC4_ISOLATED_ROOT="$(cd .. && pwd -P)"，脚本会核对完整源码快照。任何新增 Agent 文件须先经过检查并纳入版本控制。首次安装依赖或刷新锁文件前应关闭当前副本的工作台。

~~~sh
export PATH="$PWD/../node/bin:/usr/bin:/bin:/opt/homebrew/bin"
npm ci --ignore-scripts --no-fund --no-audit
npm run check:entry
npm run setup
npm run build
npm run typecheck
npm test
npm run test:product
npm start
~~~

npm run dev 会先构建。npm start、npm run preview 及[工作台启动脚本](native/启动PANGEA工作台.command)都经启动器启用独立 ACP。npm start -- --check-ui 会使用单独实例并自动退出。test:product 使用本地应答、真实宿主和 Python Graph，包含导航、工作区重开、扩展、会话恢复和报告回读。完整测试不需要付费模型凭据。

## Windows x64 验收包

准备 Go 工具链、NSIS 3、Python 3 和 pip。以下命令同时生成 win-unpacked、未签名 Setup.exe 与 SHA256SUMS，输出目录必须在源码仓外且预先不存在。指定已验证的缓存后可加 --offline。

~~~sh
npm run package:win -- --cache "$PWD/../artifacts/downloads" --out "$PWD/../artifacts/check-$(date +%s)"
~~~

组装前逐项校验实际 Agent 模板、组件指纹和 Electron 构建摘要。旧模板存放在 runtime 的单独暂存目录，不会进入成品。Windows 端请使用 [Setup.exe 安装后启动](windows/README.md)。源码构建与签名发布分开，当前工作流不发布旧包，也不自动投递未签名包。

## 范围

工作台中的 MCP、Skills 由原生连接器管理。已启用且支持模型调用的托管单文件技能、有效的个人和项目目录包可供讨论助手和真机核验按需使用。模块、分支、风险和覆盖率分析不再读取通用 Skill、MCP 绑定及必需项。风险分析单独映射 DTS 和 CodeHub，默认按 `DTS-mcp` 和 `codehub-mcp` 匹配可转发的服务。恢复任务沿用原快照。SSH 选定环境后供分析和讨论助手共用，选择“不使用 SSH”即可停用。仅选择环境不会发起远程操作。Electron 限制跨站访问和外部目录选择，前端入口经摘要匹配后才应用 CSP 适配，未知脚本拒绝运行。完整的正式更新服务、手机桥、真实设备和付费模型需要单独验收。

### 安装和移除技能

在「Skills」选择包含 `SKILL.md` 的文件夹、多个技能的上级目录或 ZIP，核对数量后点「安装技能」。脚本、资料和资源文件按原相对路径一同安装。每批最多 4096 个文件、32 MiB，ZIP 解压前后均适用。安装时不运行脚本，也不安装依赖。展开条目可查看脚本和依赖清单。

纯说明可选「单文件技能」，上限 256 KB。若引用的脚本缺失，列表会标出路径，真机核验跳过该项。重新选择完整目录或 ZIP，点「备份并更新」即可替换同名版本。自动化构建专用技能仍使用构建技能目录和原有绑定流程。

点击「删除」后可取消或确认。移除已导入的个人目录包时，旧副本保存在个人技能目录的 `.pangea-skills/backups` 中。工作台单文件保留为 `.bak`。项目目录和外部挂载的已有技能只取消注册，源文件保留，可在「安装位置与外部目录」恢复注册。

### 移除 MCP

在「MCP」的自定义服务器列表或详情页删除服务。停用或连接失败的服务也可以删除。已映射的服务删除后会标记为不可用，可在「风险分析服务映射」中重新选择或停用。已绑定自动化构建的服务和技能需先解除相应绑定。内置 SSH 可选择「不使用 SSH」。

## Windows 构建和发布

推送到 langgraph 会触发 [GitHub Actions](../.github/workflows/release.yml)。Ubuntu 按提交号检出三个组件，验证源码与依赖版本后打包。Windows 2025 在一次性环境安装并启动成品，验证同版本修复失败回退和卸载重装，检查宿主、界面安全策略、分析结果和原任务恢复。可下载 windows-setup-x64 和 windows-setup-receipt 核对同一份 Setup.exe 的 SHA-256。普通推送和手动 test 只产出 CI 文件。

正式发布时，在 Actions 选择对应工作流和 langgraph 分支，手动选择 release，填写与 package.json 一致且未发布的 x.y.z 版本。验收通过后，发布作业复查分支与成品摘要，使用仓库密钥 PANGEA_UPDATE_PRIVATE_KEY_B64 和 PANGEA_UPDATE_KEY_PASSPHRASE 为清单生成 Ed25519 签名。独立验签使用 [固定公钥](../build/pangea-update-public-key.pem)。先对经过 Windows 验收的安装程序生成签名清单，将清单和签名附在同一文件末尾，供单文件离线导入。再对包含该信息的完整 EXE 生成外置签名清单和 SHA-256。发布前验证两份签名、两个摘要及原始安装程序与验收记录的一致性。Windows Authenticode 需要单独配置。

新建草稿的五个远端文件摘要均须与本地相同，随后才公开。发生失败时先核对运行日志中的草稿 ID、标签与分支提交，流水线不会覆盖已有版本。每版只发布一个安装程序，附带校验值、清单、签名和 `installed-latest.json`。按[内网部署说明](windows/README.md#内网发布)上传。
