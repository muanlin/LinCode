# 贡献指南与协作约定 (Contributing to LinCode)

感谢你关注 **LinCode**！LinCode 致力于成为可信赖、零第三方运行时依赖的**通用 TypeScript AI Agent 底座**。无论是提交一个 Bug 反馈、改进文档与翻译、编写独立插件，还是为微内核与内置模块贡献代码，我们都非常欢迎你的参与。

本文件同时覆盖**开源社区开发者贡献流程**与**仓库内多 Agent 协作规则**（与 [AGENTS.md](AGENTS.md)、[GEMINI.md](GEMINI.md) 保持一致）。

---

## 1. 参与方式

- **反馈问题与建议**：通过 [GitHub Issues](https://github.com/muanlin/LinCode/issues/new/choose) 提交 Bug 报告、功能/契约提议或使用体验反馈。
- **完善文档与示例**：改进中文/英文文档、补充插件示例或配置案例。
- **开发外部插件**：基于 `lincode/sdk` 构建自定义工具、模型适配、Web 面板或领域 Agent，无需修改核心仓库即可独立分发。
- **提交代码 PR**：修复缺陷、增强内置插件、完善测试或演进公共契约。
- **安全漏洞上报**：请勿在公开 Issue 披露安全漏洞，请参阅 [SECURITY.md](SECURITY.md)。

---

## 2. 本地开发环境与验证

环境要求：**Node.js >= 24.0.0**（Windows PowerShell 如受执行策略限制，可将 `npm` 替换为 `npm.cmd`）。

```bash
git clone https://github.com/muanlin/LinCode.git
cd LinCode
npm install

# 本地基础验证（离线、免 API Key）
npm run typecheck
npm test
npm run eval:agent
```

提交 PR 前建议完整执行与 CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)）一致的校验链：

```bash
npm run typecheck
npm run build
npm test
npm run eval:agent
npm run pack:check
npm run plugin:check -- examples/lincode-plugin-hello examples/07-sample-npm-plugin
```

关于桌面端（WebView2）、单文件可执行程序（Node SEA）与 Windows 安装包的完整构建说明，请查阅 [开发与构建指南](docs/DEVELOPMENT.md)。

---

## 3. Pull Request 流程

1. **Fork 并创建分支**：从主分支拉出语义清晰的分支（如 `feat/web-settings-api`、`fix/path-guard-symlink`、`docs/en-readme`）。
2. **先对齐边界再编码**：跨模块改动前先查阅 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 或 [GEMINI.md](GEMINI.md) 的板块路由，确认改动属于微内核契约还是可插拔业务插件。
3. **小步闭环**：先完成可验证的纵向闭环，再按需抽象；避免引入无消费者的占位接口或无关改动。
4. **补充确定性测试**：单测、契约与集成测试位于 `tests/**/*.test.ts`（自动收集，无需手动登记）。测试默认不联网、不付费、不修改真实工作区目录；涉及磁盘写入须使用 `os.tmpdir()` 下的 `mkdtemp` 并在 `finally` 中清理。
5. **通过检查并提交 PR**：确保本地验证全部通过，按 [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) 填写变更说明、验证方式与影响范围。所有外部 PR 将由维护者评审后合并。

---

## 4. 核心架构红线与代码规范

以下规范由 [tests/contracts/architecture-boundaries.test.ts](tests/contracts/architecture-boundaries.test.ts) 与 CI 自动守卫：

- **严格 TypeScript（零 `any`）**：遵守 `tsconfig.json` 的 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`verbatimModuleSyntax`。边界输入（JSON/YAML、工具参数、HTTP 请求体、外部配置）一律以 `unknown` 接收并做运行时校验，禁止用类型断言掩盖缺字段。
- **插件隔离边界**：插件业务协作仅通过 [src/contracts/services.ts](src/contracts/services.ts) 的 `ServiceKey` 与 [src/sdk.ts](src/sdk.ts) 完成，**严禁插件之间互相导入内部实现**；`src/contracts/**` 与 `src/core/**` 不得依赖业务实现。
- **时空可组合生命周期**：所有工具、命令、路由、面板、事件监听、定时器与子进程在取得时立即通过 `ctx.onDispose`、`ctx.effect`、`ctx.inject` 或 `ctx.plugin` 纳入 `PluginScope`，确保卸载、休眠与事务性热重载（`reload`）时精确回收。
- **安全边界**：文件与路径操作必须经过 [src/core/shared/path-guard.ts](src/core/shared/path-guard.ts)；命令执行受 `PolicyServiceKey` 与沙箱管控；严禁向日志、报错或健康检查端点输出明文 API Key 或认证令牌。
- **零运行依赖优先**：优先使用 Node.js >= 24 内置 API，避免引入重型第三方运行时依赖。

---

## 5. 文档同步与版本管理

- **版本号单一来源**：[src/version.ts](src/version.ts) 运行时直接读取 [package.json](package.json) 的 `version`。
- **按需同步文档**：变更公共契约、配置项或构建流程时，同步更新受影响的架构、契约、配置与指南文档，如实记录已验证结果与已知限制。

---

## 6. 多 Agent 协作与 Git 规范

本仓库同时支持人类开发者与编码 Agent 协作，编码 Agent 须额外遵循以下规则：

1. **工作树检查**：修改代码前先运行 `git status --short`，不覆盖归属不明或无关的未提交修改。
2. **实事求是与验证分工**：报告中提及的文件路径、符号名、行为结论与测试结果必须来自实际读取或执行输出；未执行的检查不得写成通过。仅真实 API 密钥联调、人工交互演示或平台验收交由用户确认。
3. **提交边界**：未经用户明确授权，绝不执行 `git add`、`git commit`、`git push` 等提交或推送操作。
4. **版本化提交信息格式**（仅当用户明确要求生成提交信息时）：
   - 第 1 行为语义化版本号（如 `1.6.2`），第 2 行留空，第 3 行起按 `1.`、`2.` 编号简述改动；
   - 每条说明对应文件、修改内容、实现机制与改动原因；不单列常规编译/测试通过流水账，不引用外部参考项目名称。

---

## 7. 排错与反馈建议

提交 Issue 或协作排查时，请尽量提供：
- 复现命令与使用的配置文件（如 `configs/mock-tui.json` 或 `configs/mock-web.yaml`）；
- 运行环境（OS、`node -v`、`lincode --version`）；
- 相关文件、完整报错与预期/实际行为；
- **注意脱敏**：切勿粘贴真实 API Key、Bearer Token 或私密会话内容。
