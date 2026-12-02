/**
 * LinCode P18 Web 工作台前端逻辑（TUI-Twin 1:1 视觉孪生，原生 ESM 零依赖）。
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
  setTimeout(() => item.remove(), 2600);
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

// ── 常量与格式化（与 cli-tui/renderer-types.ts 保持 1:1） ──────
const PERMISSION_OPTIONS = [
  { mode: "ask", icon: "⚑", label: "每次询问", badge: "默认", description: "写入与命令均弹窗确认" },
  { mode: "auto-safe", icon: "◈", label: "自动审批", description: "安全写入与只读命令自动放行" },
  { mode: "allow-all", icon: "⚡", label: "全部允许", description: "除高危确认外均自动放行" },
  { mode: "deny-all", icon: "✕", label: "严格拦截", description: "仅允许只读分析工具" }
];

const COMMAND_ORDER = [
  "/models", "/thinking", "/sessions", "/new", "/fork", "/compact",
  "/tasks", "/diff", "/keys", "/help", "/clear", "/trajectory",
  "/tools", "/plugins", "/mcp", "/rag", "/agents", "/perm"
];

const BUILTIN_WEB_COMMANDS = [
  { name: "/models", description: "切换模型、配置 API Key 与思考强度", usage: "/models" },
  { name: "/thinking", description: "调整当前模型思考强度", usage: "/thinking" },
  { name: "/sessions", description: "浏览、切换、分叉、导出或删除会话", usage: "/sessions" },
  { name: "/new", description: "创建并切换至新空白会话", usage: "/new" },
  { name: "/fork", description: "从当前会话派生分叉会话", usage: "/fork" },
  { name: "/compact", description: "压缩长上下文历史释放 Token 空间", usage: "/compact [补充指令]" },
  { name: "/tasks", description: "查看结构化任务规划与进度", usage: "/tasks" },
  { name: "/diff", description: "查看本会话文件变更完整 Diff", usage: "/diff" },
  { name: "/keys", description: "查看键盘快捷键面板", usage: "/keys" },
  { name: "/help", description: "命令导航与环境诊断", usage: "/help" },
  { name: "/clear", description: "清空当前会话视图", usage: "/clear" },
  { name: "/trajectory", description: "查看执行轨迹与审批决策", usage: "/trajectory" },
  { name: "/tools", description: "查看已装配工具清单", usage: "/tools" },
  { name: "/plugins", description: "管理与热重载已装配插件", usage: "/plugins" },
  { name: "/mcp", description: "查看 MCP 服务工具/资源/提示词", usage: "/mcp" },
  { name: "/rag", description: "工作区混合代码检索与重建索引", usage: "/rag [查询词]" },
  { name: "/agents", description: "查看运行中子代理与后端", usage: "/agents" },
  { name: "/perm", description: "切换权限策略档位", usage: "/perm" }
];

const KNOWN_MODEL_TOKENS = {
  deepseek: "DeepSeek",
  openai: "OpenAI",
  qwen: "Qwen",
  claude: "Claude",
  gemini: "Gemini",
  gpt: "GPT",
  glm: "GLM"
};

function formatModelDisplayName(rawName) {
  const trimmed = (rawName || "").trim();
  if (!trimmed) return "LinCode";
  const colonIdx = trimmed.indexOf(":");
  const core = colonIdx !== -1 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
  if (!core) return trimmed;
  const lower = core.toLowerCase();
  if (lower === "deepseek-flash") return "DeepSeek-V4.1-Flash-1017";
  if (lower === "deepseek-v4-pro") return "DeepSeek-V4-Pro-0813";
  return core
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const pLower = part.toLowerCase();
      if (KNOWN_MODEL_TOKENS[pLower]) return KNOWN_MODEL_TOKENS[pLower];
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

function formatThinkingLabel(level) {
  switch (level) {
    case "enabled": return { text: "思考: 开启", isDefault: false };
    case "disabled": return { text: "思考: 关闭", isDefault: false };
    case "low": return { text: "思考: 低", isDefault: false };
    case "medium": return { text: "思考: 中", isDefault: false };
    case "high": return { text: "思考: 高", isDefault: false };
    default: return { text: "默认", isDefault: true };
  }
}

function formatArgsPreview(raw) {
  if (!raw) return "";
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const pairs = Object.entries(obj).slice(0, 2).map(([k, v]) => {
        const str = typeof v === "string" ? v : JSON.stringify(v);
        const clipped = str.length > 36 ? `${str.slice(0, 33)}...` : str;
        return `${k}: ${clipped}`;
      });
      return pairs.join(", ");
    }
  } catch {
    /* 忽略半截 JSON */
  }
  const clean = String(raw).replace(/\s+/g, " ").trim();
  return clean.length > 48 ? `${clean.slice(0, 45)}...` : clean;
}

function parseJsonObject(raw) {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    /* 忽略非 JSON */
  }
  return undefined;
}

// ── 全局状态 ─────────────────────────────────────────────────────
const state = {
  version: "1.2.14",
  cwd: "",
  sessionId: "",
  sessionTitle: "",
  mode: "build",
  permissionMode: "ask",
  isRunning: false,
  turnStartMs: 0,
  lastTokens: 0,
  maxContextTokens: 128000,
  toolNames: [],
  models: [],
  currentModel: null,
  sessions: [],
  taskPlan: { steps: [], updatedAt: "" },
  fileDiffs: [],
  selectedFileIndex: 0,
  subagents: [],
  subagentBudget: null,
  plugins: [],
  serverCommands: [],
  entries: [], // 结构化时间线条目（与 cli-tui TranscriptEntry 对齐）
  collapsedToolGroups: new Set(),
  expandedToolGroups: new Set(),
  userScrolledUp: false,
  pendingApprovals: [],
  pendingQuestions: [],
  questionDraft: null,
  dockSelectedIdx: 0,
  approvalTicker: null,
  approvalDeadline: 0,
  slashOpen: false,
  slashItems: [],
  slashSelectedIdx: 0,
  permOpen: false,
  permSelectedIdx: 0,
  modal: null,
  modalStack: [],
  modalSelectedIdx: 0,
  modalSearch: "",
  eventSource: null,
  reconnectTimer: null,
  pulseTimer: null,
  pulseFrame: 0,
  renderRaf: 0,
  imeComposing: false,
  inputHistory: [],
  inputHistoryIdx: -1
};

// ── Logo 渲染（与 cli-tui buildBigLogoLines 像素同源） ───────────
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

  drawGroup(linGlyphs, 0, "#9ca3af");
  drawGroup(codeGlyphs, 22, "#f4f4f6");
  return svg;
}

