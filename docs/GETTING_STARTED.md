# 快速上手指南 (Getting Started)

本指南帮助你在 **5 分钟内** 运行 LinCode（支持 macOS、Linux 与 Windows），完成首次交互体验，并快速过渡到编写自己的业务插件。

---

## 1. 环境准备

- **Node.js**：`>= 24.0.0`（检查命令：`node -v`）
- **包管理器**：随 Node.js 自带的 `npm`（Windows PowerShell 如受执行策略限制可使用 `npm.cmd`）

安装开发依赖（LinCode 零第三方运行时依赖，仅安装 `typescript` 与 `@types/node`）：

```bash
npm install
```

验证工程健康状态：

```bash
npm run typecheck
npm test
```

---

## 2. 零密钥离线体验（Mock 模式）

无需申请任何大模型 API Key，直接体验 LinCode 的三种运行形态：

### 2.1 全屏终端交互（TUI）

```bash
npm run dev:tui
```

常用快捷键与命令：
- `Tab`：在 **Plan（只读规划）** 与 **Build（受控读写）** 模式间切换；
- `Shift+Tab`：切换权限档位（`ask` / `auto-safe` / `allow-all` / `deny-all`）；
- `/help`、`/tools`、`/plugins`、`/models`、`/sessions`、`/trajectory`、`/exit`。

### 2.2 本地浏览器工作台（Web UI）

```bash
npm run dev:web
```

启动后控制台会输出本地访问地址与一次性认证令牌（默认绑定 `127.0.0.1:3847`）。

### 2.2.1 完整能力终端

`npm run dev:tui` 使用的是精简装配。`npm run dev:full`（`configs/full-tui.json`）在 Mock 模型基础上额外装配联网工具（`tool-web`）、子代理（`subagent`）、混合检索（`rag-basic`）、生命周期钩子（`hooks`）、上下文压缩（`compaction-basic`）与会话持久化，并以停用状态预留了一个 MCP 服务示例，按需把 `mcp-client` 的 `enabled` 改为 `true` 并填写自己的服务即可。

> **工作区信任**：如果当前目录的 `.lincode/plugins/` 下有本地插件，或存在 `.lincode/config.*`，首次启动会列出这些文件并询问是否信任。本地插件会以你的账号权限直接运行，请确认来源可信后再选择信任；信任记录保存在 `~/.lincode/trusted-workspaces.json`。

### 2.3 无头单轮执行（Headless / CI 管道）

```bash
# 纯文本输出
node src/bootstrap.ts --config configs/mock-readonly.json -p "计算 12 * 34"

# 结构化 JSON 输出（适合脚本集成）
node src/bootstrap.ts --config configs/mock-readonly.json -p "计算 12 * 34" --json
```

---

## 3. 接入真实大模型

1. 参考仓库根目录的 [.env.example](../.env.example) 选择任意模型厂商并导出 API Key：

```bash
# DeepSeek（macOS / Linux）
export DEEPSEEK_API_KEY="your_api_key"
node src/bootstrap.ts --config configs/deepseek-tui.json

# DeepSeek（Windows PowerShell）
$env:DEEPSEEK_API_KEY="your_api_key"
node src/bootstrap.ts --config configs/deepseek-tui.json
```

2. 其他开箱即用配置位于 [configs/](../configs/)：
   - `configs/xfyun-tui.json`（需 `XFYUN_API_KEY`）
   - `configs/deepseek-tui.json` / `configs/deepseek-web.yaml`（需 `DEEPSEEK_API_KEY`）
   - `configs/anthropic-tui.json`（需 `ANTHROPIC_API_KEY`）
   - `configs/glm-tui.json`（需 `ZHIPU_API_KEY` 或 `GLM_API_KEY`）

3. 运行离线自检确认环境与工作区安全配置无误（绝不输出明文密钥）：

```bash
node src/bootstrap.ts --doctor
```

> **提示**：运行期间也可以在 TUI 内输入 `/models` 直接切换模型或配置当前会话的 API Key。

---

## 4. 编译与全局安装（可选）

若希望在任意项目目录直接执行 `lincode` / `lin`：

```bash
npm run build
npm link
lincode --version
```

> **注意默认配置差异**：
> - `npm start`（`node src/bootstrap.ts`）默认使用 `configs/mock-readonly.json`；
> - 全局入口 `lincode` / `lin` 默认使用 `configs/xfyun-tui.json`，可通过 `--config <path>` 覆盖，或在目标项目根目录放置 `.lincode/config.yaml` 做安全局部覆盖（详见 [配置手册](CONFIGURATION.md)）。

---

## 5. 下一步：编写你的第一个插件

现在你可以直接阅读 [插件开发指南](PLUGIN_BUILDING_GUIDE.md)，用不到 30 行 TypeScript 编写并挂载自己的第一个原生插件！
