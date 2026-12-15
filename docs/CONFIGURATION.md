# LinCode 配置与环境变量参考手册

本文档提供 LinCode 配置文件（JSON / YAML）、47 个内置插件目录、工作区首次信任确认、工作区局部配置安全合并规则（`.lincode/`）、CLI 启动参数与环境变量的完整参考。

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

# 可选：启动自动检查更新与框架子集同步
update:
  enabled: true                 # 默认 true；基础配置设为 false 时工作区不可重新开启
  mode: auto                    # auto（默认，同主版本自动更新并重启）| notify | off
  repo: muanlin/LinCode         # 上游 GitHub 仓库（禁止工作区配置覆写）
  channel: stable               # stable（Releases/Tags）| main
  allowMajor: false             # 默认 false，防止跨主版本破坏性自动更新
  conflictStrategy: write-upstream-sidecar  # write-upstream-sidecar | skip | keep-local | use-upstream
  checkIntervalMinutes: 0       # 0 表示每次启动探测（走免限流重定向）
  timeoutMs: 2500

# 必填：显式装配插件列表（按依赖拓扑自动排序，与数组书写顺序无关）
plugins:
  - id: model-manager           # 内置插件 ID，或外部/npm 插件回退 ID
    enabled: true               # 可选，默认 true；false 表示保留清单但不挂载
    # modulePath: ./my-plugin.ts       # 可选（与 packageName 互斥）：加载本地模块
    # packageName: lincode-plugin-foo  # 可选（与 modulePath 互斥）：从本地 node_modules 加载
    # subpath: ./extra                 # 可选：配合 packageName 指定子路径导出
    # permissionTier: readonly         # 可选：覆写该插件包权限档位（不得高于 maxPermissionTier）
    config: {}                  # 可选：透传给插件 validateConfig() / activate()
