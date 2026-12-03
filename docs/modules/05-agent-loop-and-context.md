# 05 · Agent 循环、上下文与任务轨迹

## 1. 职责与边界

- **负责**：`AgentRunner` 多轮 turn 执行（`requesting` → `executing` → `completed` / `failed` / `cancelled` / `budget_exhausted`）、上下文窗口裁剪与系统提示构建（`ContextBuilderKey`）、结构化任务拆解与文件 Diff 追踪（`TaskPlanServiceKey`、`update_plan`）以及执行轨迹采集与回放（`TrajectoryServiceKey`、`/trajectory`）。
- **不负责**：具体模型 HTTP 协议（见 `04-models.md`）、工具校验与权限审批细节（见 `06-tools-and-sandbox.md` 与 `07-policy-and-approval.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **核心循环与存储辅助**：
  - [agent-loop.ts](file:///e:/LinCode/src/loop/agent-loop.ts)（`AgentLoop`、`AgentTurnResult`、`AgentTurnOptions`）
  - [compaction.ts](file:///e:/LinCode/src/context/compaction.ts)（Token 估算、Tier 1 工具输出头尾剪裁、原子分组切分、摘要提示词与确定性抽取兜底）
  - [project-memory.ts](file:///e:/LinCode/src/context/project-memory.ts)（`loadWorkspaceInstructions`、`findAtMentionBeforeCursor`、`extractAtFileMentions`、`buildAtFileContextHint`、`listSafeWorkspaceFiles` 工作区规范与 `@file` 安全列举/注入）
  - [project-init.ts](file:///e:/LinCode/src/context/project-init.ts)（`generateStarterLincodeMd`、`writeStarterLincodeMd` 工作区 `LINCODE.md` 引导生成与防误覆盖写入）
  - [custom-commands.ts](file:///e:/LinCode/src/context/custom-commands.ts)（`loadCustomMarkdownCommands`、`renderCustomCommandTemplate` 工作区 `.lincode/commands/*.md` 模板解析）
  - [trajectory-recorder.ts](file:///e:/LinCode/src/storage/trajectory-recorder.ts)（`TrajectoryRecorder` 事件采集与历史重建）
- **业务插件**：
  - [agent-loop.ts](file:///e:/LinCode/src/plugins/agent-loop.ts)（`AgentRunnerKey` 实现、系统提示词组装、流式事件发射与取消时部分流式文本安全保留）
  - [context-basic.ts](file:///e:/LinCode/src/plugins/context-basic.ts)（`ContextBuilderKey` 实现、配对消息裁剪与摘要投影）
  - [compaction-basic.ts](file:///e:/LinCode/src/plugins/compaction-basic.ts)（`CompactionServiceKey` 实现、自动/手动 `/compact` 压缩与 `.compact.json` 旁路持久化）
  - [task-plan.ts](file:///e:/LinCode/src/plugins/task-plan.ts)（`TaskPlanServiceKey` 实现、`update_plan` 工具、`/tasks` 命令、文件变更 Diff 记录）
  - [trajectory.ts](file:///e:/LinCode/src/plugins/trajectory.ts)（`TrajectoryServiceKey` 实现、`/trajectory` / `/trace` 命令与弹窗）
- **测试文件**：
  - [agent-loop.test.ts](file:///e:/LinCode/tests/unit/agent-loop.test.ts)
  - [context-basic.test.ts](file:///e:/LinCode/tests/unit/context-basic.test.ts)
  - [compaction.test.ts](file:///e:/LinCode/tests/unit/compaction.test.ts)
  - [project-memory.test.ts](file:///e:/LinCode/tests/unit/project-memory.test.ts)
  - [compaction-fork-regression.test.ts](file:///e:/LinCode/tests/integration/compaction-fork-regression.test.ts)
  - [trajectory.test.ts](file:///e:/LinCode/tests/unit/trajectory.test.ts)

## 3. 契约接口速查（[services.ts](file:///e:/LinCode/src/contracts/services.ts)）

- **提供**：
  - `AgentRunnerKey`（L494），接口 `AgentRunner`（L256–L258）
  - `ContextBuilderKey`（L493），接口 `ContextBuilder`（L252–L254）
  - `CompactionServiceKey`（L705），接口 `CompactionService`（L695–L703）
  - `TaskPlanServiceKey`（L497），接口 `TaskPlanService`（L288–L300）
  - `TrajectoryServiceKey`（L482），接口 `TrajectoryService`（L394–L397）
- **消费**：`ModelProviderKey`、`ToolRegistryKey`、`ToolExecutorKey`、`SessionServiceKey`、`ModeServiceKey`（可选，注入 Plan/Build 提示词）。

## 4. 核心机制与不变量

1. **工具调用与结果严格配对**：`ContextBuilder` 裁剪历史或 `AgentLoop` 遇到取消/异常时，绝不能留下孤立的 `toolCalls` 而无对应的 `tool` 结果消息，否则模型 API 会报格式错误。
2. **终态幂等与预算保护**：每次 turn 最多进入一次终态；达到 `maxSteps` 必须显式返回 `budget_exhausted` 并停止派发。
3. **事件驱动可观测性**：`agent:prompt:built`、`agent:step:end`、`policy:decision` 由运行时事件总线广播，`TrajectoryRecorder` 仅被动订阅，不侵入循环主路径。

## 5. 局部验证命令

```powershell
node --test tests/unit/agent-loop.test.ts tests/unit/context-basic.test.ts tests/unit/trajectory.test.ts
npm.cmd run typecheck
```
