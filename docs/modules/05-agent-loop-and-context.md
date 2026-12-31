# 05 · Agent 循环、上下文与任务轨迹

## 1. 职责与边界

- **负责**：`AgentRunner` 多轮 turn 执行（高上限默认预算 `maxSteps=80`/`maxToolCalls=200`、只读工具并发执行、Doom-Loop 防死循环纠偏、预算收尾软提醒（`budgetRunwaySteps` 默认 `3` / `budgetRunwayTools` 默认 `15` 时触发一次）、工具额度用尽后的一次收尾总结、上下文溢出自动强制压缩重试、`length` 截断写入拦截与草稿抢救）、随当前模型 `contextWindow` 动态缩放的上下文窗口与自动压缩（`ContextBuilderKey` / `CompactionServiceKey`）、结构化任务拆解与文件 Diff 追踪（`TaskPlanServiceKey`、`update_plan`）以及执行轨迹采集与回放（`TrajectoryServiceKey`、`/trajectory`）。
- **不负责**：具体模型 HTTP 协议（见 `04-models.md`）、工具校验与权限审批细节（见 `06-tools-and-sandbox.md` 与 `07-policy-and-approval.md`）。

应用可在 `agent-loop.initialTools` 配置每轮初始工具名。省略时仍提供全部工具，调用方传入的 `toolNames` 优先。宿主保留 `discover_tools` 和 `read_tool_output`，也可用 `discoveryTool` 指定应用的检索工具。检索成功后仅加载已注册的名称，支持数组和 `{ tools: [{ name }] }` 两种结果。工具展示范围不改变执行权限。

当业务操作失败或结果未确认，且本轮已无法继续时，工具可在结构化 outcome 中设置 `stopToolCalls: true`。宿主阻止同批尚未发起的调用，只再请求一次无工具的交接摘要。普通失败和正文中的文本不触发该信号。

同参重复和相同业务失败使用定向提醒。成功改变状态的工具会刷新历史判断，诊断工具可通过 outcome.stateChanged 明确报告实际变更。角色可用 reuseToolResult 指定哪些结果允许复用，动态数据仍可再次查询。

/cost 按模型步骤调用的工具组分列输入、输出、缓存比例、耗时、同参、未执行和错误。并行工具时间分别计入工作量，同一模型步骤只计一次。缺少用量时标为部分统计。角色回合在 timing 中单列运行时长、工具耗时和复用次数。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **核心循环与存储辅助**：
  - [agent-loop.ts](../../src/plugins/agent-loop.ts)（`AgentLoop`、`AgentTurnResult`、`AgentTurnOptions`）
  - [compaction.ts](../../src/context/compaction.ts)（Token 估算、Tier 1 工具输出头尾剪裁、原子分组切分、摘要提示词与确定性抽取兜底）
  - [project-memory.ts](../../src/context/project-memory.ts)（`loadWorkspaceInstructions`、`findAtMentionBeforeCursor`、`extractAtFileMentions`、`buildAtFileContextHint`、`listSafeWorkspaceFiles` 工作区规范与 `@file` 安全列举/注入）
  - [project-init.ts](../../src/context/project-init.ts)（`generateStarterLincodeMd`、`writeStarterLincodeMd` 工作区 `LINCODE.md` 引导生成与防误覆盖写入）
  - [custom-commands.ts](../../src/context/custom-commands.ts)（`loadCustomMarkdownCommands`、`renderCustomCommandTemplate` 工作区 `.lincode/commands/*.md` 模板解析）
  - [trajectory-recorder.ts](../../src/storage/trajectory-recorder.ts)（`TrajectoryRecorder` 事件采集与历史重建）
- **业务插件**：
  - [agent-loop.ts](../../src/plugins/agent-loop.ts)（`AgentRunnerKey` 实现、系统提示词组装、流式事件发射与取消时部分流式文本安全保留）
  - [context-basic.ts](../../src/plugins/context-basic.ts)（`ContextBuilderKey` 实现、配对消息裁剪与摘要投影）
  - [compaction-basic.ts](../../src/plugins/compaction-basic.ts)（`CompactionServiceKey` 实现、自动/手动 `/compact` 压缩与 `.compact.json` 旁路持久化）
  - [task-plan.ts](../../src/plugins/task-plan.ts)（`TaskPlanServiceKey` 实现、`update_plan` 工具、`/tasks` 命令、文件变更 Diff 记录）
  - [trajectory.ts](../../src/plugins/trajectory.ts)（`TrajectoryServiceKey` 实现、`/trajectory` / `/trace` 命令与弹窗）
- **测试文件**：
  - [agent-loop.test.ts](../../tests/unit/agent-loop.test.ts)
  - [agent-resilience.test.ts](../../tests/unit/agent-resilience.test.ts)
  - [context-basic.test.ts](../../tests/unit/context-basic.test.ts)
  - [compaction.test.ts](../../tests/unit/compaction.test.ts)
  - [project-memory.test.ts](../../tests/unit/project-memory.test.ts)
  - [compaction-fork-regression.test.ts](../../tests/integration/compaction-fork-regression.test.ts)
  - [trajectory.test.ts](../../tests/unit/trajectory.test.ts)

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：
  - `AgentRunnerKey`、接口 `AgentRunner`（`services/core.ts`）
  - `ContextBuilderKey`、接口 `ContextBuilder`（`services/core.ts`）
  - `CompactionServiceKey`、接口 `CompactionService`（`services/agent-ext.ts`）
  - `TaskPlanServiceKey`、接口 `TaskPlanService`（`services/agent-ext.ts`）
  - `TrajectoryServiceKey`、接口 `TrajectoryService`（`services/agent-ext.ts`）
