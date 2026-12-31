/**
 * LinCode Desktop Embedded UI - 设置面板「备份与恢复」维护页 (settings-maintenance.js)
 * 全部平铺展示，零折叠隐藏；最多 2 层（主页 -> 恢复备份 / 恢复出厂设置子页）。严禁 .innerHTML =。
 */

import { el, showToast } from "./markdown.js";
import { api, post } from "./state.js";

function formatStorageBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function makeBackBtn(text, onClick) {
  const btn = el("button", "settings-subview-back", text);
  btn.type = "button";
  btn.addEventListener("click", onClick);
  return btn;
}

const RESET_LEVELS = [
  { id: "factory-plugins", title: "仅恢复原厂插件", desc: "保留配置偏好、历史会话与本地凭据", danger: false },
  { id: "default-settings", title: "恢复默认设置", desc: "重置配置偏好与插件，保留历史会话与凭据", danger: false },
  { id: "full-reset", title: "完整恢复出厂设置", desc: "恢复应用当前版本初始状态，不触碰工作区源码", danger: true }
];

function renderRestoreSubview(titleEl, subEl, body, ui, bk, onBack, onRestored) {
  const { makeBtn, makeRow, makeSection, makeSeg } = ui;
  titleEl.textContent = "恢复备份";
  subEl.textContent = "";
  body.replaceChildren();
  body.scrollTop = 0;

  body.append(makeBackBtn("返回备份与恢复", onBack));

  const infoCard = el("div", "settings-card-list");
  const title = bk.manifest
    ? `v${bk.manifest.productVersion} · ${bk.manifest.createdAt.slice(0, 16).replace("T", " ")}`
    : bk.fileName;
  const cats = Array.isArray(bk.manifest?.categories) ? bk.manifest.categories : [];
  infoCard.append(
    makeRow("备份版本", "", el("span", "settings-row-value", title)),
    makeRow("包含数据", cats.length > 0 ? cats.join("、") : "默认分类", el("span", "settings-meta-text", `${bk.manifest?.fileCount ?? 0} 项 · ${formatStorageBytes(bk.archiveBytes)}`))
  );
  body.append(makeSection("备份信息", infoCard));

  let conflictStrategy = "overwrite";
  const optCard = el("div", "settings-card-list");
  const conflictWrap = el("div", "settings-row-actions");
  const renderConflictSeg = () => {
    conflictWrap.replaceChildren(makeSeg(
      [
        { id: "overwrite", label: "覆盖现有" },
        { id: "skip", label: "跳过已有" },
        { id: "rename", label: "重命名保留" }
      ],
      conflictStrategy,
      (id) => {
        conflictStrategy = id;
        renderConflictSeg();
      }
    ));
  };
  renderConflictSeg();
  optCard.append(makeRow("冲突处理", "遇到同名文件时的处理方式", conflictWrap));

  let passInput = null;
  if (bk.manifest?.hasEncryptedCredentials) {
    passInput = document.createElement("input");
    passInput.type = "password";
    passInput.className = "ui-input";
    passInput.placeholder = "留空则不恢复凭据";
    passInput.autocomplete = "off";
    const passRow = el("div", "maint-cred-row");
    passRow.append(el("div", "settings-row-title", "凭据解密口令"), passInput);
    optCard.append(passRow);
  }
  body.append(makeSection("恢复选项", optCard));

  const toolbar = el("div", "settings-toolbar");
  const confirmBtn = makeBtn("ui-btn primary small", "确认恢复", async () => {
    confirmBtn.disabled = true;
    const pwd = passInput ? passInput.value.trim() : "";
    try {
      const preview = await post("/api/maintenance/backups/preview", {
        backupPath: bk.backupPath,
        categories: cats
      });
      if (!preview.valid || !preview.compatible) {
        showToast(`无法恢复: ${(preview.errors || []).join("；")}`, "error");
        return;
      }
      const res = await post("/api/maintenance/backups/restore", {
        backupPath: bk.backupPath,
        categories: cats,
        conflictStrategy,
        restoreCredentials: Boolean(bk.manifest?.hasEncryptedCredentials && pwd),
        ...(pwd ? { passphrase: pwd } : {})
      });
      if (res.ok) {
        showToast(`恢复完成：写入 ${res.restoredFiles.length}、跳过 ${res.skippedFiles.length}、重命名 ${res.renamedFiles.length}`, "info");
        onRestored();
      } else {
        showToast(`恢复失败${res.rolledBack ? "（已回滚）" : ""}: ${res.error}`, "error");
      }
    } catch (err) {
      showToast(`恢复失败: ${err?.message || err}`, "error");
    } finally {
      confirmBtn.disabled = false;
    }
  });
  toolbar.append(confirmBtn, makeBtn("ui-btn small", "取消", onBack));
  body.append(toolbar);
}

