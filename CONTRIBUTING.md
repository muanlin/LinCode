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
```

提交 PR 前建议完整执行与 CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)）一致的校验链：

```bash
npm run typecheck
npm run build
npm test
npm run pack:check
npm run plugin:check -- examples/lincode-plugin-hello examples/07-sample-npm-plugin
```

关于桌面端（WebView2）、单文件可执行程序（Node SEA）与 Windows 安装包的完整构建说明，请查阅 [开发与构建指南](docs/DEVELOPMENT.md)。

---

## 3. Pull Request 流程

1. **Fork 并创建分支**：从 dev/cloud 拉出语义清晰的分支（如 `feat/web-settings-api`、`fix/path-guard-symlink`、`docs/en-readme`）。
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
- **安全边界**：文件与路径操作必须经过 [src/core/path-guard.ts](src/core/path-guard.ts)；命令执行受 `PolicyServiceKey` 与沙箱管控；严禁向日志、报错或健康检查端点输出明文 API Key 或认证令牌。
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
3. **提交边界**：维护者委托的开发任务在 `dev/cloud` 完成本轮验证后，按下述规则自动进行本地 WIP/Beta 提交；推送、改写历史、正式发布仍须用户明确授权。
### 分支与版本管理

- 维护者的本地与云端开发统一使用 `dev/cloud`；`master` 仅保留正式版本发布记录。外部功能/修复分支以 `dev/cloud` 为开发集成目标。
- 开发前核对当前分支、工作树和远端最新历史。已有未提交修改须保留，不强制覆盖；经授权提交并推送到 `dev/cloud` 后，另一端使用快进拉取同步。不得为了同步而改写历史。
- 正式发布时，经用户确认将已验收的开发变更汇总为 `master` 上的一次正式版本提交（通常使用 squash 合并），再按发布流程打正式版本标签；发布验收后将正式发布基线同步回开发分支，保留共同祖先与开发历史；具体顺序见下方发布检查清单。
- WIP/Beta 开发提交编号仅用于 Git 提交信息，不要求每次同步修改 `package.json`、创建 Git 标签或发布 Release。

### 正式版提交（master）

- 第一行顶格写纯语义化版本号（例如 `1.7.4`），第二行留空。
- 二级标题顶格，按实际变更依次选用 `新增`、`优化`、`修复`、`变更`、`工程与维护`；省略空分类，分类间空一行。正文缩进两格，按 `1.`、`2.` 编号；不添加 Markdown 标题、列表标记或反引号。
- 前四类面向终端用户，描述实际可感知的功能、修复、性能或默认行为变化；可选附关联 Issue（如 `#123`）。`工程与维护` 记录必要的文件、实现机制、改动原因、契约、构建、CI、文档以及版本同步，不纳入面向用户的发布说明。
- GitHub Release 的用户更新日志由 `scripts/extract-release-notes.mjs` 提取上述前四类并过滤 `工程与维护`；仅以实际正式发布结果为准。
- 不单列常规编译、测试通过流水账；不得把规划中或未验证的功能表述为已完成。

格式示例（仅用于说明结构，不代表实际发布）：

```text
1.7.4

优化
  1. 改进开发与发布流程，提升版本说明的可读性。

工程与维护
  1. 统一开发分支、正式发布分支及版本化提交规范。
```

### 开发迭代与自动提交闭环

1. 开始前明确本轮已知问题清单、复现依据和验收标准；同一轮可以修复多项已知问题及其必要关联改动，无需每个问题单独开发或提交。只解决已知问题，不追加无关新功能、无实证的优化或大范围重构；新发现的独立问题记录到下一轮，本轮回归失败及为完成原目标所必需的修复除外。
2. 每轮修改后执行针对性回归测试。涉及代码、配置、运行时契约或构建的修改，提交前必须执行 `npm.cmd run typecheck`、`npm.cmd run build`、`npm.cmd test`（非 Windows 使用 `npm`），并按影响范围执行插件包等专项检查；仅文档修改验证内容、引用及 `git diff --check`。修复本轮引入的失败后重跑相关检查，未通过、未运行或无法确认的必需检查不得视为通过，不生成可供测试的完成提交。
3. 必需验证全部通过后，核对实际 diff、当前阶段序号和分支，按下方格式生成真实提交信息；仅暂存本轮相关文件并执行一次本地 `git commit`，核实提交结果与工作树状态。保留既有无关修改、私密日志、凭据及临时产物，不使用 `git add -A` 混入其他工作。已有明确授权的推送仍按分支规则执行，否则不自动推送。
4. 交付 WIP/Beta 提交号、主要修改和实测/离线验证边界，停止新增修改，让维护者直接使用该开发版复测。用户反馈新问题后再开始下一轮；不得用测试未完成的多个迭代叠加来替代这一闭环。正式发布仍必须经用户验收和确认。

