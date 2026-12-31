# LinCode 插件开发指南（Developer Guide）

本指南面向首次接触 LinCode、希望按自身业务场景编写自定义插件的开发者。  
LinCode 主推**原生 `definePlugin()` + `lincode/sdk` 风格**（完整 TypeScript 严格类型推导、生命周期与热重载支持），同时提供函数式（apply/inject）风格的次级兼容适配。

---

## 1. 5 分钟手写你的第一个插件

### 步骤 1：在项目 `.lincode/plugins/` 下新建插件文件

创建 `.lincode/plugins/word-counter.ts`（工作区启动时会自动发现该目录）：

```ts
import {
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  CommandRegistryKey,
  definePlugin
} from "lincode/sdk"; // 仓库内部开发也可用相对路径 "../../src/sdk.ts"

export interface WordCounterConfig {
  prefix: string;
}

export default definePlugin<WordCounterConfig>({
  id: "word-counter",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  requires: [ToolRegistryKey],
  optionalRequires: [CommandRegistryKey],

  validateConfig(raw: unknown): WordCounterConfig {
    if (typeof raw === "object" && raw !== null && "prefix" in raw) {
      const prefix = (raw as { prefix: unknown }).prefix;
      if (typeof prefix === "string" && prefix.trim() !== "") {
        return { prefix: prefix.trim() };
      }
    }
    return { prefix: "[word-counter]" };
  },

  activate(ctx, config) {
    const tools = ctx.get(ToolRegistryKey);
    ctx.onDispose(
      tools.register({
        name: "word_counter",
        description: "统计输入文本的词数与字符数（只读）",
        metadata: { readOnly: true, category: "plugin", shortDescription: "统计文本词数" },
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "待统计文本" }
          },
          required: ["text"],
          additionalProperties: false
        },
        async execute(args) {
          const text = String(args["text"] ?? "").trim();
          const words = text ? text.split(/\s+/).length : 0;
          return `${config.prefix} words=${words}, chars=${text.length}`;
        }
      })
    );

    const commands = ctx.getOptional(CommandRegistryKey);
    if (commands) {
      ctx.onDispose(
        commands.register({
          name: "/wc",
          description: "快速统计文本词数",
          usage: "/wc <text>",
          execute({ rawArgs, io }) {
            const words = rawArgs.trim() ? rawArgs.trim().split(/\s+/).length : 0;
            io.info(`${config.prefix} words=${words}`);
          }
        })
      );
    }
  }
});
```

### 步骤 2：在配置中启用（两种方式）

- **自动发现**：只要 `autoDiscover.enabled !== false`（默认开启），放入 `.lincode/plugins/*.ts` 即可自动加载；
- **显式配置**（推荐用于需要传 `config` 的场景）：在宿主 `configs/*.json` 或 `*.yaml` 的 `plugins` 数组中加入：
  ```yaml
  plugins:
    - id: word-counter
      modulePath: ./.lincode/plugins/word-counter.ts
      config:
        prefix: "[WC]"
  ```

### 步骤 3：校验与运行

```bash
npm run typecheck
npm run dev:tui
# 进入 TUI 后输入 /plugins 查看状态，输入 /wc hello lincode 验证命令
```

---

## 2. 全部可用 `ServiceKey` 清单

所有键均可直接从 `lincode/sdk` 导入：

