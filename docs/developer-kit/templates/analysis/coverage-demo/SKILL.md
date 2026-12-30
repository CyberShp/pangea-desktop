---
name: coverage-demo
description: 离线演示覆盖率查询协议，仅使用合成数据，禁止用于实际验收。
---

只在临时测试数据目录使用。宿主调用 `scripts/coverage_query.py combined`。
产品 DEMO、C 版本 C01，B 版本可留空或填 B01。范围 src/queue 可取 101 个文件。
src/single 为单文件，src/partial 模拟缺来源，src/empty 模拟无数据，src/drift 模拟跨页时间戳变化。
接入实际平台时保留命令行和输出结构，替换模拟数据及其条件，删除本说明中的演示限制并改名。
