# 08 · 会话管理与持久化存储

## 1. 职责与边界

- **负责**：`SessionServiceKey`（内存会话 `session-memory` 与每会话独立 `.jsonl` 持久化 `storage-jsonl`）、Append-only 会话分叉（`fork-helper.ts`、`forkSession`、`session_fork` 工具）以及多会话切换/检索/导出/删除管理器（`SessionManagerKey`、`/sessions`、`/export`、`/new`、`/fork`）。默认仅向模型暴露 `session_list`、`session_search`、`session_fork` 三个会话工具，创建/切换/删除/导出由斜杠命令与 Web API 提供给用户操作。
- **不负责**：上下文窗口裁剪策略（见 `05-agent-loop-and-context.md`）、TUI 欢迎页与消息渲染（见 `09-tui-cli-and-commands.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **存储与分叉核心**：
  - [jsonl-store.ts](../../src/storage/jsonl-store.ts)（JSONL 读写、半行尾部修复、单写者串行队列、`findLatestSessionId` 最近会话检索）
  - [fork-helper.ts](../../src/storage/fork-helper.ts)（`buildForkSlice`、`sanitizeForkMessages`）
- **业务插件**：
  - [session-memory.ts](../../src/plugins/session-memory.ts)（纯内存 `SessionServiceKey` 实现）
  - [storage-jsonl.ts](../../src/plugins/storage-jsonl.ts)（磁盘 JSONL `SessionServiceKey` 实现）
  - `session-manager` 插件与子模块：
    - [index.ts](../../src/plugins/session-manager/index.ts)
    - [helpers.ts](../../src/plugins/session-manager/helpers.ts)
    - [modals.ts](../../src/plugins/session-manager/modals.ts)
- **测试文件**：
  - [jsonl-store.test.ts](../../tests/unit/jsonl-store.test.ts)
  - [session-manager.test.ts](../../tests/unit/session-manager.test.ts)
  - [session-fork.test.ts](../../tests/unit/session-fork.test.ts)

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：
  - `SessionServiceKey`、接口 `SessionService`（`services/core.ts`）：`getHistory`、`append`、`clear`、`switchSession`、`forkSession`、`listSessionIds`、`getSessionMessages`、`deleteSession`。
  - 第三方存储可实现 `withTurn(run, sessionId?)`、`deferSessionChange` 和 `forkSession` 的 `activate: false` 选项，以支持按会话隔离的并发回合与回合结束后再切换会话。实现 `readSessionEvents` 可为导出提供原始事件时间和序号。
  - `SessionManagerKey`、接口 `SessionManager`（`services/core.ts`）：会话列表摘要（按最后更新时间倒序，不因当前激活会话改变顺序）、搜索、导出（`md`/`json`/`jsonl`/`transcript`）、分叉与删除。
- **消费**：`CommandRegistryKey`、`DialogServiceKey`（可选，`/sessions` 与 `/fork` 弹窗）、`ToolRegistryKey`（默认仅注册 `session_list`、`session_search`、`session_fork`）。

## 4. 核心机制与不变量

1. **懒落盘与写链恢复**：`storage-jsonl` 在空会话时不创建 `.jsonl` 文件，首条用户消息写入后连同系统提示一并落盘；写链单次失败不能永久锁死后续写入。
2. **损坏尾部与路径安全**。恢复后首次追加时清理损坏的尾行，或为缺失换行符的完整事件补分隔符。`deleteSession` 和 `switchSession` 校验会话 ID。
3. **分叉补全配对**。分叉点落在工具调用组内时保留已有结果，为余下调用补齐占位结果。模型发起分叉时先保存目标分支，工具结果和终态写回源会话后再切换。用户发起的分叉仍立即切换。
4. **会话分析元数据**。落盘消息携带可选元数据：assistant 的 `reasoningContent`（思考链）、`modelId`、`finishReason`、`time{start,end}`；tool 结果的 `toolName`、`toolStatus(completed/error/cancelled)`、`time{start,end}`（工具输入由 assistant `toolCalls` 承载）。恢复校验对这些字段做运行时收窄；旧会话文件无字段时兼容，前端/TUI 历史恢复优先使用元数据、回退内容启发式。
5. **回合终止分析**。JSONL 可追加独立 `turn_end` 事件记录模型、回合开始/结束时间、实际终止状态、结束原因和 Token 用量；事件不进入对话历史。旧存储可不实现可选 `recordTurnEnd` 钩子，旧事件仍可读取。

## 6. 结构化会话导出

结构化 JSON 的顶层为 `{info, messages}`。助手消息的 `content` 依次包含推理、工具调用和文本部件，工具结果按调用 ID 合并。导出保留 JSONL 事件的时间和序号，省略系统消息，尚无结果的工具调用标为 `pending`。旧记录缺少详细时间时使用事件时间。未保存的父会话 ID 使用 `null`，缺少的 token 细项使用 0。

- `lincode export [sessionId] [--format transcript|jsonl|md] [--out <path>]` 默认将最近修改的持久化会话导出到标准输出。可用 `--config <path>` 指向配置了自定义会话目录的配置文件。
- `/export` 默认将当前会话导出为结构化 JSON。`/sessions export [id] transcript [path]` 可指定会话及工作区内的输出路径。默认文件名为 `<id>.transcript.json`，再次导出时可指定新路径。
- Web 会话面板提供「导出结构化 JSON」。带 Bearer 令牌请求 `GET /api/session/export?id=<id>&format=transcript` 可直接获得 JSON 对象，省略 `id` 时导出当前会话。

## 7. 局部验证命令

```powershell
node --test tests/unit/session-transcript-export.test.ts tests/unit/jsonl-store.test.ts tests/unit/session-manager.test.ts tests/unit/session-fork.test.ts
npm.cmd run typecheck
```