// ── 安全 DOM Markdown 渲染（零 innerHTML，支持表格/引用/列表/代码块） ──
function appendInlineFormatted(parent, text) {
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const raw = match[0];
    if (raw.startsWith("`")) {
      parent.append(el("code", "md-code-inline", raw.slice(1, -1)));
    } else if (raw.startsWith("**")) {
      parent.append(el("strong", "", raw.slice(2, -2)));
    } else {
      parent.append(el("em", "", raw.slice(1, -1)));
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

function splitTableCells(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(line) {
  const cells = splitTableCells(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function appendTextBlock(container, text) {
  const lines = text.split("\n");
  let listEl = null;
  let listTag = "";
  let quoteLines = [];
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
      listTag = "";
    }
  };
  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    const q = el("blockquote", "md-quote");
    appendInlineFormatted(q, quoteLines.join("\n"));
    container.append(q);
    quoteLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Markdown 表格识别
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      flushPara();
      flushList();
      flushQuote();
      const headers = splitTableCells(line);
      const wrap = el("div", "md-table-wrap");
      const table = el("table", "md-table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of headers) {
        const th = el("th");
        appendInlineFormatted(th, h);
        hr.append(th);
      }
      thead.append(hr);
      table.append(thead);
      const tbody = el("tbody");
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        const rowCells = splitTableCells(lines[i]);
        const tr = el("tr");
        for (let c = 0; c < headers.length; c++) {
          const td = el("td");
          appendInlineFormatted(td, rowCells[c] ?? "");
          tr.append(td);
        }
        tbody.append(tr);
        i++;
      }
      i -= 1;
      table.append(tbody);
      wrap.append(table);
      container.append(wrap);
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushPara();
      flushList();
      flushQuote();
      const level = Math.min(3, headingMatch[1].length);
      const h = el("div", `md-h md-h${level}`);
      appendInlineFormatted(h, headingMatch[2]);
      container.append(h);
      continue;
    }

    const quoteMatch = /^\s*>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      flushPara();
      flushList();
      quoteLines.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    const ulMatch = /^\s*[-*]\s+(.+)$/.exec(line);
    const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (ulMatch || olMatch) {
      flushPara();
      const nextTag = olMatch ? "ol" : "ul";
      if (!listEl || listTag !== nextTag) {
        flushList();
        listTag = nextTag;
        listEl = el(nextTag, nextTag === "ol" ? "md-ol" : "md-ul");
      }
      const li = el("li");
      appendInlineFormatted(li, (ulMatch ?? olMatch)[1]);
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
  flushQuote();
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
    const copyBtn = el("button", "tui-btn small", "复制");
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

// ── 双态视图切换与共享 InputCard 迁移 ─────────────────────────────
function hasActiveDock() {
  return state.pendingApprovals.length > 0 || state.pendingQuestions.length > 0;
}

function syncViewMode() {
  const showChat = state.entries.length > 0 || hasActiveDock();
  document.body.classList.toggle("view-chat", showChat);
  document.body.classList.toggle("view-welcome", !showChat);
  $("welcome-screen")?.classList.toggle("hidden", showChat);
  $("chat-screen")?.classList.toggle("hidden", !showChat);

  const card = $("input-card");
  const targetSlot = showChat ? $("chat-card-slot") : $("welcome-card-slot");
  if (card && targetSlot && card.parentElement !== targetSlot) {
    const hadFocus = document.activeElement === $("chat-input");
    targetSlot.append(card);
    if (hadFocus) $("chat-input").focus();
  }

  const dockActive = hasActiveDock();
  if (card) card.classList.toggle("hidden", showChat && dockActive);
  $("prompt-dock")?.classList.toggle("hidden", !(showChat && dockActive));

  if (showChat && dockActive) {
    renderPromptDock();
  }
}

function renderHeaderAndMeta() {
  document.body.classList.toggle("mode-plan", state.mode === "plan");
  document.body.classList.toggle("mode-build", state.mode !== "plan");

  const modeBtn = $("meta-mode-btn");
  if (modeBtn) modeBtn.textContent = state.mode === "plan" ? "Plan" : "Build";

  const modelBtn = $("meta-model-btn");
  if (modelBtn) {
    modelBtn.textContent = formatModelDisplayName(state.currentModel?.name ?? "LinCode");
  }

  const thinkingBtn = $("meta-thinking-btn");
  if (thinkingBtn) {
    const info = formatThinkingLabel(state.currentModel?.thinkingLevel);
    thinkingBtn.textContent = info.text;
    thinkingBtn.classList.toggle("muted-link", info.isDefault);
    thinkingBtn.classList.toggle("theme-text", !info.isDefault);
  }

  const permBtn = $("meta-perm-btn");
  if (permBtn) {
    const opt = PERMISSION_OPTIONS.find((o) => o.mode === state.permissionMode) ?? PERMISSION_OPTIONS[0];
    permBtn.className = `perm-badge perm-${opt.mode}`;
    permBtn.replaceChildren(
      el("span", "perm-icon", opt.icon),
      document.createTextNode(` ${opt.label} ${state.permOpen ? "▴" : "▾"}`)
    );
  }

  const welcomeVer = $("welcome-version");
  if (welcomeVer) welcomeVer.textContent = `for commands · v${state.version}`;
  const footerVer = $("welcome-footer-version");
  if (footerVer) footerVer.textContent = state.version;
  const toolsCount = $("welcome-tools-count");
  if (toolsCount) toolsCount.textContent = `${state.toolNames.length} tools loaded`;
  if ($("welcome-cwd")) $("welcome-cwd").textContent = state.cwd || "";
  if ($("status-cwd")) $("status-cwd").textContent = state.cwd || "";

  const statusRight = $("status-right");
  if (statusRight) {
    statusRight.textContent = state.isRunning
      ? "esc / ctrl+c cancel"
      : "ctrl+b panel  F1 keys  /help";
  }

  const sendBtn = $("send-btn");
  if (sendBtn) {
    sendBtn.textContent = state.isRunning ? "■" : "→";
    sendBtn.classList.toggle("running", state.isRunning);
  }
  const chatInput = $("chat-input");
  if (chatInput) {
    chatInput.placeholder = state.isRunning
      ? "生成中... 点击 ■ 或按 Esc 取消"
      : "Ask anything... (/help 查看命令)";
  }
}

function setWelcomeNotice(text, kind = "info") {
  const node = $("welcome-notice");
  if (!node) return;
  if (!text) {
    node.classList.add("hidden");
    return;
  }
  node.className = `welcome-notice ${kind}`;
  node.textContent = text;
}

function setStatusMsg(text) {
  const node = $("status-msg");
  if (node) node.textContent = text || "";
}

function setConnection(online) {
  const dot = $("conn-dot");
  if (!dot) return;
  dot.classList.toggle("online", online);
  dot.classList.toggle("offline", !online);
  dot.title = online ? "SSE 已连接" : "SSE 重连中…";
}

function setRunning(running) {
  state.isRunning = running;
  const bar = $("pulse-bar");
  clearInterval(state.pulseTimer);
  if (running) {
    state.turnStartMs = state.turnStartMs || Date.now();
    if (bar) bar.classList.remove("hidden");
    state.pulseTimer = setInterval(() => {
      state.pulseFrame = (state.pulseFrame + 1) % 12;
      const pos = state.pulseFrame <= 6 ? state.pulseFrame : 12 - state.pulseFrame;
      if (bar) {
        bar.textContent = `${"·".repeat(pos)}■■${"·".repeat(6 - pos)}`;
      }
    }, 110);
  } else {
    if (bar) bar.classList.add("hidden");
  }
  renderHeaderAndMeta();
}

// ── 工具显示与 Transcript 1:1 渲染 ──────────────────────────────
function resolveToolDisplay(entry) {
  const args = parseJsonObject(entry.rawArguments);
  if (entry.name === "write_file" && args) {
    const filePath = typeof args.path === "string" ? args.path : "";
    const content = typeof args.content === "string" ? args.content : undefined;
    const lineCount = content ? content.replace(/\r\n/g, "\n").split("\n").length : 0;
    return {
      headerArgs: filePath || entry.argsPreview,
      expandableText: content && content.length > 0 ? content : entry.fullOutput,
      collapsedSuffix: lineCount > 0 ? ` · ${lineCount} 行` : "",
      colorizeDiff: false,
      showLineNumbers: true
    };
  }
  if (entry.name === "edit_file" && args) {
    const filePath = typeof args.path === "string" ? args.path : "";
    let expandableText = entry.fullOutput;
    if ((!expandableText || !expandableText.includes("\n")) && typeof args.target === "string") {
      const targetLines = args.target.replace(/\r\n/g, "\n").split("\n").map((l) => `- ${l}`);
      const replLines = typeof args.replacement === "string"
        ? args.replacement.replace(/\r\n/g, "\n").split("\n").map((l) => `+ ${l}`)
        : [];
      expandableText = [...targetLines, ...replLines].join("\n");
    }
    return {
      headerArgs: filePath || entry.argsPreview,
      expandableText,
      collapsedSuffix: "",
      colorizeDiff: true,
      showLineNumbers: false
    };
  }
  if (entry.name === "question" && args) {
    const qList = Array.isArray(args.questions) ? args.questions : undefined;
    let summary = "";
    if (qList && qList.length > 0) {
      const firstQ = qList[0] && typeof qList[0].question === "string" ? qList[0].question.trim() : "";
      summary = qList.length === 1 && firstQ ? firstQ : `${qList.length} 个问题`;
    } else if (typeof args.question === "string") {
      summary = args.question.trim();
    }
    return {
      headerArgs: summary || entry.argsPreview,
      expandableText: entry.fullOutput,
      collapsedSuffix: "",
      colorizeDiff: false,
      showLineNumbers: false
    };
  }
  return {
    headerArgs: entry.argsPreview,
    expandableText: entry.fullOutput,
    collapsedSuffix: "",
    colorizeDiff: false,
    showLineNumbers: false
  };
}

function isToolExpandable(entry) {
  if (entry.status === "running") return false;
  const resolved = resolveToolDisplay(entry);
  const text = resolved.expandableText;
  if (!text) return false;
  if (entry.name === "write_file" || entry.name === "edit_file") return text.length > 0;
  return text.includes("\n") || text.length > 72;
}

function isToolGroupCollapsed(group) {
  const groupId = group[0]?.callId;
  if (!groupId || group.length < 2) return false;
  if (state.expandedToolGroups.has(groupId)) return false;
  if (state.collapsedToolGroups.has(groupId)) return true;
  return group.length >= 3;
}

function buildToolBoxNode(entry) {
  if (entry.name === "question" && entry.status !== "error") {
    const args = parseJsonObject(entry.rawArguments);
    const qCount = Array.isArray(args?.questions) ? Math.max(1, args.questions.length) : 1;
    const qNoun = qCount === 1 ? "question" : "questions";
    const wrap = el("div", "tui-question-summary");
    wrap.append(el("span", "q-arrow", "→"));
    if (entry.status === "running") {
      wrap.append(document.createTextNode(`Asking ${qCount} ${qNoun}...`));
      return wrap;
    }
    const elapsed = entry.elapsedMs !== undefined ? ` (${entry.elapsedMs}ms)` : "";
    wrap.append(document.createTextNode(`Asked ${qCount} ${qNoun}${elapsed}`));
    if (isToolExpandable(entry)) {
      const toggle = el("button", "q-toggle", entry.collapsed ? "[Ctrl+O 展开]" : "[Ctrl+O 收起]");
      toggle.addEventListener("click", () => {
        entry.collapsed = !entry.collapsed;
        renderTranscript();
      });
      wrap.append(toggle);
      if (!entry.collapsed && entry.fullOutput) {
        wrap.append(el("div", "q-detail", entry.fullOutput));
      }
    }
    return wrap;
  }

  const resolved = resolveToolDisplay(entry);
  const box = el("div", "tui-tool-box");
  const top = el("div", "tui-tool-top");
  top.append(el("span", "box-branch", "╭─"), el("span", "tool-gear", "⚙"), el("span", "tool-fn", entry.name));
  if (resolved.headerArgs) {
    top.append(el("span", "tool-args", `(${resolved.headerArgs})`));
  }
  box.append(top);

  if (entry.status === "running") {
    const mid = el("div", "tui-tool-mid");
    mid.append(el("span", "box-branch", "╰─"), el("span", "", "⟳"), el("span", "dim-text", "running..."));
    box.append(mid);
    return box;
  }

  const expandable = isToolExpandable(entry);
  const elapsed = entry.elapsedMs !== undefined ? ` (${entry.elapsedMs}ms)` : "";
  const statusIcon = el("span", entry.status === "ok" ? "stat-add" : "stat-del", entry.status === "ok" ? "✓" : "✗");

  if (expandable && !entry.collapsed && resolved.expandableText) {
    const mid = el("div", "tui-tool-mid");
    mid.append(el("span", "box-branch", "├─"), statusIcon);
    if (resolved.collapsedSuffix) mid.append(el("span", "dim-text", resolved.collapsedSuffix));
    if (elapsed) mid.append(el("span", "dim-text", elapsed));
    const toggle = el("button", "tui-tool-toggle", "[Ctrl+O 收起]");
    toggle.addEventListener("click", () => {
      entry.collapsed = true;
      renderTranscript();
    });
    mid.append(toggle);
    box.append(mid);

    const body = el("div", "tui-tool-expanded");
    const lines = resolved.expandableText.replace(/\r\n/g, "\n").split("\n").slice(0, 80);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      const row = el("div", "tui-tool-line");
      if (entry.status !== "ok") row.classList.add("err");
      else if (resolved.colorizeDiff) {
        if (lineText.startsWith("+") && !lineText.startsWith("+++")) row.classList.add("add");
        else if (lineText.startsWith("-") && !lineText.startsWith("---")) row.classList.add("del");
        else if (lineText.startsWith("@@")) row.classList.add("hunk");
      }
      if (resolved.showLineNumbers) {
        row.append(el("span", "ln", String(i + 1)));
      }
      row.append(el("span", "", lineText || " "));
      body.append(row);
    }
    box.append(body);

    const bot = el("div", "tui-tool-mid");
    bot.append(el("span", "box-branch", "╰─"), el("span", "dim-text", "end"));
    box.append(bot);
    return box;
  }

  const bot = el("div", "tui-tool-mid");
  bot.append(
    el("span", "box-branch", "╰─"),
    statusIcon,
    el("span", entry.status === "ok" ? "dim-text" : "error-text", entry.resultPreview || "done")
  );
  if (resolved.collapsedSuffix) bot.append(el("span", "dim-text", resolved.collapsedSuffix));
  if (elapsed) bot.append(el("span", "dim-text", elapsed));
  if (expandable) {
    const toggle = el("button", "tui-tool-toggle", "[Ctrl+O 展开]");
    toggle.addEventListener("click", () => {
      entry.collapsed = false;
      renderTranscript();
    });
    bot.append(toggle);
  }
  box.append(bot);
  return box;
}

function buildToolGroupNode(group) {
  const groupId = group[0].callId;
  const collapsed = isToolGroupCollapsed(group);
  const runningTool = [...group].reverse().find((t) => t.status === "running");
  const errorCount = group.filter((t) => t.status === "error").length;
  const uniqueNames = [];
  for (const t of group) {
    if (!uniqueNames.includes(t.name)) uniqueNames.push(t.name);
  }
  const namesText = uniqueNames.length > 3
    ? `${uniqueNames.slice(0, 3).join(", ")} 等`
    : uniqueNames.join(", ");
  const totalMs = group.reduce((acc, t) => acc + (t.elapsedMs ?? 0), 0);

  const wrap = el("div", "tui-tool-group");
  const head = el("button", "tui-tool-group-head");
  head.type = "button";
  head.append(el("span", "tool-gear", collapsed ? "▸" : "▾"));
  head.append(
    el(
      "span",
      runningTool ? "warn-text" : errorCount > 0 ? "warn-text" : "stat-add",
      runningTool ? "⟳" : errorCount > 0 ? "⚠" : "✓"
    )
  );
  const titleText = collapsed
    ? runningTool
      ? `正在执行第 ${group.length} 个工具 (${runningTool.name})`
      : `已执行 ${group.length} 个工具`
    : `执行流程 · ${group.length} 个工具`;
  head.append(el("span", "", `${titleText} (${namesText})`));
  if (!runningTool && errorCount > 0) head.append(el("span", "error-text", `· ${errorCount} 项异常`));
  if (!runningTool && totalMs > 0) head.append(el("span", "dim-text", `(${totalMs}ms)`));
  head.append(el("span", "dim-text", collapsed ? "[点击/Ctrl+E 展开]" : "[点击/Ctrl+E 收起]"));

  head.addEventListener("click", () => {
    if (collapsed) {
      state.collapsedToolGroups.delete(groupId);
      state.expandedToolGroups.add(groupId);
    } else {
      state.expandedToolGroups.delete(groupId);
      state.collapsedToolGroups.add(groupId);
    }
    renderTranscript();
  });
  wrap.append(head);

  if (!collapsed) {
    const body = el("div", "tui-tool-group-body");
    for (const item of group) {
      body.append(buildToolBoxNode(item));
    }
    wrap.append(body);
  }
  return wrap;
}

function renderTranscript() {
  syncViewMode();
  const timeline = $("timeline");
  if (!timeline) return;
  timeline.replaceChildren();

  for (let i = 0; i < state.entries.length; i++) {
    const entry = state.entries[i];
    if (entry.kind === "user") {
      timeline.append(el("div", "tui-user-entry", entry.text));
      continue;
    }
    if (entry.kind === "assistant") {
      const box = el("div", "tui-assistant-entry");
      renderSafeMarkdown(box, entry.text);
      timeline.append(box);
      continue;
    }
    if (entry.kind === "thinking") {
      timeline.append(el("div", "tui-thinking-entry", entry.text || "⟳ 思考中..."));
      continue;
    }
    if (entry.kind === "note") {
      timeline.append(el("div", `tui-note ${entry.level || ""}`, entry.text));
      continue;
    }
    if (entry.kind === "turn_summary") {
      const s = entry.summary;
      const row = el("div", "tui-turn-summary");
      const modeCls = s.status === "completed" ? (s.mode === "plan" ? "plan" : "build") : "warn";
      const modeLabel = s.status === "completed"
        ? (s.mode === "plan" ? "Plan" : "Build")
        : s.status === "cancelled"
          ? "⚠ cancelled"
          : `⚠ ${s.status}`;
      row.append(el("span", `summary-status ${modeCls}`, modeLabel));
      const parts = [
        `${s.steps} step${s.steps === 1 ? "" : "s"}`,
        `${s.toolCallsExecuted} tool${s.toolCallsExecuted === 1 ? "" : "s"}`
      ];
      if (s.usage) parts.push(`${s.usage.totalTokens} tokens`);
      parts.push(`${entry.elapsedSec}s`);
      if (s.endReason) parts.push(s.endReason);
      row.append(document.createTextNode(`· ${parts.join(" · ")}`));
      timeline.append(row);
      continue;
    }
    if (entry.kind === "tool") {
      const group = [entry];
      let j = i + 1;
      while (j < state.entries.length && state.entries[j].kind === "tool") {
        group.push(state.entries[j]);
        j++;
      }
      if (group.length >= 2) {
        timeline.append(buildToolGroupNode(group));
        i = j - 1;
      } else {
        timeline.append(buildToolBoxNode(entry));
      }
    }
  }

  if (!state.userScrolledUp) {
    timeline.scrollTop = timeline.scrollHeight;
  }
  updateJumpLatestPill();
}

function scheduleTranscriptRender() {
  if (state.renderRaf) return;
  state.renderRaf = requestAnimationFrame(() => {
    state.renderRaf = 0;
    renderTranscript();
  });
}

function updateJumpLatestPill() {
  const timeline = $("timeline");
  const pill = $("jump-latest-btn");
  if (!timeline || !pill) return;
  const dist = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
  const show = state.entries.length > 0 && state.userScrolledUp && dist > 28;
  pill.classList.toggle("hidden", !show);
}

function toggleAllToolOutputs() {
  const expandable = state.entries.filter((e) => e.kind === "tool" && isToolExpandable(e));
  if (expandable.length === 0) return;
  const shouldExpand = expandable.some((e) => e.collapsed !== false);
  for (const e of expandable) e.collapsed = !shouldExpand;
  renderTranscript();
}

function toggleAllToolGroups() {
  const groups = [];
  for (let i = 0; i < state.entries.length; i++) {
    if (state.entries[i].kind !== "tool") continue;
    const g = [state.entries[i]];
    let j = i + 1;
    while (j < state.entries.length && state.entries[j].kind === "tool") {
      g.push(state.entries[j]);
      j++;
    }
    if (g.length >= 2) groups.push(g);
    i = j - 1;
  }
  if (groups.length === 0) return;
  const shouldExpand = groups.some((g) => isToolGroupCollapsed(g));
  for (const g of groups) {
    const id = g[0].callId;
    if (shouldExpand) {
      state.collapsedToolGroups.delete(id);
      state.expandedToolGroups.add(id);
    } else {
      state.expandedToolGroups.delete(id);
      state.collapsedToolGroups.add(id);
    }
  }
  renderTranscript();
}

function loadHistoryIntoEntries(messages) {
  state.entries = [];
  state.collapsedToolGroups.clear();
  state.expandedToolGroups.clear();
  state.userScrolledUp = false;
  state.sessionTitle = "";

  const toolById = new Map();
  for (const m of messages) {
    if (m.role === "user") {
      if (!state.sessionTitle) {
        const line = m.content.replace(/\s+/g, " ").trim();
        state.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
      }
      state.entries.push({ kind: "user", text: m.content });
    } else if (m.role === "assistant") {
      if (m.content && m.content.trim() !== "") {
        state.entries.push({ kind: "assistant", text: m.content });
      }
      for (const tc of m.toolCalls ?? []) {
        const toolEntry = {
          kind: "tool",
          callId: tc.id,
          name: tc.name,
          rawArguments: tc.rawArguments,
          argsPreview: formatArgsPreview(tc.rawArguments),
          status: "ok",
          resultPreview: "done",
          collapsed: true
        };
        toolById.set(tc.id, toolEntry);
        state.entries.push(toolEntry);
      }
    } else if (m.role === "tool" && m.toolCallId) {
      const target = toolById.get(m.toolCallId);
      if (target) {
        const compact = m.content.replace(/\r?\n/g, " ⏎ ").trim();
        target.resultPreview = compact.length > 72 ? `${compact.slice(0, 69)}...` : (compact || "done");
        target.fullOutput = m.content;
        if (m.content.startsWith("错误") || m.content.startsWith("策略拒绝") || m.content.startsWith("[恢复提示]")) {
          target.status = "error";
        }
      }
    }
  }
  renderTranscript();
  renderSidebar();
}

// ── 右侧边栏 1:1 渲染（renderRightSidebar） ──────────────────────
function renderDiffLinesInto(pre, lines) {
  pre.replaceChildren();
  for (const line of lines) {
    let cls = "";
    if (line.startsWith("+") && !line.startsWith("+++")) cls = "dl-add";
    else if (line.startsWith("-") && !line.startsWith("---")) cls = "dl-del";
    else if (line.startsWith("@@")) cls = "dl-hunk";
    pre.append(el("span", cls, line));
  }
}

function renderSidebar() {
  const titleNode = $("sb-session-title");
  if (titleNode) {
    titleNode.textContent = state.sessionTitle || (state.sessionId ? `Session: ${state.sessionId}` : "New Session");
  }
  const metaNode = $("sb-session-meta");
  if (metaNode) {
    const pct = state.lastTokens > 0 && state.maxContextTokens > 0
      ? ` (${Math.min(100, Math.round((state.lastTokens / state.maxContextTokens) * 100))}%)`
      : "";
    metaNode.textContent = `${state.lastTokens} tokens${pct} · ${state.toolNames.length} tools`;
  }

  // 任务规划
  const steps = state.taskPlan?.steps ?? [];
  const done = steps.filter((s) => s.status === "done").length;
  const failed = steps.filter((s) => s.status === "failed").length;
  const ratio = $("sb-plan-ratio");
  if (ratio) {
    ratio.textContent = steps.length > 0 ? `${done}/${steps.length} · ${Math.round((done / steps.length) * 100)}%` : "0";
  }
  const progWrap = $("sb-plan-progress-wrap");
  const progFill = $("sb-plan-progress-fill");
  const failedBadge = $("sb-plan-failed");
  if (progWrap && progFill) {
    progWrap.classList.toggle("hidden", steps.length === 0);
    progFill.style.width = steps.length > 0 ? `${Math.round((done / steps.length) * 100)}%` : "0%";
  }
  if (failedBadge) {
    failedBadge.classList.toggle("hidden", failed === 0);
    failedBadge.textContent = failed > 0 ? `${failed} failed` : "";
  }
  const goalEl = $("sb-plan-goal");
  if (goalEl) {
    goalEl.classList.toggle("hidden", !state.taskPlan?.goal);
    goalEl.textContent = state.taskPlan?.goal || "";
  }
  const stepsEl = $("sb-plan-steps");
  if (stepsEl) {
    stepsEl.replaceChildren();
    if (steps.length === 0) {
      stepsEl.append(el("div", "dim-text", "  暂无任务拆解"));
    } else {
      for (const st of steps) {
        const icon = st.status === "done" ? "✓" : st.status === "in_progress" ? "▸" : st.status === "failed" ? "✗" : st.status === "skipped" ? "–" : "○";
        const row = el("div", `sb-step ${st.status}`);
        row.append(el("span", "sb-step-icon", icon), el("span", "", st.title));
        stepsEl.append(row);
        if ((st.status === "in_progress" || st.status === "failed") && st.preview) {
          stepsEl.append(el("div", "sb-step-preview", st.preview));
        }
      }
    }
  }

  // 子代理实时观测（仅当存在记录或共享预算活跃时显示，保持单会话零噪音）
  const subBlock = $("sb-subagents-block");
  const subRatio = $("sb-subagents-ratio");
  const subBudgetEl = $("sb-subagents-budget");
  const subListEl = $("sb-subagents-list");
  if (subBlock && subRatio && subBudgetEl && subListEl) {
    const runs = state.subagents ?? [];
    subBlock.classList.toggle("hidden", runs.length === 0);
    if (runs.length > 0) {
      const activeCount = runs.filter((r) => r.status === "running" || r.status === "queued").length;
      subRatio.textContent = activeCount > 0 ? `${activeCount} active / ${runs.length}` : String(runs.length);
      const b = state.subagentBudget;
      if (b) {
        subBudgetEl.classList.remove("hidden");
        subBudgetEl.textContent = `共享预算: steps ${b.usedSteps}/${b.maxTotalSteps} · tools ${b.usedToolCalls}/${b.maxTotalToolCalls}`;
      } else {
        subBudgetEl.classList.add("hidden");
      }
      subListEl.replaceChildren();
      for (const r of runs.slice(-4).reverse()) {
        const icon = r.status === "running" || r.status === "queued" ? "▸" : r.status === "completed" ? "✓" : "✗";
        const cls = r.status === "running" || r.status === "queued" ? "in_progress" : r.status === "completed" ? "done" : "failed";
        const row = el("div", `sb-step ${cls}`);
        row.append(
          el("span", "sb-step-icon", icon),
          el("span", "", `${r.role || r.runId.slice(0, 8)} [${r.status}]`)
        );
        if (r.status === "running" || r.status === "queued") {
          const stopBtn = el("button", "link-btn danger-text", "中止");
          stopBtn.type = "button";
          stopBtn.style.marginLeft = "auto";
          stopBtn.addEventListener("click", async () => {
            await post(`/api/subagents/${encodeURIComponent(r.runId)}/cancel`);
            await refreshSubagentsQuiet();
          });
          row.append(stopBtn);
        }
        subListEl.append(row);
        if (r.lastProgress) {
          subListEl.append(el("div", "sb-step-preview", r.lastProgress));
        }
      }
    }
  }

  // 文件变更（倒序展示，点击选中内联 Diff）
  const ordered = [...(state.fileDiffs ?? [])].reverse();
  const countNode = $("sb-files-count");
  if (countNode) countNode.textContent = String(ordered.length);
  $("open-diff-modal-btn")?.classList.toggle("hidden", ordered.length === 0);

  const listEl = $("sb-files-list");
  const diffBox = $("sb-diff-preview");
  if (!listEl || !diffBox) return;
  listEl.replaceChildren();

  if (ordered.length === 0) {
    listEl.append(el("div", "dim-text", "  暂无文件修改"));
    diffBox.classList.add("hidden");
    return;
  }

  state.selectedFileIndex = Math.max(0, Math.min(ordered.length - 1, state.selectedFileIndex));
  for (let i = 0; i < ordered.length; i++) {
    const ch = ordered[i];
    const row = el("div", `sb-file-row${i === state.selectedFileIndex ? " selected" : ""}`);
    const nameWrap = el("span", "sb-file-name", `${i === state.selectedFileIndex ? "▸ " : "  "}${ch.path}`);
    const statWrap = el("span", "sb-file-stat");
    statWrap.append(el("span", "stat-add", `+${ch.addedLines}`), el("span", "stat-del", `-${ch.removedLines}`));
    row.append(nameWrap, statWrap);
    row.addEventListener("click", () => {
      state.selectedFileIndex = i;
      renderSidebar();
    });
    row.addEventListener("dblclick", () => openDiffModal(i));
    listEl.append(row);
  }

  const selected = ordered[state.selectedFileIndex];
  if (selected) {
    diffBox.classList.remove("hidden");
    $("sb-diff-title").textContent = `Diff · ${selected.path}`;
    renderDiffLinesInto($("sb-diff-lines"), (selected.diffLines ?? []).slice(0, 60));
  }
}

// ── PromptDock：原地审批 + tool-question 交互 ─────────────────────
function initQuestionDraft(qItem) {
  state.questionDraft = {
    questionId: qItem.questionId,
    questions: qItem.questions,
    qIdx: 0,
    answers: qItem.questions.map(() => new Set()),
    customInputs: qItem.questions.map(() => ""),
    editingCustom: false
  };
  state.dockSelectedIdx = 0;
}

function getCurrentDockOptions() {
  if (state.pendingApprovals.length > 0) {
    const item = state.pendingApprovals[0];
    const opts = [{ id: "allow", label: "允许执行", description: "仅本次放行该操作" }];
    if (!item.requireExplicitConfirm) {
      opts.push({ id: "allow_session", label: "本次会话始终允许", description: `本会话内自动放行 ${item.toolName}` });
    }
    opts.push({ id: "deny", label: "拒绝执行", description: "拦截本次工具调用" });
    return opts;
  }
  if (state.questionDraft) {
    const q = state.questionDraft.questions[state.questionDraft.qIdx];
    const opts = q.options.map((o, idx) => ({ id: `opt_${idx}`, label: o.label, description: o.description }));
    if (q.allowCustom !== false) {
      opts.push({ id: "__custom__", label: "自定义输入", description: "输入自己的回答", isCustom: true });
    }
    return opts;
  }
  return [];
}

async function submitApprovalDecision(optId) {
  const item = state.pendingApprovals[0];
  if (!item) return;
  const approved = optId === "allow" || optId === "allow_session";
  const scope = optId === "allow_session" ? "session" : "once";
  try {
    await post(`/api/approvals/${encodeURIComponent(item.approvalId)}/decision`, { approved, scope });
  } catch (err) {
    showToast(`审批提交失败: ${err.message}`, "error");
    state.pendingApprovals.shift();
    syncViewMode();
  }
}

async function submitQuestionAnswers(cancelled) {
  const draft = state.questionDraft;
  if (!draft) return;
  let payload = null;
  if (!cancelled) {
    payload = draft.questions.map((q, i) => {
      const selected = [...draft.answers[i]];
      const custom = draft.customInputs[i].trim();
      if (custom) selected.push(custom);
      return selected;
    });
  }
  try {
    await post(`/api/questions/${encodeURIComponent(draft.questionId)}/answer`, { answers: payload });
  } catch (err) {
    showToast(`提交回答失败: ${err.message}`, "error");
    state.pendingQuestions.shift();
    state.questionDraft = null;
    syncViewMode();
  }
}

function confirmQuestionOption(idx) {
  const draft = state.questionDraft;
  if (!draft) return;
  const q = draft.questions[draft.qIdx];
  const opts = getCurrentDockOptions();
  const opt = opts[idx];
  if (!opt) return;

  if (opt.isCustom) {
    draft.editingCustom = true;
    renderPromptDock();
    return;
  }

  if (q.multiple) {
    if (draft.answers[draft.qIdx].has(opt.label)) draft.answers[draft.qIdx].delete(opt.label);
    else draft.answers[draft.qIdx].add(opt.label);
    renderPromptDock();
    return;
  }

  draft.answers[draft.qIdx] = new Set([opt.label]);
  draft.customInputs[draft.qIdx] = "";
  if (draft.qIdx + 1 < draft.questions.length) {
    draft.qIdx += 1;
    state.dockSelectedIdx = 0;
    draft.editingCustom = false;
    renderPromptDock();
  } else {
    void submitQuestionAnswers(false);
  }
}

function renderPromptDock() {
  const dock = $("prompt-dock");
  if (!dock) return;
  dock.replaceChildren();
  clearInterval(state.approvalTicker);

  // 1. 优先渲染挂起审批
  if (state.pendingApprovals.length > 0) {
    const item = state.pendingApprovals[0];
    dock.className = "prompt-dock kind-approval";
    const opts = getCurrentDockOptions();
    state.dockSelectedIdx = Math.max(0, Math.min(opts.length - 1, state.dockSelectedIdx));

    const headerTitle = item.kind === "escalation"
      ? "⚡ 提权高危审批 (Escalation)"
      : item.kind === "delete"
        ? "⚠ 删除确认审批 (Delete)"
        : `Permission · ${item.toolName}`;
    const promptText = item.kind === "escalation"
      ? "检测到提权请求，是否授权继续？"
      : item.kind === "delete"
        ? `确认删除 ${item.targetScope}？`
        : `是否允许执行 ${item.toolName}？`;

    const headRow = el("div", "dock-header-row");
    headRow.append(el("span", "dock-header-title", headerTitle));
    const countdownNode = el("span", "dim-text", "");
    headRow.append(countdownNode);
    dock.append(headRow);

    state.approvalDeadline = Date.now() + (item.timeoutMs ?? 120000);
    const updateTick = () => {
      const remain = Math.max(0, Math.round((state.approvalDeadline - Date.now()) / 1000));
      countdownNode.textContent = `自动拒绝倒计时 ${remain}s`;
    };
    updateTick();
    state.approvalTicker = setInterval(updateTick, 500);

    dock.append(el("div", "dock-prompt", promptText));

    const detailLines = [
      `目标: ${item.targetScope}`,
      `说明: ${item.summary}`,
      ...(item.diffLines ?? []).slice(0, 18)
    ];
    const detailsPre = el("pre", "dock-details");
    renderDiffLinesInto(detailsPre, detailLines);
    dock.append(detailsPre);

    const optList = el("div", "dock-options");
    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      const row = el("div", `dock-opt${i === state.dockSelectedIdx ? " selected" : ""}`);
      row.append(el("div", "dock-opt-main", `${i + 1}. ${opt.label}`));
      if (opt.description) row.append(el("div", "dock-opt-desc", opt.description));
      row.addEventListener("click", () => {
        state.dockSelectedIdx = i;
        void submitApprovalDecision(opt.id);
      });
      optList.append(row);
    }
    dock.append(optList);

    const foot = el("div", "dock-footer");
    foot.append(el("span", "", "↑↓ select  1-3 quick  enter submit  esc dismiss"));
    const btns = el("div", "dock-footer-actions");
    const denyBtn = el("button", "tui-btn danger small", "拒绝");
    denyBtn.addEventListener("click", () => void submitApprovalDecision("deny"));
    const allowBtn = el("button", "tui-btn primary small", "允许执行");
    allowBtn.addEventListener("click", () => void submitApprovalDecision("allow"));
    btns.append(denyBtn, allowBtn);
    foot.append(btns);
    dock.append(foot);
    return;
  }

  // 2. 渲染 tool-question 提问面板
  if (state.pendingQuestions.length > 0) {
    const qItem = state.pendingQuestions[0];
    if (!state.questionDraft || state.questionDraft.questionId !== qItem.questionId) {
      initQuestionDraft(qItem);
    }
    const draft = state.questionDraft;
    const q = draft.questions[draft.qIdx];
    const opts = getCurrentDockOptions();
    state.dockSelectedIdx = Math.max(0, Math.min(opts.length - 1, state.dockSelectedIdx));

    dock.className = "prompt-dock";
    const headRow = el("div", "dock-header-row");
    const headerTitle = draft.questions.length > 1
      ? `? Questions (${draft.qIdx + 1}/${draft.questions.length})${q.header ? ` · ${q.header}` : ""}`
      : `? ${q.header || "Questions"}`;
    headRow.append(el("span", "dock-header-title theme-text", headerTitle));

    if (draft.questions.length > 1) {
      const tabs = el("div", "dock-tabs");
      draft.questions.forEach((item, idx) => {
        const answered = draft.answers[idx].size > 0 || draft.customInputs[idx].trim() !== "";
        const tab = el("button", `dock-tab${idx === draft.qIdx ? " active" : ""}${answered ? " answered" : ""}`, item.header || `Q${idx + 1}`);
        tab.type = "button";
        tab.addEventListener("click", () => {
          draft.qIdx = idx;
          draft.editingCustom = false;
          state.dockSelectedIdx = 0;
          renderPromptDock();
        });
        tabs.append(tab);
      });
      headRow.append(tabs);
    }
    dock.append(headRow);
    dock.append(el("div", "dock-prompt", q.question));

    const optList = el("div", "dock-options");
    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      const selected = i === state.dockSelectedIdx;
      const checked = opt.isCustom
        ? draft.customInputs[draft.qIdx].trim() !== ""
        : draft.answers[draft.qIdx].has(opt.label);
      const row = el("div", `dock-opt${selected ? " selected" : ""}`);
      const prefix = q.multiple && !opt.isCustom ? (checked ? "[✓] " : "[ ] ") : (checked && !q.multiple ? "● " : "");
      row.append(el("div", "dock-opt-main", `${i + 1}. ${prefix}${opt.label}`));

      if (opt.isCustom && draft.editingCustom) {
        const wrap = el("div", "dock-custom-wrap");
        const input = el("input", "dock-custom-input");
        input.type = "text";
        input.placeholder = "输入自定义回答后按 Enter…";
        input.value = draft.customInputs[draft.qIdx];
        input.addEventListener("compositionstart", () => { state.imeComposing = true; });
        input.addEventListener("compositionend", () => { state.imeComposing = false; });
        input.addEventListener("input", () => {
          draft.customInputs[draft.qIdx] = input.value;
        });
        input.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !state.imeComposing && !ev.isComposing) {
            ev.preventDefault();
            ev.stopPropagation();
            if (draft.qIdx + 1 < draft.questions.length) {
              draft.qIdx += 1;
              draft.editingCustom = false;
              state.dockSelectedIdx = 0;
              renderPromptDock();
            } else {
              void submitQuestionAnswers(false);
            }
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            draft.editingCustom = false;
            renderPromptDock();
          }
        });
        wrap.append(input);
        row.append(wrap);
        setTimeout(() => input.focus(), 0);
      } else if (opt.description) {
        row.append(el("div", "dock-opt-desc", opt.description));
      }

      row.addEventListener("click", (ev) => {
        if (ev.target instanceof HTMLInputElement) return;
        state.dockSelectedIdx = i;
        confirmQuestionOption(i);
      });
      optList.append(row);
    }
    dock.append(optList);

    const foot = el("div", "dock-footer");
    foot.append(el("span", "", q.multiple ? "↑↓ select  click/enter toggle  ←→ tab  esc cancel" : "↑↓ select  1-9 quick  enter submit  esc cancel"));
    const btns = el("div", "dock-footer-actions");
    const cancelBtn = el("button", "tui-btn small", "取消");
    cancelBtn.addEventListener("click", () => void submitQuestionAnswers(true));
    const submitBtn = el("button", "tui-btn primary small", draft.qIdx + 1 < draft.questions.length ? "下一题 / 提交" : "提交回答");
    submitBtn.addEventListener("click", () => {
      if (q.multiple && draft.qIdx + 1 < draft.questions.length) {
        draft.qIdx += 1;
        state.dockSelectedIdx = 0;
        renderPromptDock();
      } else {
        void submitQuestionAnswers(false);
      }
    });
    btns.append(cancelBtn, submitBtn);
    foot.append(btns);
    dock.append(foot);
  }
}