| 领域 | ServiceKey | 服务 ID | 典型用途 |
| :--- | :--- | :--- | :--- |
| **核心 Core** | `ModelProviderKey` | `model.provider` | 调用当前大模型（`complete` / `completeStream`） |
| | `ToolRegistryKey` | `tool.registry` | 注册/列举/查询工具 |
| | `ToolExecutorKey` | `tool.executor` | 通过完整策略/审批/钩子流水线执行工具 |
| | `PolicyServiceKey` | `policy.service` | 评估工具调用权限策略 |
| | `ApprovalPortKey` | `approval.port` | 向用户发起交互式审批 |
| | `SessionServiceKey` | `session.service` | 读写当前会话消息历史 |
| | `SessionManagerKey` | `session.manager` | 多会话列表、切换、分叉、导出与删除 |
| | `ContextBuilderKey` | `context.builder` | 将会话历史裁剪/投影为模型输入上下文 |
| | `AgentRunnerKey` | `agent.runner` | 触发单轮 Agent 推理循环（`runTurn`） |
| **运行时扩展** | `ModeServiceKey` | `runtime.mode` | 读取/切换 `plan` 与 `build` 运行模式 |
| | `PermissionServiceKey` | `permission.service` | 读取/切换 4 档权限（`ask`/`auto-safe`/`allow-all`/`deny-all`） |
| | `SandboxServiceKey` | `sandbox.service` | 在受控沙箱（本地/Docker/远程）内执行命令 |
| | `HookServiceKey` | `runtime.hooks` | 执行声明式 `PreToolUse` / `PostToolUse` 钩子 |
| | `PluginManagerKey` | `plugin.manager` | 运行时启用、禁用、热重载与扫描插件 |
| **Agent 扩展** | `ModelSwitcherKey` | `model.switcher` | 管理提供商与凭证、探测/采纳可用模型、热切换模型与思考强度 |
| | `CompactionServiceKey` | `context.compaction` | 评估上下文压力并执行非破坏性历史压缩 |
| | `TaskPlanServiceKey` | `task.plan` | 维护当前任务步骤计划与文件变更 Diff |
| | `TrajectoryServiceKey` | `agent.trajectory` | 查询结构化执行轨迹（Prompt/工具/审批/Token） |
| | `SubagentServiceKey` | `agent.subagent` | 派生与管理内置或外部 CLI 子代理 |
| | `RagServiceKey` | `rag.service` | 混合检索（BM25 + 向量）工作区代码与文档 |
| **交互控制面** | `CommandRegistryKey`（别名 `CommandManagerKey`） | `command.registry` | 注册与执行斜杠命令（推荐带 `/` 前缀） |
| | `DialogServiceKey` | `ui.dialog` | 在 TUI 中打开/更新搜索与详情弹窗 |
| | `TuiLogoKey` | `ui.tui.logo` | 提供 TUI 欢迎页 Logo |
| | `WebServerServiceKey` | `ui.web.server` | 查询本地 Web 控制面地址与状态 |

---

### TUI 欢迎页 Logo

应用插件可从 `lincode/sdk` 导入 `TuiLogoKey`，声明 `provides: [TuiLogoKey]`，并在 `activate` 中调用 `ctx.provide(TuiLogoKey, { renderLines })`。将该插件和 `cli-tui` 加入同一配置即可使用。`renderLines(useColor)` 同步返回各行，开启颜色时可使用自带样式重置的 ANSI SGR 序列，关闭颜色时返回纯文本。欢迎页重绘时依次采用插件提供的非空行集、`cli-tui.config.logoLines`、LinCode 默认 Logo。

## 3. 定义与共享第三方自定义 `ServiceKey`

多个自定义插件之间严禁互相导入实现，应通过独立契约模块共享自定义 `ServiceKey`：

```ts
// shared-keys.ts（纯契约，零运行时副作用）
import { defineServiceKey } from "lincode/sdk";

export interface AcmeAuditService {
  record(action: string, detail: Record<string, unknown>): void;
}

// 强烈建议使用 "<组织或业务域>.<服务名>" 命名空间防止与核心键冲突
export const AcmeAuditKey = defineServiceKey<AcmeAuditService>("acme.audit");
```

提供者插件声明 `provides: [AcmeAuditKey]` 并调用 `ctx.provide(AcmeAuditKey, impl)`；消费者插件声明 `requires: [AcmeAuditKey]`（或 `optionalRequires`）并调用 `ctx.get(AcmeAuditKey)`。

---

