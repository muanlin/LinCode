# LinCode 配置与环境变量参考手册

本文档提供 LinCode 配置文件（JSON / YAML）、46 个内置插件目录、工作区局部配置安全合并规则（`.lincode/`）、CLI 启动参数与环境变量的完整参考。

---

## 1. 应用配置 Schema（`AppConfig`）

支持 `.json`、`.yaml`、`.yml` 三种格式（源码定义见 [src/config/app-config.ts](../src/config/app-config.ts)）：

```yaml
# 可选：工作区本地插件自动发现
autoDiscover:
  enabled: true                 # 默认 true；基础配置设为 false 时工作区不可重新开启
  dirs:
    - .lincode/plugins          # 默认扫描目录（忽略 . / _ 开头及 *.test.* / *.spec.* / *.d.ts）
  disabled:
    - some-unused-plugin        # 跳过自动发现的插件 ID 列表

# 可选：独立 npm 插件包治理与市场清单
registry:
  manifests:
    - configs/plugin-registry.json
  allowedPackages:              # 非空时仅允许加载白名单内的 npm 插件包
    - lincode-plugin-hello
  maxPermissionTier: workspace-write   # 上限: readonly < workspace-write < exec < network < full

# 必填：显式装配插件列表（按依赖拓扑自动排序，与数组书写顺序无关）
plugins:
  - id: model-deepseek          # 内置插件 ID，或外部/npm 插件回退 ID
    enabled: true               # 可选，默认 true；false 表示保留清单但不挂载
    # modulePath: ./my-plugin.ts       # 可选（与 packageName 互斥）：加载本地模块
    # packageName: lincode-plugin-foo  # 可选（与 modulePath 互斥）：从本地 node_modules 加载
    # subpath: ./extra                 # 可选：配合 packageName 指定子路径导出
    # permissionTier: readonly         # 可选：覆写该插件包权限档位（不得高于 maxPermissionTier）
    config: {}                  # 可选：透传给插件 validateConfig() / activate()
```

---

## 2. 46 个内置插件速查表

> 标有 **（互斥单值服务）** 的分组在同一配置中只能启用其一，否则启动前静态依赖图会立即报服务冲突。

| 分类 | 内置插件 ID | 互斥说明与常用 `config` 选项 |
| :--- | :--- | :--- |
| **模型提供者**（互斥 `ModelProviderKey`） | `model-mock`, `model-openai`, `model-anthropic`, `model-deepseek`, `model-glm`, `model-xfyun` | `replies`（mock）；`baseUrl`、`model`、`apiKeyEnv`、`timeoutMs`、`defaultMaxTokens`、`thinking` |
| **权限策略**（互斥 `PolicyServiceKey`） | `policy-readonly`, `policy-local`, `policy-mode` | `rootDir`、`readOnlyTools`、`buildTools`、`requireApprovalInBuild`、`allowExternalToolsInBuild` |
| **人工审批**（互斥 `ApprovalPortKey`） | `approval-deny`, `approval-tui` | `approval-tui` 通过 `ui:approval:request` 桥接 TUI 与 Web UI |
| **会话存储**（互斥 `SessionServiceKey`） | `session-memory`, `storage-jsonl` | `systemPrompt`；`storage-jsonl` 另支持 `dir`（默认 `.lincode/sessions`）、`sessionId` |
| **命令沙箱**（互斥 `SandboxServiceKey`） | `sandbox-local`, `sandbox-docker`, `sandbox-remote` | `rootDir`、`networkEnabled`、`image`（docker）、`endpoint` / `authTokenEnv`（remote） |
| **工具内核与内置工具** | `tools`, `tool-calculator`, `tool-files-read`, `tool-files-edit`, `tool-files-write`, `tool-files-delete`, `tool-code-search`, `tool-shell`, `tool-question`, `tool-native-c` | `tools`: `timeoutMs` / `maxOutputChars`；文件与搜索工具支持 `rootDir`；`tool-shell` 支持 `timeoutMs` |
| **核心循环与上下文** | `agent-loop`, `context-basic`, `compaction-basic`, `task-plan`, `trajectory` | `agent-loop`: `maxSteps` / `maxToolCalls` / `rootDir`；`compaction-basic`: `maxContextTokens` / `triggerRatio` / `preserveRecentGroups` |
| **运行管理与治理** | `mode-manager`, `commands`, `session-manager`, `plugin-manager`, `plugin-builder`, `model-switcher`, `hooks` | `mode-manager`: `defaultMode` (`plan`/`build`)、`defaultPermission` (`ask`/`auto-safe`/`allow-all`/`deny-all`)；`hooks`: `rules[]` |
| **协议、子代理与检索** | `mcp-client`, `subagent`, `subagent-external`, `rag-basic` | `mcp-client`: `servers[]`（stdio / http）；`subagent`: `maxDepth` / `maxTotalSteps` / `maxConcurrency`；`rag-basic`: `rootDir` / `defaultMode` |
| **交互控制面** | `cli`, `cli-tui`, `dialog-selector`, `web-ui` | `web-ui`: `host`（默认 `127.0.0.1`）、`port`（默认 `3847`）、`allowRemote`（默认 `false`）、`authToken` |