// ── 斜杠命令菜单 & 权限浮层 ────────────────────────────────────
function getMergedSlashCommands(query = "") {
  const map = new Map();
  for (const c of BUILTIN_WEB_COMMANDS) map.set(c.name, c);
  for (const c of state.serverCommands) {
    map.set(c.name, { name: c.name, description: c.description, usage: c.usage || c.name });
  }
  const rank = new Map(COMMAND_ORDER.map((n, idx) => [n, idx]));
  const q = query.trim().toLowerCase();
  const list = [...map.values()].filter((c) => {
    if (!q || q === "/") return true;
    const bare = q.startsWith("/") ? q.slice(1) : q;
    return c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(bare);
  });
  list.sort((a, b) => (rank.get(a.name) ?? 100) - (rank.get(b.name) ?? 100) || a.name.localeCompare(b.name));
  return list;
}

function updateSlashPopupFromInput() {
  const val = $("chat-input").value;
  if (!val.startsWith("/") || val.includes("\n") || val.includes(" ")) {
    closeSlashPopup();
    return;
  }
  state.slashItems = getMergedSlashCommands(val);
  state.slashOpen = state.slashItems.length > 0;
  state.slashSelectedIdx = Math.max(0, Math.min(state.slashItems.length - 1, state.slashSelectedIdx));
  renderSlashPopup();
}

