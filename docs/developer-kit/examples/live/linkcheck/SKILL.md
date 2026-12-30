---
name: linkcheck
description: linkcheck 只读核验 Linux 主机的回环接口状态，适用于检查回环接口状态。
---

# 检查回环接口状态

仅当目标指定 Linux 测试主机上的 lo 接口且要求读取 operstate 时使用。任务未指定 host 或对象不同，说明原因并暂停该步。

1. 核对主机和对象，读取[字段说明](references/operstate.md)。
2. 使用本次 liveverify 的 exec，target 选 host，commands 填单条 `cat /sys/class/net/lo/operstate`。传入原始 case_key 和从 1 开始的步骤号。无状态更改。
3. 保存本次 command_id、退出码和原始状态。只判断请求的字段是否读取成功，按原用例预期逐步判断。
4. 文件不存在、访问拒绝、无有效回执时写明限制，不改接口，不重试其他设备。不用这条读取证明业务链路连通。