## 4. 事件总线参考目录（`LinCodeEventMap`）

通过 `ctx.on(event, handler)` 订阅（强类型推导），完整定义见 [src/contracts/events.ts](../src/contracts/events.ts)：

| 事件名 | 触发时机 | 关键 Payload 字段 |
| :--- | :--- | :--- |
| `runtime:plugin:activated` / `dormant` / `unmounted` / `failed` | 内核插件状态迁移（仅内核派发，禁止插件伪造） | `{ pluginId, missingRequires?, error? }` |
| `runtime:service:ready` / `disposing` / `disposed` | 单值服务上下线通知（驱动 `ctx.inject`） | `{ serviceId, ownerId }` |
| `agent:turn:start` / `agent:turn:end` | 单轮对话开始与结束 | `{ userInput }` / `{ status, steps, toolCallsExecuted, usage?, endReason?, error? }` |
| `agent:step:start` / `agent:step:end` | 模型调用步骤开始与结束 | `{ step }` / `{ step, usage?, phase? }` |
| `agent:tool:start` / `agent:tool:progress` / `agent:tool:end` | 工具开始、瞬态进度与结束 | `{ callId, name, visibility?, category?, display? }` / `{ callId, stage?, message, percent? }` / `{ callId, name, ok, errorSummary?, display? }` |
| `agent:reasoning:delta` / `agent:text:delta` | 模型推理增量与回答文本增量 | `{ delta, step }` / `{ delta, step }` |
| `agent:artifact:created` | 工具产出结构化富产物（SVG/图片/JSON/表格/文件） | `{ callId, toolName, sessionId?, artifacts }` |
| `agent:prompt:built` | 发送给模型前的 Prompt 摘要 | `{ step, messageCount, systemPrompts, toolNames }` |
| `session:cleared` / `session:switched` / `session:active-deleted` | 会话生命周期变更 | `{ sessionId }` / `{ oldSessionId, newSessionId }` |
| `context:compacted` | 上下文自动或手动压缩完成 | `{ sessionId, beforeTokens, afterTokens, compactedMessages }` |
| `policy:decision` | 策略评估产出放行/拒绝结论 | `{ toolName, decision, reason?, mode?, permissionMode? }` |
| `mode:changed` / `permission:changed` / `model:switched` | 模式、权限或当前模型切换 | `{ mode }` / `{ permissionMode }` / `{ provider, presetId? }` |
| `ui:approval:request` / `ui:question:request` | 交互审批与提问桥接事件 | `{ request, signal?, respond(...) }` |
| `plugins:changed` / `subagent:progress` | 插件列表变化与子代理实时进度 | `{ action, pluginId? }` / `{ runId, role, status, message? }` |

### 工具展示契约与长耗时进度上报

业务插件可通过 `metadata.presentation` 声明工具在 Web UI 与 TUI 中的展示层级（`primary` / `secondary` / `plumbing`）、标题与默认折叠详情块，并在 `execute()` 内调用 `lincode/sdk` 导出的 `reportToolProgress()` 上报瞬态阶段进度（不写入 JSONL 历史）：

```ts
import { reportToolProgress } from "lincode/sdk";

tools.register({
  name: "acme_build",
  description: "执行构建并实时上报进度",
  metadata: {
    presentation: {
      visibility: "primary",
      category: "workflow",
      label: "执行构建",
      targetKeys: ["target"],
      formatStart(args) {
        return {
          title: "执行构建",
          subtitle: String(args["target"] ?? ""),
          detailBlocks: args["notes"]
            ? [{ label: "构建说明", content: String(args["notes"]), defaultCollapsed: true }]
            : undefined
        };
      },
      formatEnd(_args, res) {
        return res.ok ? { summary: "构建成功" } : undefined;
      }
    }
  },
  parameters: { type: "object", properties: { target: { type: "string" } } },
  async execute(args) {
    reportToolProgress({ stage: "编译", message: "正在打包产物", percent: 50 });
    return `done: ${String(args["target"] ?? "")}`;
  }
});
```

