# 04 · 模型接入与热切换

## 1. 职责与边界

- **负责**：`ModelProvider` 契约适配（Mock、OpenAI 兼容、Anthropic Messages API、DeepSeek、GLM、讯飞星辰、阿里云百炼）、模型官方上下文窗口与输出上限规格（`model-specs.ts`）、共享 HTTP/SSE 流式传输（含中断期部分工具调用抢救）、`reasoning_content` 解析与 `reasoning_delta` 增量、模型目录（`model-catalog.ts`）以及运行期 `/models` 模型热切换（`ModelSwitcherKey`）。
- **不负责**：Agent 多轮循环控制（见 `05-agent-loop-and-context.md`）、会话消息持久化（见 `08-session-and-storage.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **契约与传输层**：
  - [model.ts](../../src/contracts/model.ts)（`ModelProvider`、`ChatMessage`、`ModelResponse`、`ModelStreamEvent`、`ModelCatalogEntry`、`ModelUsage`）
  - [http-transport.ts](../../src/model/http-transport.ts)（共享 HTTP 请求、超时/取消与 SSE 流解析）
  - [model-specs.ts](../../src/model/model-specs.ts)（内置模型官方 `contextWindow` / `maxOutputTokens` 规格与动态上下文预算计算）
  - [model-catalog.ts](../../src/model/model-catalog.ts)（内置厂商与模型预设元数据）
- **Provider 实现**：
  - [mock-provider.ts](../../src/model/mock-provider.ts)
  - [openai-compatible-provider.ts](../../src/model/openai-compatible-provider.ts)
  - [anthropic-provider.ts](../../src/model/anthropic-provider.ts)
  - [deepseek-provider.ts](../../src/model/deepseek-provider.ts)
  - [glm-provider.ts](../../src/model/glm-provider.ts)
  - [xfyun-provider.ts](../../src/model/xfyun-provider.ts)
  - [bailian-provider.ts](../../src/model/bailian-provider.ts)、[user-credentials.ts](../../src/model/user-credentials.ts)
- **模型插件**：
  - [model-mock.ts](../../src/plugins/model-mock.ts)、[model-openai.ts](../../src/plugins/model-openai.ts)、[model-anthropic.ts](../../src/plugins/model-anthropic.ts)、[model-presets.ts](../../src/plugins/model-presets.ts)
  - [model-switcher.ts](../../src/plugins/model-switcher.ts)（`ModelSwitcherKey` 实现与 `/models` 命令/弹窗）
- **测试文件**：
  - [mock-chat.test.ts](../../tests/unit/mock-chat.test.ts)、[anthropic-provider.test.ts](../../tests/unit/anthropic-provider.test.ts)、[deepseek-provider.test.ts](../../tests/unit/deepseek-provider.test.ts)
  - [streaming-provider.test.ts](../../tests/unit/streaming-provider.test.ts)、[model-presets.test.ts](../../tests/unit/model-presets.test.ts)、[models-command.test.ts](../../tests/unit/models-command.test.ts)

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：
  - `ModelProviderKey`（`services/core.ts`）：注册当前活跃的模型提供商实例。
  - `ModelSwitcherKey`、接口 `ModelSwitcherService`（`services/agent-ext.ts`）：支持运行期切换提供商/模型并刷新服务。
- **消费**：`CommandRegistryKey`（注册 `/models`）、`DialogServiceKey`（可选，模型选择弹窗）。

## 4. 核心机制与不变量

1. **厂商协议隔离**：厂商私有字段（如 Anthropic `tool_use`/`tool_result` 块、DeepSeek/GLM `reasoning_content`）由各自 Provider 转换为统一的 `ChatMessage`、`ModelResponse` 或 `reasoning_delta`；不向循环层或存储层泄露厂商原始字段。
2. **取消信号透传**：所有 `complete` / `stream` 调用必须接收并透传 `AbortSignal` 至底层 `fetch`。
3. **Mock 离线确定性**：默认测试与无密钥演示必须能在 `model-mock` 下 100% 离线确定性运行。

OpenAI 兼容流在收到 SSE 数据时刷新空闲期限。连接无数据超过该期限时取消请求，Agent 仍可从已收到的部分工具参数中保存写入草稿。

支持推理内容的 Provider 将 `reasoning_delta` 与回答文本增量分开发出；Agent Loop 以 `agent:reasoning:delta` 广播推理片段，并将最终完整推理文本存入助手消息，供 TUI/Web 对话与历史记录单独展示。

DeepSeek Flash 和 V4 Pro 支持通过 `/model` 或 `/thinking` 选择默认、关闭、开启、低、高和最高档位。显式档位通过 Chat Completions 的 `thinking` 与 `reasoning_effort` 请求字段发送。

百炼作为独立预设提供商复用 OpenAI 兼容 HTTP/SSE 传输，默认端点为 `https://dashscope.aliyuncs.com/compatible-mode/v1`。`deepseek-v4-pro` 短名及 `bailian/deepseek-v4-pro` 完整 ID 均解析到百炼；凭证优先读取 `DASHSCOPE_API_KEY`，其次读取 `~/.lincode/credentials.json` 中同名字段，也可用 `LINCODE_CREDENTIALS_PATH` 指定本地文件。

## 5. 局部验证命令

```powershell
node --test tests/unit/mock-chat.test.ts tests/unit/anthropic-provider.test.ts tests/unit/deepseek-provider.test.ts tests/unit/streaming-provider.test.ts tests/unit/model-presets.test.ts tests/unit/models-command.test.ts
npm.cmd run typecheck
```
