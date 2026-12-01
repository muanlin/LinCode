/**
 * LinCode P16 Web 工作台前端逻辑（原生 ESM，零依赖）。
 *
 * 安全约束：所有模型输出、工具参数、文件路径与 Diff 一律通过
 * textContent / createElement 渲染，严禁对不可信内容拼接 innerHTML，
 * 防止 Prompt Injection / 恶意文件内容触发 XSS 窃取 Bearer Token。
 */

// ── 令牌管理：读取 URL hash 后立即抹除地址栏 ─────────────────────
const TOKEN_KEY = "lincode-web-token";

function readHashToken() {
  const match = /[#&]token=([A-Za-z0-9]+)/.exec(location.hash);
  if (match) {
    sessionStorage.setItem(TOKEN_KEY, match[1]);
    history.replaceState(null, "", "/");
  }
  return sessionStorage.getItem(TOKEN_KEY) ?? "";
}

let token = readHashToken();

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showToast(message, kind = "ok") {
  const container = $("toast-container");
  if (!container) return;
  const item = el("div", `toast ${kind}`, message);
  container.append(item);
  setTimeout(() => {
    item.remove();
  }, 2600);
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const prev = btn.textContent;
      btn.textContent = "已复制";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1200);
    }
    showToast("已复制到剪贴板", "ok");
  } catch {
    showToast("复制失败，请手动选中文本", "error");
  }
}

// ── REST 封装 ────────────────────────────────────────────────────
async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {})
    }
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 空响应体 */
  }
  if (!res.ok) {
    const message = data && typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return data;
}

function post(path, body) {
  return api(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
}

function setStatus(text) {
  $("status-line").textContent = text;
}

function renderTokenUsage(usage) {
  const pill = $("token-usage-pill");
  if (!pill) return;
  if (!usage || typeof usage.totalTokens !== "number") {
    pill.classList.add("hidden");
    return;
  }
  pill.textContent = `Tokens: ${usage.totalTokens} (${usage.promptTokens}/${usage.completionTokens})`;
  pill.classList.remove("hidden");
}

// ── 全局状态 ─────────────────────────────────────────────────────
const state = {
  sessionId: "",
  mode: null,
  permissionMode: null,
  isRunning: false,
  models: [],
  currentModel: null,
  sessions: [],
  eventSource: null,
  reconnectTimer: null,
  currentApproval: null,
  approvalDeadline: 0,
  approvalTicker: null,
  stepBubbles: new Map(), // step -> 助手气泡正文节点
  toolCards: new Map() // callId -> { statusNode, outputNode }
};

// ── 顶栏渲染 ─────────────────────────────────────────────────────
function renderMode() {
  document.body.classList.toggle("mode-plan", state.mode === "plan");
  document.body.classList.toggle("mode-build", state.mode === "build");
  const modeText = state.mode === "plan" ? "Plan" : state.mode === "build" ? "Build" : "--";
  $("mode-label").textContent = modeText;
  const headerChip = $("header-mode-chip");
  if (headerChip) headerChip.textContent = modeText;
}

function renderPermission() {
  if (state.permissionMode) $("permission-select").value = state.permissionMode;
}

function renderModels() {
  const select = $("model-select");
  select.replaceChildren();
  if (state.models.length === 0) {
    const opt = el("option", "", state.currentModel ? state.currentModel.name : "未装配模型切换");
    opt.value = "";
    select.append(opt);
    select.disabled = true;
    return;
  }
  select.disabled = false;
  for (const entry of state.models) {
    const opt = el("option", "", `${entry.displayName}${entry.configured ? "" : "（未配置）"}`);
    opt.value = entry.id;
    if (entry.active) opt.selected = true;
    select.append(opt);
  }
}

function setConnection(online) {
  $("conn-dot").classList.toggle("online", online);
  $("conn-dot").classList.toggle("offline", !online);
  $("conn-text").textContent = online ? "已连接" : "重连中…";
}

// ── 安全 DOM Markdown 渲染（零 innerHTML） ───────────────────────
function appendInlineFormatted(parent, text) {
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const raw = match[0];
    if (raw.startsWith("`")) {
      parent.append(el("code", "md-code-inline", raw.slice(1, -1)));
    } else {
      parent.append(el("strong", "", raw.slice(2, -2)));
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

function appendTextBlock(container, text) {
  const lines = text.split("\n");
  let listEl = null;
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    const p = el("p", "md-p");
    appendInlineFormatted(p, paraLines.join("\n"));
    container.append(p);
    paraLines = [];
  };
  const flushList = () => {
    if (listEl) {
      container.append(listEl);
      listEl = null;
    }
  };

  for (const line of lines) {
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushPara();
      flushList();
      const level = headingMatch[1].length;
      const h = el("div", `md-h md-h${level}`);
      appendInlineFormatted(h, headingMatch[2]);
      container.append(h);
      continue;
    }
    const listMatch = /^\s*[-*]\s+(.+)$/.exec(line);
    if (listMatch) {
      flushPara();
      if (!listEl) listEl = el("ul", "md-ul");
      const li = el("li");
      appendInlineFormatted(li, listMatch[1]);
      listEl.append(li);
      continue;
    }
    if (line.trim() === "") {
      flushPara();
      flushList();
      continue;
    }
    flushList();
    paraLines.push(line);
  }
  flushPara();
  flushList();
}

function renderSafeMarkdown(container, text) {
  container.replaceChildren();
  container.classList.add("md-body");
  if (!text) return;

  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendTextBlock(container, text.slice(lastIndex, match.index));
    }
    const lang = match[1].trim() || "text";
    const codeText = match[2].replace(/\n$/, "");
    const block = el("div", "md-code-block");
    const head = el("div", "md-code-head");
    head.append(el("span", "", lang));
    const copyBtn = el("button", "btn small", "复制");
    copyBtn.addEventListener("click", () => copyText(codeText, copyBtn));
    head.append(copyBtn);
    block.append(head);
    block.append(el("pre", "md-code-pre", codeText));
    container.append(block);
    lastIndex = fenceRe.lastIndex;
  }
  if (lastIndex < text.length) {
    appendTextBlock(container, text.slice(lastIndex));
  }
}

