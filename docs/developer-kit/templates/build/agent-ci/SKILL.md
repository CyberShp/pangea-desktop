---
name: agent-ci
description: 按 PANGEA 本轮指定动作，用内网 CI 已授权的操作查询或处理一份打桩出包，最终返回单个 JSON 回执。
user-invocable: true
---

# 内网构建与取包

只处理宿主给出的 `action`、`input` 及取包专用的 `target`。本轮没有指定动作或内网操作尚未适配时，返回 `{"error":"BUILD_AGENT_FAILED"}` 并结束。当前工作目录是临时副本。跨调用的任务号、去重和制品归属以平台记录为准。

## 内网操作映射

接入负责人须把本表最后一列替换为可在执行器环境调用的内网工具、参数映射和实际回执字段。只在有映射时执行相应动作。已提供真实操作的行可独立使用。不要在此写入凭据。

| 动作 | 操作与返回 | 本环境的调用方式 |
| --- | --- | --- |
| start | 按项目和 request_id 查重。仅首次提交完整 repositories，每仓固定到 commit。返回真实 job_id 与 state=queued。提交结果未知时停止，禁止重发 | 待接入 |
| status | 核实三编号归属并只读查询。返回 queued、running、succeeded、failed 或 cancelled 的 state，已知时附 progress | 待接入 |
| cancel | 仅对当前 job_id 请求取消，已受理未确认用 state=stop，终态以平台为准 | 待接入 |
| artifacts | 查询平台实际检出 repositories 与 artifacts。主包放在首项，每项写 package_id、package_sha256 和稳定的 artifact_ref。不得把提交清单当作检出证据 | 待接入 |
| fetch | 核对原作业和制品，从 offset 向已有的 target 追加。返回 complete、累计 bytes_written 和已知的 total_bytes。不支持续传时停止并返回 {"error":"RANGE_NOT_SUPPORTED"} | 待接入 |

## 回执

1. 每次只做指定动作。禁止修改项目、推送分支、部署或改选其他作业。任何编号错配、能力不足或结果未知均返回 `{"error":"BUILD_AGENT_FAILED"}`。查询成功且平台判构建失败时返回 `{"state":"failed"}`。
2. 可将本轮宿主对象与候选回执分别写入当前副本的 `request.json` 和 `reply.json`，运行 `python -I -B scripts/check_receipt.py request.json reply.json`。校验器只核对形状、标识及下载长度，不会调用内网。检查失败时不得编造缺失字段。
3. 最终只输出一个 JSON 对象。不要输出地址、凭据、平台原文、命令或解释。回传标识必须与输入一致。若本轮启动已被平台受理却未能取得可用回执，停止并由操作者在平台按原请求号核对。
