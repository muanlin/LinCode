# 10 · 子代理编排与外部适配

## 1. 职责与边界

- **负责**：进程内子代理编排（`SubagentServiceKey`、`SubagentRunner`、步数/时间预算控制、上下文隔离与 `fork` 派生、`subagent_spawn` / `subagent_wait` 等工具）以及外部 CLI 子代理适配器（`subagent-external.ts`、`external-adapters.ts`）。
- **不负责**：主 Agent 循环内部逻辑（见 `05-agent-loop-and-context.md`）、子代理所使用的底层模型协议（通过 `ModelProviderKey` 复用，见 `04-models.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **子代理核心**：
  - [runner.ts](file:///e:/LinCode/src/subagent/runner.ts)（`SubagentRunner` 调度与并发/生命周期管理）
  - [budget.ts](file:///e:/LinCode/src/subagent/budget.ts)（`SubagentBudgetSpec` 步数、超时与嵌套深度预算）
  - [external-adapters.ts](file:///e:/LinCode/src/subagent/external-adapters.ts)（外部 CLI 子代理进程通信与输出解析）
- **业务插件**：
  - [subagent.ts](file:///e:/LinCode/src/plugins/subagent.ts)（`SubagentServiceKey` 实现与内置子代理工具注册）
  - [subagent-external.ts](file:///e:/LinCode/src/plugins/subagent-external.ts)（外部 CLI 子代理后端注册）
- **示例与配置**：
  - [mock-cli-agent.mjs](file:///e:/LinCode/examples/06-mock-external-agent/mock-cli-agent.mjs)
  - [p15-multi-agent.yaml](file:///e:/LinCode/configs/p15-multi-agent.yaml)
- **测试文件**：
  - [subagent.test.ts](file:///e:/LinCode/tests/unit/subagent.test.ts)
  - [external-subagent.test.ts](file:///e:/LinCode/tests/integration/external-subagent.test.ts)
  - [p15-e2e.test.ts](file:///e:/LinCode/tests/integration/p15-e2e.test.ts)

## 3. 契约接口速查（[services.ts](file:///e:/LinCode/src/contracts/services.ts)）

- **提供**：
  - `SubagentServiceKey`，接口 `SubagentService`：`spawn`、`spawnParallel`、`listRuns`、`getRun`、`cancelRun`、`cancelAll`、`getBudgetSnapshot`（实时共享步数/工具预算与活跃数快照）、`registerBackend`、`listBackends`。
  - 关键类型：`SubagentSpawnRequest`、`SubagentRunRecord`（含 `lastProgress`）、`SubagentBudgetSnapshot`、`SubagentBackend`。
- **消费**：`ModelProviderKey`、`ToolRegistryKey`、`ToolExecutorKey`、`SessionServiceKey`（可选，`fork` 模式派生历史）；`/agents` 弹窗、`cli-tui` 右侧边栏与 `web-ui` SSE（`subagent:*` + `/api/subagents/cancel-all`）提供实时状态与一键取消观测。

## 4. 核心机制与不变量

1. **预算与深度硬限制**：每个子代理必须受 `SubagentBudgetSpec`（最大步数、超时、`AbortSignal` 与最大嵌套深度）约束，防止无限递归派生。
2. **上下文模式隔离**：`isolated` 模式使用独立临时消息列表，不污染父会话；`fork` 模式仅做只读快照派生，子代理结果通过工具返回值汇总给父 Agent。
3. **资源回收**：父代理取消或插件卸载时，必须级联中止所有运行中的子代理及外部子进程。

## 5. 局部验证命令

```powershell
node --test tests/unit/subagent.test.ts tests/integration/external-subagent.test.ts tests/integration/p15-e2e.test.ts
npm.cmd run typecheck
```
