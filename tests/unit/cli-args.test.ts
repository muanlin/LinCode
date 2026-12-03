/**
 * LinCode - P25 CLI 启动参数解析与 --web 模式切换单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  applyWebModeOverride,
  formatCliHelpText,
  parseBootstrapCliArgs
} from "../../src/config/cli-args.ts";
import type { AppConfig } from "../../src/config/app-config.ts";

test("P25 CLI 启动参数解析与 --web 模式覆盖", () => {
  const parsed = parseBootstrapCliArgs([
    "--config=configs/mock-tui.json",
    "--web",
    "--port",
    "4123",
    "--no-local-config"
  ]);
  assert.equal(parsed.configPath, "configs/mock-tui.json");
  assert.equal(parsed.web, true);
  assert.equal(parsed.port, 4123);
  assert.equal(parsed.disableLocalConfig, true);
  assert.equal(parsed.help, false);
  assert.equal(parsed.version, false);

  assert.equal(parseBootstrapCliArgs(["-h"]).help, true);
  assert.equal(parseBootstrapCliArgs(["--version"]).version, true);
  assert.equal(parseBootstrapCliArgs(["--doctor"]).doctor, true);

  assert.throws(() => parseBootstrapCliArgs(["--port", "80"]), /1024–65535/);
  assert.throws(() => parseBootstrapCliArgs(["--config"]), /缺少配置文件路径/);

  const helpText = formatCliHelpText("1.2.16");
  assert.match(helpText, /LinCode v1\.2\.16/);
  assert.match(helpText, /--web/);
  assert.match(helpText, /--doctor/);

  const base: AppConfig = {
    plugins: [
      { id: "model-mock", config: { replies: ["hi"] } },
      { id: "cli-tui", enabled: true },
      { id: "tools" }
    ]
  };
  const webCfg = applyWebModeOverride(base, 4123);
  assert.equal(webCfg.plugins.find((p) => p.id === "cli-tui")?.enabled, false);
  const webUi = webCfg.plugins.find((p) => p.id === "web-ui");
  assert.equal(webUi?.enabled, true);
  assert.equal((webUi?.config as Record<string, unknown>)["port"], 4123);
});