function closeSlashPopup() {
  state.slashOpen = false;
  $("slash-popup")?.classList.add("hidden");
}

function renderSlashPopup() {
  const popup = $("slash-popup");
  if (!popup) return;
  if (!state.slashOpen || state.slashItems.length === 0) {
    popup.classList.add("hidden");
    return;
  }
  popup.classList.remove("hidden");
  popup.replaceChildren();
  state.slashItems.forEach((item, idx) => {
    const row = el("div", `slash-item${idx === state.slashSelectedIdx ? " selected" : ""}`);
    row.append(el("span", "slash-name", item.name), el("span", "slash-desc", item.description));
    row.addEventListener("click", () => {
      closeSlashPopup();
      $("chat-input").value = "";
      autoResizeInput();
      void runSlashCommand(item.name);
    });
    popup.append(row);
  });
}

function togglePermPopup(force) {
  state.permOpen = force !== undefined ? force : !state.permOpen;
  if (state.permOpen) {
    closeSlashPopup();
    const curIdx = PERMISSION_OPTIONS.findIndex((o) => o.mode === state.permissionMode);
    state.permSelectedIdx = curIdx >= 0 ? curIdx : 0;
  }
  renderPermPopup();
  renderHeaderAndMeta();
}

function renderPermPopup() {
  const popup = $("perm-popup");
  if (!popup) return;
  if (!state.permOpen) {
    popup.classList.add("hidden");
    return;
  }
  popup.classList.remove("hidden");
  popup.replaceChildren(el("div", "perm-popup-title", "权限档位 (Ctrl+P / Shift+Tab)"));
  PERMISSION_OPTIONS.forEach((opt, idx) => {
    const active = opt.mode === state.permissionMode;
    const row = el("div", `perm-option${idx === state.permSelectedIdx ? " selected" : ""}`);
    const top = el("div", "perm-opt-top");
    top.append(el("span", "", `${active ? "●" : "○"} ${opt.icon} ${opt.label}`));
    if (opt.badge) top.append(el("span", "dim-text", `[${opt.badge}]`));
    row.append(top, el("div", "perm-opt-desc", opt.description));
    row.addEventListener("click", async () => {
      togglePermPopup(false);
      await setPermissionMode(opt.mode);
    });
    popup.append(row);
  });
}

// ── 统一居中模态弹窗体系（DialogModal） ───────────────────────────
function openModal(spec, pushHistory = false) {
  if (pushHistory && state.modal) {
    state.modalStack.push(state.modal);
  } else if (!pushHistory) {
    state.modalStack = [];
  }
  state.modal = spec;
  state.modalSelectedIdx = 0;
  state.modalSearch = "";
  renderModal();
}

