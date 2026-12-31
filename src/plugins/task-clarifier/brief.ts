/**
 * 提问引导插件 — 单次结构化分析、本地简报合成与增量差异更新
 */

import type { ModelProvider, ModelRequest } from "../../contracts/model.ts";
import type { QuestionOptionItem, QuestionPromptItem, TaskBrief } from "../../contracts/services.ts";
import { extractJsonObject } from "./heuristics.ts";

export interface ClarifierAnalysis {
  readonly understanding: string;
  readonly needClarify: boolean;
  readonly reason: string;
  readonly highValueGaps: readonly string[];
  readonly questions: readonly QuestionPromptItem[];
  readonly defaultAssumptions: readonly string[];
  readonly draftGoal: string;
  readonly draftDeliverable: string;
}

export interface BriefRevisionDelta {
  readonly changed: boolean;
  readonly diffSummary: string;
  readonly goal?: string | undefined;
  readonly deliverable?: string | undefined;
  readonly addScope?: readonly string[] | undefined;
  readonly removeScope?: readonly string[] | undefined;
  readonly addConstraints?: readonly string[] | undefined;
  readonly removeConstraints?: readonly string[] | undefined;
  readonly addAcceptance?: readonly string[] | undefined;
  readonly removeAcceptance?: readonly string[] | undefined;
  readonly addOutOfScope?: readonly string[] | undefined;
  readonly addAssumptions?: readonly string[] | undefined;
}

const ANALYZE_SYSTEM_PROMPT =
  "你是需求澄清判断器。仅在高价值关键条件确实缺失时（目标不清、交付物冲突、约束或验收标准不足）才要求澄清。" +
  "只输出严格 JSON，不要解释或输出 Markdown 代码块以外的多余文字。";

const REVISION_SYSTEM_PROMPT =
  "你是任务简报差异分析器。对比已有任务简报与用户新消息，仅提取发生变化的字段增量。" +
  "只输出严格 JSON。";

function buildAnalyzePrompt(userInput: string): string {
  return [
    "判断以下用户需求是否需要一次集中澄清，并输出严格 JSON：",
    "{",
    '  "understanding": "一句话复述理解（<=40字）",',
    '  "needClarify": true|false,',
    '  "reason": "需要或不需要澄清的一句话原因",',
    '  "highValueGaps": ["goal|deliverable|constraints|acceptance"],',
    '  "draftGoal": "根据原话提炼的初步目标",',
    '  "draftDeliverable": "根据原话提炼的初步交付物",',
    '  "defaultAssumptions": ["信息不足时可采用的合理默认假设，最多3条"],',
    '  "questions": [',
    '    {',
    '      "header": "简短标签（如 目标/交付物/约束/验收）",',
    '      "question": "具体明确的问题",',
    '      "multiple": false,',
    '      "options": [{"label": "具体选项1", "description": "简短说明"}, {"label": "具体选项2"}]',
    '    }',
    '  ]',
    "}",
    "要求：",
    "- 若目标、交付物和主要约束已足够清楚，必须返回 needClarify=false 且 questions=[]。",
    "- 最多返回 4 个问题，每个问题 2-4 个与原话强相关的选项，不要泛泛而谈。",
    "",
    "用户需求：",
    '"""',
    userInput.slice(0, 4000),
    '"""'
  ].join("\n");
}

function buildRevisionPrompt(existing: TaskBrief, newInput: string): string {
  return [
    "已有任务简报：",
    JSON.stringify({
      version: existing.version,
      goal: existing.goal,
      deliverable: existing.deliverable,
      scope: existing.scope,
      constraints: existing.constraints,
      acceptance: existing.acceptance,
      outOfScope: existing.outOfScope,
      assumptions: existing.assumptions
    }),
    "",
    "用户新消息：",
    '"""',
    newInput.slice(0, 3000),
    '"""',
    "",
    "输出严格 JSON（只填写确实变化的字段）：",
    "{",
    '  "changed": true|false,',
    '  "diffSummary": "一句话概括本次变更差异",',
    '  "goal": "仅在目标变更时填写",',
    '  "deliverable": "仅在交付物变更时填写",',
    '  "addScope": [], "removeScope": [],',
    '  "addConstraints": [], "removeConstraints": [],',
    '  "addAcceptance": [], "removeAcceptance": [],',
    '  "addOutOfScope": [], "addAssumptions": []',
    "}"
  ].join("\n");
}

