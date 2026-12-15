# LinCode 架构总览

LinCode 的核心架构信条是 **「牢固的基础框架（Core/Harness）+ 可插拔的业务插件（Plugins）」**：
- 微内核不关心具体的大模型厂商、工具集、权限策略、存储介质或前端界面，只负责依赖拓扑装配、作用域资源回收、事件派发与故障隔离；
- 所有业务能力通过 [src/contracts/services.ts](../src/contracts/services.ts) 中的类型化 `ServiceKey` 与 [src/sdk.ts](../src/sdk.ts) 协作，**严格禁止插件之间直接导入彼此实现**（由自动化测试 [architecture-boundaries.test.ts](../tests/contracts/architecture-boundaries.test.ts) 永久守卫）。

---

## 1. 四层单向依赖边界

```mermaid
flowchart TD
  subgraph Core["Core / Harness 基础内核层（零业务依赖）"]
    Shared["src/core/shared/*<br/>(path-guard / yaml-parser / package-root / npm-name)"]
    Contracts["src/contracts/*<br/>(plugin / model / tool / errors / events / services/*)"]
    Runtime["src/runtime/*<br/>(PluginRuntime / PluginScope / EventBus / DependencyGraph)"]
    SDK["src/sdk.ts<br/>(唯一面向插件的公共出口 lincode/sdk)"]
  end

  subgraph App["组合根与应用装配层"]
    Bootstrap["src/bootstrap.ts + src/catalog.ts<br/>(配置合并 / CLI 解析 / 内置插件目录)"]
    Config["src/config/* + src/cli/headless.ts + src/diagnostics/*"]
  end

  subgraph Domain["可复用领域能力库"]
    Libs["src/model/* · src/tools/* · src/storage/* · src/context/*<br/>src/subagent/* · src/rag/* · src/ui/* · src/web/*"]
  end

  subgraph Plugins["可插拔业务插件层（47 个内置插件 + 外部/npm 插件）"]
    Builtins["src/plugins/*<br/>(严格零跨插件直接导入)"]
  end

  Runtime --> Contracts
  Runtime --> Shared
  SDK --> Contracts
  SDK --> Runtime
  Bootstrap --> Runtime
  Bootstrap --> Config
  Bootstrap --> Builtins
  Plugins --> SDK
  Plugins --> Libs
  Libs --> Contracts
  Libs --> Shared
```

**强制架构不变量（CI 自动检验）**：
1. `src/contracts/**` 不得导入契约层以外的任何内部文件；
2. `src/core/**` 不得依赖任何业务实现；
3. `src/runtime/**` 仅允许依赖 `runtime/`、`contracts/` 与 `core/`；
4. `src/plugins/<A>` 不得直接导入 `src/plugins/<B>`；
5. 非组合根模块（如 `src/eval/**`）不得直接导入 `src/plugins/**`；
6. `src/**` 全仓保持严格 `0` 处 `any`。

---

## 2. 核心 ServiceKey 依赖分层（DAG）

```mermaid
flowchart LR
  subgraph Foundation["基础服务层"]
    Model["ModelProviderKey<br/>(model-manager)"]
    Session["SessionServiceKey<br/>(session-memory / storage-jsonl)"]
    Mode["ModeServiceKey & PermissionServiceKey<br/>(mode-manager)"]
    Approval["ApprovalPortKey<br/>(approval-tui / approval-deny)"]
    Sandbox["SandboxServiceKey<br/>(sandbox-local / docker / remote)"]
    Hooks["HookServiceKey<br/>(hooks)"]
    Commands["CommandRegistryKey<br/>(commands)"]
    Dialog["DialogServiceKey<br/>(dialog-selector)"]
  end

  subgraph Governance["工具与治理层"]
    Policy["PolicyServiceKey<br/>(policy-mode / readonly / local)"]
    Tools["ToolRegistryKey & ToolExecutorKey<br/>(tools)"]
    ToolPlugins["tool-* / mcp-client / rag-basic / plugin-builder"]
  end

  subgraph Orchestration["推理与编排层"]
    Context["ContextBuilderKey & CompactionServiceKey<br/>(context-basic / compaction-basic)"]
    Loop["AgentRunnerKey<br/>(agent-loop)"]
    Subagent["SubagentServiceKey<br/>(subagent / subagent-external)"]
  end

  subgraph Surface["交互与控制面层"]
    TUI["cli-tui / cli"]
    Web["web-ui (WebServerServiceKey)"]
    Headless["cli/headless (-p / --json)"]
  end

  Policy --> Mode
  Policy --> Approval
  Tools --> Policy
  Tools -.-> Hooks
  ToolPlugins --> Tools
  ToolPlugins -.-> Sandbox
  Context --> Session
  Loop --> Model
  Loop --> Tools
  Loop --> Session
  Loop --> Context
  Subagent --> Model
  Subagent --> Tools
  TUI --> Loop
  TUI --> Commands
  TUI --> Dialog
  Web --> Loop
  Web --> Commands
  Headless --> Loop
```

---

## 3. 工具执行与安全治理流水线

```mermaid
sequenceDiagram
  participant Loop as AgentRunner (agent-loop)
  participant Exec as ToolExecutor (tools)
  participant Schema as SchemaValidator
  participant Policy as PolicyService (policy-mode)
  participant Appr as ApprovalPort (approval-tui/web)
  participant Hooks as HookService (hooks)
  participant Tool as ToolDefinition

  Loop->>Exec: execute(ToolCall, signal)
  Exec->>Schema: validateToolArguments(schema, args)
  alt 参数非法
    Schema-->>Exec: 返回结构化参数错误
  else 参数合法
    Exec->>Policy: evaluate(toolName, args, signal)
    opt 需要人工审批（如 Build + ask / 删除 / 越权）
      Policy->>Appr: requestApproval(request, signal)
      Appr-->>Policy: approved / denied
    end
    alt 策略拒绝
      Policy-->>Exec: deny(reason)
    else 策略放行
      opt 已装配 hooks 插件
        Exec->>Hooks: runPreToolUse(callId, toolName, args)
      end
      Exec->>Tool: execute(args, combinedSignal) [受超时与取消竞态保护]
      Tool-->>Exec: raw output
      opt 已装配 hooks 插件
        Exec->>Hooks: runPostToolUse(callId, toolName, ok, output)
      end
      Exec-->>Loop: 统一截断后的 ToolResult
    end
  end
```