function closeModal(popBack = false) {
  if (popBack && state.modalStack.length > 0) {
    state.modal = state.modalStack.pop();
    state.modalSelectedIdx = 0;
    state.modalSearch = "";
    renderModal();
    return;
  }
  state.modal = null;
  state.modalStack = [];
  $("dialog-modal")?.classList.add("hidden");
}

function getFilteredModalItems() {
  const m = state.modal;
  if (!m || !m.items) return [];
  const q = state.modalSearch.trim().toLowerCase();
  if (!q) return m.items;
  return m.items.filter((it) => {
    if (it.isHeader) return false;
    return (
      it.label.toLowerCase().includes(q) ||
      (it.description ?? "").toLowerCase().includes(q) ||
      it.id.toLowerCase().includes(q)
    );
  });
}

function renderModal() {
  const overlay = $("dialog-modal");
  const box = $("dialog-box");
  const m = state.modal;
  if (!overlay || !box || !m) {
    overlay?.classList.add("hidden");
    return;
  }
  overlay.classList.remove("hidden");
  box.className = `dialog-box size-${m.size || "medium"}`;

  $("dialog-title").textContent = m.title || "";
  $("dialog-subtitle").textContent = m.subtitle || "";
  $("dialog-back-btn").classList.toggle("hidden", state.modalStack.length === 0);

  const searchRow = $("dialog-search-row");
  const searchInput = $("dialog-search-input");
  const showSearch = Boolean(m.searchable) && !m.inputMode;
  searchRow.classList.toggle("hidden", !showSearch);
  if (showSearch) {
    searchInput.placeholder = m.searchPlaceholder || "输入关键字过滤…";
    if (searchInput.value !== state.modalSearch) searchInput.value = state.modalSearch;
  }

  const inputModeWrap = $("dialog-input-mode");
  const valueInput = $("dialog-value-input");
  inputModeWrap.classList.toggle("hidden", !m.inputMode);
  if (m.inputMode) {
    $("dialog-input-hint").textContent = m.inputHint || "";
    valueInput.type = m.maskInput ? "password" : "text";
    valueInput.placeholder = m.inputPlaceholder || "";
    valueInput.value = m.initialValue || "";
    setTimeout(() => valueInput.focus(), 0);
  } else if (m.searchable) {
    setTimeout(() => searchInput.focus(), 0);
  }

  const body = $("dialog-body");
  body.replaceChildren();
  if (m.preLines) {
    const pre = el("pre", "dialog-pre");
    renderDiffLinesInto(pre, m.preLines);
    body.append(pre);
  } else if (m.items) {
    const items = getFilteredModalItems();
    const selectable = items.filter((it) => !it.isHeader);
    if (selectable.length === 0) {
      body.append(el("div", "dim-text", m.emptyText || "无匹配项"));
    } else {
      const clampedSel = Math.max(0, Math.min(selectable.length - 1, state.modalSelectedIdx));
      state.modalSelectedIdx = clampedSel;
      const activeItem = selectable[clampedSel];

      for (const item of items) {
        if (item.isHeader) {
          if (item.label) body.append(el("div", "dialog-group-header", item.label));
          continue;
        }
        const isSel = item === activeItem;
        const row = el("div", `dialog-item${isSel ? " selected" : ""}`);
        const main = el("div", "dialog-item-main");
        main.append(el("span", "dialog-item-label", item.label));
        if (item.description) main.append(el("span", "dialog-item-desc", item.description));
        row.append(main);
        if (item.badge) {
          row.append(el("span", `dialog-item-badge${item.badgeWarn ? " warn" : ""}`, item.badge));
        }
        row.addEventListener("click", () => {
          state.modalSelectedIdx = selectable.indexOf(item);
          m.onSelect?.(item);
        });
        body.append(row);
        if (isSel) {
          row.scrollIntoView({ block: "nearest" });
        }
      }
    }
  }

  const statusNode = $("dialog-status");
  statusNode.classList.toggle("hidden", !m.statusMessage);
  statusNode.textContent = m.statusMessage || "";
  $("dialog-hint").textContent = m.footerHint || "↑↓ 选择 · Enter 确认 · Esc 关闭";

  const actions = $("dialog-actions");
  actions.replaceChildren();
  for (const act of m.actions ?? []) {
    const btn = el("button", `tui-btn small${act.danger ? " danger" : ""}`, act.label);
    btn.type = "button";
    btn.addEventListener("click", () => act.onClick(getCurrentSelectedModalItem()));
    actions.append(btn);
  }
}

function getCurrentSelectedModalItem() {
  const selectable = getFilteredModalItems().filter((it) => !it.isHeader);
  return selectable[state.modalSelectedIdx];
}

// ── 各类居中模态业务视图（与 cli-tui 逐项对齐） ──────────────────
async function openModelsModal(pushHistory = false) {
  await refreshModels();
  const items = [];
  let lastProvider = "";
  for (const entry of state.models) {
    if (entry.providerLabel !== lastProvider) {
      items.push({ id: `__hdr_${entry.providerLabel}`, label: entry.providerLabel, isHeader: true });
      lastProvider = entry.providerLabel;
    }
    const statusBadge = entry.active
      ? "✓ 当前"
      : entry.configured
        ? "就绪"
        : `需 ${entry.envNames[0] ?? "API_KEY"}`;
    items.push({
      id: entry.id,
      label: formatModelDisplayName(entry.model),
      description: entry.description,
      badge: statusBadge,
      badgeWarn: !entry.configured && !entry.active,
      entry
    });
  }

  openModal({
    title: "模型切换 (Models)",
    subtitle: `当前: ${formatModelDisplayName(state.currentModel?.name ?? "LinCode")}`,
    size: "large",
    searchable: true,
    searchPlaceholder: "搜索模型或提供商…",
    items,
    footerHint: "Enter 切换模型 · 未配置 Key 自动跳转录入 · Ctrl+K / 按钮配 Key",
    actions: [
      {
        label: "配置 API Key (Ctrl+K)",
        onClick: (item) => {
          const target = item?.entry ?? state.models.find((e) => e.envNames.length > 0);
          if (!target || target.envNames.length === 0) {
            showToast("当前选中项不需要配置 API Key");
            return;
          }
          openApiKeyModal(target, true);
        }
      },
      {
        label: "思考强度",
        onClick: () => openThinkingModal(true)
      }
    ],
    onSelect: async (item) => {
      const entry = item.entry;
      if (!entry.configured && entry.envNames.length > 0) {
        openApiKeyModal(entry, true);
        return;
      }
      try {
        await post("/api/models/switch", { presetId: entry.id });
        showToast(`已切换模型为 ${formatModelDisplayName(entry.model)}`);
        closeModal();
        await refreshModels();
      } catch (err) {
        state.modal.statusMessage = `✗ ${err.message}`;
        renderModal();
      }
    }
  }, pushHistory);
}

function openApiKeyModal(entry, pushHistory = true) {
  const envName = entry.envNames[0];
  const masked = entry.maskedKey ? `当前: ${entry.maskedKey}` : "当前未配置";
  openModal({
    title: `配置 API Key · ${entry.providerLabel}`,
    subtitle: `${envName} (${masked})`,
    size: "compact",
    inputMode: true,
    maskInput: true,
    inputHint: `请输入 ${envName}（仅保存于当前服务端运行内存，绝不写入日志）`,
    inputPlaceholder: "粘贴 API Key…",
    footerHint: "Enter 保存并刷新 · Esc 返回",
    onSubmitInput: async (val) => {
      if (!val.trim()) return;
      try {
        const res = await post("/api/models/key", { envName, apiKey: val.trim() });
        showToast(`已更新 ${res.updatedEnvName} (${res.maskedKey || "已保存"})`);
        await refreshModels();
        closeModal(true);
        if (state.modal?.title?.startsWith("模型切换")) {
          await openModelsModal(false);
        }
      } catch (err) {
        state.modal.statusMessage = `✗ ${err.message}`;
        renderModal();
      }
    }
  }, pushHistory);
}

async function openThinkingModal(pushHistory = false) {
  await refreshModels();
  const supported = state.currentModel?.supportedThinkingLevels ?? [];
  if (supported.length === 0) {
    showToast("当前模型不支持调整思考强度");
    return;
  }
  const choices = [null, ...supported];
  const cur = state.currentModel?.thinkingLevel ?? null;
  openModal({
    title: "思考强度 (Thinking effort)",
    subtitle: formatModelDisplayName(state.currentModel?.name ?? ""),
    size: "compact",
    items: choices.map((lv) => ({
      id: lv ?? "__default__",
      label: formatThinkingLabel(lv).text,
      description: lv === null ? "使用模型默认配置" : undefined,
      badge: lv === cur ? "✓ 当前" : undefined,
      level: lv
    })),
    onSelect: async (item) => {
      try {
        await post("/api/models/thinking", { level: item.level });
        showToast(`已设置 ${item.label}`);
        closeModal();
        await refreshModels();
      } catch (err) {
        state.modal.statusMessage = `✗ ${err.message}`;
        renderModal();
      }
    }
  }, pushHistory);
}

async function openSessionsModal(pushHistory = false) {
  await refreshSessions();
  openModal({
    title: "会话管理 (Sessions)",
    subtitle: `共 ${state.sessions.length} 个会话 · 当前: ${state.sessionId}`,
    size: "large",
    searchable: true,
    searchPlaceholder: "搜索会话 ID 或摘要…",
    items: state.sessions.map((s) => ({
      id: s.sessionId,
      label: s.sessionId,
      description: s.preview || `${s.messageCount} 条消息`,
      badge: s.active ? "✓ 当前" : `${s.messageCount} msgs`,
      session: s
    })),
    actions: [
      {
        label: "+ 新建",
        onClick: async () => {
          await post("/api/sessions", {});
          closeModal();
          await refreshSessions();
          await reloadCurrentMessages();
        }
      },
      {
        label: "分叉 (/fork)",
        onClick: async (item) => {
          if (!item) return;
          if (!item.session.active) await post(`/api/sessions/${encodeURIComponent(item.id)}/switch`);
          const res = await post(`/api/sessions/${encodeURIComponent(item.id)}/fork`, {});
          showToast(`已分叉会话 ${res.sessionId}`);
          closeModal();
          await refreshSessions();
          await reloadCurrentMessages();
        }
      },
      {
        label: "导出 MD",
        onClick: async (item) => {
          if (!item) return;
          await downloadExport(item.id, "md");
        }
      },
      {
        label: "删除",
        danger: true,
        onClick: async (item) => {
          if (!item) return;
          await api(`/api/sessions/${encodeURIComponent(item.id)}`, { method: "DELETE" });
          showToast(`已删除会话 ${item.id}`);
          await openSessionsModal(false);
          await reloadCurrentMessages();
        }
      }
    ],
    onSelect: async (item) => {
      await switchSession(item.id);
      closeModal();
    }
  }, pushHistory);
}

