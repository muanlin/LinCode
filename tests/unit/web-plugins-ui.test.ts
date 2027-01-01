import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir as mkdirAsync, mkdtemp as mkdtempAsync, rm as rmAsync, writeFile as writeFileAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { WebServerServiceKey } from "../../src/contracts/services.ts";

const root = resolve(import.meta.dirname, "..", "..");

test("Web UI 插件页：完全通用数据驱动、零下游硬编码与热重扫契约", () => {
  const html = readFileSync(resolve(root, "src/web/public/index.html"), "utf8");
  assert.doesNotMatch(html, /plugins-summary-bar/);
  assert.doesNotMatch(html, /plugins-page-sub/);
  assert.doesNotMatch(html, /data-plugins-tab="eda"/);
  assert.doesNotMatch(html, /data-plugins-tab="eda-catalog"/);
  assert.match(html, /id="plugins-tabs" class="plugins-tabs" role="tablist"><\/div>/);

  const appJs = readFileSync(resolve(root, "src/web/public/app.js"), "utf8");
  const pluginsPageJs = readFileSync(resolve(root, "src/web/public/plugins-page.js"), "utf8");
  assert.match(pluginsPageJs, /buildPluginCategories/);
  assert.match(pluginsPageJs, /buildToolCatalogSections/);
  assert.match(pluginsPageJs, /renderToolCatalogView/);
  assert.match(appJs, /\/api\/plugins\/rescan/);
  assert.match(pluginsPageJs, /catalog-tool-card/);
  assert.match(pluginsPageJs, /plugin-lock-icon/);
  assert.doesNotMatch(pluginsPageJs, /EDA_CATALOG_STAGES/);
  assert.doesNotMatch(pluginsPageJs, /eda-cli/);
  assert.doesNotMatch(pluginsPageJs, /eda-catalog/);
  assert.doesNotMatch(pluginsPageJs, /eda-tool-card/);
  assert.doesNotMatch(pluginsPageJs, /lineda-updater/);
  assert.doesNotMatch(pluginsPageJs, /plugin-badge-core/);
  assert.doesNotMatch(pluginsPageJs, /plugins-summary-bar/);
  assert.doesNotMatch(pluginsPageJs, /\.innerHTML\s*=/);
  assert.doesNotMatch(appJs, /\.innerHTML\s*=/);

  const modalsJs = readFileSync(resolve(root, "src/web/public/modals.js"), "utf8");
  assert.match(modalsJs, /\/api\/plugins\/rescan/);
  assert.doesNotMatch(modalsJs, /lineda-updater/);
  assert.doesNotMatch(modalsJs, /"LinEDA"/);

  const stylesCss = readFileSync(resolve(root, "src/web/public/styles/plugins.css"), "utf8");
  assert.match(stylesCss, /\.catalog-tool-card/);
  assert.match(stylesCss, /\.plugin-lock-icon/);
  assert.match(stylesCss, /\.plugin-card\.is-disabled/);
  assert.match(stylesCss, /\.plugin-badge-ver/);
  assert.match(pluginsPageJs, /plugin-badge-ver/);
  assert.doesNotMatch(stylesCss, /\.eda-tool-card/);
});

