# 04 · 模型接入与热切换

## 1. 职责与边界

- **负责**：`ModelProvider` 契约适配（Mock、OpenAI 兼容、Anthropic Messages API、DeepSeek、GLM、讯飞星辰）、共享 HTTP/SSE 流式传输、`reasoning_content` 解析、模型目录（`model-catalog.ts`）以及运行期 `/models` 模型热切换（`ModelSwitcherKey`）。
- **不负责**：Agent 多轮循环控制（见 `05-agent-loop-and-context.md`）、会话消息持久化（见 `08-session-and-storage.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **契约与传输层**：
  - [model.ts](file:///e:/LinCode/src/contracts/model.ts)（`ModelProvider`、`ChatMessage`、`ModelResponse`、`ModelStreamEvent`、`ModelCatalogEntry`、`ModelUsage`）
  - [http-transport.ts](file:///e:/LinCode/src/model/http-transport.ts)（共享 HTTP 请求、超时/取消与 SSE 流解析）
  - [model-catalog.ts](file:///e:/LinCode/src/model/model-catalog.ts)（内置厂商与模型预设元数据）
- **Provider 实现**：
  - [mock-provider.ts](file:///e:/LinCode/src/model/mock-provider.ts)
  - [openai-compatible-provider.ts](file:///e:/LinCode/src/model/openai-compatible-provider.ts)
  - [anthropic-provider.ts](file:///e:/LinCode/src/model/anthropic-provider.ts)
  - [deepseek-provider.ts](file:///e:/LinCode/src/model/deepseek-provider.ts)
  - [glm-provider.ts](file:///e:/LinCode/src/model/glm-provider.ts)
  - [xfyun-provider.ts](file:///e:/LinCode/src/model/xfyun-provider.ts)
- **模型插件**：
  - [model-mock.ts](file:///e:/LinCode/src/plugins/model-mock.ts)、[model-openai.ts](file:///e:/LinCode/src/plugins/model-openai.ts)、[model-anthropic.ts](file:///e:/LinCode/src/plugins/model-anthropic.ts)、[model-presets.ts](file:///e:/LinCode/src/plugins/model-presets.ts)
  - [model-switcher.ts](file:///e:/LinCode/src/plugins/model-switcher.ts)（`ModelSwitcherKey` 实现与 `/models` 命令/弹窗）
- **测试文件**：
  - [mock-chat.test.ts](file:///e:/LinCode/tests/unit/mock-chat.test.ts)、[anthropic-provider.test.ts](file:///e:/LinCode/tests/unit/anthropic-provider.test.ts)、[deepseek-provider.test.ts](file:///e:/LinCode/tests/unit/deepseek-provider.test.ts)
  - [streaming-provider.test.ts](file:///e:/LinCode/tests/unit/streaming-provider.test.ts)、[model-presets.test.ts](file:///e:/LinCode/tests/unit/model-presets.test.ts)、[models-command.test.ts](file:///e:/LinCode/tests/unit/models-command.test.ts)

## 3. 契约接口速查（[services.ts](file:///e:/LinCode/src/contracts/services.ts)）

- **提供**：
  - `ModelProviderKey`（L480）：注册当前活跃的模型提供商实例。
  - `ModelSwitcherKey`（L481），接口 `ModelSwitcherService`（L348–L353）：支持运行期切换提供商/模型并刷新服务。
- **消费**：`CommandRegistryKey`（注册 `/models`）、`DialogServiceKey`（可选，模型选择弹窗）。

## 4. 核心机制与不变量

1. **厂商协议隔离**：所有厂商私有字段（如 Anthropic `tool_use`/`tool_result` 块、DeepSeek/GLM `reasoning_content`）必须在各自 Provider 内部转换为统一的 `ChatMessage` / `ModelResponse`，禁止泄露到循环层或存储层。
2. **取消信号透传**：所有 `complete` / `stream` 调用必须接收并透传 `AbortSignal` 至底层 `fetch`。
3. **Mock 离线确定性**：默认测试与无密钥演示必须能在 `model-mock` 下 100% 离线确定性运行。

## 5. 局部验证命令

```powershell
node --test tests/unit/mock-chat.test.ts tests/unit/anthropic-provider.test.ts tests/unit/deepseek-provider.test.ts tests/unit/streaming-provider.test.ts tests/unit/model-presets.test.ts tests/unit/models-command.test.ts
npm.cmd run typecheck
```