async function downloadExport(sessionId, format) {
  try {
    const res = await api(`/api/sessions/${encodeURIComponent(sessionId)}/export?format=${format}`);
    const blob = new Blob([res.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${res.sessionId}.${res.format}`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出 ${res.sessionId}.${res.format}`);
  } catch (err) {
    showToast(`导出失败: ${err.message}`, "error");
  }
}

function openDiffModal(initialIdx = 0, pushHistory = false) {
  const ordered = [...(state.fileDiffs ?? [])].reverse();
  if (ordered.length === 0) {
    showToast("本会话暂无文件变更");
    return;
  }
  const target = ordered[Math.max(0, Math.min(ordered.length - 1, initialIdx))];
  openModal({
    title: `文件变更 Diff · ${target.path}`,
    subtitle: `+${target.addedLines} / -${target.removedLines}（共 ${ordered.length} 个变更文件）`,
    size: "large",
    preLines: target.diffLines ?? [],
    actions: ordered.length > 1
      ? ordered.map((f, idx) => ({
          label: `${idx === initialIdx ? "▸ " : ""}${f.path.split(/[\\/]/).pop()}`,
          onClick: () => openDiffModal(idx, false)
        }))
      : []
  }, pushHistory);
}

function openTasksModal(pushHistory = false) {
  const steps = state.taskPlan?.steps ?? [];
  openModal({
    title: "任务规划 (Tasks)",
    subtitle: state.taskPlan?.goal || "当前会话任务步骤",
    size: "medium",
    items: steps.map((st, idx) => ({
      id: String(idx),
      label: `${idx + 1}. ${st.title}`,
      description: st.preview,
      badge: st.status
    })),
    emptyText: "暂无任务规划步骤"
  }, pushHistory);
}

async function openTrajectoryModal(pushHistory = false) {
  const data = await api("/api/trajectory");
  const lines = [];
  for (const turn of data.turns ?? []) {
    lines.push(`── 回合 #${turn.turnIndex} [${turn.status}] ──`);
    lines.push(`输入: ${turn.userInput}`);
    for (const step of turn.steps ?? []) {
      const usage = step.usage
        ? `tokens ${step.usage.totalTokens} (p:${step.usage.promptTokens}/c:${step.usage.completionTokens})`
        : "无用量";
      lines.push(`  step ${step.step}: ${usage}`);
      for (const t of step.tools ?? []) {
        const dec = t.policy ? ` [${t.policy.decision}]` : "";
        lines.push(`    ⚙ ${t.name}${dec} -> ${t.ok === false ? "✗" : "✓"} ${t.outputPreview ?? ""}`);
      }
    }
    lines.push("");
  }
  openModal({
    title: "执行轨迹 (Trajectory)",
    subtitle: `共 ${(data.turns ?? []).length} 个回合`,
    size: "large",
    preLines: lines.length > 0 ? lines : ["暂无执行轨迹"]
  }, pushHistory);
}

async function openPluginsModal(pushHistory = false) {
  await refreshPlugins();
  const groups = [
    { key: "discovered", label: "本地发现 (.lincode/plugins)" },
    { key: "package", label: "npm 包插件" },
    { key: "configured", label: "显式配置插件" },
    { key: "builtin", label: "内置插件" }
  ];
  const items = [];
  for (const g of groups) {
    const matched = state.plugins.filter((p) => p.source === g.key);
    if (matched.length === 0) continue;
    items.push({ id: `__hdr_${g.key}`, label: `${g.label} (${matched.length})`, isHeader: true });
    for (const p of matched) {
      items.push({
        id: p.id,
        label: p.id,
        description: `v${p.version}${p.permissionTier ? ` · ${p.permissionTier}` : ""}${p.error ? ` · ${p.error}` : ""}`,
        badge: `${p.state}${p.protected ? " · 核心" : ""}`,
        badgeWarn: p.state !== "active",
        plugin: p
      });
    }
  }
  openModal({
    title: "插件管理 (Plugins)",
    subtitle: `已注册 ${state.plugins.length} 个插件`,
    size: "large",
    searchable: true,
    items,
    actions: [
      {
        label: "启用/禁用",
        onClick: async (item) => {
          if (!item?.plugin) return;
          if (item.plugin.protected) {
            showToast("核心插件受保护不可禁用", "error");
            return;
          }
          await post(`/api/plugins/${encodeURIComponent(item.id)}/toggle`, { enabled: !item.plugin.enabled });
          showToast(`已${item.plugin.enabled ? "禁用" : "启用"} ${item.id}`);
          await openPluginsModal(false);
        }
      },
      {
        label: "热重载",
        onClick: async (item) => {
          if (!item?.plugin) return;
          await post(`/api/plugins/${encodeURIComponent(item.id)}/reload`);
          showToast(`已热重载 ${item.id}`);
          await openPluginsModal(false);
        }
      }
    ]
  }, pushHistory);
}

async function openToolsModal(pushHistory = false) {
  const data = await api("/api/tools");
  const tools = data.tools ?? [];
  openModal({
    title: "已装配工具 (Tools)",
    subtitle: `共 ${tools.length} 个工具`,
    size: "large",
    searchable: true,
    items: tools.map((t) => ({
      id: t.name,
      label: t.name,
      description: t.description,
      badge: t.interactive ? "交互" : undefined
    }))
  }, pushHistory);
}

async function openRagModal(initialQuery = "", pushHistory = false) {
  if (!initialQuery) {
    let statsText = "工作区检索索引";
    try {
      const s = await api("/api/rag/stats");
      statsText = `${s.stats.fileCount} 文件 · ${s.stats.chunkCount} 分块`;
    } catch {
      /* 可能未装配 rag-basic */
    }
    openModal({
      title: "代码检索 (RAG)",
      subtitle: statsText,
      size: "medium",
      inputMode: true,
      inputHint: "输入检索关键词（BM25 + 向量混合检索），或点击下方重建索引",
      inputPlaceholder: "例如：PluginRuntime reload",
      actions: [
        {
          label: "重建索引",
          onClick: async () => {
            try {
              const r = await post("/api/rag/reindex");
              showToast(`索引完成: ${r.stats.fileCount} 文件 / ${r.stats.chunkCount} 分块`);
              await openRagModal("", false);
            } catch (err) {
              showToast(`重建失败: ${err.message}`, "error");
            }
          }
        }
      ],
      onSubmitInput: (q) => {
        if (q.trim()) void openRagModal(q.trim(), true);
      }
    }, pushHistory);
    return;
  }

  try {
    const res = await post("/api/rag/search", { query: initialQuery, topK: 8 });
    const lines = (res.hits ?? []).flatMap((h, idx) => [
      `#${idx + 1} ${h.path}:${h.startLine}-${h.endLine} (score=${h.score.toFixed(3)})`,
      h.snippet,
      ""
    ]);
    openModal({
      title: `RAG 检索结果 · "${initialQuery}"`,
      subtitle: `命中 ${(res.hits ?? []).length} 条`,
      size: "large",
      preLines: lines.length > 0 ? lines : ["未找到相关片段"]
    }, pushHistory);
  } catch (err) {
    showToast(`RAG 检索失败: ${err.message}`, "error");
  }
}

async function refreshSubagentsQuiet() {
  try {
    const data = await api("/api/subagents");
    state.subagents = data.runs ?? [];
    state.subagentBudget = data.budget ?? null;
    renderSidebar();
    if (state.modal?.kind === "agents") {
      await openAgentsModal(false);
    }
  } catch {
    /* 忽略刷新瞬断 */
  }
}

async function openAgentsModal(pushHistory = false) {
  const data = await api("/api/subagents");
  const runs = data.runs ?? [];
  const backends = (data.backends ?? []).map((b) => (typeof b === "string" ? b : b.id));
  const b = data.budget;
  if (b) state.subagentBudget = b;
  const budgetSummary = b
    ? ` · 活跃 ${b.activeRuns} · 共享步数 ${b.usedSteps}/${b.maxTotalSteps} · 工具 ${b.usedToolCalls}/${b.maxTotalToolCalls}`
    : "";
  openModal({
    kind: "agents",
    title: "子代理实时观测 (Subagents)",
    subtitle: `后端: ${backends.join(", ") || "builtin"} · 记录 ${runs.length} 条${budgetSummary}`,
    size: "large",
    items: runs.map((r) => ({
      id: r.runId,
      label: `${r.role || r.runId.slice(0, 8)} (d=${r.depth ?? 1})`,
      description: `${r.backend} · steps=${r.steps} · tools=${r.toolCallsExecuted}${r.lastProgress ? ` · ${r.lastProgress}` : ""} · ${r.task.slice(0, 48)}`,
      badge: r.status,
      badgeWarn: r.status === "failed" || r.status === "cancelled" || r.status === "budget_exhausted",
      run: r
    })),
    emptyText: "暂无子代理运行记录",
    onSelect: (item) => {
      if (!item?.run) return;
      const r = item.run;
      openModal({
        title: `子代理详情 · ${r.role || r.runId}`,
        subtitle: `${r.runId} · ${r.status} · ${r.backend}`,
        size: "large",
        preLines: [
          `Run ID: ${r.runId}`,
          `状态: ${r.status} (depth=${r.depth ?? 1}, mode=${r.mode ?? "isolated"})`,
          `统计: steps=${r.steps}, tools=${r.toolCallsExecuted}`,
          ...(r.lastProgress ? [`最新进度: ${r.lastProgress}`] : []),
          `任务: ${r.task}`,
          "",
          ...(r.reply || r.error || "(暂无输出)").split(/\r?\n/)
        ]
      }, true);
    },
    actions: [
      {
        label: "取消选中任务",
        danger: true,
        onClick: async (item) => {
          if (!item?.run) return;
          await post(`/api/subagents/${encodeURIComponent(item.id)}/cancel`);
          await openAgentsModal(false);
        }
      },
      {
        label: "全部取消",
        danger: true,
        onClick: async () => {
          await post("/api/subagents/cancel-all");
          await openAgentsModal(false);
        }
      }
    ]
  }, pushHistory);
}

async function openMcpModal(pushHistory = false) {
  try {
    const res = await post("/api/commands/execute", { line: "/mcp" });
    const lines = (res.lines ?? []).map((l) => l.text);
    openModal({
      title: "MCP 服务与资源 (/mcp)",
      subtitle: "已连接 MCP 服务器、工具、Resources 与 Prompts",
      size: "large",
      preLines: lines.length > 0 ? lines : ["未配置或未发现 MCP 服务输出"]
    }, pushHistory);
  } catch (err) {
    showToast(`查询 MCP 失败: ${err.message}`, "error");
  }
}

function openKeysModal(pushHistory = false) {
  openModal({
    title: "快捷键面板 (Shortcuts)",
    subtitle: "与 cli-tui 保持一致的键盘优先热键",
    size: "medium",
    items: [
      { id: "k1", label: "Tab", description: "输入框为空时切换 Plan / Build 模式" },
      { id: "k2", label: "Shift+Tab / Ctrl+P", description: "打开或轮换权限档位浮层" },
      { id: "k3", label: "Ctrl+B", description: "折叠 / 展开右侧任务与 Diff 边栏" },
      { id: "k4", label: "Ctrl+O", description: "折叠 / 展开全部长工具输出" },
      { id: "k5", label: "Ctrl+E", description: "折叠 / 展开全部工具执行流程组" },
      { id: "k6", label: "Ctrl+G", description: "打开文件变更完整 Diff 弹窗" },
      { id: "k7", label: "Alt+S", description: "打开 / 关闭左侧会话列表抽屉" },
      { id: "k8", label: "F1 / Alt+K", description: "打开快捷键面板" },
      { id: "k9", label: "Esc", description: "关闭弹窗/浮层，或中断生成中的回合" }
    ]
  }, pushHistory);
}

function openHelpModal() {
  openModal({
    title: `LinCode v${state.version} · 帮助与诊断`,
    subtitle: `工作目录: ${state.cwd}`,
    size: "medium",
    items: [
      { id: "models", label: "模型与 API Key (/models)", description: "切换厂商预设、配置 Key 与思考强度", badge: formatModelDisplayName(state.currentModel?.name ?? "") },
      { id: "sessions", label: "多会话管理 (/sessions)", description: "搜索、切换、分叉、导出或删除会话", badge: `${state.sessions.length} 个` },
      { id: "tools", label: "已装配工具 (/tools)", description: "查看全部可用工具清单", badge: `${state.toolNames.length} 个` },
      { id: "plugins", label: "插件管理 (/plugins)", description: "启停或热重载插件", badge: `${state.plugins.length} 个` },
      { id: "mcp", label: "MCP 能力 (/mcp)", description: "查看 MCP 工具、Resources 与 Prompts" },
      { id: "rag", label: "代码检索 (/rag)", description: "混合 BM25 + 向量检索工作区资料" },
      { id: "keys", label: "快捷键面板 (/keys)", description: "查看全部键盘快捷键" }
    ],
    onSelect: (item) => {
      if (item.id === "models") void openModelsModal(true);
      else if (item.id === "sessions") void openSessionsModal(true);
      else if (item.id === "tools") void openToolsModal(true);
      else if (item.id === "plugins") void openPluginsModal(true);
      else if (item.id === "mcp") void openMcpModal(true);
      else if (item.id === "rag") void openRagModal("", true);
      else if (item.id === "keys") openKeysModal(true);
    }
  });
}

async function runSlashCommand(rawLine) {
  const trimmed = rawLine.trim();
  const spaceIdx = trimmed.search(/\s/);
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (cmd === "/models" || cmd === "/model") {
    await openModelsModal();
    return;
  }
  if (cmd === "/thinking" || cmd === "/think") {
    await openThinkingModal();
    return;
  }
  if (cmd === "/sessions" || cmd === "/session") {
    await openSessionsModal();
    return;
  }
  if (cmd === "/new") {
    await post("/api/sessions", {});
    await refreshSessions();
    await reloadCurrentMessages();
    return;
  }
  if (cmd === "/fork") {
    const res = await post(`/api/sessions/${encodeURIComponent(state.sessionId)}/fork`, {});
    showToast(`已分叉新会话 ${res.sessionId}`);
    await refreshSessions();
    await reloadCurrentMessages();
    return;
  }
  if (cmd === "/compact") {
    try {
      const res = await post("/api/compact", { instructions: arg || undefined, force: true });
      showToast(res.compacted ? `已压缩 ${res.compactedMessages} 条消息 (${res.beforeTokens}→${res.afterTokens})` : "无需压缩");
      await refreshState();
    } catch (err) {
      showToast(`压缩失败: ${err.message}`, "error");
    }
    return;
  }
  if (cmd === "/tasks") { openTasksModal(); return; }
  if (cmd === "/diff") { openDiffModal(0); return; }
  if (cmd === "/keys" || cmd === "/shortcuts") { openKeysModal(); return; }
  if (cmd === "/help") { openHelpModal(); return; }
  if (cmd === "/trajectory" || cmd === "/trace") { await openTrajectoryModal(); return; }
  if (cmd === "/tools") { await openToolsModal(); return; }
  if (cmd === "/plugins") { await openPluginsModal(); return; }
  if (cmd === "/mcp" && !arg) { await openMcpModal(); return; }
  if (cmd === "/rag") { await openRagModal(arg); return; }
  if (cmd === "/agents") { await openAgentsModal(); return; }
  if (cmd === "/perm") { togglePermPopup(true); return; }
  if (cmd === "/clear") {
    state.entries = [];
    renderTranscript();
    return;
  }

  // 兜底转发给 CommandRegistry（如自定义插件注册的斜杠命令或带参 /mcp）
  try {
    const res = await post("/api/commands/execute", { line: trimmed });
    if (!res.handled) {
      showToast(`未知命令: ${cmd}`, "error");
      return;
    }
    for (const l of res.lines ?? []) {
      if (state.entries.length === 0) setWelcomeNotice(l.text, l.kind === "error" ? "error" : "info");
      else state.entries.push({ kind: "note", level: l.kind === "error" ? "error" : l.kind === "warn" ? "warn" : "", text: l.text });
    }
    if (res.action === "clear") state.entries = [];
    renderTranscript();
  } catch (err) {
    showToast(`命令执行失败: ${err.message}`, "error");
  }
}

// ── 数据刷新与 SSE 订阅 ──────────────────────────────────────────
async function refreshState() {
  const data = await api("/api/state");
  state.version = data.version || state.version;
  state.cwd = data.cwd || state.cwd;
  state.sessionId = data.sessionId || "";
  state.mode = data.mode || "build";
  state.permissionMode = data.permissionMode || "ask";
  state.toolNames = data.toolNames ?? [];
  state.currentModel = data.model;
  state.taskPlan = data.taskPlan ?? { steps: [], updatedAt: "" };
  state.fileDiffs = data.fileDiffs ?? [];
  state.subagents = data.subagents ?? [];
  state.subagentBudget = data.subagentBudget ?? null;
  state.plugins = data.plugins ?? [];
  state.pendingApprovals = data.pendingApprovals ?? [];
  state.pendingQuestions = data.pendingQuestions ?? [];
  if (data.contextPressure) {
    state.maxContextTokens = data.contextPressure.maxContextTokens || 128000;
    state.lastTokens = data.contextPressure.estimatedTokens || state.lastTokens;
  }
  setRunning(Boolean(data.isRunning));
  renderHeaderAndMeta();
  renderSidebar();
  syncViewMode();
}

async function refreshSessions() {
  try {
    const data = await api("/api/sessions");
    state.sessionId = data.currentSessionId || state.sessionId;
    state.sessions = data.sessions ?? [];
    renderSessionDrawer();
  } catch {
    /* 静默 */
  }
}

function renderSessionDrawer() {
  const list = $("session-list");
  if (!list) return;
  const kw = ($("session-filter")?.value ?? "").trim().toLowerCase();
  list.replaceChildren();
  const filtered = kw
    ? state.sessions.filter((s) => s.sessionId.toLowerCase().includes(kw) || (s.preview ?? "").toLowerCase().includes(kw))
    : state.sessions;
  if (filtered.length === 0) {
    list.append(el("li", "dim-text", kw ? "无匹配会话" : "暂无历史会话"));
    return;
  }
  for (const s of filtered) {
    const li = el("li", `session-item${s.active ? " active" : ""}`);
    li.append(el("div", "session-id", s.sessionId), el("div", "session-preview", s.preview || `${s.messageCount} 条消息`));
    li.addEventListener("click", () => {
      void switchSession(s.sessionId);
      toggleDrawer(false);
    });
    const acts = el("div", "session-actions");
    const forkBtn = el("button", "tui-btn small", "分叉");
    forkBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!s.active) await post(`/api/sessions/${encodeURIComponent(s.sessionId)}/switch`);
      await post(`/api/sessions/${encodeURIComponent(s.sessionId)}/fork`, {});
      await refreshSessions();
      await reloadCurrentMessages();
    });
    const delBtn = el("button", "tui-btn small danger", "删除");
    delBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      await api(`/api/sessions/${encodeURIComponent(s.sessionId)}`, { method: "DELETE" });
      await refreshSessions();
      await reloadCurrentMessages();
    });
    acts.append(forkBtn, delBtn);
    li.append(acts);
    list.append(li);
  }
}

