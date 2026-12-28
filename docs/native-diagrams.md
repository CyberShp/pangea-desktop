# 业务流程图

分支分析、风险分析和覆盖率分析均保留。新任务在当前分析中交付 `behavior-flow-v1` 业务流程，包含节点、连线、路径和源码依据。宿主按保存的事实生成流程图，提供文字流程、分支阅读和 SVG 等导出。离线包为每条可绘制流程输出一份流程图。

新任务使用 `record_contracts.diagram=flow-only-v1`，保留流程结构检查和路径提示。无需整理时序消息、调用图或变量表，也无需提交附图复核记录。分析仍需核实影响结果的调用关系、事件顺序和业务边界。

旧 Run 按原冻结规则解释。阅读和导出不会改写原记录、报告或历史图。已有归档保持只读，原始快照保留旧字段。工作台和重新生成的离线包只绘制流程图。

## 构建与升级验证

- `scripts/verify-analysis-scenes.py` 用合成输入检查各场景的快速和深度模式，验证新任务只写流程也可完成、恢复和发布报告。
- `scripts/verify-native-diagrams.mjs <companion-root>` 从合成 Run 读取流程，检查 SVG、离线包、历史事实与读取前后的文件摘要。
- `scripts/verify-diagram-upgrade.mjs prepare|verify <package> <data-root>` 用升级前夹具核对整份 Run 的哈希，包括历史 HTML 与 SVG，验收导出单独保存。
- `scripts/verify-flow-runtime.mjs` 保留包内 Python、Coverage 和 Skill 验收，并用 XML 解析器检查流程图。

这些检查验证数据传递和渲染。真实模型的分析质量需独立评估。正式发版需同步锁定配套的 Agent 和插件提交。

## 历史版本记录

以下记录描述原三图版本的行为。

### 2026-10-21 字段错配与不完整显示修复

用户报告七条流程仅主干时序图部分可见，消息缺 ID、片段无法识别，函数调用端点、变量所属函数和 notes 类型不符合预期。已核实：生成规则文末的“不要用 from/to”未限定业务流程 edges，与嵌套时序消息及函数调用必须使用 from/to 存在歧义；渲染器会丢弃无 ID 消息，并隐藏无法确认片段的关联消息。未拿到该批原始 JSON，不能断言缺字段来自何种别名，也不能将合成测试称为已补齐用户历史分析。

- Agent 规则明确两种端点字段所在层级，补充 notes、ID、label、kind、分支、函数引用的自检；现有 analysis/comparison 回合逐条核对 main/sub flow 与各 paths 的交互边界。未新增 schema、门禁、自动修复或绘图会话，旧 Run 的冻结规则保持不变。
- 显示层只读兼容明确的字段别名及字符串 notes。已有双方的无 ID 消息获得临时显示标识，该标识不用于猜测片段引用。无法确定分支归属的可读交互另列，注明不代表依次执行；未知调用端点、变量归属仍保留诊断，不补造关系。兼容显示维持 partial，原记录不改写。
- 回归覆盖五条无 ID 消息、别名冲突、部分片段引用与无 ID 分支、七条主/子流程投影、页面交互和 SVG/HTML 导出。Companion 定向 55 项及 Agent 规则/冻结输入 4 项通过；前端产物重建、worker 入口同步检查和 Desktop 三图安装烟测通过。
- Linux Chromium 截图检查尝试失败：`qa/chromium --headless --no-sandbox --disable-gpu --screenshot=...` 遇到 `EGL_NOT_INITIALIZED` / `Internal Vulkan error (-3)`，未取得截图。未完成 Windows Electron 实机或真实 NGA/CodeAgent 的生成质量验收。

发布须先推送两个组件提交，再更新 Desktop 的组件锁定提交；仅更新 Desktop 本体不会替换冻结旧 Run 的生成规则。现存数据若关系已明确，仅字段格式不同，可改善显示；确实缺失的源码分析事实仍需原 worker 或新分析提供。
