# 检查回环接口状态

适用于 Linux 测试主机上的 linkcheck 只读核验。只访问任务指定的 host。

先确认任务要求读取 lo 的 operstate。通过本次核验会话读取 `cat /sys/class/net/lo/operstate`。保留原文、退出码和 command_id。成功读出单个状态值说明读取成功，lo 返回 unknown 也可能符合接口语义，不能据此判断业务链路已连通。

若文件不存在或访问失败，记录错误，标记证据不足。全程不修改设备，无需恢复。不得改读其他网口来替代 lo。
