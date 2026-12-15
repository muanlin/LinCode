# 09 · TUI、CLI、命令管理器与弹窗

## 1. 职责与边界

- **负责**：基础非交互/行式 CLI（`cli.ts`、`headless.ts`）、全屏交互终端 TUI（`cli-tui/`：Alternate Screen Buffer、SGR 1006 鼠标、自适应右侧边栏、快捷键与权限浮层）、统一命令管理器（`CommandRegistryKey` / `CommandManagerKey`）以及居中模态弹窗控制器（`DialogServiceKey`、`dialog-controller.ts`）。
- **不负责**：具体命令内部业务逻辑（如 `/models`、`/plugins`、`/sessions` 由各自板块通过 `CommandRegistryKey` 注册）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **UI 与 CLI 基础设施**：
  - [dialog-controller.ts](../../src/ui/dialog-controller.ts)（`DialogSelectorController` 状态机）
  - [headless.ts](../../src/cli/headless.ts)（无头单轮 CLI 执行 `--print` / `-p`、`-i`/`--image`、`-f`/`--file`、`--json` 与 `--session`）
- **插件实现**：
  - [commands.ts](../../src/plugins/commands.ts)（`CommandRegistryKey` / `CommandManagerKey` 实现、`search`、`executeWithResult`（含 `prompt` 动作）、`.lincode/commands/*.md` 加载、`/commands reload` 与 `/init [--write] [--force]` 引导）
  - [dialog-selector.ts](../../src/plugins/dialog-selector.ts)（`DialogServiceKey` 实现）
  - [cli.ts](../../src/plugins/cli.ts)（基础 CLI 入口）
  - `src/plugins/cli-tui/`：
    - [index.ts](../../src/plugins/cli-tui/index.ts)（TUI 插件装配、`PromptDock` 审批/提问协调与主循环）
    - [renderer.ts](../../src/plugins/cli-tui/renderer.ts)（差量帧重绘 `composeDiffFrame`、视口、回合级忙碌时钟驱动的律动方块与 `PromptDock`）
    - [renderer-types.ts](../../src/plugins/cli-tui/renderer-types.ts)（TUI 状态、消息/工具分组与渲染类型）
    - [render-markdown.ts](../../src/plugins/cli-tui/render-markdown.ts)（终端 Markdown 流式解析、Box-Drawing 表格与词边界折行）
    - [render-transcript.ts](../../src/plugins/cli-tui/render-transcript.ts)（消息流、Diff 预览与连续 3+ 工具分组折叠）
    - [render-sidebar.ts](../../src/plugins/cli-tui/render-sidebar.ts)（自适应右侧边栏、任务/变更/上下文占比展示，任务规划区展示当前/最近回合整体用时与 token）
    - [render-modal.ts](../../src/plugins/cli-tui/render-modal.ts)（紧凑自适应弹窗与内联输入渲染）
    - [input.ts](../../src/plugins/cli-tui/input.ts)（按键、中文 IME/粘贴、SGR 鼠标与快捷键解析）
    - [mouse.ts](../../src/plugins/cli-tui/mouse.ts)（主视图左键分发：权限弹层/工具分组/跳回最新在回合中可点击，输入类操作空闲门控）
    - [commands.ts](../../src/plugins/cli-tui/commands.ts)（TUI 内置命令含 `/attach <路径|paste|preview|list|clear>` 与工具目录展示）
    - [image-paste.ts](../../src/plugins/cli-tui/image-paste.ts)（跨平台剪贴板图片抓取、拖拽本地路径与网页图片 URL 自动缓存、路径型附件封装与系统看图器预览）
    - [autocomplete.ts](../../src/plugins/cli-tui/autocomplete.ts)（`/` 斜杠命令与 `@file` 工作区文件实时自动补全控制器）
    - [ansi.ts](../../src/plugins/cli-tui/ansi.ts)（ANSI 宽度计算与安全截断）
