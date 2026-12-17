## 变更说明 / Summary

简要说明本次 PR 解决的问题、新增的能力或设计取舍。

- 关联 Issue（如有）：Closes #

## 变更类型 / Type of Change

- [ ] Bug 修复（Bug fix）
- [ ] 新特性或契约扩展（Feature / Contract enhancement）
- [ ] 重构或性能优化（Refactor / Performance）
- [ ] 文档、示例或模板更新（Docs / Examples / Templates）
- [ ] 构建或 CI 调整（Build / CI）

## 验证方式 / Verification

说明你在本地执行的验证命令与结果（请如实勾选）：

- [ ] `npm run typecheck` 通过（零 `any`，严格模式）
- [ ] `npm run build` 通过
- [ ] `npm test` 全部通过（含 `tests/contracts/architecture-boundaries.test.ts`）
- [ ] `npm run eval:agent` 离线基准评测通过（如涉及 Agent 循环、工具、存储或策略）
- [ ] `npm run plugin:check -- examples/lincode-plugin-hello examples/07-sample-npm-plugin` 通过（如涉及 SDK / 插件契约）

## 架构与文档核对 / Checklist

- [ ] 遵守插件隔离边界（插件间不互相直接导入实现，协作经 `lincode/sdk` 与 `ServiceKey`）
- [ ] 新申请的监听器、路由、面板、工具或定时器均已纳入 `PluginScope`（`ctx.onDispose` / `ctx.effect`）
- [ ] 如变更公共契约、配置项或构建流程，已同步更新相关文档
- [ ] 确认未提交任何真实 API Key、认证令牌或本地临时产物