function renderResetSubview(titleEl, subEl, body, ui, onBack, onResetDone) {
  const { makeBtn, makeRow, makeSection, makeSwitch } = ui;
  titleEl.textContent = "恢复出厂设置";
  subEl.textContent = "";
  body.replaceChildren();
  body.scrollTop = 0;

  body.append(makeBackBtn("返回备份与恢复", onBack));

  let selectedLevel = "factory-plugins";
  let backupFirst = true;
  let clearSessions = false;
  let clearArtifacts = false;
  let clearCredentials = false;
  let previewSignature = null;

  const levelList = el("div", "reset-level-list");
  const fullResetOptions = el("div", "settings-card-list hidden");
  const previewCard = el("div", "settings-guide hidden");

  const currentSignature = () => JSON.stringify({
    level: selectedLevel,
    clearSessions: selectedLevel === "full-reset" && clearSessions,
    clearArtifacts: selectedLevel === "full-reset" && clearArtifacts,
    clearCredentials: selectedLevel === "full-reset" && clearCredentials
  });

  const execResetBtn = makeBtn("ui-btn danger small", "确认执行重置", async () => {
    if (previewSignature !== currentSignature()) {
      showToast("请先点击「预览影响」核对范围", "error");
      return;
    }
    execResetBtn.disabled = true;
    try {
      const r = await post("/api/maintenance/reset/execute", {
        level: selectedLevel,
        confirm: true,
        backupFirst,
        clearSessions: selectedLevel === "full-reset" && clearSessions,
        clearArtifacts: selectedLevel === "full-reset" && clearArtifacts,
        clearCredentials: selectedLevel === "full-reset" && clearCredentials
      });
      if (r.ok) {
        showToast(`重置完成（已清理 ${r.deletedPaths.length} 项）`, "info");
        onResetDone();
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
    previewCard.classList.add("hidden");
    fullResetOptions.classList.toggle("hidden", selectedLevel !== "full-reset");
  };

  const renderLevelCards = () => {
    levelList.replaceChildren();
    for (const lv of RESET_LEVELS) {
      const active = selectedLevel === lv.id;
      const card = makeBtn(`reset-level-card${active ? " active" : ""}${lv.danger ? " is-danger" : ""}`, "", () => {
        selectedLevel = lv.id;
        renderLevelCards();
        invalidatePreview();
      });
      const info = el("div", "settings-row-info");
      info.append(el("div", "settings-row-title", lv.title), el("div", "settings-row-desc settings-desc-wrap", lv.desc));
      card.append(info, el("span", `settings-pill${active ? (lv.danger ? " error" : " ok") : ""}`, active ? "已选" : "选择"));
      levelList.append(card);
    }
  };
  renderLevelCards();
  body.append(makeSection("重置级别", levelList));

  const optCard = el("div", "settings-card-list");
  const backupSwitchWrap = el("div", "settings-row-actions");
  const renderBackupSwitch = () => {
    backupSwitchWrap.replaceChildren(makeSwitch(backupFirst, () => {
      backupFirst = !backupFirst;
      renderBackupSwitch();
    }));
  };
  renderBackupSwitch();
  optCard.append(makeRow("操作前自动备份", "推荐开启，以便随时回退", backupSwitchWrap));

  const makeCheckRow = (label, getVal, setVal) => {
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.className = "settings-checkbox";
    chk.checked = getVal();
    chk.addEventListener("change", () => {
      setVal(chk.checked);
      invalidatePreview();
    });
    return makeRow(label, "", chk);
  };
  fullResetOptions.append(
    makeCheckRow("清理历史会话", () => clearSessions, (v) => { clearSessions = v; }),
    makeCheckRow("清理应用产物", () => clearArtifacts, (v) => { clearArtifacts = v; }),
    makeCheckRow("清理本地凭据", () => clearCredentials, (v) => { clearCredentials = v; })
  );

  const optSec = makeSection("选项", optCard);
  optSec.append(fullResetOptions);
  body.append(optSec);

  const previewResetBtn = makeBtn("ui-btn small", "预览影响", async () => {
    previewResetBtn.disabled = true;
    try {
      const p = await post("/api/maintenance/reset/preview", {
        level: selectedLevel,
        clearSessions: selectedLevel === "full-reset" && clearSessions,
        clearArtifacts: selectedLevel === "full-reset" && clearArtifacts,
        clearCredentials: selectedLevel === "full-reset" && clearCredentials
      });
      previewSignature = currentSignature();
      execResetBtn.disabled = false;
      previewCard.replaceChildren(
        el("div", "settings-guide-line", `将删除（${p.willDelete.length} 项 / ${formatStorageBytes(p.estimatedBytesToDelete)}）：${p.willDelete.slice(0, 6).join("、") || "无"}`),
        el("div", "settings-guide-line", `将恢复：${p.willRestore.join("；")}`),
        el("div", "settings-guide-line", `将保留：${p.willKeep.join("；")}`)
      );
      previewCard.classList.remove("hidden");
    } catch (err) {
      showToast(`预览失败: ${err?.message || err}`, "error");
    } finally {
      previewResetBtn.disabled = false;
    }
  });

  const toolbar = el("div", "settings-toolbar");
  toolbar.append(previewResetBtn, execResetBtn);
  body.append(toolbar, previewCard);
}

export async function renderMaintenanceTab(titleEl, subEl, body, ui) {
  const { makeBtn, makeRow, makeSection } = ui;
  titleEl.textContent = "备份与恢复";
  subEl.textContent = "";
  body.replaceChildren(el("div", "settings-empty", "正在加载…"));

  let overview;
  try {
    overview = await api("/api/maintenance/overview");
  } catch (err) {
    body.replaceChildren(el("div", "settings-empty", `加载失败: ${err?.message || err}`));
    return;
  }

  const inv = overview.inventory || { totalFiles: 0, totalBytes: 0, categories: [], hasCredentials: false };
  const categories = Array.isArray(inv.categories) ? inv.categories : [];
  const cacheCat = categories.find((c) => c.id === "cache");
  const cacheBytes = Number(cacheCat?.totalBytes) || 0;
  const selectedCats = new Set(categories.filter((c) => c.defaultInBackup).map((c) => c.id));

  const renderMain = () => {
    titleEl.textContent = "备份与恢复";
    subEl.textContent = "";
    body.replaceChildren();
    body.scrollTop = 0;

    // 1. 数据与备份（全部平铺：顶行摘要与主操作 + 2 列分类勾选网格 + 可选凭据加密行）
    const storageCard = el("div", "settings-card-list");
    const summaryDesc = cacheBytes > 0
      ? `${inv.totalFiles} 个文件 · ${formatStorageBytes(inv.totalBytes)} · 含缓存 ${formatStorageBytes(cacheBytes)} · 不影响工作区代码`
      : `${inv.totalFiles} 个文件 · ${formatStorageBytes(inv.totalBytes)} · 不影响工作区代码`;

    const encPass = document.createElement("input");
    encPass.type = "password";
    encPass.className = "ui-input";
    encPass.placeholder = "可选：输入 >=8 位口令以加密备份本地凭据";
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

    if (categories.length > 0) {
      const catGrid = el("div", "maint-cat-grid");
      for (const cat of categories) {
        const label = document.createElement("label");
        label.className = `maint-cat-item${selectedCats.has(cat.id) ? " checked" : ""}`;
        const left = el("span", "maint-cat-left");
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.className = "settings-checkbox";
        chk.checked = selectedCats.has(cat.id);
        chk.addEventListener("change", () => {
          if (chk.checked) selectedCats.add(cat.id);
          else selectedCats.delete(cat.id);
          label.classList.toggle("checked", chk.checked);
        });
        left.append(chk, el("span", "maint-cat-label", cat.label));
        label.append(left, el("span", "settings-meta-text", formatStorageBytes(cat.totalBytes)));
        catGrid.append(label);
      }
      storageCard.append(catGrid);
    }

    if (inv.hasCredentials) {
      const credRow = el("div", "maint-cred-row");
      credRow.append(el("div", "settings-row-title", "加密封装凭据"), encPass);
      storageCard.append(credRow);
    }

    body.append(makeSection("数据与备份", storageCard));

    // 2. 备份历史（平铺列表，点击恢复进入二级子页）
    const backups = Array.isArray(overview.backups) ? overview.backups : [];
    const backupCard = el("div", "settings-card-list");
    if (backups.length === 0) {
      backupCard.append(el("div", "settings-empty", "暂无本地备份，点击上方「创建备份」生成"));
    } else {
      for (const bk of backups.slice(0, 8)) {
        const title = bk.manifest
          ? `v${bk.manifest.productVersion} · ${bk.manifest.createdAt.slice(0, 16).replace("T", " ")}`
          : bk.fileName;
        const desc = bk.valid && bk.manifest
          ? `${bk.manifest.fileCount} 项 · ${formatStorageBytes(bk.archiveBytes)}${bk.manifest.hasEncryptedCredentials ? " · 含加密凭据" : ""}`
          : `校验失败: ${bk.error || "文件损坏"}`;
        const actions = el("div", "settings-row-actions");
        if (bk.valid) {
          actions.append(makeBtn("ui-btn small", "恢复", () => {
            renderRestoreSubview(
              titleEl,
              subEl,
              body,
              ui,
              bk,
              renderMain,
              () => void renderMaintenanceTab(titleEl, subEl, body, ui)
            );
          }));
        } else {
          actions.append(el("span", "settings-pill error", "已损坏"));
        }
        backupCard.append(makeRow(title, desc, actions));
      }
    }
    body.append(makeSection(`备份历史 (${backups.length})`, backupCard));

    // 3. 系统维护（诊断修复 + 原厂插件 + 出厂重置入口）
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

    maintCard.append(makeRow(
      "恢复出厂设置",
      "按级别重置插件、默认配置或应用数据，不会影响工作区源码",
      makeBtn("ui-btn small danger", "前往重置", () => {
        renderResetSubview(
          titleEl,
          subEl,
          body,
          ui,
          renderMain,
          () => void renderMaintenanceTab(titleEl, subEl, body, ui)
        );
      })
    ));

    body.append(makeSection("系统维护", maintCard));
  };

  renderMain();
}