async function refreshModels() {
  try {
    const data = await api("/api/models");
    state.models = data.presets ?? [];
    state.currentModel = data.current;
    renderHeaderAndMeta();
  } catch {
    /* 未装配时静默 */
  }
}

async function refreshPlugins() {
  try {
    const data = await api("/api/plugins");
    state.plugins = data.plugins ?? [];
  } catch {
    /* 静默 */
  }
}

async function refreshCommands() {
  try {
    const data = await api("/api/commands");
    state.serverCommands = data.commands ?? [];
  } catch {
    /* 静默 */
  }
}

async function switchSession(sessionId) {
  if (sessionId === state.sessionId) return;
  try {
    const res = await post(`/api/sessions/${encodeURIComponent(sessionId)}/switch`);
    state.sessionId = res.sessionId;
    loadHistoryIntoEntries(res.messages ?? []);
    await refreshSessions();
    await refreshState();
  } catch (err) {
    showToast(`会话切换失败: ${err.message}`, "error");
  }
}

async function reloadCurrentMessages() {
  if (!state.sessionId) {
    loadHistoryIntoEntries([]);
    return;
  }
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/messages`);
    loadHistoryIntoEntries(data.messages ?? []);
  } catch {
    loadHistoryIntoEntries([]);
  }
}

async function setPermissionMode(mode) {
  try {
    await post("/api/permission", { permissionMode: mode });
  } catch (err) {
    showToast(`权限切换失败: ${err.message}`, "error");
  }
}

const SSE_EVENTS = [
  "agent:turn:start", "agent:step:start", "agent:text:delta", "agent:step:end",
  "agent:tool:start", "agent:tool:end", "agent:question:answered", "agent:turn:end",
  "web:turn:error", "context:compacted",
  "approval:pending", "approval:resolved",
  "question:pending", "question:resolved",
  "task:plan:updated", "task:files:updated", "policy:decision",
  "runtime:mode:changed", "runtime:permission:changed", "model:switched",
  "session:switched", "session:forked", "session:deleted", "session:cleared",
  "session:active-deleted", "plugins:changed",
  "subagent:spawned", "subagent:progress", "subagent:completed",
  "subagent:failed", "subagent:cancelled"
];

function handleSseEvent(name, data) {
  switch (name) {
    case "agent:turn:start":
      state.turnStartMs = Date.now();
      setRunning(true);
      setWelcomeNotice("");
      if (!state.sessionTitle && data.userInput) {
        const line = String(data.userInput).replace(/\s+/g, " ").trim();
        state.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
      }
      state.entries.push({ kind: "user", text: data.userInput ?? "" });
      state.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
      state.userScrolledUp = false;
      renderTranscript();
      renderSidebar();
      break;

    case "agent:text:delta": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      const last = state.entries[state.entries.length - 1];
      if (last && last.kind === "assistant" && last.step === data.step) {
        last.text += data.delta ?? "";
      } else {
        state.entries.push({ kind: "assistant", step: data.step, text: data.delta ?? "" });
      }
      scheduleTranscriptRender();
      break;
    }

    case "agent:tool:start": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      state.entries.push({
        kind: "tool",
        callId: data.callId,
        name: data.name,
        rawArguments: data.rawArguments ?? "",
        argsPreview: formatArgsPreview(data.rawArguments ?? ""),
        status: "running",
        startedAt: Date.now(),
        collapsed: true
      });
      renderTranscript();
      break;
    }

    case "agent:tool:end": {
      const target = [...state.entries].reverse().find((e) => e.kind === "tool" && e.callId === data.callId);
      if (target) {
        target.status = data.ok ? "ok" : "error";
        target.elapsedMs = target.startedAt ? Date.now() - target.startedAt : undefined;
        target.fullOutput = data.fullOutput ?? data.outputPreview ?? "";
        const compact = target.fullOutput.replace(/\r?\n/g, " ⏎ ").trim();
        target.resultPreview = compact.length > 72 ? `${compact.slice(0, 69)}...` : (compact || "done");
      }
      renderTranscript();
      break;
    }

    case "agent:question:answered":
      if (data.content) {
        state.entries.push({ kind: "note", level: "", text: data.content });
        renderTranscript();
      }
      break;

    case "agent:turn:end": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      setRunning(false);
      if (data.usage?.totalTokens) {
        state.lastTokens += data.usage.totalTokens;
      }
      const elapsedSec = ((Date.now() - (state.turnStartMs || Date.now())) / 1000).toFixed(2);
      state.entries.push({
        kind: "turn_summary",
        elapsedSec,
        summary: {
          mode: state.mode,
          status: data.status,
          steps: data.steps ?? 0,
          toolCallsExecuted: data.toolCallsExecuted ?? 0,
          usage: data.usage,
          endReason: data.endReason
        }
      });
      if (data.status === "error" && data.error) {
        state.entries.push({ kind: "note", level: "error", text: `✗ 回合异常: ${data.error}` });
      }
      setStatusMsg(`回合结束: ${data.status}`);
      renderTranscript();
      renderSidebar();
      void refreshSessions();
      break;
    }

    case "web:turn:error":
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      setRunning(false);
      if (data.error) {
        state.entries.push({ kind: "note", level: "error", text: `✗ 执行错误: ${data.error}` });
        renderTranscript();
      }
      break;

    case "context:compacted":
      showToast(`上下文已压缩 (${data.beforeTokens ?? ""}→${data.afterTokens ?? ""} tokens)`);
      void refreshState();
      break;

    case "policy:decision":
      if (data.decision === "deny" && data.reason) {
        state.entries.push({ kind: "note", level: "warn", text: `⚠ 策略拦截 [${data.toolName}]: ${data.reason}` });
        renderTranscript();
      }
      break;

    case "approval:pending":
      state.pendingApprovals.push(data);
      state.dockSelectedIdx = 0;
      syncViewMode();
      break;

    case "approval:resolved":
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.approvalId !== data.approvalId);
      state.dockSelectedIdx = 0;
      if (data.reason !== "session_memory") {
        state.entries.push({ kind: "note", level: "", text: `ℹ 审批已${data.approved ? "批准" : "拒绝"}（${data.reason}）` });
      }
      renderTranscript();
      break;

    case "question:pending":
      state.pendingQuestions.push(data);
      initQuestionDraft(data);
      syncViewMode();
      break;

    case "question:resolved":
      state.pendingQuestions = state.pendingQuestions.filter((q) => q.questionId !== data.questionId);
      if (state.questionDraft?.questionId === data.questionId) state.questionDraft = null;
      syncViewMode();
      break;

    case "task:plan:updated":
      state.taskPlan = data;
      renderSidebar();
      break;

    case "task:files:updated":
      state.fileDiffs = data ?? [];
      if (state.fileDiffs.length > 0) state.selectedFileIndex = 0;
      renderSidebar();
      break;

    case "runtime:mode:changed":
      state.mode = data.mode;
      renderHeaderAndMeta();
      break;

    case "runtime:permission:changed":
      state.permissionMode = data.permissionMode;
      renderHeaderAndMeta();
      break;

    case "model:switched":
      void refreshModels();
      break;

    case "session:switched":
    case "session:forked":
    case "session:deleted":
    case "session:cleared":
    case "session:active-deleted":
      void refreshSessions();
      void refreshState();
      break;

    case "plugins:changed":
      void refreshPlugins();
      break;

    case "subagent:spawned": {
      const idx = state.subagents.findIndex((r) => r.runId === data.runId);
      const entry = {
        runId: data.runId,
        role: data.role || "subagent",
        backend: data.backend || "builtin",
        mode: data.mode || "isolated",
        depth: data.depth ?? 1,
        task: "",
        status: "running",
        steps: 0,
        toolCallsExecuted: 0
      };
      if (idx >= 0) Object.assign(state.subagents[idx], entry);
      else state.subagents.push(entry);
      renderSidebar();
      void refreshSubagentsQuiet();
      break;
    }

    case "subagent:progress": {
      const target = state.subagents.find((r) => r.runId === data.runId);
      if (target) {
        if (typeof data.message === "string") target.lastProgress = data.message;
        if (typeof data.steps === "number") target.steps = data.steps;
        if (typeof data.toolCallsExecuted === "number") target.toolCallsExecuted = data.toolCallsExecuted;
        renderSidebar();
      }
      if (state.modal?.kind === "agents") {
        void refreshSubagentsQuiet();
      }
      break;
    }

    case "subagent:completed":
    case "subagent:failed":
    case "subagent:cancelled":
      void refreshSubagentsQuiet();
      break;

    default:
      break;
  }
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
      state.reconnectTimer = setTimeout(connectSse, 2000);
    };
    for (const name of SSE_EVENTS) {
      source.addEventListener(name, (ev) => {
        try {
          handleSseEvent(name, JSON.parse(ev.data));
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

// ── 输入发送与全局热键 ───────────────────────────────────────────
function autoResizeInput() {
  const input = $("chat-input");
  if (!input) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(160, Math.max(24, input.scrollHeight))}px`;
}

