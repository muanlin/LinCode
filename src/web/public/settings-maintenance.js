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

function makeDisclosure(label, metaText, extraClass = "") {
  const details = document.createElement("details");
  details.className = extraClass ? `settings-disclosure ${extraClass}` : "settings-disclosure";
  const summary = document.createElement("summary");
  summary.className = "settings-disclosure-summary";
  const left = el("span", "settings-disclosure-left", label);
  const meta = el("span", "settings-disclosure-meta", metaText || "");
  summary.append(left, meta);
  details.append(summary);
  return { details, summary, meta };
}

export async function renderMaintenanceTab(titleEl, subEl, body, ui) {
  const { makeBtn, makeRow, makeSection, makeSwitch } = ui;
  titleEl.textContent = "备份与恢复";
  subEl.textContent = "仅管理应用自有数据，不影响工作区代码";
  body.replaceChildren(el("div", "settings-empty", "正在加载…"));

  let overview;
  try {
    overview = await api("/api/maintenance/overview");
  } catch (err) {
    body.replaceChildren(el("div", "settings-empty", `加载失败: ${err?.message || err}`));
    return;
  }

  body.replaceChildren();
  const inv = overview.inventory || { totalFiles: 0, totalBytes: 0, categories: [], hasCredentials: false };
  const categories = Array.isArray(inv.categories) ? inv.categories : [];
  const cacheCat = categories.find((c) => c.id === "cache");
  const cacheBytes = Number(cacheCat?.totalBytes) || 0;
  const selectedCats = new Set(categories.filter((c) => c.defaultInBackup).map((c) => c.id));

  // 1. 数据与备份（单行摘要 + 主操作，分类与凭据加密收入折叠区）
  const storageCard = el("div", "settings-card-list");
  const summaryDesc = cacheBytes > 0
    ? `${inv.totalFiles} 个文件 · ${formatStorageBytes(inv.totalBytes)} · 含缓存 ${formatStorageBytes(cacheBytes)}`
    : `${inv.totalFiles} 个文件 · ${formatStorageBytes(inv.totalBytes)}`;
  const encPass = document.createElement("input");
  encPass.type = "password";
  encPass.className = "ui-input";
  encPass.placeholder = "输入 >=8 位口令（可选）";
  encPass.autocomplete = "new-password";

  const cleanBtn = makeBtn("ui-btn small", "清理缓存", async () => {
    cleanBtn.disabled = true;
    try {
      const res = await post("/api/maintenance/clean", { categories: ["cache"] });
      showToast(`已清理 ${res.deletedFiles} 个缓存文件，释放 ${formatStorageBytes(res.freedBytes)}`, "info");
      void renderMaintenanceTab(titleEl, subEl, body, ui);
    } catch (err) {
      showToast(`清理失败: ${err?.message || err}`, "error");
      cleanBtn.disabled = false;
    }
  });
  cleanBtn.disabled = cacheBytes === 0;

  const backupBtn = makeBtn("ui-btn primary small", "创建备份", async () => {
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
      showToast(`已创建备份（${res.manifest?.fileCount ?? 0} 个文件）`, "info");
      void renderMaintenanceTab(titleEl, subEl, body, ui);
    } catch (err) {
      showToast(`备份失败: ${err?.message || err}`, "error");
      backupBtn.disabled = false;
    }
  });

  const mainActions = el("div", "settings-row-actions");
  mainActions.append(cleanBtn, backupBtn);
  storageCard.append(makeRow("应用数据", summaryDesc, mainActions));

  const dataSec = makeSection("数据与备份", storageCard);

  const scopeDisc = makeDisclosure("自定义备份范围", "");
  const syncScopeMeta = () => {
    const hasPwd = inv.hasCredentials && encPass.value.trim().length > 0;
    scopeDisc.meta.textContent = hasPwd ? `已选 ${selectedCats.size} 项 · 含凭据` : `已选 ${selectedCats.size} 项`;
  };
  syncScopeMeta();

  const scopeBody = el("div", "settings-disclosure-body flush");
  for (const cat of categories) {
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.className = "settings-checkbox";
    chk.checked = selectedCats.has(cat.id);
    chk.addEventListener("change", () => {
      if (chk.checked) selectedCats.add(cat.id);
      else selectedCats.delete(cat.id);
      syncScopeMeta();
    });
    const right = el("div", "settings-row-actions");
    right.append(el("span", "settings-meta-text", `${cat.fileCount} 项 · ${formatStorageBytes(cat.totalBytes)}`), chk);
    scopeBody.append(makeRow(cat.label, "", right));
  }
  if (inv.hasCredentials) {
    encPass.addEventListener("input", syncScopeMeta);
    const credRow = el("div", "settings-disclosure-foot");
    credRow.append(el("div", "settings-row-title", "加密封装本地凭据"));
    credRow.append(encPass);
    scopeBody.append(credRow);
  }
  scopeDisc.details.append(scopeBody);
  dataSec.append(scopeDisc.details);
  body.append(dataSec);

  // 2. 备份历史（每条备份独立行内确认恢复，不依赖区块 1 状态）
  const backups = Array.isArray(overview.backups) ? overview.backups : [];
  const backupCard = el("div", "settings-card-list");
  if (backups.length === 0) {
    backupCard.append(el("div", "settings-empty", "暂无本地备份，点击上方「创建备份」生成"));
  } else {
    let activeRestorePanel = null;
    for (const bk of backups.slice(0, 8)) {
      const title = bk.manifest
        ? `v${bk.manifest.productVersion} · ${bk.manifest.createdAt.slice(0, 16).replace("T", " ")}`
        : bk.fileName;
      const desc = bk.valid && bk.manifest
        ? `${bk.manifest.fileCount} 项 · ${formatStorageBytes(bk.archiveBytes)}${bk.manifest.hasEncryptedCredentials ? " · 含加密凭据" : ""}`
        : `校验失败: ${bk.error || "文件损坏"}`;
      const actions = el("div", "settings-row-actions");

      let inlinePanel = null;
      if (bk.valid) {
        const restoreBtn = makeBtn("ui-btn small", "恢复", () => {
          if (!inlinePanel) return;
          const willOpen = inlinePanel.classList.contains("hidden");
          if (activeRestorePanel && activeRestorePanel !== inlinePanel) {
            activeRestorePanel.classList.add("hidden");
          }
          inlinePanel.classList.toggle("hidden", !willOpen);
          activeRestorePanel = willOpen ? inlinePanel : null;
        });
        actions.append(restoreBtn);

        inlinePanel = el("div", "settings-inline-panel hidden");
        const rowControls = el("div", "settings-inline-row");
        const conflictSel = document.createElement("select");
        conflictSel.className = "settings-select";
        for (const [val, label] of [
          ["overwrite", "覆盖现有"],
          ["skip", "跳过已有"],
          ["rename", "重命名保留"]
        ]) {
          const o = document.createElement("option");
          o.value = val;
          o.textContent = label;
          conflictSel.append(o);
        }
        rowControls.append(conflictSel);

        let restorePassInput = null;
        if (bk.manifest?.hasEncryptedCredentials) {
          restorePassInput = document.createElement("input");
          restorePassInput.type = "password";
          restorePassInput.className = "ui-input";
          restorePassInput.placeholder = "口令（留空则不恢复凭据）";
          restorePassInput.autocomplete = "off";
          rowControls.append(restorePassInput);
        }

        const confirmRestoreBtn = makeBtn("ui-btn primary small", "确认恢复", async () => {
          confirmRestoreBtn.disabled = true;
          const restoreCats = Array.isArray(bk.manifest?.categories) && bk.manifest.categories.length > 0
            ? bk.manifest.categories
            : [...selectedCats];
          const pwd = restorePassInput ? restorePassInput.value.trim() : "";
          try {
            const preview = await post("/api/maintenance/backups/preview", {
              backupPath: bk.backupPath,
              categories: restoreCats
            });
            if (!preview.valid || !preview.compatible) {
              showToast(`无法恢复: ${(preview.errors || []).join("；")}`, "error");
              return;
            }
            const res = await post("/api/maintenance/backups/restore", {
              backupPath: bk.backupPath,
              categories: restoreCats,
              conflictStrategy: conflictSel.value,
              restoreCredentials: Boolean(bk.manifest?.hasEncryptedCredentials && pwd),
              ...(pwd ? { passphrase: pwd } : {})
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
            confirmRestoreBtn.disabled = false;
          }
        });
        const cancelRestoreBtn = makeBtn("ui-btn small", "取消", () => {
          inlinePanel?.classList.add("hidden");
          if (activeRestorePanel === inlinePanel) activeRestorePanel = null;
        });
        rowControls.append(confirmRestoreBtn, cancelRestoreBtn);
        inlinePanel.append(rowControls);
      } else {
        actions.append(el("span", "settings-pill error", "已损坏"));
      }

      backupCard.append(makeRow(title, desc, actions));
      if (inlinePanel) backupCard.append(inlinePanel);
    }
  }
  body.append(makeSection(`备份历史 (${backups.length})`, backupCard));

  // 3. 维护与重置（诊断修复 + 原厂插件 + 折叠高风险重置）
  const maintCard = el("div", "settings-card-list");
  const diagPanel = el("div", "settings-inline-panel hidden");
  const diagActions = el("div", "settings-row-actions");
  const diagBtn = makeBtn("ui-btn small", "诊断", async () => {
    diagBtn.disabled = true;
    try {
      const d = await api("/api/maintenance/diagnose");
      diagPanel.replaceChildren();
      for (const c of d.checks || []) {
        const icon = c.status === "ok" ? "✓" : c.status === "warn" ? "!" : "✗";
        const row = el("div", "settings-diag-row");
        row.append(
          el("span", `settings-diag-badge ${c.status}`, icon),
          el("span", "settings-diag-label", c.label),
          el("span", "", c.detail)
        );
        diagPanel.append(row);
      }
      if ((d.plan || []).length > 0) {
        const planRow = el("div", "settings-diag-row");
        planRow.append(el("span", "settings-diag-label", `待修复 (${d.plan.length})：`), el("span", "", d.plan.map((p) => p.title).join("；")));
        diagPanel.append(planRow);
      }
      diagPanel.classList.remove("hidden");
    } catch (err) {
      showToast(`诊断失败: ${err?.message || err}`, "error");
    } finally {
      diagBtn.disabled = false;
    }
  });
  const fixBtn = makeBtn("ui-btn small", "备份并修复", async () => {
    fixBtn.disabled = true;
    try {
      const r = await post("/api/maintenance/repair", { createBackupFirst: true });
      showToast(r.after?.canBootNormally ? `修复完成（执行 ${r.actions?.length ?? 0} 项）` : "部分问题需人工处理", r.ok ? "info" : "error");
      void renderMaintenanceTab(titleEl, subEl, body, ui);
    } catch (err) {
      showToast(`修复失败: ${err?.message || err}`, "error");
      fixBtn.disabled = false;
    }
  });
  diagActions.append(diagBtn, fixBtn);
  maintCard.append(makeRow("系统诊断与修复", "检查配置、插件与状态目录完整性", diagActions), diagPanel);

  const fpList = overview.factoryPlugins || [];
  const modifiedPlugins = fpList.filter((p) => p.status !== "factory");
  if (modifiedPlugins.length === 0) {
    maintCard.append(makeRow(
      "原厂插件",
      `${fpList.length} 个官方插件均为当前版本原厂状态`,
      el("span", "settings-pill ok", "正常")
    ));
  } else {
    maintCard.append(makeRow(
      "原厂插件",
      `${modifiedPlugins.length} 个官方插件被禁用或覆盖`,
      makeBtn("ui-btn small", "恢复全部", async () => {
        try {
          const res = await post("/api/maintenance/factory-plugins", { all: true });
          showToast(res.restoredPlugins?.length ? `已恢复 ${res.restoredPlugins.length} 个原厂插件` : "已全部处于原厂状态", "info");
          void renderMaintenanceTab(titleEl, subEl, body, ui);
        } catch (err) {
          showToast(`恢复失败: ${err?.message || err}`, "error");
        }
      })
    ));
    for (const item of modifiedPlugins) {
      maintCard.append(makeRow(
        item.pluginId,
        item.shadowedByLocalFile ? `被本地文件覆盖：${item.shadowedByLocalFile}` : `状态：${item.status}`,
        makeBtn("ui-btn small", "恢复", async () => {
          try {
            await post("/api/maintenance/factory-plugins", { pluginId: item.pluginId });
            showToast(`已恢复原厂插件 ${item.pluginId}`, "info");
            void renderMaintenanceTab(titleEl, subEl, body, ui);
          } catch (err) {
            showToast(`恢复失败: ${err?.message || err}`, "error");
          }
        })
      ));
    }
  }

  const maintSec = makeSection("维护与重置", maintCard);

  // 高风险出厂重置默认折叠
  const resetDisc = makeDisclosure("恢复出厂设置", "需先预览影响范围", "danger");
  const resetBody = el("div", "settings-disclosure-body flush");

  const levelSel = document.createElement("select");
  levelSel.className = "settings-select";
  for (const [val, label] of [
    ["factory-plugins", "仅恢复原厂插件"],
    ["default-settings", "恢复默认设置"],
    ["full-reset", "完整恢复出厂设置"]
  ]) {
    const o = document.createElement("option");
    o.value = val;
    o.textContent = label;
    levelSel.append(o);
  }

  let backupFirst = true;
  const backupSwitchWrap = el("div", "settings-row-actions");
  const renderBackupSwitch = () => {
    backupSwitchWrap.replaceChildren(makeSwitch(backupFirst, () => {
      backupFirst = !backupFirst;
      renderBackupSwitch();
    }));
  };
  renderBackupSwitch();

  const clearSessionsChk = document.createElement("input");
  clearSessionsChk.type = "checkbox";
  clearSessionsChk.className = "settings-checkbox";
  const clearArtifactsChk = document.createElement("input");
  clearArtifactsChk.type = "checkbox";
  clearArtifactsChk.className = "settings-checkbox";
  const clearCredsChk = document.createElement("input");
  clearCredsChk.type = "checkbox";
  clearCredsChk.className = "settings-checkbox";

  const fullResetOptions = el("div", "settings-inline-panel hidden");
  fullResetOptions.append(
    makeRow("清理历史会话", "", clearSessionsChk),
    makeRow("清理应用产物", "", clearArtifactsChk),
    makeRow("清理本地凭据", "", clearCredsChk)
  );

  const previewPanel = el("div", "settings-inline-panel hidden");
  let previewSignature = null;
  const currentSignature = () => JSON.stringify({
    level: levelSel.value,
    clearSessions: levelSel.value === "full-reset" && clearSessionsChk.checked,
    clearArtifacts: levelSel.value === "full-reset" && clearArtifactsChk.checked,
    clearCredentials: levelSel.value === "full-reset" && clearCredsChk.checked
  });

  const execResetBtn = makeBtn("ui-btn danger small", "确认执行重置", async () => {
    if (previewSignature !== currentSignature()) {
      showToast("请先点击「预览影响」核对范围", "error");
      return;
    }
    execResetBtn.disabled = true;
    try {
      const r = await post("/api/maintenance/reset/execute", {
        level: levelSel.value,
        confirm: true,
        backupFirst,
        clearSessions: levelSel.value === "full-reset" && clearSessionsChk.checked,
        clearArtifacts: levelSel.value === "full-reset" && clearArtifactsChk.checked,
        clearCredentials: levelSel.value === "full-reset" && clearCredsChk.checked
      });
      if (r.ok) {
        showToast(`重置完成（已清理 ${r.deletedPaths.length} 项）`, "info");
        previewSignature = null;
        void renderMaintenanceTab(titleEl, subEl, body, ui);
      } else {
        showToast(`重置失败: ${r.error}`, "error");
        execResetBtn.disabled = false;
      }
    } catch (err) {
      showToast(`重置失败: ${err?.message || err}`, "error");
      execResetBtn.disabled = false;
    }
  });
  execResetBtn.disabled = true;

  const invalidatePreview = () => {
    previewSignature = null;
    execResetBtn.disabled = true;
    previewPanel.classList.add("hidden");
    fullResetOptions.classList.toggle("hidden", levelSel.value !== "full-reset");
  };
  levelSel.addEventListener("change", invalidatePreview);
  clearSessionsChk.addEventListener("change", invalidatePreview);
  clearArtifactsChk.addEventListener("change", invalidatePreview);
  clearCredsChk.addEventListener("change", invalidatePreview);

  const previewResetBtn = makeBtn("ui-btn small", "预览影响", async () => {
    previewResetBtn.disabled = true;
    try {
      const p = await post("/api/maintenance/reset/preview", {
        level: levelSel.value,
        clearSessions: levelSel.value === "full-reset" && clearSessionsChk.checked,
        clearArtifacts: levelSel.value === "full-reset" && clearArtifactsChk.checked,
        clearCredentials: levelSel.value === "full-reset" && clearCredsChk.checked
      });
      previewSignature = currentSignature();
      execResetBtn.disabled = false;
      previewPanel.replaceChildren(
        el("div", "settings-guide-line", `将删除（${p.willDelete.length} 项 / ${formatStorageBytes(p.estimatedBytesToDelete)}）：${p.willDelete.slice(0, 6).join("、") || "无"}`),
        el("div", "settings-guide-line", `将恢复：${p.willRestore.join("；")}`),
        el("div", "settings-guide-line", `将保留：${p.willKeep.join("；")}`)
      );
      previewPanel.classList.remove("hidden");
    } catch (err) {
      showToast(`预览失败: ${err?.message || err}`, "error");
    } finally {
      previewResetBtn.disabled = false;
    }
  });

  const resetFoot = el("div", "settings-disclosure-foot");
  const resetToolbar = el("div", "settings-toolbar");
  resetToolbar.append(previewResetBtn, execResetBtn);
  resetFoot.append(resetToolbar);

  resetBody.append(
    makeRow("重置级别", "不会删除工作区源码", levelSel),
    makeRow("操作前自动备份", "", backupSwitchWrap),
    fullResetOptions,
    previewPanel,
    resetFoot
  );
  resetDisc.details.append(resetBody);
  maintSec.append(resetDisc.details);
  body.append(maintSec);
}