```

---

## 2. 47 个内置插件速查表

> 标有 **（互斥单值服务）** 的分组在同一配置中只能启用其一，否则启动前静态依赖图会立即报服务冲突。

| 分类 | 内置插件 ID | 互斥说明与常用 `config` 选项 |
| :--- | :--- | :--- |
| **模型提供者**（互斥 `ModelProviderKey`） | `model-mock`, `model-manager` | `replies`（mock）；`model-manager` 的 `providerId` / `modelId` / `thinkingLevel` 作为初始选择，`configPath` / `credentialsPath` 可覆盖默认的 `~/.lincode/models.json` 与 `~/.lincode/credentials.json`。所有提供商与凭证统一在模型管理器内管理（API 协议、Base URL、apiKeyEnv、thinkingStyle、模型列表、超时/温度/maxCalls 等）。 |
| **权限策略**（互斥 `PolicyServiceKey`） | `policy-readonly`, `policy-local`, `policy-mode` | `rootDir`、`readOnlyTools`、`buildTools`、`requireApprovalInBuild`、`allowExternalToolsInBuild`；`policy-mode` 另有 `requireReadBeforeEdit`（默认 `true`，先读后改）与 `permissionRules`（声明式权限规则，见 [第 5 节](#5-声明式权限规则与先读后改)） |
| **人工审批**（互斥 `ApprovalPortKey`） | `approval-deny`, `approval-tui` | `approval-tui` 通过 `ui:approval:request` 桥接 TUI 与 Web UI |
| **会话存储**（互斥 `SessionServiceKey`） | `session-memory`, `storage-jsonl` | `systemPrompt`；`storage-jsonl` 另支持 `dir`（默认 `.lincode/sessions`）、`sessionId` |
| **命令沙箱**（互斥 `SandboxServiceKey`） | `sandbox-local`, `sandbox-docker`, `sandbox-remote` | `rootDir`、`networkEnabled`、`image`（docker）、`endpoint` / `authTokenEnv`（remote） |
| **工具内核与内置工具** | `tools`, `tool-calculator`, `tool-files-read`, `tool-files-edit`, `tool-files-write`, `tool-files-delete`, `tool-code-search`, `tool-shell`, `tool-question`, `tool-document`, `tool-native-c` | `tools`: `toolTimeoutMs`（默认 `60000`） / `maxOutputChars`（默认 `48000` 头尾保留） / `redactSecrets`（默认 `true`，工具输出中的密钥值替换为占位符） / `repairArguments`（默认 `true`，修复工具别名与轻微的参数格式错误）；`tool-shell`: `defaultTimeoutMs`（默认 `15000`）/ `maxTimeoutMs`（默认 `60000`）/ `maxOutputBytes` / `timeoutBehavior`（`background` 默认，超时转后台；`kill` 超时终止）/ `maxBackgroundJobs`（默认 `8`）/ `backgroundLogDir`（默认 `.lincode/jobs`，`false` 不写日志）；后台模式注册 `job_output` / `wait_for_job` / `list_jobs` / `kill_job`；`tool-files-read`: `maxReadBytes`（`read_file` 单页字节上限，默认 `51200`）/ `maxLines`（单页行数上限，默认 `2000`）；`edit_file` 支持 `edits` 批量原子编辑；文件写入/编辑内置原子写盘与残缺保护 |
| **联网工具** | `tool-web` | 提供 `web_search`（直接放行）与 `web_fetch`（默认需审批，仅 `allow-all` 档位免确认；支持 `format: text \| markdown \| html`，拒绝带账号密码的地址）：`fetchTimeoutMs`（默认 `30000`，上限 `120000`）、`maxResponseBytes`（默认 1 MiB，上限 8 MiB）、`searchProvider`（`auto` / `duckduckgo` / `tavily` / `brave` / `searxng`）、`searchMaxResults`（默认 `5`，上限 `10`）、`searchTimeoutMs`、`searxngBaseUrl` |
| **核心循环与上下文** | `agent-loop`, `context-basic`, `context-nested-rules`, `compaction-basic`, `task-plan`, `trajectory`, `loop-guard` | `agent-loop`: `maxSteps`（默认 `80`） / `maxToolCalls`（默认 `200`） / `budgetRunwaySteps`（默认 `3`） / `budgetRunwayTools`（默认 `15`，剩余额度降至该值时提醒模型收尾） / `rootDir`；`compaction-basic` 与 `context-basic` 省略上限时随当前模型 `contextWindow` 动态计算；`loop-guard`: `thresholds`（默认 `[3, 5, 8]`）/ `exclude` / `restartCountAfter` / `argumentsPreviewChars`；`context-nested-rules`: `fileNames`（默认 `["AGENTS.md"]`）/ `maxChars`（默认 `4000`）/ `maxFilesPerSession`（默认 `20`） |
| **运行管理与治理** | `mode-manager`, `commands`, `session-manager`, `plugin-manager`, `plugin-builder`, `hooks`, `updater` | `mode-manager`: `defaultMode`（默认 `build`）、`defaultPermission`；`hooks`: `hooks[]`；`updater`: 注册 `UpdaterServiceKey` 与 `/update` 命令 |
| **协议、子代理与检索** | `mcp-client`, `subagent`, `subagent-external`, `rag-basic` | `mcp-client`: `servers[]`（stdio / http，至少 1 个）；`subagent`: `maxConcurrency` / `maxDepth` / `defaultMaxSteps` / `defaultMaxToolCalls` / `defaultTimeoutMs`；`rag-basic`: `rootDir` / `defaultMode` |
| **交互控制面** | `cli`, `cli-tui`, `dialog-selector`, `web-ui` | `cli-tui`: `productName`（默认 `LinCode`）、`productVersion`（默认运行时版本）、`logoLines`（欢迎页 Logo 纯文本行，未加载 Logo 插件时使用，行数任意）——应用包产品品牌化公开配置，缺省保持框架自身品牌；`web-ui`: `host`（默认 `127.0.0.1`）、`port`（默认 `3847`）、`allowRemote`（默认 `false`）、`authToken` |

---

应用可通过 [TUI Logo 插件](PLUGIN_BUILDING_GUIDE.md#tui-欢迎页-logo) 提供欢迎页图形。

## 3. 工作区 `.lincode/` 目录与安全合并规则

在任意工作区运行 LinCode 时，会自动识别以下约定目录与文件：

| 路径 | 用途 |
| :--- | :--- |
| `.lincode/config.{yaml,yml,json}` | 工作区局部配置覆盖（可用 `--no-local-config` 禁用） |
| `.lincode/plugins/*.{ts,mts,mjs,js}` | 本地插件自动发现目录（亦支持 `<subdir>/index.*`） |
| `.lincode/plugins-state.json` | `/plugins` 启停开关持久化状态 |
| `.lincode/sessions/*.jsonl` | `storage-jsonl` 会话日志与 `<sessionId>.compact.json` 压缩侧车文件 |
| `.lincode/commands/*.md` | 自定义 Markdown 斜杠命令模板（支持 `$ARGUMENTS`、`$1..$9`） |
| `.lincode/framework-lock.json` | 下游衍生项目订阅的 LinCode 框架模块子集与基准哈希锁文件 |
| `.lincode/file-backups/` | `write_file` / `edit_file` 覆写已有文件前的滚动备份快照 |
| `.lincode/jobs/*.log` | 转为后台运行的命令结束后保存的完整输出（`tool-shell.backgroundLogDir` 可改或关闭） |
| `.lincode/interrupted-writes/` | 写入被截断或强制中断时抢救保存的 `.partial` 草稿与元数据 |
| `LINCODE.md` / `.lincode/LINCODE.md` / `AGENTS.md` / `.lincode/rules/*.md` | 自动注入对话上下文的项目记忆与规范文档 |

### 工作区首次信任确认（[workspace-trust.ts](../src/config/workspace-trust.ts)）
`.lincode/plugins/*` 中的本地插件会在启动时以当前账号权限直接执行，`.lincode/config.*` 也会改变装配内容。在 clone 来的陌生仓库里直接运行，等于「打开即执行其中的代码」，因此全局入口在加载这些内容前会先做一次信任确认：

1. 工作区内存在本地插件或工作区配置时，首次启动在终端列出这些文件并询问是否信任；输入 `y` / `yes` / `是` 才会加载，其余输入一律按未信任处理。
2. 信任记录保存在用户目录 `~/.lincode/trusted-workspaces.json`（可用 `LINCODE_TRUST_STORE_PATH` 覆盖），按工作区绝对路径记录，后续启动不再询问。记录不放在工作区内，仓库无法通过提交标记文件绕过确认。
3. 未信任时只使用全局 / 预设配置：不加载本地插件，也不合并 `.lincode/config.*`。
4. 无头单轮（`-p`）、`--web` 以及管道输入等无法交互确认的场景一律按未信任处理，并在终端给出提示；脚本或 CI 中可显式传入 `--trust-workspace`。
5. `--config` 显式指定的配置文件视为用户主动提供，不计入待确认内容。

直接调用 `startFromAppConfig()` 的宿主应用默认信任工作区，可传入 `workspaceTrusted: false` 关闭本地插件自动发现，由宿主自行管理信任。

### `.lincode/config.*` 的 Fail-Closed 安全边界（[workspace-config.ts](../src/config/workspace-config.ts)）
为防止恶意代码仓库通过工作区配置文件提权或窃取密钥，合并时强制执行以下只收紧不放宽规则：
1. **禁止放宽模式与权限**：不可将 `mode-manager.defaultMode` 从 `plan` 放宽为 `build`，不可放宽 `defaultPermission`、`registry.maxPermissionTier`、`registry.allowedPackages`、`update.mode` / `update.allowMajor` 或重新开启被基础配置关闭的 `autoDiscover` / `update`。
2. **锁定高敏安全插件**：禁止工作区配置修改、禁用、新增或替换 `policy-*`、`approval-*`、`sandbox-*`、`hooks`、`tool-shell`、`tool-files-delete`、`tool-files-write`、`tool-files-edit`、`tool-native-c`、`mcp-client`、`subagent-external`、`web-ui`、`plugin-manager`、`plugin-builder`、`updater`。
3. **禁止脚本注入与凭证/更新源篡改**：禁止工作区配置通过 `modulePath` 加载任意本地脚本；禁止覆写任意插件的 `rootDir`；禁止覆写 `update.repo` / `update.mirrorBaseUrl` 与 `model-*` 插件的 `providers`、`baseUrl`、`apiKey`、`apiKeyEnv`、`headers`、`configPath`、`credentialsPath`。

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
| `--check-update` | 从 GitHub 检查 LinCode 最新版本并退出 |
| `--update` | 立即更新 LinCode 或当前衍生项目的 LinCode 框架子集（配合 `--dry-run` / `--allow-major` / `--conflict=<mode>`） |
| `--init-framework-lock` | 扫描当前衍生项目包含的 LinCode 框架子集并生成 `.lincode/framework-lock.json` |
| `--rollback-update` | 回滚最近一次框架更新快照并退出 |
| `--no-update-check` | 本次启动跳过自动检查与自动更新（亦可设置 `LINCODE_NO_UPDATE_CHECK=1`） |
| `--no-local-config` | 忽略当前目录 `.lincode/config.*` 局部配置 |
| `--trust-workspace` | 信任当前工作区：加载 `.lincode/plugins` 本地插件与工作区配置，不弹出确认 |
| `--no-trust-workspace` | 本次启动不信任当前工作区：跳过本地插件与工作区配置，不弹出确认 |
| `--patch <file>` | 叠加一份补丁配置（与工作区配置相同的合并与安全规则），用于临时调整插件与参数 |
| `--dump-config` | 打印最终生效的配置 JSON（含工作区配置与 `--patch` 叠加结果）后退出 |
| `-v, --version` / `-h, --help` | 打印版本号或帮助信息 |

TUI 中的 `/update` 和 `/update apply` 会在弹窗中显示运行阶段。按 `Esc` 可隐藏弹窗，检查或安装会继续。更新结果会提示是否需要重启，安装子进程的输出由更新器接收。

> **默认配置入口差异**：`npm start`（`node src/bootstrap.ts`）默认加载 `configs/mock-readonly.json`；全局命令 `lincode` / `lin` 与 `npm run dev:tui` 默认加载 `configs/default-tui.json`，`npm run dev:web` 加载 `configs/default-web.yaml`。

---

## 5. 声明式权限规则与先读后改

`policy-mode` 在「全部放行 / 逐次确认 / 自动放行安全命令 / 全部拒绝」四档权限之外，支持按资源声明规则。规则写在**全局配置、预设或 `--patch` 补丁**中（工作区 `.lincode/config.*` 不能修改 `policy-mode`，防止陌生仓库给自己放权）：

```json
{
  "id": "policy-mode",
  "config": {
    "permissionRules": [
      { "tool": "web_fetch", "effect": "deny", "url": "http://10." },
      { "tool": "web_fetch", "effect": "ask" },
      { "tool": "run_command", "effect": "allow", "command": "npm test" },
      { "tool": "write_file", "effect": "allow", "path": "docs/**" },
      { "tool": "mcp_*", "effect": "deny" }
    ]
  }
}
```

| 字段 | 含义 |
| :--- | :--- |
| `tool` | 工具名，支持 `*`、`**`、`?` 通配符 |
| `effect` | `deny` 拒绝；`ask` 必须逐次确认；`allow` 免除审批提示 |
| `path` | 仅匹配这些工作区相对路径（`path` / `outputPath` / `targetPath` / `paths`），支持通配符 |
| `command` | 仅匹配以该前缀开头的命令（`run_command`） |
| `url` | 仅匹配以该前缀开头的地址（`web_fetch`） |

规则按以下顺序生效：

1. 路径保护、危险命令拦截等硬性限制始终优先，规则不能绕过。
2. 命中任一 `deny` 规则即拒绝，并在原因中给出规则序号。
3. 命中 `ask` 规则时，即使当前是「全部放行」也会弹出确认。
4. 命中 `allow` 规则时免除审批提示，但**不会**解除 Plan 只读模式、「全部拒绝」档位，以及删除既有文件、提权命令的明确确认。

**先读后改**（`requireReadBeforeEdit`，默认开启）：覆盖、编辑或删除已有文件前，模型必须先用 `read_file` 读取过该文件；如果文件在读取之后被外部改动，本次修改会被拒绝并提示重新读取。新建文件、以及修改本会话内由工具写入过的文件不受影响。

复制、移动与比对会检查两个路径。任一路径命中拒绝或询问规则即生效，放行规则须覆盖全部路径。优先级为拒绝、逐次确认、放行。默认移动前须成功读取源文件，也可先调用 `file_info` 并设置 `sha256: true` 校验二进制文件。摘要校验仅用于移动。移动既有文件时沿用删除策略的明确确认要求。

---

## 6. 环境变量参考

完整示例见 [.env.example](../.env.example)：

| 变量名 | 用途 |
| :--- | :--- |
| `XFYUN_API_KEY` | 讯飞星辰 MaaS 模型接入（内置提供商 `xfyun`） |
| `DEEPSEEK_API_KEY` | DeepSeek 模型接入（内置提供商 `deepseek`） |
| `DASHSCOPE_API_KEY` | 阿里云百炼模型接入（内置提供商 `bailian`） |
| `ANTHROPIC_API_KEY` | Anthropic Claude 模型接入（内置提供商 `anthropic`） |
| `ZHIPU_API_KEY`（兼容 `GLM_API_KEY`） | 智谱 GLM 模型接入 |
| `OPENAI_API_KEY` | OpenAI 模型接入（内置提供商 `openai`） |
| `LINCODE_MODELS_CONFIG_PATH` | 自定义统一模型配置文件路径（默认 `~/.lincode/models.json`） |
| `LINCODE_WEB_TOKEN` | Web UI 固定认证令牌（`allowRemote: true` 时必填且长度 >= 32） |
| `LINCODE_CREDENTIALS_PATH` | 自定义本地凭证文件路径（默认 `~/.lincode/credentials.json`；已保存凭证优先于环境变量） |
| `LINCODE_TRUST_STORE_PATH` | 自定义工作区信任记录文件路径（默认 `~/.lincode/trusted-workspaces.json`） |
| `TAVILY_API_KEY` / `BRAVE_SEARCH_API_KEY` | `tool-web` 的搜索后端密钥；`searchProvider: auto` 时优先使用已配置密钥的后端，否则回退到无需密钥的 DuckDuckGo |
| `LINCODE_HOOK_{ID,PHASE,TOOL,CALL_ID}` | 由 `hooks` 插件在执行外部命令钩子时自动注入的只读上下文变量 |