test("Web API: GET /api/plugins 返回自定义配置与分类元数据，POST /api/plugins/rescan 支持热发现与删除清理", async () => {
  const dir = await mkdtempAsync(join(tmpdir(), "lincode-web-plugins-"));
  const pluginsDir = join(dir, ".lincode", "plugins");
  await mkdirAsync(pluginsDir, { recursive: true });
  const sdkPath = pathToFileURL(resolve(root, "src/sdk.ts")).href;

  const runtime = await startFromAppConfig({
    plugins: [
      { id: "session-memory" },
      { id: "mode-manager" },
      { id: "policy-mode" },
      { id: "tools" },
      { id: "context-basic" },
      { id: "model-mock", config: { replies: ["ok"] } },
      { id: "agent-loop" },
      { id: "plugin-manager", config: { persistState: false } },
      {
        id: "web-ui",
        config: {
          host: "127.0.0.1",
          port: 0,
          pluginCatalog: {
            toolCatalogTitle: "专业工具目录",
            categories: [{ id: "cad", label: "CAD 专用", order: 5 }],
            toolCatalogStages: [{ id: "modeling", title: "建模阶段", groups: ["solid"] }]
          }
        }
      }
    ]
  }, { includeCli: false, silentLogger: true, rootDir: dir });

  try {
    const web = runtime.getService(WebServerServiceKey);
    const base = web.getInfo().url.replace(/\/$/, "");
    const headers = { Authorization: `Bearer ${web.getAuthToken()}` };

    const initRes = await fetch(`${base}/api/plugins`, { headers });
    assert.equal(initRes.status, 200);
    const initJson = await initRes.json() as {
      plugins: Array<Record<string, unknown>>;
      toolGroups: Array<{ name: string }>;
      pluginCatalog?: { toolCatalogTitle?: string };
    };
    assert.equal(initJson.pluginCatalog?.toolCatalogTitle, "专业工具目录");

    const pluginFile = join(pluginsDir, "cad-demo.ts");
    await writeFileAsync(
      pluginFile,
      [
        `import { PLUGIN_API_VERSION, ToolRegistryKey, definePlugin } from ${JSON.stringify(sdkPath)};`,
        `export default definePlugin({`,
        `  id: "cad-demo",`,
        `  version: "1.0.0",`,
        `  apiVersion: PLUGIN_API_VERSION,`,
        `  displayName: "CAD 示例",`,
        `  category: "cad",`,
        `  categoryLabel: "CAD 扩展",`,
        `  color: "#ff8800",`,
        `  icon: ["M4 4h16v16H4z"],`,
        `  requires: [ToolRegistryKey],`,
        `  activate(ctx) {`,
        `    ctx.onDispose(ctx.get(ToolRegistryKey).register({`,
        `      name: "cad_box",`,
        `      description: "创建立方体",`,
        `      metadata: { group: { id: "solid", label: "实体建模" }, shortDescription: "立方体" },`,
        `      parameters: { type: "object", properties: {} },`,
        `      async execute() { return "box"; }`,
        `    }));`,
        `  }`,
        `});`
      ].join("\n"),
      "utf-8"
    );

    const scan1Res = await fetch(`${base}/api/plugins/rescan`, { method: "POST", headers });
    assert.equal(scan1Res.status, 200);
    const scan1Json = await scan1Res.json() as {
      discoveredIds: string[];
      removedIds: string[];
      plugins: Array<{ id: string; category?: string; categoryLabel?: string; color?: string; icon?: string[] }>;
      toolGroups: Array<{ name: string }>;
    };
    assert.ok(scan1Json.discoveredIds.includes("cad-demo"));
    assert.deepEqual(scan1Json.removedIds, []);
    const cadRec = scan1Json.plugins.find((p) => p.id === "cad-demo");
    assert.equal(cadRec?.category, "cad");
    assert.equal(cadRec?.categoryLabel, "CAD 扩展");
    assert.equal(cadRec?.color, "#ff8800");
    assert.deepEqual(cadRec?.icon, ["M4 4h16v16H4z"]);
    assert.ok(scan1Json.toolGroups.some((t) => t.name === "cad_box"));

    await rmAsync(pluginFile, { force: true });
    const scan2Res = await fetch(`${base}/api/plugins/rescan`, { method: "POST", headers });
    assert.equal(scan2Res.status, 200);
    const scan2Json = await scan2Res.json() as {
      removedIds: string[];
      plugins: Array<{ id: string }>;
      toolGroups: Array<{ name: string }>;
    };
    assert.ok(scan2Json.removedIds.includes("cad-demo"));
    assert.equal(scan2Json.plugins.some((p) => p.id === "cad-demo"), false);
    assert.equal(scan2Json.toolGroups.some((t) => t.name === "cad_box"), false);
  } finally {
    await runtime.shutdown();
    await rmAsync(dir, { recursive: true, force: true });
  }
});
