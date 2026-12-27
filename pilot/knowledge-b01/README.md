# PANGEA 团队知识库 · 20261228-B01

本分支保留内测时的源代码。在三个仓库中使用同名分支 baseline/kb-20261228-b01。

| 仓库 | 封版提交 |
| --- | --- |
| pangea-desktop | 82ac0884d053afb5162a36cb6d8b43cda4cac533 |
| dsh-pangea | 975d9687d2c9d58e164fc702a201db766063245d |
| pangea-verify | 25e9aa94d489cd4e563893e420d348b0ae06c30f |

封版提交的源码树见 [基线清单](Packaging/BASELINE.json)。Desktop 后续提交仅固定插件和核验组件的实际来源，并归档本目录。封版后没有修改学习器。

## 使用范围

- [制品摘要](archives.sha256) 记录完整 Windows x64 内测版、成员工作台及工程快照。测试时完整解压对应的 Windows ZIP，查看根目录的 00-先读我.html。该版未签名，不接入正式升级通道。
- Packaging 收录启动器、团队协作与阅读服务、开组向导和操作说明。仓库没有随附 Windows 程序、分发 ZIP 或轻量工作台的第三方依赖和预编译运行目录。轻量工作台对应的 Kit/试用目录/Pilot/app 须与随包 payload.json 完全一致。
- Recipe 是封版环境的组装、校验和联测记录，依赖相应构建目录、既有开发依赖、发行底座及上轮试用输入。使用的 release-package-trust.mjs 位于 Desktop 的 scripts 目录。请勿把归档目录当作独立安装包执行。
- 已用隔离的 macOS 环境复测三种身份、100 个回环测试身份和 Desktop 重启。Windows 原生环境、实际内网和真机仍待现场验证。精准学习保留原有准入条件，复杂工程的隔离复演为 19/154。
