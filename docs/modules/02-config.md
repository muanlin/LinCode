# 02 · 配置解析与组合装配

## 1. 职责与边界

- **负责**：JSON / YAML（`.json` / `.yaml` / `.yml`）应用配置加载、零依赖 YAML 子集解析、配置结构校验（`plugins`、`autoDiscover`、`disabled`）、工作区 `.lincode/config.{yaml,yml,json}` 安全合并发现（`workspace-config.ts`）、工作区首次信任确认（`workspace-trust.ts`）以及 `configs/` 预设配置清单。
- **不负责**：插件运行时生命周期执行（见 `01-runtime.md`）、本地 `.lincode/plugins` 扫描或 npm 包加载实现（见 `03-plugin-management.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **源码**：
  - [app-config.ts](../../src/config/app-config.ts)（`loadAppConfigFile`、`parseAppConfigText`、`validateAppConfig`、`AppConfig`、`AutoDiscoverConfig`、`PluginEntryConfig`）
  - [cli-args.ts](../../src/config/cli-args.ts)（`parseBootstrapCliArgs`、`formatCliHelpText`、`applyCliConfigOverrides`、`applyWebModeOverride`，含 `-c`/`--continue`、`--session`/`--resume`）
  - [workspace-config.ts](../../src/config/workspace-config.ts)（`findWorkspaceConfigFile`、`loadWorkspaceConfigFile`、`mergeWorkspaceAppConfig`）
  - [yaml-parser.ts](../../src/core/shared/yaml-parser.ts)（零依赖 YAML 解析器）
  - [bootstrap.ts](../../src/bootstrap.ts)（配置读取、`resolveBootstrapAppConfig`、`--print`/`--web`/`--doctor`/`--session` 装配分支）
- **预设配置**：
  - [configs/](../../configs)（如默认入口 `default-tui.json` / `default-web.yaml` / `full-tui.json`，以及 `mock-tui.json`、`mock-tui.yaml`、`mock-web.yaml`、`mock-readonly.json`、`plugin-registry.json`、`p15-multi-agent.yaml`）
- **测试文件**：
  - [yaml-config.test.ts](../../tests/unit/yaml-config.test.ts)、[cli-args.test.ts](../../tests/unit/cli-args.test.ts)、[workspace-config.test.ts](../../tests/unit/workspace-config.test.ts)

## 3. 契约接口速查

本板块位于运行时启动前阶段，**不注册也不消费 `ServiceKey`**；对外提供纯函数与类型：
- `loadAppConfigFile(filePath)`：按扩展名自动选择 JSON 或 YAML 解析并校验。
- `parseAppConfigText(rawText, filePath?, options?)`：解析文本配置。
- `validateAppConfig(raw)`：使用 `unknown` 运行时校验配置结构，不信任外部输入。

## 4. 核心机制与不变量

1. **零外部依赖 YAML 解析**：`yaml-parser.ts` 仅依赖 Node 标准库，支持缩进映射、列表、标量（布尔/数字/引号字符串/null）与注释；修改解析规则时需保证与 JSON 配置结构等价。
2. **显式配置优先于自动发现**：`plugins` 显式声明的插件 ID 会覆盖 `autoDiscover` 扫描到的同名本地插件；`autoDiscover.disabled` 与持久化开关状态的合并由插件管理板块消费。
3. **入口默认配置差异**：全局入口 [lincode.ts](../../bin/lincode.ts) 与 `npm run dev:tui` 默认加载 `configs/default-tui.json`（`dev:web` 使用 `configs/default-web.yaml`），而 `npm.cmd start`（[bootstrap.ts](../../src/bootstrap.ts)）默认加载 `configs/mock-readonly.json`。
4. **严禁提交真实密钥**：`configs/` 下所有示例配置仅保留环境变量名或占位符，不写入真实 API Key。
5. **工作区配置安全边界**：全局入口启动时若工作区存在 `.lincode/config.{yaml,yml,json}`，仅允许安全收紧与常规插件参数合并；严禁放宽 `mode-manager` 默认模式/权限档位、`registry.maxPermissionTier`、`registry.allowedPackages`、`autoDiscover.enabled` 或修改/禁用安全/审批/沙箱/钩子/Shell/删除插件（支持 `--no-local-config` 显式关闭）。
6. **工作区首次信任确认**：本地插件会在启动时直接执行，因此全局入口在加载 `.lincode/plugins/*` 与 `.lincode/config.*` 之前，先确认工作区是否已被信任（记录保存在 `~/.lincode/trusted-workspaces.json`，不放在工作区内）。未信任时两者都被跳过；无头单轮、`--web` 与管道输入无法交互确认，一律按未信任处理，可用 `--trust-workspace` 显式信任。`startFromAppConfig()` 默认信任，宿主可传入 `workspaceTrusted: false`。

## 5. 局部验证命令

```powershell
node --test tests/unit/yaml-config.test.ts
npm.cmd run typecheck
```