// ── 对话时间线与欢迎状态 ─────────────────────────────────────────
function scrollTimeline() {
  const t = $("timeline");
  t.scrollTop = t.scrollHeight;
}

function clearWelcomeCard() {
  const card = $("timeline").querySelector(".welcome-card");
  if (card) card.remove();
}

function createLinCodeLogoSvg(className) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 49 8");
  svg.setAttribute("class", className);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "LinCode");

  const linGlyphs = [
    ["MM....", "MM....", "MM....", "MM....", "MM....", "MM....", "MMSSSS", "MMMMMM"],
    ["MMMMMM", "SSMMSS", "..MM..", "..MM..", "..MM..", "..MM..", "SSMMSS", "MMMMMM"],
    ["MM..MM", "MMM.MM", "MMMMMM", "MM.MMM", "MM..MM", "MM..MM", "MM..MM", "MM..MM"]
  ];
  const codeGlyphs = [
    ["MMMMMM", "MMSSSS", "MM....", "MM....", "MM....", "MM....", "MMSSSS", "MMMMMM"],
    ["MMMMMM", "MMSSMM", "MM..MM", "MM..MM", "MM..MM", "MM..MM", "MMSSMM", "MMMMMM"],
    ["MMMMM.", "MMSSMM", "MM..MM", "MM..MM", "MM..MM", "MM..MM", "MMSSMM", "MMMMM."],
    ["MMMMMM", "MMSSSS", "MM....", "MMMMM.", "MMSSSS", "MM....", "MMSSSS", "MMMMMM"]
  ];

  const drawGroup = (glyphs, startX, mainColor) => {
    let offsetX = startX;
    for (const bitmap of glyphs) {
      for (let y = 0; y < bitmap.length; y++) {
        const row = bitmap[y];
        for (let x = 0; x < row.length; x++) {
          const ch = row[x];
          if (ch !== "M" && ch !== "S") continue;
          const rect = document.createElementNS(ns, "rect");
          rect.setAttribute("x", String(offsetX + x));
          rect.setAttribute("y", String(y));
          rect.setAttribute("width", "1");
          rect.setAttribute("height", "1");
          rect.setAttribute("fill", ch === "M" ? mainColor : "#46464f");
          svg.append(rect);
        }
      }
      offsetX += 7;
    }
  };

  drawGroup(linGlyphs, 0, "#94949c");
  drawGroup(codeGlyphs, 22, "#f4f4f6");
  return svg;
}

function renderWelcomeState() {
  const timeline = $("timeline");
  if (timeline.children.length > 0) return;
  const card = el("div", "welcome-card");
  card.append(createLinCodeLogoSvg("lincode-logo-hero"));
  card.append(el("h2", "", "欢迎使用 LinCode Web 工作台"));
  card.append(el("p", "", "支持 Plan 只读分析与 Build 受控构建，所有工具调用与文件变更均受策略保护。"));
  const chips = el("div", "prompt-chips");
  const presets = [
    "列出当前工作区目录结构",
    "总结项目架构与核心插件",
    "运行测试并检查类型状态"
  ];
  for (const text of presets) {
    const btn = el("button", "prompt-chip", text);
    btn.addEventListener("click", () => {
      $("chat-input").value = text;
      $("chat-input").focus();
      autoResizeInput();
    });
    chips.append(btn);
  }
  card.append(chips);
  timeline.append(card);
}

