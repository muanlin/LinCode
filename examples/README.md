# LinCode 示例索引

本目录包含面向框架使用者与插件开发者的可运行示例：

| 示例目录 | 用途说明 | 推荐阅读 |
| :--- | :--- | :--- |
| [04-external-plugin/](04-external-plugin/) | 单文件外部插件（通过 `modulePath` 或 `.lincode/plugins/` 加载） | 适合项目内快速扩展本地工具 |
| [lincode-plugin-hello/](lincode-plugin-hello/) | 独立 npm 插件包样板（LinCode 原生 `lincode/sdk` 风格，含工具 + 命令） | **推荐**：适合独立发布、复用与 `npm run plugin:check` 校验 |
| [07-sample-npm-plugin/](07-sample-npm-plugin/) | 独立 npm 插件包样板（DSH 次级兼容风格） | 适合迁移 DeepSeek Harness / Cordis 风格插件 |
| [05-mock-mcp-server/](05-mock-mcp-server/) | 本地 stdio Mock MCP 服务器 | 用于验证 `mcp-client` 插件的工具、资源与提示词桥接 |
| [06-mock-external-agent/](06-mock-external-agent/) | Mock 外部 CLI 子代理 | 用于验证 `subagent-external` 的隔离调用与 JSON 协议 |
| [08-c-extension-bridge/](08-c-extension-bridge/) | 外部原生进程/C 扩展桥接 Worker | 用于验证 `tool-native-c` 的 NDJSON 协议与超时回收 |
