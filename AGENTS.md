# 项目代理规则

- **工作树与 Git 边界**：修改代码前先运行 `git status --short` 检查未提交修改，不覆盖归属不明或可能冲突的改动；未经用户明确授权，绝不执行 `git add`、`git commit`、`git push` 等提交操作。
- **按需加载上下文**：阅读 [GEMINI.md](GEMINI.md) 并按任务范围加载对应主文档（可用 `git log -1 --pretty=%B` 了解最近提交背景，但实现判断以当前代码和工作树为准）；通用开发与多 Agent 协作规则统一维护于 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **验证分工**：由代理主动执行 `npm.cmd run typecheck`、`npm.cmd test` 等本地类型检查、编译与测试验证并自行修复报错；仅真实 API 密钥联调或人工交互演示交由用户验收，未运行的检查不得写成通过。验证必须在 Node.js >= 24 下运行（低版本下启动会被版本检查拦截），`tests/**/*.test.ts` 会被自动收集，新增测试文件无需登记。
- **改动与风格**：遵循目标文件及周围代码的风格、命名与注释密度，只改当前任务所需范围，并只同步受影响文档（`src/version.ts` 自动读取 `package.json`）。
- **按需技能**：插件构建/移植使用 `.agents/skills/lincode-plugin-builder/`，生成提交信息使用 `commit-message` skill（并在未获提交授权前仅输出文本块）。