function appendMessage(role, content) {
  clearWelcomeCard();
  const wrap = el("div", `msg ${role}`);
  wrap.append(el("div", "msg-role", role === "user" ? "你" : role === "assistant" ? "LinCode" : ""));
  const body = el("div", "msg-content");
  if (role === "assistant") {
    body.dataset.raw = content;
    renderSafeMarkdown(body, content);
  } else {
    body.textContent = content;
  }
  wrap.append(body);
  $("timeline").append(wrap);
  scrollTimeline();
  return body;
}

function appendNote(text, kind = "") {
  clearWelcomeCard();
  const cls = kind ? `msg system-note ${kind}` : "msg system-note";
  $("timeline").append(el("div", cls, text));
  scrollTimeline();
}

function formatToolArgs(raw) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function renderHistory(messages) {
  $("timeline").replaceChildren();
  state.stepBubbles.clear();
  state.toolCards.clear();
  for (const m of messages) {
    if (m.role === "user") {
      appendMessage("user", m.content);
    } else if (m.role === "assistant") {
      if (m.content) appendMessage("assistant", m.content);
      for (const call of m.toolCalls ?? []) {
        appendToolCard(call.id, call.name, call.rawArguments);
      }
    } else if (m.role === "tool") {
      const card = state.toolCards.get(m.toolCallId);
      if (card) {
        card.outputNode.textContent = m.content;
        const failed = m.content.startsWith("错误") || m.content.startsWith("策略拒绝");
        card.statusNode.textContent = failed ? "失败" : "完成";
        card.statusNode.className = `tool-status ${failed ? "fail" : "ok"}`;
      } else {
        appendNote(`[工具结果] ${m.content.slice(0, 120)}`);
      }
    }
  }
  if ($("timeline").children.length === 0) {
    renderWelcomeState();
  }
}

function appendToolCard(callId, name, rawArguments) {
  clearWelcomeCard();
  const card = el("details", "tool-card");
  const summary = el("summary");
  summary.append(el("span", "tool-prefix", ">_"));
  summary.append(el("span", "tool-name", name));
  summary.append(el("span", "tool-dot", "·"));
  const statusNode = el("span", "tool-status running", "执行中…");
  summary.append(statusNode);
  card.append(summary);

  const argsHead = el("div", "tool-section-head");
  argsHead.append(el("span", "", "参数"));
  card.append(argsHead);
  card.append(el("pre", "tool-args", formatToolArgs(rawArguments)));

  const outHead = el("div", "tool-section-head");
  outHead.append(el("span", "", "输出"));
  const outputNode = el("pre", "tool-output", "");
  const copyBtn = el("button", "btn small", "复制");
  copyBtn.addEventListener("click", () => copyText(outputNode.textContent ?? "", copyBtn));
  outHead.append(copyBtn);
  card.append(outHead);
  card.append(outputNode);

  $("timeline").append(card);
  state.toolCards.set(callId, { statusNode, outputNode });
  scrollTimeline();
}

function setRunning(running) {
  state.isRunning = running;
  const btn = $("send-btn");
  btn.textContent = running ? "■" : "↑";
  btn.classList.toggle("running", running);
}

function openWorkspaceTab(tabName) {
  if (!tabName) return;
  document.body.classList.remove("collapse-right");
  for (const t of document.querySelectorAll(".tab")) t.classList.remove("active");
  for (const b of document.querySelectorAll(".tab-body")) b.classList.remove("active");
  document.querySelector(`.tab[data-tab="${tabName}"]`)?.classList.add("active");
  $(`tab-${tabName}`)?.classList.add("active");
  if (tabName === "trajectory") refreshTrajectory();
  if (tabName === "subagents") refreshSubagents();
  if (tabName === "plugins") refreshPlugins();
}

// ── 右栏：任务计划 ───────────────────────────────────────────────
function renderPlan(plan) {
  const body = $("tab-plan");
  body.replaceChildren();
  if (!plan || !plan.steps || plan.steps.length === 0) {
    const empty = el("div", "empty-hint");
    empty.append(el("div", "launcher-hero-icon", "◈"));
    empty.append(el("div", "", "暂无任务计划"));
    empty.append(el("div", "launcher-card-sub", "执行多步任务时，Agent 会自动同步计划步骤与进度"));
    body.append(empty);
    return;
  }
  if (plan.goal) body.append(el("div", "plan-goal", plan.goal));
  const done = plan.steps.filter((s) => s.status === "done").length;
  const track = el("div", "progress-track");
  const fill = el("div", "progress-fill");
  fill.style.width = `${Math.round((done / plan.steps.length) * 100)}%`;
  track.append(fill);
  body.append(track);
  for (const step of plan.steps) {
    const row = el("div", "step-item");
    row.append(el("span", `step-badge ${step.status}`, step.status));
    row.append(el("span", "step-title", step.title));
    body.append(row);
  }
}