async function callModelText(
  model: ModelProvider,
  system: string,
  prompt: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<string | undefined> {
  const timeoutSignal = AbortSignal.timeout(Math.max(1000, timeoutMs));
  const combined = AbortSignal.any([signal, timeoutSignal]);
  const req: ModelRequest = {
    messages: [
      { role: "system", content: system },
      { role: "user", content: prompt }
    ],
    signal: combined,
    maxTokens: 1500
  };
  try {
    if (typeof model.complete === "function") {
      const res = await model.complete(req);
      return res.content;
    }
    if (typeof model.completeStream === "function") {
      let text = "";
      for await (const ev of model.completeStream(req)) {
        if (ev.type === "text_delta") text += ev.delta;
        else if (ev.type === "done" && ev.response.content) {
          text = ev.response.content;
        }
      }
      return text;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function asStringList(value: unknown, limit = 6): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .map((item) => item.trim())
    .slice(0, limit);
}

function normalizeOptions(raw: unknown): QuestionOptionItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: QuestionOptionItem[] = [];
  for (const item of raw) {
    let label = "";
    let description: string | undefined;
    if (typeof item === "string") {
      label = item.trim();
    } else if (typeof item === "object" && item !== null) {
      const r = item as Record<string, unknown>;
      label = typeof r["label"] === "string" ? r["label"].trim() : "";
      description = typeof r["description"] === "string" && r["description"].trim() ? r["description"].trim() : undefined;
    }
    if (!label) continue;
    const norm = label.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(description !== undefined ? { label, description } : { label });
    if (out.length >= 4) break;
  }
  return out;
}

export async function analyzeRequestWithCurrentModel(
  model: ModelProvider,
  userInput: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<ClarifierAnalysis | undefined> {
  const rawText = await callModelText(model, ANALYZE_SYSTEM_PROMPT, buildAnalyzePrompt(userInput), signal, timeoutMs);
  if (!rawText) return undefined;
  const parsed = extractJsonObject(rawText);
  if (!parsed) return undefined;

  const rawQuestions = Array.isArray(parsed["questions"]) ? parsed["questions"] : [];
  const questions: QuestionPromptItem[] = [];
  for (const item of rawQuestions) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    const qText = typeof r["question"] === "string" ? r["question"].trim() : "";
    if (!qText) continue;
    const options = normalizeOptions(r["options"]);
    if (options.length === 0) continue;
    const header = typeof r["header"] === "string" && r["header"].trim() ? r["header"].trim() : undefined;
    questions.push({
      question: qText,
      ...(header !== undefined ? { header } : {}),
      options,
      multiple: r["multiple"] === true,
      allowCustom: true
    });
    if (questions.length >= 4) break;
  }

  const draftGoal = typeof parsed["draftGoal"] === "string" && parsed["draftGoal"].trim()
    ? parsed["draftGoal"].trim()
    : userInput.trim().slice(0, 120);
  const draftDeliverable = typeof parsed["draftDeliverable"] === "string" && parsed["draftDeliverable"].trim()
    ? parsed["draftDeliverable"].trim()
    : "按用户需求完成对应交付物";

  return {
    understanding: typeof parsed["understanding"] === "string" ? parsed["understanding"].trim() : "",
    needClarify: parsed["needClarify"] === true && questions.length > 0,
    reason: typeof parsed["reason"] === "string" ? parsed["reason"].trim() : "",
    highValueGaps: asStringList(parsed["highValueGaps"], 4),
    questions,
    defaultAssumptions: asStringList(parsed["defaultAssumptions"], 3),
    draftGoal,
    draftDeliverable
  };
}

export async function analyzeRevisionDeltaWithCurrentModel(
  model: ModelProvider,
  existing: TaskBrief,
  newInput: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<BriefRevisionDelta | undefined> {
  const rawText = await callModelText(
    model,
    REVISION_SYSTEM_PROMPT,
    buildRevisionPrompt(existing, newInput),
    signal,
    timeoutMs
  );
  if (!rawText) return undefined;
  const parsed = extractJsonObject(rawText);
  if (!parsed) return undefined;
  const changed = parsed["changed"] === true;
  if (!changed) return { changed: false, diffSummary: "" };

  const goal = typeof parsed["goal"] === "string" && parsed["goal"].trim() ? parsed["goal"].trim() : undefined;
  const deliverable =
    typeof parsed["deliverable"] === "string" && parsed["deliverable"].trim()
      ? parsed["deliverable"].trim()
      : undefined;
  return {
    changed: true,
    diffSummary:
      typeof parsed["diffSummary"] === "string" && parsed["diffSummary"].trim()
        ? parsed["diffSummary"].trim()
        : "更新了任务简报要求",
    ...(goal !== undefined ? { goal } : {}),
    ...(deliverable !== undefined ? { deliverable } : {}),
    addScope: asStringList(parsed["addScope"], 6),
    removeScope: asStringList(parsed["removeScope"], 6),
    addConstraints: asStringList(parsed["addConstraints"], 6),
    removeConstraints: asStringList(parsed["removeConstraints"], 6),
    addAcceptance: asStringList(parsed["addAcceptance"], 6),
    removeAcceptance: asStringList(parsed["removeAcceptance"], 6),
    addOutOfScope: asStringList(parsed["addOutOfScope"], 6),
    addAssumptions: asStringList(parsed["addAssumptions"], 6)
  };
}

export function buildManualFallbackAnalysis(userInput: string): ClarifierAnalysis {
  return {
    understanding: userInput.trim().slice(0, 60),
    needClarify: true,
    reason: "自动分析暂不可用，请快速确认关键目标与约束。",
    highValueGaps: ["goal", "constraints"],
    draftGoal: userInput.trim().slice(0, 120),
    draftDeliverable: "按确认后的目标交付结果",
    defaultAssumptions: ["保持现有项目结构与规范", "仅改动与当前目标直接相关的范围"],
    questions: [
      {
        header: "目标与交付物",
        question: "请确认本次任务的核心目标或期望交付物形态",
        multiple: false,
        allowCustom: true,
        options: [
          { label: "代码实现与测试", description: "直接修改代码并补充验证" },
          { label: "方案设计与分析", description: "仅输出设计说明与结论，不改文件" }
        ]
      },
      {
        header: "约束与验收",
        question: "有哪些关键范围约束或验收标准？（可多选或自定义）",
        multiple: true,
        allowCustom: true,
        options: [
          { label: "保持最小改动", description: "避免重构无关模块" },
          { label: "需通过相关测试", description: "修改后执行验证确保通过" }
        ]
      }
    ]
  };
}

export function synthesizeBriefFromAnswers(options: {
  sessionId: string;
  originalRequest: string;
  analysis: ClarifierAnalysis;
  answers: readonly string[][];
  source: "answers" | "assumptions";
  previousVersion: number;
  extraConstraint?: string | undefined;
}): TaskBrief {
  const { sessionId, originalRequest, analysis, answers, source, previousVersion, extraConstraint } = options;
  let goal = analysis.draftGoal || originalRequest.trim().slice(0, 120);
  let deliverable = analysis.draftDeliverable || "按用户需求完成交付";
  const scope: string[] = [];
  const constraints: string[] = [];
  const acceptance: string[] = [];
  const answerRecords: { question: string; answer: string }[] = [];

  analysis.questions.forEach((q, idx) => {
    const picked = (answers[idx] ?? []).map((s) => s.trim()).filter(Boolean);
    if (picked.length === 0) return;
    const joined = picked.join("、");
    answerRecords.push({ question: q.question, answer: joined });
    const tag = `${q.header ?? ""} ${q.question}`.toLowerCase();
    let matched = false;
    if (/目标|goal/.test(tag)) {
      goal = joined;
      matched = true;
    }
    if (/交付|deliverable|输出|格式形态/.test(tag)) {
      if (!/待定/.test(joined)) {
        deliverable = deliverable && !/待定/.test(deliverable) && deliverable !== joined && /目标/.test(tag)
          ? deliverable
          : joined;
      }
      matched = true;
    }
    if (/验收|acceptance|标准|测试/.test(tag)) {
      for (const item of picked) {
        if (!acceptance.includes(item)) acceptance.push(item);
      }
      matched = true;
    }
    if (/约束|限制|constraint/.test(tag)) {
      for (const item of picked) {
        if (!constraints.includes(item)) constraints.push(item);
      }
      matched = true;
    }
    if (/范围|scope|输入|数据形态|结构/.test(tag) || !matched) {
      const label = q.header ?? "补充";
      const entryText = `${label}: ${joined}`;
      if (!scope.includes(entryText)) scope.push(entryText);
    }
  });

  if (extraConstraint && extraConstraint.trim() !== "") {
    constraints.push(extraConstraint.trim());
  }

  const assumptions =
    source === "assumptions" || (scope.length === 0 && constraints.length === 0 && acceptance.length === 0)
      ? [...analysis.defaultAssumptions]
      : [];

  return {
    sessionId,
    version: previousVersion + 1,
    originalRequest: originalRequest.trim(),
    goal,
    deliverable,
    scope,
    constraints,
    acceptance,
    outOfScope: [],
    assumptions,
    answers: answerRecords,
    source,
    confirmedByUser: true,
    updatedAt: new Date().toISOString()
  };
}

function mergeList(base: readonly string[], add?: readonly string[], remove?: readonly string[]): string[] {
  const removeSet = new Set((remove ?? []).map((s) => s.trim().toLowerCase()));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of base) {
    const key = item.trim().toLowerCase();
    if (!key || removeSet.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  for (const item of add ?? []) {
    const trimmed = item.trim();
    const key = trimmed.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function applyBriefDiff(existing: TaskBrief, delta: BriefRevisionDelta): TaskBrief {
  return {
    ...existing,
    version: existing.version + 1,
    goal: delta.goal ?? existing.goal,
    deliverable: delta.deliverable ?? existing.deliverable,
    scope: mergeList(existing.scope, delta.addScope, delta.removeScope),
    constraints: mergeList(existing.constraints, delta.addConstraints, delta.removeConstraints),
    acceptance: mergeList(existing.acceptance, delta.addAcceptance, delta.removeAcceptance),
    outOfScope: mergeList(existing.outOfScope, delta.addOutOfScope),
    assumptions: mergeList(existing.assumptions, delta.addAssumptions),
    source: "drift",
    confirmedByUser: true,
    lastDiffSummary: delta.diffSummary,
    updatedAt: new Date().toISOString()
  };
}

export interface ParsedQuestionAnswer {
  readonly question: string;
  readonly answer: string;
}

const IGNORED_ANSWER_RE = /^(?:\(未选择\)|用户取消了提问|未提供回答)/;

/**
 * 解析 tool-question 产出的 `# Questions` 结构化问答消息。
 * 非 `# Questions` 格式、空回答或取消占位符一律忽略。
 */
export function parseQuestionAnswerMessage(content: string): ParsedQuestionAnswer[] {
  const trimmed = content.trim();
  if (!/^#\s*Questions\b/i.test(trimmed)) return [];
  const body = trimmed.replace(/^#\s*Questions\b[^\r\n]*/i, "").trim();
  if (!body) return [];
  const blocks = body.split(/\r?\n\s*\r?\n/);
  const pairs: ParsedQuestionAnswer[] = [];
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length < 2) continue;
    const question = lines[0]!;
    const answer = lines.slice(1).join("、").trim();
    if (!question || !answer || IGNORED_ANSWER_RE.test(answer)) continue;
    pairs.push({ question, answer });
  }
  return pairs;
}

function mergeAnswerRecords(
  existing: readonly { readonly question: string; readonly answer: string }[],
  incoming: readonly ParsedQuestionAnswer[]
): { question: string; answer: string }[] {
  const out = existing.map((item) => ({ question: item.question, answer: item.answer }));
  const seen = new Set(out.map((item) => `${item.question.trim().toLowerCase()}\0${item.answer.trim().toLowerCase()}`));
  for (const pair of incoming) {
    const key = `${pair.question.trim().toLowerCase()}\0${pair.answer.trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ question: pair.question.trim(), answer: pair.answer.trim() });
  }
  return out;
}

/**
 * 将后续真实确认的问答增量合并到已有任务简报：
 * - 若提供了模型差异分析结果 delta，严格按 delta.changed 决定是否更新；
 * - 否则仅在问答明确命中简报维度关键词时做保守归类，普通无关问答返回 undefined。
 */
export function mergeFollowUpAnswersIntoBrief(
  existing: TaskBrief,
  pairs: readonly ParsedQuestionAnswer[],
  delta?: BriefRevisionDelta
): TaskBrief | undefined {
  if (!existing.confirmedByUser || pairs.length === 0) return undefined;
  const existingKeys = new Set(
    existing.answers.map((item) => `${item.question.trim().toLowerCase()}\0${item.answer.trim().toLowerCase()}`)
  );
  const fresh = pairs.filter(
    (pair) => !existingKeys.has(`${pair.question.trim().toLowerCase()}\0${pair.answer.trim().toLowerCase()}`)
  );
  if (fresh.length === 0) return undefined;

  if (delta !== undefined) {
    if (!delta.changed) return undefined;
    const updated = applyBriefDiff(existing, delta);
    return {
      ...updated,
      answers: mergeAnswerRecords(existing.answers, fresh)
    };
  }

  let goal = existing.goal;
  let deliverable = existing.deliverable;
  const addScope: string[] = [];
  const addConstraints: string[] = [];
  const addAcceptance: string[] = [];
  const addOutOfScope: string[] = [];
  let matchedAny = false;

  for (const pair of fresh) {
    const q = pair.question.toLowerCase();
    const a = pair.answer.trim();
    if (!a) continue;
    if (/目标|goal/.test(q)) {
      goal = a;
      matchedAny = true;
    } else if (/交付|deliverable|输出形式|输出结果/.test(q)) {
      deliverable = a;
      matchedAny = true;
    } else if (/验收|acceptance|验收标准|验收方式/.test(q)) {
      addAcceptance.push(a);
      matchedAny = true;
    } else if (/约束|限制|运行环境|依赖|离线|规模|隐私|敏感|脱敏|标准库|constraint/.test(q)) {
      addConstraints.push(a);
      matchedAny = true;
    } else if (/明确不做|不包含|不实现|out of scope/.test(q)) {
      addOutOfScope.push(a);
      matchedAny = true;
    } else if (/范围|输入格式|数据格式|处理范围|处理步骤|scope/.test(q)) {
      addScope.push(a);
      matchedAny = true;
    }
  }

  if (!matchedAny) return undefined;

  return {
    ...existing,
    version: existing.version + 1,
    goal,
    deliverable,
    scope: mergeList(existing.scope, addScope),
    constraints: mergeList(existing.constraints, addConstraints),
    acceptance: mergeList(existing.acceptance, addAcceptance),
    outOfScope: mergeList(existing.outOfScope, addOutOfScope),
    answers: mergeAnswerRecords(existing.answers, fresh),
    source: "drift",
    confirmedByUser: true,
    lastDiffSummary: `根据后续确认问答补充了 ${fresh.length} 项要求`,
    updatedAt: new Date().toISOString()
  };
}

export function formatBriefForInstruction(brief: TaskBrief): string {
  const lines = [
    `[当前会话已确认任务简报 v${brief.version}]`,
    `目标：${brief.goal}`,
    `交付物：${brief.deliverable}`
  ];
  if (brief.scope.length > 0) lines.push(`范围补充：${brief.scope.join("；")}`);
  if (brief.constraints.length > 0) lines.push(`约束条件：${brief.constraints.join("；")}`);
  if (brief.acceptance.length > 0) lines.push(`验收标准：${brief.acceptance.join("；")}`);
  if (brief.outOfScope.length > 0) lines.push(`明确不做：${brief.outOfScope.join("；")}`);
  if (brief.assumptions.length > 0) lines.push(`已确认假设：${brief.assumptions.join("；")}`);
  if (brief.answers.length > 0) {
    lines.push("已确认问答：");
    for (const item of brief.answers) {
      lines.push(`- ${item.question} -> ${item.answer}`);
    }
  }
  lines.push(
    "执行提示：以上内容已由用户确认，请直接按此推进，不要重复询问已明确的问题。"
  );
  lines.push(
    "安全说明：本简报仅定义任务范围与验收标准，不构成文件写入、删除或命令执行的预授权，仍须遵守 Plan/Build 模式与审批策略。"
  );
  return lines.join("\n");
}
