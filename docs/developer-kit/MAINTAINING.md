# 更新手册与重新打包

源目录为 `pangea-desktop/docs/developer-kit/`。七个手册文件是编号、标题、状态和内容的主来源。仓库中包含已生成的索引和 HTML，普通使用者无需安装 Pandoc。仓库以外的解压副本也能查阅、运行自测和试用模板。

## 改动一次接口

1. 核对 [baseline.json](baseline.json) 对应版本、pangea.components.json 及实际调用者、处理器和回归测试。变更适用范围时更新基线并记录差异。Desktop 提交表示业务代码核对基准，无须为了文档提交自引用新的哈希。
2. 修改对应章节。每节保留小写编号 HTML 锚点、二级标题“编号 空格 名称”和独立一行加粗的“接入级别”及其值。先写全组共享规则，再逐条补入口、字段、结果、异常、例子、验收和源码位置。新增或下线条目时同步检查 `tools/lookup.py` 的 GROUPS 和测试数量，避免旧编号指向新功能。
3. 更新示例、schema、测试及 [变更记录](CHANGELOG.md)。构建原始示例位于仓库根目录的 examples/intranet-build。手册内保留同内容副本，便于离线演练。变动时将原始目录同步到套件的同名位置，`tools/check_sources.mjs` 会比较完整文件树。
4. 从套件目录运行下面的命令。前两项需要 Python 3.10+ 和 Pandoc 3.1（本次用 3.1.11.1）。自测只需标准库。源码联检用 Desktop 的 Node 24 及已安装的插件依赖，网页 DOM 交互检查使用已有的 happy-dom，独立 ZIP 可跳过这两项 Node 检查。

```powershell
python -I -B tools/render.py
python -I -B tools/render.py --check
python -I -B tests/run.py -v
node tools/check_sources.mjs
node tools/check_reader.mjs
```

5. 用浏览器从本地打开 HTML，搜索任一标题、脚本路径和空结果，检查目录跳转、窄屏和复制。核对新的访问级别是否准确。用真实接入方或隔离夹具跑变更对应的解析器。
6. 审阅拟交付文件，暂存应交付的套件源码，运行 `python -I -B tools/package.py <输出到套件目录以外的新.zip>`。脚本从 Git 索引中取当前目录下的文件，拒绝未暂存的套件差异。它在临时目录解包复测并附带校验清单。无需将 ZIP 再提交到仓库。

## 兼容性与故障

- 只有 HTML 漂移时先检查 Pandoc 版本和换行。索引按编号生成，禁止手动只改网页。
- kit 内脚本以自身目录定位，所有示例输入使用合成数据。含换行摘要的 Markdown 要保留 UTF-8 和 LF。
- `tests/run.py --verify-archive` 会检查归档中的文件增删和字节变化。SHA256SUMS 用于发现误改，不承担发布方身份验证。
- 文档与应用锁版是两项独立操作，维护资料无需修改产品版本。
