# 真机核验 LV-20261228-B01

三个仓库使用同名分支 `codex/live-agent-b01`。本目录只供隔离验收。正式发布的组件锁与升级配置保持原样。

| 仓库 | B01 产品代码提交 |
|---|---|
| [dsh-pangea](https://github.com/CyberShp/dsh-pangea/commit/fec4279fa2eff40f34f61d0891cb9e800fb89a6d) | `fec4279fa2eff40f34f61d0891cb9e800fb89a6d` |
| [pangea-verify](https://github.com/CyberShp/pangea-verify/commit/32fa29e096f201adb8701e677eefde031ca480cf) | `32fa29e096f201adb8701e677eefde031ca480cf` |
| [pangea-desktop](https://github.com/CyberShp/pangea-desktop/commit/2780739d8ae7d3f9d41b407d5b7c02cb8920c64c) | `2780739d8ae7d3f9d41b407d5b7c02cb8920c64c` |

[产品变更清单](patches/files.json) 列出相对三个 Git 起点的 49 个文件及其 SHA-256。patch_sha256 对应原始交付补丁。Windows 隔离验收使用 [3.0.41 便携版](https://github.com/CyberShp/pangea-desktop/releases/tag/v3.0.41) 为底座，保留已有拓扑和历史回放修复，重建前端。实际变更以 [Windows 清单](windows/BASELINE.json) 为准。未签名测试副本不能用于产品升级。发布 ZIP、私有配置、设备数据、日志及模型凭据不入库。

## 现场使用

[Windows 启动说明](windows/00-先读我.md) · [生命周期与内网验收](windows/生命周期与内网验收.md) · [验收矩阵](验收矩阵.csv) · [逐次记录](逐次记录.csv)

请在完整装配的 B01 目录运行两个 CMD。仓库中的 windows 目录只保存装配输入。离线自检加载实际随包模块和统一网关，语义模型、执行模型及 SSH 传输采用模拟实现。实体设备和 Windows 原生验收另计。

## 从 Git 复现验收目录

以下使用 Bash、Python 3.9+、Node 24.9 和 tar。指定三个本地仓库路径、原始 ZIP 的绝对路径和已按 B01 补丁处理的 ACP 依赖目录。ACP 可取自该产品代码版 Desktop 的 node_modules/@deepseek-ai/dsh-subagent-acp。验收只读取该目录的 package.json 与 lib/index.js。使用空白临时目录，按 Git 原始字节导出，避免系统换行符转换影响摘要。

```bash
set -euo pipefail
: "${DESKTOP:?}" "${PLUGIN:?}" "${VERIFY:?}" "${ACP:?}" "${ZIP:?}"
stage="$(mktemp -d)"
mkdir -p "$stage/source/"{desktop,plugin,verify} "$stage/reference/dsh-subagent-acp/lib"
git -C "$DESKTOP" archive HEAD:scripts/live-agent-b01 | tar -x -C "$stage"
git -C "$DESKTOP" archive 2780739d8ae7d3f9d41b407d5b7c02cb8920c64c patches scripts/fixtures/acp-model-agent.mjs test/acp-verification-mcp.test.js | tar -x -C "$stage/source/desktop"
git -C "$PLUGIN" archive fec4279fa2eff40f34f61d0891cb9e800fb89a6d plugins/dsh-pangea-companion | tar -x -C "$stage/source/plugin"
git -C "$VERIFY" archive 32fa29e096f201adb8701e677eefde031ca480cf src/harness.js tests/audit-batch2-verify.test.mjs | tar -x -C "$stage/source/verify"
cp "$ACP/package.json" "$stage/reference/dsh-subagent-acp/"
cp "$ACP/lib/index.js" "$stage/reference/dsh-subagent-acp/lib/"
python3 "$stage/windows/assemble.py" "$ZIP" "$stage/build"
node "$stage/build/work/B01/qa/launch.mjs" check
```

DESKTOP 的 HEAD 需要包含本目录。成功装配时脚本校验原始底包、各仓库输入、48 个 Windows 变更文件和完整目录清单，结果在临时目录的 build/work/B01 下。验收目录按文件内容复现，重新压缩的 ZIP 字节可能因时间戳和压缩设置而不同。