- **消费**：`ModelProviderKey`、`ToolRegistryKey`、`ToolExecutorKey`、`SessionServiceKey`、`ModeServiceKey`（可选，注入 Plan/Build 提示词）。

## 4. 核心机制与不变量

1. **工具调用与结果严格配对**：`ContextBuilder` 裁剪历史或 `AgentLoop` 遇到取消/异常时，绝不能留下孤立的 `toolCalls` 而无对应的 `tool` 结果消息，否则模型 API 会报格式错误。
2. **终态幂等与预算保护**：每次 turn 最多进入一次终态；达到 `maxSteps` 必须显式返回 `budget_exhausted` 并停止派发。达到 `maxToolCalls` 时，被拒绝的调用以错误结果回填，随后在剩余步数内给模型一次不执行任何工具的收尾机会（系统提示 `[工具额度收尾]`）；模型给出的交接摘要作为回复返回，终态仍为 `budget_exhausted`。
3. **事件驱动可观测性**：`agent:prompt:built`、`agent:step:end`、`agent:reasoning:delta`、`policy:decision` 由运行时事件总线广播，`TrajectoryRecorder` 仅被动订阅，不侵入循环主路径。Provider 提供的推理增量走独立事件，不混入回答文本流。
4. **回合归属与停机**。内置存储在回合开始时保护活跃会话。模型请求、工具和压缩共用调用方与插件生命周期的组合信号。Agent 在运行时停机时等待在途回合收尾，等待时限由运行时管理。
5. **上下文投影**。预算选择从最新消息组向前扫描，只投影预算内的组和用于判断边界的候选组。完整工具调用组保留原始消息顺序。
6. **工具安全重放与业务结果**。工具签名递归排序对象键但保留数组顺序；无进展的重复调用在处理器执行前拦截，并保留调用 ID 配对结果。版本化 `outcome` 将策略、执行、传输和业务状态分别写入历史及轨迹；`verify-first` 表示副作用未知或不可重放时先核对状态。
7. **任务投影与恢复**。`AgentTurnOptions.toolNames` 可限制模型可见工具，`discover_tools` 只检索已注册工具并允许按需加入投影。长输出通过 `read_tool_output` 分块回取；可用的任务计划以系统检查点在每轮模型请求中重注入。
8. **评测指标**。Agent 评测报告记录首个成功工具动作耗时、完成阶段、累计 Token、实际进入处理器的次数及当前工具注册数，并与 65 个既有工具基线并列展示。
9. **只读重复结果提示**。只读工具再次返回相同成功结果且未标记 `retryAdvice: safe` 时，循环向模型注入一次推进任务或调整查询的提示；结果变化和明确可重试结果不触发停机。
10. **消息语义阶段（`phase`）**。`ChatMessage.phase` 与 `ModelResponse.phase` 支持 `"commentary"`（阶段性进度播报）与 `"final_answer"`（终态交付），由 `agent-loop` 优先透传原生字段或按步骤是否携带 `toolCalls` 自动标注，随 `agent:step:end` 广播并按 JSONL v1 兼容持久化；系统提示词同步引导模型在关键阶段输出 1～2 句简洁进度并在完成后给出自包含总结。

应用插件可通过 `lincode/sdk` 导入 `AgentInstructionRegistryKey`。在 `requires` 声明依赖，并通过 `ctx.onDispose(registry.register({ id, contribute }))` 绑定贡献者生命周期。贡献者按注册顺序收到会话 ID、模式、当前输入和取消信号。贡献文本按模型上下文余量裁剪，每步重新读取，也可通过 `agent:prompt:built` 观察。已保存会话中只记录对话历史。

`compaction-basic.maxUncompactedMessages` 可为应用设定未压缩消息条数上限，默认值 0 表示按 Token 比例触发。模型耗尽输出预算且没有返回文本或工具调用时，Agent 在可用步数内增加预算重试，最终仍为空时返回错误。

下游应用可用 `agent-loop.config.workspaceRules: false` 停用工作区 `AGENTS.md`、`LINCODE.md` 与工作区规则目录的自动注入；这不影响应用插件注册的指令、用户显式的 `@file` 引用或独立的 `context-nested-rules` 插件。在采用自定义状态目录（例如 `.lineda`）时，`inheritLinCodeRules: true` 还可在应用规则之后读取同一工作区内的 `.lincode/LINCODE.md` 和 `.lincode/rules/*.md`；共用原有预算和路径守卫，宿主标为不可信时不读取这组继承规则。

## 5. 局部验证命令

```powershell
node --test tests/unit/agent-loop.test.ts tests/unit/context-basic.test.ts tests/unit/trajectory.test.ts
npm.cmd run typecheck
```

启用历史工具输出压缩可在 `context-basic.config` 中设置 `historicalToolChars: 500` 和 `recentToolGroups: 3`。最近三组工具调用及结果按原有输出上限保留，较早结果保留头尾各约一半，并标记省略长度及已知失败状态。工具参数保持原始 JSON，原始会话历史不变。启用后即使预算裁剪也保留最近用户要求。省略 `historicalToolChars` 时沿用原有工具输出限制。推理文本计入字符预算。