### 开发版提交（dev/cloud）

- 第一行顶格写 master 当前正式版本基线及阶段序号（例如 `1.9.1-wip.0.1` 或 `1.9.1-beta.0.1`），第二行留空。此编号只用于开发提交，前缀不是预定的下一正式版本号；原则上以实际已发布、与 master 对应的正式版本为准。历史上仅有正式 master 提交但没有对应 Release 的项目，暂以该提交版本作为开发基线，不将其称为已发布；发布前必须处理标签与 Release 缺口。
- **WIP（开发期）**：仍需较大功能变更、架构调整或完善关键能力，使用 `X.Y.Z-wip.0.N`。每轮只解决确认的已知需求与问题，本轮必需验证通过后生成阶段提交，再交由维护者实测。
- **Beta（验收期）**：核心功能基本定型，经维护者确认进入 Beta 后使用 `X.Y.Z-beta.0.N`；只允许测试、已知缺陷修复、必要兼容性与稳定性修复，不追加新功能或大范围重构。如确需较大改动，经维护者确认退回 WIP，保留历史。
- WIP 与 Beta 编号分别递增，同一正式基线内首次出现各为 `0.1`；阶段切换或退回时延续该阶段已存在的最大编号，不重复、不重写既有提交。未编号的 `X.Y.Z-wip` 为 `0.0`；历史使用下一目标版本前缀时只更正后续提交，既有阶段编号继续计数。测试或暂停本身不产生编号；正式发布验收并同步新基线后才重置两套计数。
- 生成提交前核对当前分支、已同步 master 正式基线、最新本地及远端 dev/cloud 历史的阶段最大编号。同步存在分叉时先停止处理，不能自作主张重写历史；未明确切换阶段时延续最近已确认的阶段；尚未确认任何阶段时默认 WIP。开发阶段编号不要求修改 `package.json`、创建标签或发布 Release；用户另有开发包版本要求时单独处理，开发包不得冒充正式发布。
- 紧接版本标题后写 `type(scope): 中文简明标题`。按实际改动选用 `feat`（新增）、`fix`（修复）、`perf`（性能）、`refactor`（重构）、`docs`（文档）、`test`（测试）、`build`（构建）、`ci`（持续集成）、`chore`（维护）；`wip` 是临时开发标识，不替代实际改动类型；本轮必需验证未通过不生成完成提交。
- 正文依次包含 `修改原因`、`主要修改`、`主要代码位置`、`主要影响文件`、`验证结果`；确有未完成事项时补充 `待完善`。主要修改按编号描述机制及结果，验证结果仅记录实际运行的关键检查及未验证事项。
- 主要代码位置使用仓库相对路径，写明关键函数、类、模块或入口；主要影响文件只列其他有实质性直接影响的文件及原因，不重复主要代码位置，不罗列随主变更机械调整的文件、锁文件或生成产物。纯文档改动可将主要文档位置作为代码位置说明。

格式示例（仅用于说明结构，不代表已提交）：

```text
1.9.1-wip.0.1

docs(contributing): 统一开发与正式发布提交规范

修改原因
  明确开发提交与正式版本发布的边界。

主要修改
  1. 增加开发提交的递增编号与分类标题。
  2. 明确主要代码位置、影响文件和验证结果的记录要求。

主要代码位置
  CONTRIBUTING.md
    - Git 与提交规范

主要影响文件
  AGENTS.md
    - 项目代理提交规范入口

验证结果
  按实际检查结果填写；未执行的检查明确标注。
```

### 正式合并与 Release 发布检查清单