// ── 右栏：文件变更 Diff ──────────────────────────────────────────
function renderDiffLines(container, lines) {
  container.replaceChildren();
  for (const line of lines) {
    let cls = "diff-line";
    if (line.startsWith("+")) cls += " add";
    else if (line.startsWith("-")) cls += " del";
    else if (line.startsWith("@@")) cls += " hunk";
    container.append(el("span", cls, line));
  }
}

function renderDiffs(diffs) {
  const body = $("tab-diffs");
  body.replaceChildren();
  const reviewBtn = $("review-diffs-btn");
  const reviewText = $("review-diffs-text");
  if (!diffs || diffs.length === 0) {
    if (reviewBtn) reviewBtn.classList.add("hidden");
    body.append(el("div", "empty-hint", "本会话暂无文件变更"));
    return;
  }
  const totalAdd = diffs.reduce((sum, d) => sum + (d.addedLines ?? 0), 0);
  const totalDel = diffs.reduce((sum, d) => sum + (d.removedLines ?? 0), 0);
  if (reviewBtn && reviewText) {
    reviewText.textContent = `${diffs.length} files changed +${totalAdd} -${totalDel}`;
    reviewBtn.classList.remove("hidden");
  }
  for (const record of diffs) {
    const details = el("details", "diff-record");
    const summary = el("summary");
    summary.append(el("span", "diff-path", record.path));
    summary.append(el("span", "diff-stat-add", `+${record.addedLines}`));
    summary.append(el("span", "diff-stat-del", `-${record.removedLines}`));
    details.append(summary);
    const view = el("pre", "diff-view");
    renderDiffLines(view, record.diffLines ?? []);
    details.append(view);
    body.append(details);
  }
}

// ── 右栏 & 中央子视图：执行轨迹 ──────────────────────────────────
function renderTrajectoryInto(body, data) {
  if (!body) return;
  body.replaceChildren();
  if (!data.turns || data.turns.length === 0) {
    body.append(el("div", "empty-hint", "暂无执行轨迹"));
    return;
  }
  for (const turn of data.turns) {
    const card = el("div", "record-card");
    const title = el("div", "record-title");
    title.append(el("span", "", `回合 #${turn.turnIndex}`));
    title.append(el("span", "spacer"));
    title.append(el("span", `status-chip ${turn.status}`, turn.status));
    card.append(title);
    card.append(el("div", "record-sub", turn.userInput.slice(0, 100)));
    for (const step of turn.steps) {
      const usage = step.usage
        ? `tokens ${step.usage.totalTokens}（prompt ${step.usage.promptTokens} / completion ${step.usage.completionTokens}）`
        : "无用量信息";
      card.append(el("div", "record-sub", `step ${step.step}: ${usage}，工具 ${step.tools.length} 次`));
      for (const tool of step.tools) {
        const policy = tool.policy ? ` [${tool.policy.decision}]` : "";
        card.append(el("div", "record-sub", `  >_ ${tool.name}${policy}`));
      }
    }
    body.append(card);
  }
}

async function refreshTrajectory() {
  const body = $("tab-trajectory");
  const stageBody = $("stage-trajectory-view");
  try {
    const data = await api("/api/trajectory");
    renderTrajectoryInto(body, data);
    if (stageBody && !stageBody.classList.contains("hidden")) {
      renderTrajectoryInto(stageBody, data);
    }
  } catch (err) {
    body.replaceChildren(el("div", "empty-hint", `轨迹加载失败: ${err.message}`));
  }
}

async function refreshStageTrajectory() {
  const stageBody = $("stage-trajectory-view");
  if (!stageBody) return;
  try {
    const data = await api("/api/trajectory");
    renderTrajectoryInto(stageBody, data);
  } catch (err) {
    stageBody.replaceChildren(el("div", "empty-hint", `轨迹加载失败: ${err.message}`));
  }
}

