# DES-Q1 关闭路径设计（演示）

关联 REQ-Q1，适用 DEMO C01。模块在 src/queue 下，入口为 close_session，底层回调为 on_close。

## 状态和接口

OPEN → CLOSING → CLOSED。close_session 输入会话编号，输出成功、超时或重复关闭。
on_close 接收会话编号和本轮请求序号，晚到回调按序号去重。

## 主干、异常和恢复

正常关闭与超时出口共用 release_0。先记录终态，再归还名额。超时 3 秒后返回，
最迟再等 5 秒可观察到名额恢复。重试关闭读取已记录终态，禁止再次归还。