async function sendCurrentInput() {
  if (state.isRunning) {
    try {
      await post("/api/chat/cancel");
      setStatusMsg("已请求取消当前回合");
    } catch (err) {
      showToast(`取消失败: ${err.message}`, "error");
    }
    return;
  }
  const input = $("chat-input").value.trim();
  if (!input) return;

  state.inputHistory.push(input);
  state.inputHistoryIdx = -1;
  $("chat-input").value = "";
  autoResizeInput();
  closeSlashPopup();

  if (input.startsWith("/")) {
    await runSlashCommand(input);
    return;
  }

  try {
    await post("/api/chat/turn", { input });
    setRunning(true);
  } catch (err) {
    showToast(`发送失败: ${err.message}`, "error");
    $("chat-input").value = input;
    autoResizeInput();
  }
}

function toggleDrawer(force) {
  const drawer = $("session-drawer");
  const backdrop = $("drawer-backdrop");
  if (!drawer || !backdrop) return;
  const open = force !== undefined ? force : drawer.classList.contains("hidden");
  drawer.classList.toggle("hidden", !open);
  backdrop.classList.toggle("hidden", !open);
}

function handlePromptDockKey(ev) {
  if (!hasActiveDock() || state.modal) return false;
  if (document.activeElement?.classList.contains("dock-custom-input")) return false;

  const opts = getCurrentDockOptions();
  if (opts.length === 0) return false;

  if (ev.key === "ArrowUp") {
    ev.preventDefault();
    state.dockSelectedIdx = (state.dockSelectedIdx - 1 + opts.length) % opts.length;
    renderPromptDock();
    return true;
  }
  if (ev.key === "ArrowDown") {
    ev.preventDefault();
    state.dockSelectedIdx = (state.dockSelectedIdx + 1) % opts.length;
    renderPromptDock();
    return true;
  }
  if (ev.key === "Escape") {
    ev.preventDefault();
    if (state.pendingApprovals.length > 0) void submitApprovalDecision("deny");
    else void submitQuestionAnswers(true);
    return true;
  }
  if (ev.key === "Enter" && !state.imeComposing) {
    ev.preventDefault();
    if (state.pendingApprovals.length > 0) {
      void submitApprovalDecision(opts[state.dockSelectedIdx].id);
    } else {
      const q = state.questionDraft.questions[state.questionDraft.qIdx];
      if (q.multiple && state.questionDraft.answers[state.questionDraft.qIdx].size > 0 && !opts[state.dockSelectedIdx].isCustom) {
        if (state.questionDraft.qIdx + 1 < state.questionDraft.questions.length) {
          state.questionDraft.qIdx += 1;
          state.dockSelectedIdx = 0;
          renderPromptDock();
        } else {
          void submitQuestionAnswers(false);
        }
      } else {
        confirmQuestionOption(state.dockSelectedIdx);
      }
    }
    return true;
  }
  if (state.questionDraft && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) {
    const total = state.questionDraft.questions.length;
    if (total > 1) {
      ev.preventDefault();
      state.questionDraft.qIdx = (state.questionDraft.qIdx + (ev.key === "ArrowRight" ? 1 : -1) + total) % total;
      state.questionDraft.editingCustom = false;
      state.dockSelectedIdx = 0;
      renderPromptDock();
      return true;
    }
  }
  if (/^[1-9]$/.test(ev.key)) {
    const idx = Number(ev.key) - 1;
    if (idx >= 0 && idx < opts.length) {
      ev.preventDefault();
      state.dockSelectedIdx = idx;
      if (state.pendingApprovals.length > 0) void submitApprovalDecision(opts[idx].id);
      else confirmQuestionOption(idx);
      return true;
    }
  }
  return false;
}

function bindEvents() {
  const input = $("chat-input");
  input.addEventListener("compositionstart", () => { state.imeComposing = true; });
  input.addEventListener("compositionend", () => { state.imeComposing = false; });
  input.addEventListener("input", () => {
    autoResizeInput();
    updateSlashPopupFromInput();
  });

  input.addEventListener("keydown", (ev) => {
    if (state.imeComposing || ev.isComposing) return;

    if (state.permOpen) {
      if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
        ev.preventDefault();
        state.permSelectedIdx = (state.permSelectedIdx + (ev.key === "ArrowDown" ? 1 : -1) + PERMISSION_OPTIONS.length) % PERMISSION_OPTIONS.length;
        renderPermPopup();
        return;
      }
      if (ev.key === "Enter") {
        ev.preventDefault();
        const chosen = PERMISSION_OPTIONS[state.permSelectedIdx];
        togglePermPopup(false);
        if (chosen) void setPermissionMode(chosen.mode);
        return;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        togglePermPopup(false);
        return;
      }
    }

    if (state.slashOpen) {
      if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
        ev.preventDefault();
        state.slashSelectedIdx = (state.slashSelectedIdx + (ev.key === "ArrowDown" ? 1 : -1) + state.slashItems.length) % state.slashItems.length;
        renderSlashPopup();
        return;
      }
      if (ev.key === "Tab") {
        ev.preventDefault();
        const chosen = state.slashItems[state.slashSelectedIdx];
        if (chosen) {
          input.value = `${chosen.name} `;
          autoResizeInput();
          closeSlashPopup();
        }
        return;
      }
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        const chosen = state.slashItems[state.slashSelectedIdx];
        closeSlashPopup();
        input.value = "";
        autoResizeInput();
        if (chosen) void runSlashCommand(chosen.name);
        return;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeSlashPopup();
        return;
      }
    }

    if (ev.key === "Tab" && !ev.shiftKey && input.value === "") {
      ev.preventDefault();
      const next = state.mode === "plan" ? "build" : "plan";
      void post("/api/mode", { mode: next });
      return;
    }

    if (ev.key === "ArrowUp" && input.selectionStart === 0 && input.selectionEnd === 0 && state.inputHistory.length > 0) {
      ev.preventDefault();
      state.inputHistoryIdx = state.inputHistoryIdx === -1
        ? state.inputHistory.length - 1
        : Math.max(0, state.inputHistoryIdx - 1);
      input.value = state.inputHistory[state.inputHistoryIdx];
      autoResizeInput();
      return;
    }

    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      void sendCurrentInput();
    }
  });

  // 全局键盘热键（与 cli-tui 对齐）
  document.addEventListener("keydown", (ev) => {
    if (state.modal) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeModal(state.modalStack.length > 0);
        return;
      }
      if (ev.ctrlKey && ev.key.toLowerCase() === "k" && state.modal.title?.startsWith("模型切换")) {
        ev.preventDefault();
        const sel = getCurrentSelectedModalItem();
        if (sel?.entry?.envNames?.length) openApiKeyModal(sel.entry, true);
        return;
      }
      if (!state.modal.inputMode && state.modal.items) {
        const selectable = getFilteredModalItems().filter((it) => !it.isHeader);
        if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
          ev.preventDefault();
          if (selectable.length > 0) {
            state.modalSelectedIdx = (state.modalSelectedIdx + (ev.key === "ArrowDown" ? 1 : -1) + selectable.length) % selectable.length;
            renderModal();
          }
          return;
        }
        if (ev.key === "Enter" && !state.imeComposing) {
          ev.preventDefault();
          const sel = selectable[state.modalSelectedIdx];
          if (sel) state.modal.onSelect?.(sel);
          return;
        }
      }
      return;
    }

    if (handlePromptDockKey(ev)) return;

    if (ev.key === "Tab" && ev.shiftKey) {
      ev.preventDefault();
      togglePermPopup();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "p") {
      ev.preventDefault();
      togglePermPopup();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "b") {
      ev.preventDefault();
      if (window.innerWidth <= 960) document.body.classList.toggle("force-show-right");
      else document.body.classList.toggle("collapse-right");
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "o") {
      ev.preventDefault();
      toggleAllToolOutputs();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "e") {
      ev.preventDefault();
      toggleAllToolGroups();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "g") {
      ev.preventDefault();
      openDiffModal(state.selectedFileIndex);
      return;
    }
    if (ev.key === "F1" || (ev.altKey && ev.key.toLowerCase() === "k")) {
      ev.preventDefault();
      openKeysModal();
      return;
    }
    if (ev.altKey && ev.key.toLowerCase() === "s") {
      ev.preventDefault();
      toggleDrawer();
      return;
    }
    if (ev.key === "Escape" && state.isRunning) {
      ev.preventDefault();
      void sendCurrentInput();
    }
  });

  // 弹窗过滤与输入提交
  $("dialog-search-input")?.addEventListener("input", (ev) => {
    state.modalSearch = ev.target.value;
    state.modalSelectedIdx = 0;
    renderModal();
  });
  $("dialog-value-input")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !state.imeComposing && !ev.isComposing) {
      ev.preventDefault();
      state.modal?.onSubmitInput?.(ev.target.value);
    }
  });
  $("dialog-value-submit")?.addEventListener("click", () => {
    state.modal?.onSubmitInput?.($("dialog-value-input").value);
  });
  $("dialog-back-btn")?.addEventListener("click", () => closeModal(true));
  $("dialog-close-btn")?.addEventListener("click", () => closeModal(false));

  // 时间线滚动侦听 + Jump to latest
  const timeline = $("timeline");
  timeline?.addEventListener("scroll", () => {
    const dist = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
    state.userScrolledUp = dist > 28;
    updateJumpLatestPill();
  });
  $("jump-latest-btn")?.addEventListener("click", () => {
    state.userScrolledUp = false;
    timeline.scrollTop = timeline.scrollHeight;
    updateJumpLatestPill();
  });

  // 按钮绑定
  $("send-btn")?.addEventListener("click", () => void sendCurrentInput());
  $("meta-mode-btn")?.addEventListener("click", () => {
    const next = state.mode === "plan" ? "build" : "plan";
    void post("/api/mode", { mode: next });
  });
  $("meta-model-btn")?.addEventListener("click", () => void openModelsModal());
  $("meta-thinking-btn")?.addEventListener("click", () => void openThinkingModal());
  $("meta-perm-btn")?.addEventListener("click", () => togglePermPopup());

  $("welcome-help-link")?.addEventListener("click", openHelpModal);
  $("welcome-tools-link")?.addEventListener("click", () => void openToolsModal());
  $("open-commands-btn")?.addEventListener("click", openHelpModal);
  $("open-models-btn")?.addEventListener("click", () => void openModelsModal());
  $("toggle-groups-btn")?.addEventListener("click", toggleAllToolGroups);
  $("toggle-tools-btn")?.addEventListener("click", toggleAllToolOutputs);
  $("open-diff-modal-btn")?.addEventListener("click", () => openDiffModal(state.selectedFileIndex));
  $("toggle-sidebar-btn")?.addEventListener("click", () => {
    if (window.innerWidth <= 960) document.body.classList.toggle("force-show-right");
    else document.body.classList.toggle("collapse-right");
  });
  $("sb-diff-expand")?.addEventListener("click", () => openDiffModal(state.selectedFileIndex));
  $("sb-agents-modal-btn")?.addEventListener("click", () => void openAgentsModal());

  $("open-drawer-btn")?.addEventListener("click", () => toggleDrawer(true));
  $("close-drawer-btn")?.addEventListener("click", () => toggleDrawer(false));
  $("drawer-backdrop")?.addEventListener("click", () => toggleDrawer(false));
  $("session-filter")?.addEventListener("input", renderSessionDrawer);
  $("drawer-new-session")?.addEventListener("click", async () => {
    await post("/api/sessions", {});
    await refreshSessions();
    await reloadCurrentMessages();
    toggleDrawer(false);
  });
  $("drawer-sessions-modal")?.addEventListener("click", () => {
    toggleDrawer(false);
    void openSessionsModal();
  });

  $("token-submit")?.addEventListener("click", async () => {
    const value = $("token-input").value.trim();
    if (!value) return;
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
  await Promise.all([refreshState(), refreshSessions(), refreshModels(), refreshCommands()]);
  await reloadCurrentMessages();
  await connectSse();
}

const wLogo = $("welcome-logo");
if (wLogo) wLogo.replaceChildren(createLinCodeLogoSvg("lincode-logo-hero"));
const dLogo = $("drawer-brand-logo");
if (dLogo) dLogo.replaceChildren(createLinCodeLogoSvg("lincode-logo"));

bindEvents();
syncViewMode();
renderHeaderAndMeta();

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
      setStatusMsg(`初始化失败: ${err.message}`);
    }
  });
}
