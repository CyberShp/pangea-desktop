---
name: company-fetch
description: 在 PANGEA 构建包获取流程中，按已登记的制品引用从本机演示目录读取原始 ZIP。
disable-model-invocation: true
---

# 独立取包演示

在安装前将 `platform.json` 中的 `artifact_directory` 设为本机演示制品目录的绝对路径。只在隔离的测试工作区使用。

通过「设置 → 流程绑定 → 构建包获取」指定本技能。宿主根据已登记的作业和制品调用 `scripts/fetch.py`，完成后重新计算文件摘要。此示例仅处理演示平台产生的 ZIP，不能部署。