// ── 右栏：子代理 ─────────────────────────────────────────────────
function renderSubagents(runs) {
  const body = $("tab-subagents");
  body.replaceChildren();
  if (!runs || runs.length === 0) {
    body.append(el("div", "empty-hint", "暂无子代理运行记录"));
    return;
  }
  for (const run of runs) {
    const card = el("div", "record-card");
    const title = el("div", "record-title");
    title.append(el("span", "", run.role || run.runId.slice(0, 8)));
    title.append(el("span", "spacer"));
    title.append(el("span", `status-chip ${run.status}`, run.status));
    card.append(title);
    card.append(el("div", "record-sub", run.task.slice(0, 120)));
    card.append(
      el("div", "record-sub", `后端 ${run.backend} · 深度 ${run.depth} · steps ${run.steps} · 工具 ${run.toolCallsExecuted}`)
    );
    if (run.status === "running" || run.status === "queued") {
      const cancel = el("button", "btn small danger", "取消");
      cancel.addEventListener("click", async () => {
        try {
          await post(`/api/subagents/${encodeURIComponent(run.runId)}/cancel`);
          await refreshSubagents();
        } catch (err) {
          setStatus(`取消子代理失败: ${err.message}`);
        }
      });
      card.append(cancel);
    }
    body.append(card);
  }
}

async function refreshSubagents() {
  try {
    const data = await api("/api/subagents");
    renderSubagents(data.runs);
  } catch {
    /* 未装配时静默 */
  }
}

// ── 右栏：插件管理（按来源分组） ─────────────────────────────────
function renderPlugins(plugins) {
  const body = $("tab-plugins");
  body.replaceChildren();
  if (!plugins || plugins.length === 0) {
    body.append(el("div", "empty-hint", "未装配插件管理服务"));
    return;
  }

  const groups = [
    { key: "discovered", label: "本地发现 (.lincode/plugins)" },
    { key: "package", label: "npm 包插件" },
    { key: "configured", label: "显式配置插件" },
    { key: "builtin", label: "内置插件" }
  ];

  for (const group of groups) {
    const items = plugins.filter((p) => p.source === group.key);
    if (items.length === 0) continue;
    body.append(el("div", "group-header", `${group.label} (${items.length})`));

    for (const plugin of items) {
      const card = el("div", "record-card");
      const title = el("div", "record-title");
      title.append(el("span", "", plugin.id));
      title.append(el("span", "spacer"));
      title.append(el("span", `status-chip ${plugin.state}`, plugin.state));
      card.append(title);
      const tierText = plugin.permissionTier ? ` · ${plugin.permissionTier}` : "";
      card.append(el("div", "record-sub", `v${plugin.version} · ${plugin.source}${tierText}`));
      if (plugin.error) card.append(el("div", "record-sub error-text", plugin.error));
      const actions = el("div", "session-actions");
      const toggle = el("button", "btn small", plugin.enabled ? "禁用" : "启用");
      toggle.disabled = plugin.protected === true;
      toggle.addEventListener("click", async () => {
        try {
          await post(`/api/plugins/${encodeURIComponent(plugin.id)}/toggle`, { enabled: !plugin.enabled });
          showToast(`已${plugin.enabled ? "禁用" : "启用"}插件 ${plugin.id}`);
          await refreshPlugins();
        } catch (err) {
          showToast(`插件开关失败: ${err.message}`, "error");
        }
      });
      const reload = el("button", "btn small", "热重载");
      reload.addEventListener("click", async () => {
        try {
          await post(`/api/plugins/${encodeURIComponent(plugin.id)}/reload`);
          showToast(`已热重载插件 ${plugin.id}`);
          await refreshPlugins();
        } catch (err) {
          showToast(`插件热重载失败: ${err.message}`, "error");
        }
      });
      actions.append(toggle, reload);
      card.append(actions);
      body.append(card);
    }
  }
}

async function refreshPlugins() {
  try {
    const data = await api("/api/plugins");
    renderPlugins(data.plugins);
  } catch {
    /* 未装配时静默 */
  }
}

// ── 左栏：会话管理 ───────────────────────────────────────────────
function renderSessions() {
  const list = $("session-list");
  const keyword = ($("session-filter")?.value ?? "").trim().toLowerCase();
  list.replaceChildren();
  const filtered = keyword
    ? state.sessions.filter(
        (s) =>
          s.sessionId.toLowerCase().includes(keyword) ||
          (s.preview ?? "").toLowerCase().includes(keyword)
      )
    : state.sessions;

  if (filtered.length === 0) {
    list.append(el("li", "empty-hint", keyword ? "无匹配会话" : "暂无历史会话"));
    return;
  }

  for (const session of filtered) {
    const item = el("li", `session-item${session.active ? " active" : ""}`);
    item.append(el("div", "session-id", session.sessionId));
    item.append(el("div", "session-preview", session.preview || `${session.messageCount} 条消息`));
    item.addEventListener("click", () => switchSession(session.sessionId));
    const actions = el("div", "session-actions");
    const fork = el("button", "btn small", "分叉");
    fork.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      try {
        if (!session.active) await post(`/api/sessions/${encodeURIComponent(session.sessionId)}/switch`);
        const result = await post(`/api/sessions/${encodeURIComponent(session.sessionId)}/fork`, {});
        appendNote(`已分叉出新会话 ${result.sessionId}`);
        showToast(`已分叉新会话 ${result.sessionId}`);
        await refreshSessions();
        await reloadCurrentMessages();
      } catch (err) {
        showToast(`会话分叉失败: ${err.message}`, "error");
      }
    });
    const del = el("button", "btn small danger", "删除");
    del.disabled = session.active;
    del.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      try {
        await api(`/api/sessions/${encodeURIComponent(session.sessionId)}`, { method: "DELETE" });
        showToast(`已删除会话 ${session.sessionId}`);
        await refreshSessions();
      } catch (err) {
        showToast(`会话删除失败: ${err.message}`, "error");
      }
    });
    actions.append(fork, del);
    item.append(actions);
    list.append(item);
  }
}

