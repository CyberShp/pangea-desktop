---
name: link-summary
description: 对已导出的端口状态作离线计数。需要主机端已安装 Python 3.10 或更高版本。
---

# 离线端口摘要

在用户授权可执行脚本且有解释器的环境，使用本目录下的 [脚本](scripts/count.py) 处理已给出的 JSON 数组。每项必须含唯一的 port 及 UP、DOWN 或 UNKNOWN 状态。将 JSON 作为 UTF-8 标准输入，不读取任何设备。没有执行通道时，提供待执行命令和缺口，不能编造回执。

命令为 `python -I -B scripts/count.py`。退出码 0 时复述统计，保留 UNKNOWN。退出码 2 时报告字段问题，按 [示例](sample.json) 修正输入。不要根据 DOWN 推断连线故障。
