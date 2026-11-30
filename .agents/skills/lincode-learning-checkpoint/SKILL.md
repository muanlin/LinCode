---
name: lincode-learning-checkpoint
description: >-
  Run a LinCode learning task or stage checkpoint review (explaining C vs JS/TS
  concepts, recording progress in docs/PROGRESS.md, or filling verification logs
  in docs/TESTING.md). Use when advancing a study stage or summarizing acceptance.
---

# LinCode 学习推进与阶段复盘

在用户推进学习任务或进行阶段验收复盘时使用：

## 单次任务协作节奏

1. 从 [进度表](../../docs/PROGRESS.md) 与 [路线图](../../docs/ROADMAP.md) 确认当前未完成阶段及前置依赖已验收。
2. 先讲清本次任务的输入、输出、状态变化、失败路径与 C 语言概念类比（同时说明 JS/TS 运行时边界）。
3. 一次只聚焦一个可验收小任务，不提前生成后续多阶段实现；让学习者复述关键数据流后再继续扩展。
4. 交付时明确列出「静态核查结论」与「待用户执行的验证命令」，未实际运行的检查标注为「待验证」。

## 阶段收尾复盘清单

完成一个阶段后，引导用户确认以下问题并将结果写入 [docs/PROGRESS.md](../../docs/PROGRESS.md)（测试证据格式见 [docs/TESTING.md](../../docs/TESTING.md)）：

- 能否不看代码画出输入到输出的完整流程？
- 本阶段新增了哪些状态，分别由谁创建、拥有与释放？
- 能否稳定重现至少一个失败案例并解释原因？
- 哪些验证已实际运行通过，哪些仍为静态推断？