async function refreshSessions() {
  try {
    const data = await api("/api/sessions");
    state.sessionId = data.currentSessionId;
    state.sessions = data.sessions ?? [];
    const activeSession = state.sessions.find((s) => s.active);
    const titleNode = $("current-session-title");
    if (titleNode) {
      titleNode.textContent = activeSession?.preview || state.sessionId || "新会话";
    }
    renderSessions();
  } catch (err) {
    setStatus(`会话列表加载失败: ${err.message}`);
  }
}

async function switchSession(sessionId) {
  if (sessionId === state.sessionId) return;
  try {
    const result = await post(`/api/sessions/${encodeURIComponent(sessionId)}/switch`);
    state.sessionId = result.sessionId;
    renderHistory(result.messages);
    await refreshSessions();
    await refreshState();
  } catch (err) {
    showToast(`会话切换失败: ${err.message}`, "error");
  }
}

async function reloadCurrentMessages() {
  if (!state.sessionId) return;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/messages`);
    renderHistory(data.messages);
  } catch {
    renderWelcomeState();
  }
}

// ── 审批模态框 ───────────────────────────────────────────────────
function showApproval(item) {
  state.currentApproval = item;
  $("approval-tool").textContent = item.toolName;
  $("approval-target").textContent = item.targetScope;
  $("approval-summary").textContent = item.summary;
  $("approval-explicit").classList.toggle("hidden", !item.requireExplicitConfirm);
  renderDiffLines($("approval-diff"), item.diffLines ?? []);
  $("approval-modal").classList.remove("hidden");
  state.approvalDeadline = Date.now() + (item.timeoutMs ?? 120000);
  clearInterval(state.approvalTicker);
  state.approvalTicker = setInterval(() => {
    const remain = Math.max(0, Math.round((state.approvalDeadline - Date.now()) / 1000));
    $("approval-countdown").textContent = `超时自动拒绝倒计时: ${remain}s`;
  }, 500);
}

function hideApproval() {
  state.currentApproval = null;
  clearInterval(state.approvalTicker);
  $("approval-modal").classList.add("hidden");
}

async function submitApproval(approved) {
  const item = state.currentApproval;
  if (!item) return;
  try {
    await post(`/api/approvals/${encodeURIComponent(item.approvalId)}/decision`, { approved });
  } catch (err) {
    showToast(`审批提交失败: ${err.message}`, "error");
    hideApproval();
  }
}

// ── SSE 订阅与事件分发 ───────────────────────────────────────────
const SSE_EVENTS = [
  "agent:turn:start", "agent:step:start", "agent:text:delta", "agent:step:end",
  "agent:tool:start", "agent:tool:end", "agent:turn:end", "web:turn:error",
  "approval:pending", "approval:resolved",
  "task:plan:updated", "task:files:updated", "policy:decision",
  "runtime:mode:changed", "runtime:permission:changed", "model:switched",
  "session:switched", "session:forked", "session:deleted", "session:cleared",
  "session:active-deleted", "plugins:changed",
  "subagent:spawned", "subagent:progress", "subagent:completed",
  "subagent:failed", "subagent:cancelled"
];

function handleEvent(name, data) {
  switch (name) {
    case "agent:turn:start":
      setRunning(true);
      state.stepBubbles.clear();
      appendMessage("user", data.userInput ?? "");
      setStatus("回合执行中…");
      break;
    case "agent:text:delta": {
      let bubble = state.stepBubbles.get(data.step);
      if (!bubble) {
        bubble = appendMessage("assistant", "");
        state.stepBubbles.set(data.step, bubble);
      }
      const nextRaw = `${bubble.dataset.raw ?? ""}${data.delta ?? ""}`;
      bubble.dataset.raw = nextRaw;
      renderSafeMarkdown(bubble, nextRaw);
      scrollTimeline();
      break;
    }
    case "agent:tool:start":
      appendToolCard(data.callId, data.name, data.rawArguments ?? "");
      break;
    case "agent:tool:end": {
      const card = state.toolCards.get(data.callId);
      if (card) {
        card.statusNode.textContent = data.ok ? "完成" : "失败";
        card.statusNode.className = `tool-status ${data.ok ? "ok" : "fail"}`;
        card.outputNode.textContent = data.fullOutput ?? data.outputPreview ?? "";
      }
      break;
    }
    case "agent:turn:end":
      setRunning(false);
      if (data.status === "error" && data.error) {
        appendNote(`回合异常: ${data.error}`, "error");
      }
      if (data.usage) {
        renderTokenUsage(data.usage);
      }
      setStatus(`回合结束: ${data.status}（steps ${data.steps}，工具 ${data.toolCallsExecuted} 次）`);
      refreshSessions();
      refreshTrajectoryIfActive();
      break;
    case "web:turn:error":
      setRunning(false);
      if (data.error) {
        appendNote(`执行错误: ${data.error}`, "error");
      }
      break;
    case "policy:decision":
      if (data.decision === "deny" && data.reason) {
        appendNote(`策略拦截 [${data.toolName}]: ${data.reason}`, "warn");
      }
      break;
    case "approval:pending":
      showApproval(data);
      break;
    case "approval:resolved":
      if (state.currentApproval && state.currentApproval.approvalId === data.approvalId) {
        hideApproval();
        appendNote(`审批已${data.approved ? "批准" : "拒绝"}（${data.reason}）`);
      }
      break;
    case "task:plan:updated":
      renderPlan(data);
      break;
    case "task:files:updated":
      renderDiffs(data);
      break;
    case "runtime:mode:changed":
      state.mode = data.mode;
      renderMode();
      break;
    case "runtime:permission:changed":
      state.permissionMode = data.permissionMode;
      renderPermission();
      break;
    case "model:switched":
      refreshModels();
      break;
    case "session:switched":
    case "session:forked":
    case "session:deleted":
    case "session:cleared":
    case "session:active-deleted":
      refreshSessions();
      refreshState();
      break;
    case "plugins:changed":
      refreshPlugins();
      break;
    case "subagent:spawned":
    case "subagent:progress":
    case "subagent:completed":
    case "subagent:failed":
    case "subagent:cancelled":
      refreshSubagents();
      break;
    default:
      break;
  }
}

function refreshTrajectoryIfActive() {
  if ($("tab-trajectory").classList.contains("active")) refreshTrajectory();
}

async function connectSse() {
  clearTimeout(state.reconnectTimer);
  try {
    const { ticket } = await post("/api/auth/sse-ticket");
    state.eventSource?.close();
    const source = new EventSource(`/api/events?ticket=${encodeURIComponent(ticket)}`);
    state.eventSource = source;
    source.onopen = () => setConnection(true);
    source.onerror = () => {
      setConnection(false);
      source.close();
      // 票据一次性消费：断线后必须重新签发再重连
      state.reconnectTimer = setTimeout(connectSse, 2000);
    };
    for (const name of SSE_EVENTS) {
      source.addEventListener(name, (ev) => {
        try {
          handleEvent(name, JSON.parse(ev.data));
        } catch {
          /* 忽略非法帧 */
        }
      });
    }
  } catch (err) {
    setConnection(false);
    if (err.status === 401) {
      sessionStorage.removeItem(TOKEN_KEY);
      token = "";
      $("token-gate").classList.remove("hidden");
      $("token-error").textContent = "令牌无效，请重新输入。";
      return;
    }
    state.reconnectTimer = setTimeout(connectSse, 2000);
  }
}

// ── 状态聚合刷新 ─────────────────────────────────────────────────
async function refreshState() {
  try {
    const data = await api("/api/state");
    state.sessionId = data.sessionId;
    state.mode = data.mode;
    state.permissionMode = data.permissionMode;
    setRunning(data.isRunning);
    renderMode();
    renderPermission();
    renderPlan(data.taskPlan);
    renderDiffs(data.fileDiffs);
    renderSubagents(data.subagents);
    renderPlugins(data.plugins);
    if (data.pendingApprovals && data.pendingApprovals.length > 0) {
      showApproval(data.pendingApprovals[0]);
    }
  } catch (err) {
    setStatus(`状态加载失败: ${err.message}`);
  }
}

async function refreshModels() {
  try {
    const data = await api("/api/models");
    state.models = data.presets ?? [];
    state.currentModel = data.current;
    renderModels();
  } catch {
    /* 未装配时静默 */
  }
}

// ── 交互绑定 ─────────────────────────────────────────────────────
function autoResizeInput() {
  const input = $("chat-input");
  input.style.height = "auto";
  input.style.height = `${Math.min(160, Math.max(44, input.scrollHeight))}px`;
}

async function sendCurrentInput() {
  if (state.isRunning) {
    try {
      await post("/api/chat/cancel");
      setStatus("已请求取消当前回合");
    } catch (err) {
      showToast(`取消失败: ${err.message}`, "error");
    }
    return;
  }
  const input = $("chat-input").value.trim();
  if (input === "") return;
  $("chat-input").value = "";
  autoResizeInput();
  try {
    await post("/api/chat/turn", { input });
    setRunning(true);
  } catch (err) {
    showToast(`发送失败: ${err.message}`, "error");
    $("chat-input").value = input;
    autoResizeInput();
  }
}

function bindInteractions() {
  $("send-btn").addEventListener("click", sendCurrentInput);
  $("chat-input").addEventListener("input", autoResizeInput);
  $("chat-input").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      sendCurrentInput();
    }
  });

  $("toggle-sessions").addEventListener("click", () => {
    document.body.classList.toggle("collapse-left");
  });
  $("open-sessions-btn")?.addEventListener("click", () => {
    document.body.classList.remove("collapse-left");
  });
  $("toggle-workspace").addEventListener("click", () => {
    document.body.classList.toggle("collapse-right");
  });
  $("review-diffs-btn")?.addEventListener("click", () => {
    openWorkspaceTab("diffs");
  });

  $("quick-rag-btn")?.addEventListener("click", () => {
    const input = $("chat-input");
    input.value = "使用 rag_search 检索：";
    autoResizeInput();
    input.focus();
  });

  $("session-filter")?.addEventListener("input", renderSessions);

  for (const subtab of document.querySelectorAll(".subtab[data-stage-view]")) {
    subtab.addEventListener("click", () => {
      for (const s of document.querySelectorAll(".subtab[data-stage-view]")) s.classList.remove("active");
      subtab.classList.add("active");
      const showTrajectory = subtab.dataset.stageView === "trajectory";
      $("timeline").classList.toggle("hidden", showTrajectory);
      $("stage-trajectory-view")?.classList.toggle("hidden", !showTrajectory);
      if (showTrajectory) refreshStageTrajectory();
    });
  }

  $("mode-toggle").addEventListener("click", async () => {
    const next = state.mode === "plan" ? "build" : "plan";
    try {
      await post("/api/mode", { mode: next });
    } catch (err) {
      showToast(`模式切换失败: ${err.message}`, "error");
    }
  });

  $("permission-select").addEventListener("change", async (ev) => {
    try {
      await post("/api/permission", { permissionMode: ev.target.value });
    } catch (err) {
      showToast(`权限切换失败: ${err.message}`, "error");
      renderPermission();
    }
  });

  $("model-select").addEventListener("change", async (ev) => {
    if (!ev.target.value) return;
    try {
      await post("/api/models/switch", { presetId: ev.target.value });
      showToast(`已切换模型: ${ev.target.value}`);
    } catch (err) {
      showToast(`模型切换失败: ${err.message}`, "error");
      refreshModels();
    }
  });

  $("new-session").addEventListener("click", async () => {
    try {
      await post("/api/sessions", {});
      await refreshSessions();
      await reloadCurrentMessages();
    } catch (err) {
      showToast(`新建会话失败: ${err.message}`, "error");
    }
  });

  $("approval-approve").addEventListener("click", () => submitApproval(true));
  $("approval-deny").addEventListener("click", () => submitApproval(false));

  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => openWorkspaceTab(tab.dataset.tab));
  }

  $("token-submit").addEventListener("click", async () => {
    const value = $("token-input").value.trim();
    if (value === "") return;
    token = value;
    sessionStorage.setItem(TOKEN_KEY, value);
    try {
      await api("/api/state");
      $("token-gate").classList.add("hidden");
      await bootstrap();
    } catch {
      $("token-error").textContent = "令牌无效，请核对启动横幅后重试。";
    }
  });
}

// ── 启动 ─────────────────────────────────────────────────────────
async function bootstrap() {
  await Promise.all([refreshState(), refreshSessions(), refreshModels(), refreshSubagents(), refreshPlugins()]);
  await reloadCurrentMessages();
  await connectSse();
}

const brandLogoHost = $("brand-logo");
if (brandLogoHost) {
  brandLogoHost.replaceChildren(createLinCodeLogoSvg("lincode-logo"));
}
bindInteractions();
if (!token) {
  $("token-gate").classList.remove("hidden");
} else {
  bootstrap().catch((err) => {
    if (err.status === 401) {
      sessionStorage.removeItem(TOKEN_KEY);
      token = "";
      $("token-gate").classList.remove("hidden");
      $("token-error").textContent = "令牌无效，请重新输入。";
    } else {
      setStatus(`初始化失败: ${err.message}`);
    }
  });
}
