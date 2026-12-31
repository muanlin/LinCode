# 项目代理规则

- **工作树与 Git 边界**：修改代码前先运行 `git status --short` 检查未提交修改，不覆盖归属不明或可能冲突的改动；未经用户明确授权，不执行 `git add`、`git commit`、`git push` 等提交操作。
- **按需加载上下文**：跨模块开发、架构调整或不熟悉模块时查阅 [GEMINI.md](GEMINI.md) 的文档路由。实现判断以当前代码和工作树为准。开发、验证与协作约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **验证分工**：使用 Node.js >= 24，按影响范围主动验证并修复本次改动引入的问题。`tests/**/*.test.ts` 自动收集，无需登记。真实 API 密钥联调及人工交互演示由用户验收，未执行的检查不得写成通过。
- **改动与风格**：遵循目标文件及周围代码的风格、命名与注释密度，只改当前任务所需范围，并只同步受影响文档（`src/version.ts` 自动读取 `package.json`）。
- **按需技能**：新建、移植插件或修改插件生命周期及契约时使用 [lincode-plugin-builder](.agents/skills/lincode-plugin-builder/SKILL.md)。仅在用户明确要求时按 [CONTRIBUTING.md](CONTRIBUTING.md) 的双分支版本化格式生成提交信息（master 正式版；dev/cloud 使用 master 最新已发布版本作前缀并递增 wip 编号，下一正式版本号在发布时按改动范围决定，含主要代码位置、主要影响文件与实际验证结果），只输出一个 `text` 代码块，不执行提交。
