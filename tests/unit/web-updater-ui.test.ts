import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..", "..");

test("Web UI 更新器：全局 SSE 转发、左下角更新图标与居中弹窗契约", () => {
  const webUiSrc = readFileSync(resolve(root, "src/plugins/web-ui.ts"), "utf8");
  assert.match(webUiSrc, /"updater:available"/);
  assert.match(webUiSrc, /"updater:progress"/);
  assert.match(webUiSrc, /"updater:updated"/);

  const html = readFileSync(resolve(root, "src/web/public/index.html"), "utf8");
  assert.match(html, /id="sidebar-update-btn"/);
  assert.match(html, /class="update-indicator-dot"/);

  const appJs = readFileSync(resolve(root, "src/web/public/app.js"), "utf8");
  assert.match(appJs, /"updater:available",\s*"updater:progress",\s*"updater:updated"/);
  assert.match(appJs, /handleUpdaterSseEvent\(name,\s*data\)/);
  assert.match(appJs, /sub === "rely" \|\| sub === "apply"/);
  assert.match(appJs, /refreshUpdaterStatusQuiet\(\)/);

  const modalsJs = readFileSync(resolve(root, "src/web/public/modals.js"), "utf8");
  assert.match(modalsJs, /export async function openUpdateModal/);
  assert.match(modalsJs, /export function handleUpdaterSseEvent/);
  assert.match(modalsJs, /export async function refreshUpdaterStatusQuiet/);
  assert.match(modalsJs, /update-progress-strip/);
  assert.match(modalsJs, /update-scroll-box/);
  assert.match(modalsJs, /if \(job\.status === "idle"\) return 0;/);
  assert.match(modalsJs, /update-idle-hint/);
  assert.match(modalsJs, /更新内容/);
  assert.match(modalsJs, /fw\?\.hasUpdate && fw\?\.canInstall !== false/);
  assert.doesNotMatch(modalsJs, /update-tab-btn/);
  assert.doesNotMatch(modalsJs, /update-steps-list/);
  assert.doesNotMatch(modalsJs, /\.innerHTML\s*=/);

  const stylesCss = readFileSync(resolve(root, "src/web/public/styles.css"), "utf8");
  assert.match(stylesCss, /\.update-idle-hint/);
});