1. **冻结候选**：维护者明确批准当前候选的提交 SHA、验收范围和正式版本号；核对远端 master、dev/cloud、现有标签及 Release，当前工作树干净，不以本地旧引用或尚未同步的提交作为发布基线。若候选之后又有开发改动，只发布已批准的候选，不混入新改动。
2. **整合正式版本**：从最新 master 建立隔离发布工作区，把已验收候选 squash 合并为一次正式提交；逐项解决冲突、检查实际差异，只纳入本轮已验收改动。正式版按实际功能、兼容性与影响范围确定版本；同步包版本、锁文件及必要的产品版本配置、公开文档，与 WIP/Beta 提交序号脱钩。不得从旧工作树打包或将开发提交直接合并到 master 历史中。
3. **验证候选**：使用 Node.js 24+ 与锁文件执行干净安装（`npm ci`），完成完整 typecheck、build、test、插件/打包和实际入口检查；需要的真实模型、桌面交互、领域实机验收由维护者确认。对正式候选做 Windows 与 Linux CI；若暂时无法在候选上执行跨平台 CI，必须在 master 的对应正式提交上通过后才打标签。任何必需检查失败、跳过或未证实，均阻断发布；不能用其他提交的绿色 CI 代替。
4. **检查正式提交与日志**：核对正式提交格式、版本、锁文件、实际变更、包内容和面向用户的 Release Notes；不得泄露凭据、内部复盘、私密会话或无关工程文件。经明确授权推送 master，核验远端指向该正式提交且该 SHA 的必需 CI 全部成功。发现问题先停止，不擅自强推、改写已推送历史或发布修正版。
5. **唯一正式标签**：只为已验证的 master 正式提交创建并推送 `vX.Y.Z` 标签（提交首行不带 v）；核对本地及远端不存在冲突标签/Release，标签解析后的 SHA、包版本与正式提交一致。WIP/Beta 不打正式标签、不触发正式发布。不要并行启动手动 Release 或重复上传；发布失败先查明失败点，原标签仅在确认同一 SHA、同一版本、未发布或可安全继续时重试。
6. **发布验收**：等待 Release workflow 完成（不是只看整体绿色；构建、验证、上传、发布步骤必须实际执行并成功）。核对 GitHub Release 标题为 `LinCode vX.Y.Z`（如 `LinCode v1.9.2`），Git tag 仅为 `vX.Y.Z`；核对正式标签、target SHA、非草稿/非预发布状态、资产清单、版本和 SHA256，以及更新日志、签名实际状态与安装/更新入口。缺少产物、版本不符、校验失败、自动更新兼容性未验证等均不得宣称发布完成；不要覆盖已公开的错误产物或修改历史，须由维护者决定处理方式。
7. **回同步开发线**：仅在正式发布验收后将 master 正式提交正常 merge 回 dev/cloud，保留既有 WIP/Beta 历史；核对 master 是 dev/cloud 祖先，若无后续开发改动，确认两者源码树一致；如已有后续开发，保留并验证这些改动，禁止整树覆盖。之后经授权推送 dev/cloud，新发布基线下 WIP/Beta 序号各从 `0.1` 开始。协作者使用快进拉取（`git pull --ff-only`），分叉时先核对再解决，不强制覆盖。

#### LinCode 发布自动化边界

- 正式发布使用 [.github/workflows/release.yml](.github/workflows/release.yml) 的正式标签或明确指定既有正式标签的手动重试路径，核对 [.github/workflows/ci.yml](.github/workflows/ci.yml) 对应 SHA 的双平台结果；dev/cloud 的 push 也运行只读 CI，不触发发布。
- 发布前执行 `npm run pack:check`、`npm run plugin:check -- examples/lincode-plugin-hello examples/07-sample-npm-plugin`，验证 npm 包、CLI、桌面安装包及 `SHA256SUMS.txt`。按实际配置和签名结果说明，不将未签名包宣称为已签名。
- Release workflow 只允许严格的正式标签、当前 master SHA、提交标题、包和锁文件版本一致，且该 SHA 的 Windows/Linux CI 必需步骤实际成功；不覆盖已存在的 Release 或草稿。先上传精确版本的三个产物和 SHA256 清单到草稿，再公开。Release Notes 由 [scripts/extract-release-notes.mjs](scripts/extract-release-notes.mjs) 提取唯一正式提交前四类；缺少指定标签时失败，不回退 HEAD；安装包签名按实际校验结果记录。

### 共同要求

- 完成开发迭代并通过必需验证后自动生成提交信息和执行本地 WIP/Beta 提交；基于 `git status --short`、实际 `git diff` 及最近提交基线，不凭计划猜测变更。若用户仅要求生成提交信息，则只输出一个 `text` 代码块，不执行提交操作。
- 正式版及两种开发阶段提交均描述本项目实际实现与真实影响，不在公开提交信息中记录外部参考项目名称、内部研究过程或不必要的私密信息。依法或许可证要求保留的版权、署名、许可证及必要来源说明仍须在相应文件中保留；不得借此规避许可证义务。

---

## 7. 排错与反馈建议

提交 Issue 或协作排查时，请尽量提供：
- 复现命令与使用的配置文件（如 `configs/mock-tui.json` 或 `configs/mock-web.yaml`）；
- 运行环境（OS、`node -v`、`lincode --version`）；
- 相关文件、完整报错与预期/实际行为；
- **注意脱敏**：切勿粘贴真实 API Key、Bearer Token 或私密会话内容。
