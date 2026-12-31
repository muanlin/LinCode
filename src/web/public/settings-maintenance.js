/**
 * LinCode Desktop Embedded UI - 设置面板「备份与恢复」维护页 (settings-maintenance.js)
 * 从 settings-panel.js 独立拆出（严禁 .innerHTML =）。
 */

import { el, showToast } from "./markdown.js";
import { api, post } from "./state.js";

function formatStorageBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export async function renderMaintenanceTab(titleEl, subEl, body, ui) {
  const { makeBtn, makeRow, makeSection } = ui;
  titleEl.textContent = "备份与恢复";
  subEl.textContent = "数据分类统计、选择性备份与恢复、原厂插件保障、系统修复及三级出厂重置";
  body.replaceChildren(el("div", "settings-empty", "正在加载系统维护数据…"));

  let overview;
  try {
    overview = await api("/api/maintenance/overview");
  } catch (err) {
    body.replaceChildren(el("div", "settings-empty", `加载失败: ${err?.message || err}`));
    return;
  }

  body.replaceChildren();
  const inv = overview.inventory;
  const product = overview.product || {};
  const selectedCats = new Set(
    (inv?.categories || []).filter((c) => c.defaultInBackup).map((c) => c.id)
  );

  // 1. 数据分类与存储占用（手机系统风格选择性备份/清理）
  const storageCard = el("div", "settings-card-list");
  storageCard.append(
    makeRow(
      `${product.productName || "LinCode"} v${product.productVersion || ""}`,
      `产品标识: ${product.productId || "lincode"} · 状态目录: ${product.workspaceStateDir || ".lincode"} · 仅管理应用自有数据，不触碰工作区工程源码`,
      el("span", "settings-pill ok", `${inv.totalFiles} 文件 / ${formatStorageBytes(inv.totalBytes)}`)
    )
  );
  for (const cat of inv.categories || []) {
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = selectedCats.has(cat.id);
    chk.addEventListener("change", () => {
      if (chk.checked) selectedCats.add(cat.id);
      else selectedCats.delete(cat.id);
    });
    const right = el("div", "settings-row-actions");
    right.append(el("span", "settings-row-desc", `${cat.fileCount} 项 · ${formatStorageBytes(cat.totalBytes)}`), chk);
    storageCard.append(makeRow(cat.label, cat.description, right));
  }
  storageCard.append(
    makeRow(
      "敏感凭据 (credentials.json)",
      inv.hasCredentials
        ? `已检测到本地凭据 (${formatStorageBytes(inv.credentialsBytes)})；默认不包含在普通备份中，可设置口令单独加密封装。`
        : "当前未检测到本地持久化凭据。",
      el("span", "settings-pill", inv.hasCredentials ? "默认隔离" : "无")
    )
  );

  const encRow = el("div", "settings-toolbar");
  const encPass = document.createElement("input");
  encPass.type = "password";
  encPass.className = "ui-input";
  encPass.placeholder = "可选：输入 >=8 位口令以加密封装凭据";
  encPass.autocomplete = "new-password";
  const backupBtn = makeBtn("ui-btn primary small", "备份所选分类", async () => {
    const cats = [...selectedCats];
    if (cats.length === 0) { showToast("请至少勾选一个数据分类", "error"); return; }
    const pwd = encPass.value.trim();
    backupBtn.disabled = true;
    try {
      const res = await post("/api/maintenance/backups", {
        categories: cats,
        includeEncryptedCredentials: pwd.length > 0,
        ...(pwd.length > 0 ? { passphrase: pwd } : {})
      });
      showToast(`备份成功：${res.manifest?.fileCount ?? 0} 个文件`, "info");
      void renderMaintenanceTab(titleEl, subEl, body, ui);
    } catch (err) {
      showToast(`备份失败: ${err?.message || err}`, "error");
    } finally {
      backupBtn.disabled = false;
    }
  });
  const cleanBtn = makeBtn("ui-btn small", "清理缓存", async () => {
    cleanBtn.disabled = true;
    try {
      const res = await post("/api/maintenance/clean", { categories: ["cache"] });
      showToast(`已清理 ${res.deletedFiles} 个缓存文件，释放 ${formatStorageBytes(res.freedBytes)}`, "info");
      void renderMaintenanceTab(titleEl, subEl, body, ui);
    } catch (err) {
      showToast(`清理失败: ${err?.message || err}`, "error");
    } finally {
      cleanBtn.disabled = false;
    }
  });
  encRow.append(encPass, backupBtn, cleanBtn);
  const storageSec = makeSection("数据管理与选择性备份", storageCard);
  storageSec.append(encRow);
  body.append(storageSec);

  // 2. 历史备份与选择性恢复
  const backups = overview.backups || [];
  const backupCard = el("div", "settings-card-list");
  if (backups.length === 0) {
    backupCard.append(makeRow("暂无本地备份", "点击上方「备份所选分类」可创建带完整性校验的备份包。"));
  } else {
    const conflictSel = document.createElement("select");
    conflictSel.className = "settings-select";
    for (const [val, label] of [
      ["overwrite", "冲突策略：覆盖现有文件"],
      ["skip", "冲突策略：跳过已存在文件"],
      ["rename", "冲突策略：重命名保留两份"]
    ]) {
      const o = document.createElement("option");
      o.value = val; o.textContent = label;
      conflictSel.append(o);
    }
    backupCard.append(makeRow("恢复冲突处理", "选择恢复遇到同名文件时的策略", conflictSel));
    for (const bk of backups.slice(0, 8)) {
      const title = bk.manifest
        ? `${bk.manifest.productName} v${bk.manifest.productVersion} · ${bk.manifest.createdAt.slice(0, 19).replace("T", " ")}`
        : bk.fileName;
      const desc = bk.valid && bk.manifest
        ? `分类: ${bk.manifest.categories.join(", ")} · ${bk.manifest.fileCount} 文件 · ${formatStorageBytes(bk.archiveBytes)}${bk.manifest.hasEncryptedCredentials ? " · 含加密凭据" : ""}`
        : `备份损坏: ${bk.error || "校验失败"}`;
      const actions = el("div", "settings-row-actions");
      if (bk.valid) {
        const restoreBtn = makeBtn("ui-btn small", "恢复", async () => {
          restoreBtn.disabled = true;
          try {
            const preview = await post("/api/maintenance/backups/preview", {
              backupPath: bk.backupPath,
              categories: [...selectedCats]
            });
            if (!preview.valid || !preview.compatible) {
              showToast(`无法恢复: ${(preview.errors || []).join("；")}`, "error");
              return;
            }
            const res = await post("/api/maintenance/backups/restore", {
              backupPath: bk.backupPath,
              categories: [...selectedCats],
              conflictStrategy: conflictSel.value,
              restoreCredentials: Boolean(bk.manifest?.hasEncryptedCredentials && encPass.value.trim()),
              ...(encPass.value.trim() ? { passphrase: encPass.value.trim() } : {})
            });
            if (res.ok) {
              showToast(`恢复完成：写入 ${res.restoredFiles.length}、跳过 ${res.skippedFiles.length}、重命名 ${res.renamedFiles.length}`, "info");
              void renderMaintenanceTab(titleEl, subEl, body, ui);
            } else {
              showToast(`恢复失败${res.rolledBack ? "（已回滚）" : ""}: ${res.error}`, "error");
            }
          } catch (err) {
            showToast(`恢复失败: ${err?.message || err}`, "error");
          } finally {
            restoreBtn.disabled = false;
          }
        });
        actions.append(restoreBtn);
      } else {
        actions.append(el("span", "settings-pill error", "已损坏"));
      }
      backupCard.append(makeRow(title, desc, actions));
    }
  }
  body.append(makeSection(`备份历史 (${backups.length})`, backupCard));

  // 3. 原厂插件保障
  const fpList = overview.factoryPlugins || [];
  const modifiedPlugins = fpList.filter((p) => p.status !== "factory");
  const fpCard = el("div", "settings-card-list");
  fpCard.append(
    makeRow(
      "原厂插件基线状态",
      modifiedPlugins.length === 0
        ? `当前 ${fpList.length} 个官方插件均处于当前版本原厂基线。`
        : `检测到 ${modifiedPlugins.length} 个官方插件被禁用、覆盖或本地替换。`,
      makeBtn("ui-btn small", "恢复全部原厂插件", async () => {
        try {
          const res = await post("/api/maintenance/factory-plugins", { all: true });
          showToast(res.restoredPlugins?.length ? `已恢复 ${res.restoredPlugins.length} 个原厂插件` : "已全部处于原厂状态", "info");
          void renderMaintenanceTab(titleEl, subEl, body, ui);
        } catch (err) {
          showToast(`恢复失败: ${err?.message || err}`, "error");
        }
      })
    )
  );
  for (const item of modifiedPlugins) {
    fpCard.append(
      makeRow(
        item.pluginId,
        item.shadowedByLocalFile ? `被本地文件覆盖：${item.shadowedByLocalFile}` : `状态：${item.status}`,
        makeBtn("ui-btn small", "恢复此插件", async () => {
          try {
            await post("/api/maintenance/factory-plugins", { pluginId: item.pluginId });
            showToast(`已恢复原厂插件 ${item.pluginId}`, "info");
            void renderMaintenanceTab(titleEl, subEl, body, ui);
          } catch (err) {
            showToast(`恢复失败: ${err?.message || err}`, "error");
          }
        })
      )
    );
  }
  body.append(makeSection("原厂插件恢复", fpCard));

  // 4. 系统诊断与修复
  const repairCard = el("div", "settings-card-list");
  const diagResultBox = el("div", "settings-guide");
  diagResultBox.append(el("div", "settings-guide-line", "若应用无法正常启动，可在终端独立运行 `lincode repair --apply --backup-first`（不依赖业务插件或大模型）。"));
  const repairToolbar = el("div", "settings-toolbar");
  const diagBtn = makeBtn("ui-btn small", "运行系统诊断", async () => {
    diagBtn.disabled = true;
    try {
      const d = await api("/api/maintenance/diagnose");
      diagResultBox.replaceChildren();
      for (const c of d.checks || []) {
        const icon = c.status === "ok" ? "✓" : c.status === "warn" ? "!" : "✗";
        diagResultBox.append(el("div", "settings-guide-line", `[${icon}] ${c.label}：${c.detail}`));
      }
      if ((d.plan || []).length > 0) {
        diagResultBox.append(el("div", "settings-guide-line", `待修复项 (${d.plan.length})：${d.plan.map((p) => p.title).join("；")}`));
      }
    } catch (err) {
      showToast(`诊断失败: ${err?.message || err}`, "error");
    } finally {
      diagBtn.disabled = false;
    }
  });
  const fixBtn = makeBtn("ui-btn primary small", "先备份并修复", async () => {
    fixBtn.disabled = true;
    try {
      const r = await post("/api/maintenance/repair", { createBackupFirst: true });
      showToast(r.after?.canBootNormally ? `修复完成（执行 ${r.actions?.length ?? 0} 项）` : "部分问题需人工处理", r.ok ? "info" : "error");
      void renderMaintenanceTab(titleEl, subEl, body, ui);
    } catch (err) {
      showToast(`修复失败: ${err?.message || err}`, "error");
    } finally {
      fixBtn.disabled = false;
    }
  });
  repairToolbar.append(diagBtn, fixBtn);
  const repairSec = makeSection("系统诊断与修复", repairCard);
  repairSec.append(diagResultBox, repairToolbar);
  body.append(repairSec);

  // 5. 三级恢复出厂设置
  const resetCard = el("div", "settings-card-list");
  const levelSel = document.createElement("select");
  levelSel.className = "settings-select";
  for (const [val, label] of [
    ["factory-plugins", "级别 1：仅恢复原厂插件（保留配置与用户数据）"],
    ["default-settings", "级别 2：恢复默认设置（重置配置偏好，保留会话与凭据）"],
    ["full-reset", "级别 3：完整恢复出厂设置（恢复当前版本初始状态）"]
  ]) {
    const o = document.createElement("option");
    o.value = val; o.textContent = label;
    levelSel.append(o);
  }
  const backupFirstChk = document.createElement("input");
  backupFirstChk.type = "checkbox";
  backupFirstChk.checked = true;
  const clearSessionsChk = document.createElement("input");
  clearSessionsChk.type = "checkbox";
  const clearArtifactsChk = document.createElement("input");
  clearArtifactsChk.type = "checkbox";
  const clearCredsChk = document.createElement("input");
  clearCredsChk.type = "checkbox";

  resetCard.append(
    makeRow("重置级别", "不会删除工作区工程源码或应用安装文件", levelSel),
    makeRow("操作前自动备份", "推荐开启，以便随时回退", backupFirstChk),
    makeRow("完整重置附带清理：历史会话", "仅在级别 3 勾选时清除", clearSessionsChk),
    makeRow("完整重置附带清理：应用产物", "仅在级别 3 勾选时清除", clearArtifactsChk),
    makeRow("完整重置附带清理：本地凭据", "仅在级别 3 勾选时清除", clearCredsChk)
  );
  const previewBox = el("div", "settings-guide");
  let previewConfirmedLevel = null;

  const resetToolbar = el("div", "settings-toolbar");
  const previewResetBtn = makeBtn("ui-btn small", "预览影响范围", async () => {
    try {
      const p = await post("/api/maintenance/reset/preview", {
        level: levelSel.value,
        clearSessions: clearSessionsChk.checked,
        clearArtifacts: clearArtifactsChk.checked,
        clearCredentials: clearCredsChk.checked
      });
      previewConfirmedLevel = levelSel.value;
      previewBox.replaceChildren(
        el("div", "settings-guide-line", `将删除 (${p.willDelete.length} 项 / ${formatStorageBytes(p.estimatedBytesToDelete)})：${p.willDelete.slice(0, 6).join("、") || "无"}`),
        el("div", "settings-guide-line", `将恢复：${p.willRestore.join("；")}`),
        el("div", "settings-guide-line", `将保留：${p.willKeep.join("；")}`)
      );
    } catch (err) {
      showToast(`预览失败: ${err?.message || err}`, "error");
    }
  });
  const execResetBtn = makeBtn("ui-btn danger small", "确认执行重置", async () => {
    if (previewConfirmedLevel !== levelSel.value) {
      showToast("请先点击「预览影响范围」核对将删除/保留的数据", "error");
      return;
    }
    execResetBtn.disabled = true;
    try {
      const r = await post("/api/maintenance/reset/execute", {
        level: levelSel.value,
        confirm: true,
        backupFirst: backupFirstChk.checked,
        clearSessions: clearSessionsChk.checked,
        clearArtifacts: clearArtifactsChk.checked,
        clearCredentials: clearCredsChk.checked
      });
      if (r.ok) {
        showToast(`重置完成 (${r.level})，已清理 ${r.deletedPaths.length} 项`, "info");
        previewConfirmedLevel = null;
        void renderMaintenanceTab(titleEl, subEl, body, ui);
      } else {
        showToast(`重置失败: ${r.error}`, "error");
      }
    } catch (err) {
      showToast(`重置失败: ${err?.message || err}`, "error");
    } finally {
      execResetBtn.disabled = false;
    }
  });
  resetToolbar.append(previewResetBtn, execResetBtn);
  const resetSec = makeSection("恢复出厂设置", resetCard);
  resetSec.append(previewBox, resetToolbar);
  body.append(resetSec);
}

