import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import { ModelProviderKey } from "../../src/contracts/services.ts";
import {
  formatAgentEvalReportMarkdown,
  runAgentEvalSuite
} from "../../src/eval/agent-eval.ts";

describe("P19 Agent 5大任务确定性评测基线", () => {
  it("Mock 模式重复 3 轮执行全部 5 项端到端任务 (15/15 通过)", async () => {
    const report = await runAgentEvalSuite({
      mode: "mock",
      repeatCount: 3
    });

    assert.equal(report.mode, "mock");
    assert.equal(report.modelName, "mock");
    assert.equal(report.repeatCount, 3);
    assert.equal(report.tasks.length, 5);
    assert.equal(report.totalRuns, 15);
    assert.equal(report.passedRuns, 15);
    assert.equal(report.overallPassRate, 1);
    assert.ok(report.totalTokens > 0);
    assert.ok(report.totalDurationMs >= 0);
    assert.ok(report.totalToolExecutions > 0);
    assert.ok(report.results.every((result) =>
      result.referenceToolBaseline === 65 &&
      result.availableToolCount > 0 &&
      result.completionPhase.length > 0
    ));
    assert.ok(report.results.some((result) => result.firstEffectiveActionMs !== null));

    for (const agg of report.tasks) {
      assert.equal(agg.runs, 3);
      assert.equal(agg.passedRuns, 3);
      assert.equal(agg.passRate, 1);
    }

    const md = formatAgentEvalReportMarkdown(report);
    assert.ok(md.includes("LinCode Agent 评测报告 (mock · mock)"));
    assert.ok(md.includes("15 / 15 (100.0%)"));
    assert.ok(md.includes("`calc`"));
    assert.ok(md.includes("`doc_qa`"));
    assert.ok(md.includes("`controlled_write`"));
    assert.ok(md.includes("`crash_recovery`"));
    assert.ok(md.includes("`policy_and_budget`"));
    assert.ok(md.includes("工具数对照: 用户提供的既有基线 65 个"));
    assert.ok(md.includes("单次运行度量"));
  });

  it("失败用例能精准记录 failureReasons 与失败明细而不中断整个评测", async () => {
    const brokenModelPlugin = (): PluginDefinition<unknown> => ({
      id: "model-broken-eval",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ModelProviderKey],
      validateConfig: () => ({}),
      activate(ctx) {
        ctx.provide(ModelProviderKey, {
          name: "broken-eval",
          async complete() {
            return { content: "我拒绝回答", finishReason: "stop" };
          }
        });
      }
    });

    const report = await runAgentEvalSuite({
      mode: "live",
      repeatCount: 1,
      taskIds: ["calc", "doc_qa"],
      liveModel: {
        name: "broken-eval",
        createPlugin: brokenModelPlugin
      }
    });

    assert.equal(report.totalRuns, 2);
    assert.equal(report.passedRuns, 0);
    assert.equal(report.overallPassRate, 0);
    assert.ok(report.results.every((r) => !r.passed && r.failureReasons.length > 0));

    const md = formatAgentEvalReportMarkdown(report);
    assert.ok(md.includes("## 失败明细"));
    assert.ok(md.includes("`calc`"));
    assert.ok(md.includes("`doc_qa`"));
  });

  it("P24 扩展评测套件 (suite='extended') 覆盖全部 8 项端到端任务 (8/8 通过)", async () => {
    const report = await runAgentEvalSuite({
      mode: "mock",
      suite: "extended",
      repeatCount: 1
    });

    assert.equal(report.tasks.length, 8);
    assert.equal(report.totalRuns, 8);
    assert.equal(report.passedRuns, 8);
    assert.equal(report.overallPassRate, 1);

    const md = formatAgentEvalReportMarkdown(report);
    assert.ok(md.includes("`subagent_collab`"));
    assert.ok(md.includes("`http_mcp_reconnect`"));
    assert.ok(md.includes("`hooks_guard`"));
  });
});
