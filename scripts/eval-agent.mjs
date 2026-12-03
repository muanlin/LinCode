/**
 * LinCode - P19 Agent 5 大端到端任务评测脚本 (TESTING.md §4–§5)
 *
 * 用法：
 *   node scripts/eval-agent.mjs
 *   node scripts/eval-agent.mjs --repeat 3 --mode mock
 *   node scripts/eval-agent.mjs --mode live --config configs/deepseek-tui.json --repeat 3
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createBuiltinCatalog, loadAppConfigFile } from "../src/bootstrap.ts";
import {
  formatAgentEvalReportMarkdown,
  runAgentEvalSuite
} from "../src/eval/agent-eval.ts";

function parseCliArgs(argv) {
  let mode = "mock";
  let suite = "core";
  let repeatCount = 3;
  let configPath;
  let jsonOut;
  let mdOut;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) {
      const next = argv[++i];
      if (next !== "mock" && next !== "live") {
        throw new Error(`非法 --mode '${next}'，仅支持 mock | live`);
      }
      mode = next;
    } else if (arg === "--suite" && argv[i + 1]) {
      const next = argv[++i];
      if (next !== "core" && next !== "extended") {
        throw new Error(`非法 --suite '${next}'，仅支持 core | extended`);
      }
      suite = next;
    } else if (arg === "--repeat" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 20) {
        throw new Error(`非法 --repeat '${n}'，需为 1–20 的整数`);
      }
      repeatCount = n;
    } else if (arg === "--config" && argv[i + 1]) {
      configPath = resolve(argv[++i]);
    } else if (arg === "--json" && argv[i + 1]) {
      jsonOut = resolve(argv[++i]);
    } else if (arg === "--md" && argv[i + 1]) {
      mdOut = resolve(argv[++i]);
    }
  }
  return { mode, suite, repeatCount, configPath, jsonOut, mdOut };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  let liveModel;

  if (opts.mode === "live") {
    if (!opts.configPath) {
      throw new Error("live 模式必须通过 --config 指定模型配置文件");
    }
    const appConfig = await loadAppConfigFile(opts.configPath);
    const modelEntry = appConfig.plugins.find(
      (p) => p.enabled !== false && p.id.startsWith("model-") && p.id !== "model-switcher"
    );
    if (!modelEntry) {
      throw new Error(`配置 '${opts.configPath}' 中未找到启用的模型插件`);
    }
    const catalog = createBuiltinCatalog();
    const factory = catalog.get(modelEntry.id);
    if (!factory) {
      throw new Error(`未知模型插件 '${modelEntry.id}'`);
    }
    liveModel = {
      name: modelEntry.id,
      createPlugin: factory,
      config: modelEntry.config
    };
  }

  const report = await runAgentEvalSuite({
    mode: opts.mode,
    suite: opts.suite,
    repeatCount: opts.repeatCount,
    liveModel
  });

  const md = formatAgentEvalReportMarkdown(report);
  console.log(md);

  if (opts.jsonOut) {
    await mkdir(dirname(opts.jsonOut), { recursive: true });
    await writeFile(opts.jsonOut, JSON.stringify(report, null, 2), "utf-8");
  }
  if (opts.mdOut) {
    await mkdir(dirname(opts.mdOut), { recursive: true });
    await writeFile(opts.mdOut, md, "utf-8");
  }

  if (report.passedRuns < report.totalRuns) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[eval:agent] 失败: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