---

## 5. 插件单元测试配方

无需启动完整 CLI/TUI，直接使用 `PluginRuntime` + `MockModelProvider` 即可在毫秒级完成插件单元测试：

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { PluginRuntime } from "../src/runtime/plugin-runtime.ts";
import { createToolsPlugin } from "../src/plugins/tools.ts";
import { PolicyServiceKey, ToolExecutorKey, definePlugin, PLUGIN_API_VERSION } from "../src/sdk.ts";
import wordCounterPlugin from "./word-counter.ts";

test("word-counter 插件端到端执行与卸载清理", async () => {
  const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
  const allowPolicy = definePlugin({
    id: "test-policy",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [PolicyServiceKey],
    activate(ctx) {
      ctx.provide(PolicyServiceKey, { async evaluate() { return { decision: "allow" }; } });
    }
  });

  await runtime.startAll([
    { plugin: allowPolicy },
    { plugin: createToolsPlugin() },
    { plugin: wordCounterPlugin, config: { prefix: "[TEST]" } }
  ]);

  const executor = runtime.getService(ToolExecutorKey);
  const res = await executor.execute({
    id: "c1",
    name: "word_counter",
    rawArguments: JSON.stringify({ text: "hello lincode plugin" })
  });
  assert.equal(res.ok, true);
  assert.equal(res.output, "[TEST] words=3, chars=20");

  // 验证卸载后工具被彻底回收
  await runtime.unmount("word-counter");
  const after = await executor.execute({ id: "c2", name: "word_counter", rawArguments: '{"text":"a"}' });
  assert.equal(after.ok, false);

  await runtime.shutdown();
});
```

---

## 6. 打包与发布独立 npm 插件包

完整样板见 [examples/lincode-plugin-hello/](../examples/lincode-plugin-hello/)。

1. 在插件包 `package.json` 中声明 `"type": "module"`、`peerDependencies` 与 `lincode` 清单：
   ```json
   {
     "name": "lincode-plugin-my-feature",
     "version": "1.0.0",
     "type": "module",
     "exports": { ".": "./index.mjs" },
     "peerDependencies": { "lincode": "^1.0.0" },
     "lincode": {
       "apiVersion": "1.0",
       "pluginId": "my-feature",
       "entry": "./index.mjs",
       "permissionTier": "readonly",
       "description": "我的自定义业务插件"
     }
   }
   ```
2. 支持的 ESM 入口导出格式（与 `scripts/verify-plugin-pkg.mjs` 严格一致）：
   - `export default definePlugin({ ... })`（**推荐**）
   - `export default function createPlugin() { return definePlugin({ ... }); }`
   - `export const plugin = definePlugin({ ... })` 或 `export function createPlugin() { ... }`
3. 发布前运行官方包校验脚本：
   ```bash
   npm run plugin:check -- path/to/lincode-plugin-my-feature
   ```
4. 在宿主配置中通过 `registry.allowedPackages` + `plugins[].packageName` 显式装配（详见 [配置手册](CONFIGURATION.md)）。

---

## 7. 次级兼容与 Creator Mode

- **函数式（apply/inject）次级兼容**：[src/runtime/dsh-compat.ts](../src/runtime/dsh-compat.ts) 保留对 `export const name / inject` + `export function apply(ctx, config)` 风格的兼容（参考 [examples/07-sample-npm-plugin/](../examples/07-sample-npm-plugin/)），用于平滑迁移外部插件；新开发插件统一推荐第 1 节原生 `definePlugin()` 风格。
- **Build 模式辅助工具（Creator Mode）**：装配 `plugin-builder` 插件后，Agent 可调用 `inspect_plugin_contracts`、`scaffold_plugin`、`validate_plugin`（Plan 模式下强制仅执行纯静态检查，不运行动态 `import()`）与 `mount_plugin` 辅助生成和热挂载插件。