---

## 4. 单轮对话（Turn）与热重载数据流

### 4.1 Turn 主流程
1. **输入与瞬态上下文**：接收用户输入（TUI / Web / Headless），加载工作区记忆（`LINCODE.md` / `AGENTS.md` / `.lincode/rules/*.md`）与 `@file` 引用提示，写入 `SessionService` 并派发 `agent:turn:start`。
2. **上下文构建与自动压缩**：若装配 `CompactionService` 且估算 Token 超出阈值，先执行非破坏性摘要压缩（不改写原始 JSONL 历史）；再由 `ContextBuilder` 组装发送给模型的消息切片。
3. **流式推理与工具闭环**：调用 `ModelProvider.completeStream()`（回退 `complete()`），将模型推理和回答分别推送为 `agent:reasoning:delta` 与 `agent:text:delta`；推理内容独立展示并随助手消息保存。若返回 `toolCalls`，经 `ToolExecutor` 完成参数校验、策略审批、前后置 `HookService` 与执行，结果写回会话并进入下一步；遇到 `question` 交互工具或用户取消（`AbortSignal`）时妥善保存已完成部分文本并结束本轮。
4. **收尾与观测**：派发 `agent:turn:end`（携带 `status`/`steps`/`toolCallsExecuted`/`usage`），触发 `TurnEnd` 钩子、轨迹记录与工作区变更快照更新。

### 4.2 事务性热重载（`PluginRuntime.reload()`）

```mermaid
sequenceDiagram
  participant Caller as PluginManager / Host
  participant RT as PluginRuntime (opQueue)
  participant Old as 旧插件实例 & 强依赖消费者
  participant New as 新插件实例

  Caller->>RT: reload(newPlugin, newConfig)
  RT->>RT: 1. 静态图校验 + 单次 validateConfig()
  RT->>Old: 2. capturePluginState() (onSaveState / saveState)
  RT->>Old: 3. 派发 runtime:service:disposing -> 消费者级联休眠 -> 旧实例 stop() + Scope LIFO 释放
  RT->>New: 4. 挂载新实例并传入 restoredState，按波次唤醒休眠消费者
  alt 新实例激活或启动失败
    RT->>New: 5a. 清理失败实例 Scope
    RT->>Old: 5b. 自动回滚挂载旧实例 + 恢复状态快照 + 唤醒原消费者
    RT-->>Caller: 抛出含 cause 的回滚错误
  else 成功
    RT-->>Caller: 返回 MountResult (active)
  end
```

---

## 5. 按需阅读模块索引

各板块的详细设计、源码白名单与测试入口维护在 `docs/modules/`：

| 板块 | 文档 | 核心范围 |
| :--- | :--- | :--- |
| 01 微内核与运行时 | [01-runtime.md](modules/01-runtime.md) | `src/runtime/*`, `src/contracts/plugin.ts`, `src/sdk.ts`, `src/bootstrap.ts`, `src/catalog.ts` |
| 02 配置解析与装配 | [02-config.md](modules/02-config.md) | `src/config/*`, `src/core/shared/yaml-parser.ts`, `configs/*` |
| 03 插件管理与热挂载 | [03-plugin-management.md](modules/03-plugin-management.md) | `src/runtime/{plugin-discovery,package-loader,plugin-validator}.ts`, `src/plugins/{plugin-manager,plugin-builder}.ts` |
| 04 模型接入与切换 | [04-models.md](modules/04-models.md) | `src/model/*`, `src/contracts/model.ts`, `src/plugins/model-manager/*` |
| 05 循环、上下文与轨迹 | [05-agent-loop-and-context.md](modules/05-agent-loop-and-context.md) | `src/context/*`, `src/storage/trajectory-recorder.ts`, `src/plugins/{agent-loop,context-basic,compaction-basic,task-plan,trajectory}.ts` |
| 06 工具、沙箱与 MCP | [06-tools-and-sandbox.md](modules/06-tools-and-sandbox.md) | `src/tools/*`, `src/contracts/tool.ts`, `src/plugins/{tools,tool-*,sandbox-*,mcp-client}.ts` |
| 07 权限策略与审批 | [07-policy-and-approval.md](modules/07-policy-and-approval.md) | `src/plugins/{mode-manager,policy-*,approval-*}.ts` |
| 08 会话管理与存储 | [08-session-and-storage.md](modules/08-session-and-storage.md) | `src/storage/*`, `src/plugins/{session-memory,storage-jsonl,session-manager/*}.ts` |
| 09 TUI、CLI 与命令 | [09-tui-cli-and-commands.md](modules/09-tui-cli-and-commands.md) | `src/ui/*`, `src/cli/headless.ts`, `src/plugins/{cli,cli-tui/*,commands,dialog-selector}.ts` |
| 10 子代理与外部适配 | [10-subagents.md](modules/10-subagents.md) | `src/subagent/*`, `src/plugins/{subagent,subagent-external}.ts` |
| 11 Web UI 与控制面 | [11-web-ui.md](modules/11-web-ui.md) | `src/web/*`, `src/plugins/web-ui.ts` |