- **测试文件**：
  - [cli-tui.test.ts](../../tests/unit/cli-tui.test.ts)
  - [tui-image-paste.test.ts](../../tests/unit/tui-image-paste.test.ts)
  - [command-manager.test.ts](../../tests/unit/command-manager.test.ts)
  - [custom-commands.test.ts](../../tests/unit/custom-commands.test.ts)
  - [project-init.test.ts](../../tests/unit/project-init.test.ts)
  - [dialog-selector.test.ts](../../tests/unit/dialog-selector.test.ts)
  - [headless.test.ts](../../tests/unit/headless.test.ts)

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：
  - `CommandRegistryKey` / `CommandManagerKey`、接口 `CommandRegistry`（`services/ui.ts`）
  - `DialogServiceKey`、接口 `DialogService`（`services/ui.ts`）
- **消费**：`AgentRunnerKey`、`SessionServiceKey`、`ModeServiceKey`、`PermissionServiceKey`、`TaskPlanServiceKey`、`PluginManagerKey`（可选，状态栏展示）。

## 4. 核心机制与不变量

1. **激活期不阻塞**：`cli` 与 `cli-tui` 在 `activate()` 中仅注册服务和事件监听，输入循环必须放在 `start()`（由 `startDeferred()` 触发），防止启动死锁。
2. **ANSI 宽字符安全截断**：所有弹窗、侧边栏与行截断必须走 `ansi.ts` 的显示宽度裁剪并闭合重置转义序列，避免终端背景色溢出或列错位。
3. **命令动作收口**：斜杠命令统一通过 `executeWithResult` 返回 `"none" | "clear" | "exit"`，由 `cli` / `cli-tui` 统一处理清屏或退出。
4. **回合中的鼠标可用性**：权限弹层（含渲染层 `renderPermissionPopup`）与工具分组/工具输出展开、跳回最新为纯视图或即时生效操作，回合进行中仍响应左键；改写输入、切换思考档等操作保持空闲门控（`mouse.ts`）。

5. **会话命令**。`/sessions` 打开会话列表，可附加 `find`、`switch`、`fork`、`export` 或 `delete` 子命令。`/export` 导出当前会话，`lincode export` 导出已保存的日志。
6. **回合级忙碌时钟**：`beginTurn()` 启动单一 `BUSY_TICK_MS` 定时器（`unref`），覆盖思考、流式与工具执行全程，驱动底部 opencode 风格往返律动方块（`computePulseLevels`：头部 `■`，尾迹 `▪`/`·` 体积递减）与侧边栏实时用时；仅 `onTurnEnd`/`renderError`/`settleTurn`/清屏/会话切换停止。回合 token 由 `agent:step:end` 累加、`agent:turn:end` 汇总 usage 校正。
7. **推理与回答分开展示**：`agent:reasoning:delta` 将模型提供的推理片段独立加入对话流；最终答案仍由 `agent:text:delta` 展示。加载历史时从助手消息的 `reasoningContent` 还原推理段。点击思考段标题可折叠或展开。向上滚动后固定当前阅读位置，滚回底部或点击 `Jump to latest ↓` 恢复跟随。
8. **多行输入**。主输入框按 `Ctrl+J` 换行，`Enter` 发送。支持终端分隔粘贴，保留空行与缩进。终端无法区分粘贴和逐键输入时，先按 `Ctrl+N` 切到多行模式，粘贴后再按 `Ctrl+N` 退出，确认内容后按 `Enter`。输入框最多显示六行，随光标滚动，自动折行不改变消息。

9. **终端输入只解码一次**。原始字节先分离 SGR 鼠标与分隔粘贴，再把键盘数据交给独立的 readline 流；不要监听原始 stdin 的 keypress，避免工作区信任提示留下的解码器产生重复字符或鼠标坐标。
10. **鼠标选区、命令回车执行与 Esc 中断/退出**：TUI 启用按键拖拽追踪（`\x1b[?1002h`），输入框支持鼠标拖拽或 `Shift+←/→` 选区后 `Ctrl+C` 复制、`Ctrl+X` 剪切、`Backspace`/`Delete` 删除或打字替换；会话区支持鼠标跨行拖拽选取模型回答、用户输入与提示信息并自动复制到系统剪贴板。斜杠命令候选下 `Enter` 直接执行、`Tab` 补全参数。`Esc` 在无弹窗/选区时用于生成中中断回答、空闲时退出。

## 5. 局部验证命令

```powershell
node --test tests/unit/cli-tui.test.ts tests/unit/command-manager.test.ts tests/unit/dialog-selector.test.ts
npm.cmd run typecheck
```