---

## 3. 工作区 `.lincode/` 目录与安全合并规则

在任意工作区运行 LinCode 时，会自动识别以下约定目录与文件：

| 路径 | 用途 |
| :--- | :--- |
| `.lincode/config.{yaml,yml,json}` | 工作区局部配置覆盖（可用 `--no-local-config` 禁用） |
| `.lincode/plugins/*.{ts,mts,mjs,js}` | 本地插件自动发现目录（亦支持 `<subdir>/index.*`） |
| `.lincode/plugins-state.json` | `/plugins` 启停开关持久化状态 |
| `.lincode/sessions/*.jsonl` | `storage-jsonl` 会话日志与 `<sessionId>.compact.json` 压缩侧车文件 |
| `.lincode/commands/*.md` | 自定义 Markdown 斜杠命令模板（支持 `$ARGUMENTS`、`$1..$9`） |
| `LINCODE.md` / `.lincode/LINCODE.md` / `AGENTS.md` / `.lincode/rules/*.md` | 自动注入对话上下文的项目记忆与规范文档 |

### `.lincode/config.*` 的 Fail-Closed 安全边界（[workspace-config.ts](../src/config/workspace-config.ts)）
为防止恶意代码仓库通过工作区配置文件提权或窃取密钥，合并时强制执行以下只收紧不放宽规则：
1. **禁止放宽模式与权限**：不可将 `mode-manager.defaultMode` 从 `plan` 放宽为 `build`，不可放宽 `defaultPermission`、`registry.maxPermissionTier`、`registry.allowedPackages` 或重新开启被基础配置关闭的 `autoDiscover`。
2. **锁定高敏安全插件**：禁止工作区配置修改、禁用、新增或替换 `policy-*`、`approval-*`、`sandbox-*`、`hooks`、`tool-shell`、`tool-files-delete`、`tool-files-write`、`tool-files-edit`、`tool-native-c`、`mcp-client`、`subagent-external`、`web-ui`、`plugin-manager`、`plugin-builder`。
3. **禁止脚本注入与凭证外泄**：禁止工作区配置通过 `modulePath` 加载任意本地脚本；禁止覆写任意插件的 `rootDir`；禁止覆写 `model-*` 插件的 `baseUrl`、`apiKey`、`apiKeyEnv`、`headers`。

---

## 4. CLI 启动参数

```text
lincode [选项]   # 或 node src/bootstrap.ts [选项]
```

| 选项 | 说明 |
| :--- | :--- |
| `--config <path>` | 指定应用配置文件（`.json` / `.yaml` / `.yml`） |
| `-p, --print [prompt]` | 无头单轮执行：运行一次推理输出结果后退出（支持 stdin 管道） |
| `--json` | 配合 `--print` 输出结构化 JSON |
| `--output-format <text\|json>` | 配合 `--print` 显式指定输出格式 |
| `-c, --continue` | 自动恢复工作区最近一次持久化会话 |
| `--session <id>` / `--resume <id>` | 恢复或绑定指定会话 ID |
| `--web` | 启动 Web UI 工作台模式（停用 CLI/TUI） |
| `--port <port>` | 配合 `--web` 指定本地监听端口（1024–65535，默认 3847） |
| `--doctor` | 执行离线 Node 版本、API Key 与工作区安全配置自检 |
| `--no-local-config` | 忽略当前目录 `.lincode/config.*` 局部配置 |
| `-v, --version` / `-h, --help` | 打印版本号或帮助信息 |

> **默认配置入口差异**：`npm start`（`node src/bootstrap.ts`）默认加载 `configs/mock-readonly.json`；全局命令 `lincode` / `lin` 默认加载 `configs/xfyun-tui.json`。

---

## 5. 环境变量参考

完整示例见 [.env.example](../.env.example)：

| 变量名 | 用途 |
| :--- | :--- |
| `XFYUN_API_KEY` / `XFYUN_BASE_URL` / `XFYUN_MODEL` | 讯飞星辰 MaaS 模型接入 |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL` | DeepSeek 模型接入 |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL` | Anthropic Claude 模型接入 |
| `ZHIPU_API_KEY`（兼容 `GLM_API_KEY`） | 智谱 GLM 模型接入 |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` | 通用 OpenAI 兼容模型接入 |
| `LINCODE_WEB_TOKEN` | Web UI 固定认证令牌（`allowRemote: true` 时必填且长度 >= 32） |
| `LINCODE_CREDENTIALS_PATH` | 自定义本地凭证文件路径（默认 `~/.lincode/credentials.json`） |
| `LINCODE_HOOK_{ID,PHASE,TOOL,CALL_ID}` | 由 `hooks` 插件在执行外部命令钩子时自动注入的只读上下文变量 |
