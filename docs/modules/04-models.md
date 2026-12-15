# 04 · 模型接入、统一提供商与热切换

## 1. 职责与边界

- **负责**：`ModelProvider` 契约适配（Mock、OpenAI 兼容、Anthropic Messages API、Gemini 模型探测）、模型官方上下文窗口与输出上限规格（`model-specs.ts`）、共享 HTTP/SSE 流式传输（含中断期部分工具调用抢救）、`reasoning_content` 解析与 `reasoning_delta` 增量、内置提供商目录（`builtin-providers.ts`）、单一模型配置与凭证存储（`model-store.ts` / `user-credentials.ts`）、模型探测（`model-discovery.ts`）、统一协议工厂（`provider-factory.ts`）以及单一 `model-manager` 插件（`ModelProviderKey` 动态代理 + `ModelSwitcherKey` + `/models` / `/thinking` 命令与弹窗）。
- **不负责**：Agent 多轮循环控制（见 `05-agent-loop-and-context.md`）、会话消息持久化（见 `08-session-and-storage.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **契约与传输层**：
  - [model.ts](../../src/contracts/model.ts)（`ModelProvider`、`ModelProviderConfig`、`ProviderModelConfig`、`ModelApiProtocol`、`ThinkingWireStyle`、`DiscoveredModelInfo`、`ModelDiscoveryRequest`、`ChatMessage`、`ModelResponse`、`ModelStreamEvent`、`ModelUsage`）
  - [http-transport.ts](../../src/model/http-transport.ts)（共享 HTTP 请求、超时/取消与 SSE 流解析）
  - [model-specs.ts](../../src/model/model-specs.ts)（内置模型官方 `contextWindow` / `maxOutputTokens` 规格与动态上下文预算计算）
- **统一模型层**：
  - [builtin-providers.ts](../../src/model/builtin-providers.ts)（内置 deepseek / bailian / xfyun / glm / anthropic / openai 六个平等提供商目录）
  - [model-store.ts](../../src/model/model-store.ts)（`~/.lincode/models.json` 字段级合并、活跃模型与原子持久化，`LINCODE_MODELS_CONFIG_PATH` 可覆盖路径）
  - [user-credentials.ts](../../src/model/user-credentials.ts)（`~/.lincode/credentials.json` 凭证读写，已保存凭证优先于环境变量）
  - [model-discovery.ts](../../src/model/model-discovery.ts)（多协议 `/models` 探测、4 MiB 限制、15 秒超时、AbortSignal 取消与过滤排序）
  - [provider-factory.ts](../../src/model/provider-factory.ts)（按 `api` 与 `thinkingStyle` 实例化统一 Provider）
- **协议与 Mock 实现**：
  - [mock-provider.ts](../../src/model/mock-provider.ts)
  - [openai-compatible-provider.ts](../../src/model/openai-compatible-provider.ts)
  - [anthropic-provider.ts](../../src/model/anthropic-provider.ts)
- **模型插件**：
  - [model-mock.ts](../../src/plugins/model-mock.ts)（离线确定性 Mock）
  - [model-manager/index.ts](../../src/plugins/model-manager/index.ts)（统一提供商管理、动态代理、`/models` / `/thinking` 命令与弹窗）
  - [model-manager/modals.ts](../../src/plugins/model-manager/modals.ts)（TUI 提供商/API Key/思考强度/模型发现弹窗）
- **测试文件**：
  - [mock-chat.test.ts](../../tests/unit/mock-chat.test.ts)、[anthropic-provider.test.ts](../../tests/unit/anthropic-provider.test.ts)、[deepseek-provider.test.ts](../../tests/unit/deepseek-provider.test.ts)
  - [streaming-provider.test.ts](../../tests/unit/streaming-provider.test.ts)、[provider-factory.test.ts](../../tests/unit/provider-factory.test.ts)、[model-discovery.test.ts](../../tests/unit/model-discovery.test.ts)
  - [model-manager.test.ts](../../tests/unit/model-manager.test.ts)、[models-command.test.ts](../../tests/unit/models-command.test.ts)、[web-ui-e2e.test.ts](../../tests/integration/web-ui-e2e.test.ts)

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：
  - `ModelProviderKey`（`services/core.ts`）：由 `model-manager` 注册的稳定热切换动态代理；读取 `name` / `contextWindow` / `maxOutputTokens` / `thinkingLevel` 或调用 `complete` / `completeStream` 始终自动指向当前活跃模型。
  - `ModelSwitcherKey`、接口 `ModelSwitcherService`（`services/agent-ext.ts`）：除既有切换方法外，新增 `listProviders` / `getProvider` / `upsertProvider` / `deleteProvider` / `resetProvider` / `discoverModels` / `adoptProviderModels` / `getActiveSelection`。
- **消费**：`CommandRegistryKey`（注册 `/models`、`/model`、`/thinking`、`/think`）、`DialogServiceKey`（可选，模型/提供商/API Key/模型发现弹窗）。

## 4. 核心机制与不变量

1. **单一模型入口**：所有厂商均作为平等 Provider 存放在内置目录与单一 `~/.lincode/models.json` 中，不再有按厂商拆分的模型插件或预设文件。`model-manager` 是唯一模型管理插件。
2. **配置合并与持久化**：启动时把 `models.json` 与内置目录按 `providerId` 字段级合并；写入采用临时文件 + rename 原子落盘，损坏文件安全降级并告警。`LINCODE_MODELS_CONFIG_PATH` 可覆盖配置路径。
3. **凭证优先级**：`resolveUserCredential` 统一读写 `~/.lincode/credentials.json`，**已保存凭证优先于环境变量**；清除已存凭证后回退环境变量（如 `DEEPSEEK_API_KEY`）。`LINCODE_CREDENTIALS_PATH` 可覆盖凭证文件路径。
4. **厂商协议隔离**：厂商私有字段（Anthropic `tool_use` / `tool_result` 块、DeepSeek/GLM `reasoning_content`）由统一协议层转换为 `ChatMessage`、`ModelResponse` 或 `reasoning_delta`；不向循环层或存储层泄露厂商原始字段。
5. **思考参数**：`deepseek-effort`（DeepSeek / 百炼）使用 `thinking` + `reasoning_effort`，`toggle`（GLM / 讯飞星辰）使用 `thinking.type`，`none` 不发送思考字段。支持档位由 `resolveThinkingLevels` 按 `thinkingStyle` 推导，Web 与 TUI 的 `/thinking` 使用同一来源。
6. **模型探测**：`discoverAvailableModels` 支持 OpenAI 兼容 `data[]`、网关 `models{}` 与 Gemini `models[]`，探测请求可从已保存提供商复用 `baseUrl` / 凭证 / 自定义请求头；响应体上限 4 MiB、默认 15 秒超时、支持 AbortSignal 取消，401/403/404 给出明确错误且不泄露密钥。
7. **取消信号透传**：所有 `complete` / `stream` 调用必须接收并透传 `AbortSignal` 至底层 `fetch`。
8. **Mock 离线确定性**：默认测试与无密钥演示必须能在 `model-mock` 下 100% 离线确定性运行。
9. **零 `any` 与契约同步**：模型层严禁 `any`；新增 ServiceKey 必须同步导出到 `sdk.ts`、`CONTRACT_SUMMARY` 与 `DSH_SERVICE_MAP`。

OpenAI 兼容流在收到 SSE 数据时刷新空闲期限。连接无数据超过该期限时取消请求，Agent 仍可从已收到的部分工具参数中保存写入草稿。

支持推理内容的 Provider 将 `reasoning_delta` 与回答文本增量分开发出；Agent Loop 以 `agent:reasoning:delta` 广播推理片段，并将最终完整推理文本存入助手消息，供 TUI/Web 对话与历史记录单独展示。

## 5. 常用命令与 Web API

- TUI/CLI：
  - `/models`：按提供商分组列出并弹窗选择；无弹窗时列出全部已配置模型
  - `/models <provider>/<model>` 或 `/models <model>`：切换模型
  - `/models providers`：列出所有提供商状态（协议、Base URL、Key 状态、模型数）
  - `/models add <providerId> <baseUrl> [api] [apiKey]`：新增或更新提供商
  - `/models remove <providerId>`：删除自定义提供商或重置内置覆盖
  - `/models discover <providerId | baseUrl> [keyword]`：查找可用模型；`/models use <providerId>/<modelId>` 可自动采纳并启用
  - `/thinking [level]`：设置思考强度
- Web：
  - `GET /api/models/providers`、`POST /api/models/providers`、`DELETE /api/models/providers/:id`
  - `POST /api/models/discover`
  - 兼容保留 `GET /api/models`、`POST /api/models/switch`、`POST /api/models/key`、`POST /api/models/thinking`

API Key 弹窗仅显示脱敏状态；保存后写入 `~/.lincode/credentials.json`（`0600` 权限），不会写入 `models.json`、日志或工作区配置。

## 6. 局部验证命令

```powershell
node --test tests/unit/mock-chat.test.ts tests/unit/anthropic-provider.test.ts tests/unit/deepseek-provider.test.ts tests/unit/streaming-provider.test.ts tests/unit/provider-factory.test.ts tests/unit/model-discovery.test.ts tests/unit/model-manager.test.ts tests/unit/models-command.test.ts
node --test tests/integration/web-ui-e2e.test.ts
npm.cmd run typecheck
```