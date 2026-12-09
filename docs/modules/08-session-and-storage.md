# 08 · 会话管理与持久化存储

## 1. 职责与边界

- **负责**：`SessionServiceKey`（内存会话 `session-memory` 与每会话独立 `.jsonl` 持久化 `storage-jsonl`）、Append-only 会话分叉（`fork-helper.ts`、`forkSession`、`session_fork` 工具）以及多会话切换/检索/导出/删除管理器（`SessionManagerKey`、`/session`、`/new`、`/fork`）。
- **不负责**：上下文窗口裁剪策略（见 `05-agent-loop-and-context.md`）、TUI 欢迎页与消息渲染（见 `09-tui-cli-and-commands.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **存储与分叉核心**：
  - [jsonl-store.ts](../../src/storage/jsonl-store.ts)（JSONL 读写、半行尾部修复、单写者串行队列、`findLatestSessionId` 最近会话检索）
  - [fork-helper.ts](../../src/storage/fork-helper.ts)（`buildForkSlice`、`sanitizeForkMessages`）
- **业务插件**：
  - [session-memory.ts](../../src/plugins/session-memory.ts)（纯内存 `SessionServiceKey` 实现）
  - [storage-jsonl.ts](../../src/plugins/storage-jsonl.ts)（磁盘 JSONL `SessionServiceKey` 实现）
  - [session-manager.ts](../../src/plugins/session-manager.ts) 与子模块：
    - [index.ts](../../src/plugins/session-manager/index.ts)
    - [helpers.ts](../../src/plugins/session-manager/helpers.ts)
    - [modals.ts](../../src/plugins/session-manager/modals.ts)
- **测试文件**：
  - [jsonl-store.test.ts](../../tests/unit/jsonl-store.test.ts)
  - [session-manager.test.ts](../../tests/unit/session-manager.test.ts)
  - [session-fork.test.ts](../../tests/unit/session-fork.test.ts)

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：
  - `SessionServiceKey`（L488），接口 `SessionService`（L80–L91）：`getHistory`、`append`、`clear`、`switchSession`、`forkSession`、`listSessionIds`、`getSessionMessages`、`deleteSession`。
  - 第三方存储可实现 `withTurn`、`deferSessionChange` 和 `forkSession` 的 `activate: false` 选项，以支持回合结束后再切换会话。
  - `SessionManagerKey`（L489），接口 `SessionManager`（L165–L184）：会话列表摘要、搜索、导出（`md`/`json`/`jsonl`）、分叉与删除。
- **消费**：`CommandRegistryKey`、`DialogServiceKey`（可选，`/session` 与 `/fork` 弹窗）、`ToolRegistryKey`（注册 `session_fork` 工具）。

## 4. 核心机制与不变量

1. **懒落盘与写链恢复**：`storage-jsonl` 在空会话时不创建 `.jsonl` 文件，首条用户消息写入后连同系统提示一并落盘；写链单次失败不能永久锁死后续写入。
2. **损坏尾部与路径安全**。恢复后首次追加时清理损坏的尾行，或为缺失换行符的完整事件补分隔符。`deleteSession` 和 `switchSession` 校验会话 ID。
3. **分叉补全配对**。分叉点落在工具调用组内时保留已有结果，为余下调用补齐占位结果。模型发起分叉时先保存目标分支，工具结果和终态写回源会话后再切换。用户发起的分叉仍立即切换。

## 5. 局部验证命令

```powershell
node --test tests/unit/jsonl-store.test.ts tests/unit/session-manager.test.ts tests/unit/session-fork.test.ts
npm.cmd run typecheck
```
