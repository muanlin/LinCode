/**
 * 提问引导插件 — 触发启发式与 JSON 提取工具
 *
 * 部分问候语过滤、漂移检测与 JSON 容错提取逻辑参考并适配自 MIT 许可项目
 * dsh-help-me-to-ask v1.0.5 (Copyright (c) 2026 Dorei Hime, MIT License)。
 */

const DRIFT_SIGNAL_RE =
  /(换个|改成|改为|换方向|重新来|不是这个|不对|先停|算了|改主意|调整目标|另一个需求|重新做|改需求|需求变了|补充要求|加上限制|不要做|\binstead\b|\bchange to\b|\bswitch to\b|\bactually\b)/i;

const GREETING_WORDS = [
  "你好", "您好", "在吗", "在不在", "在嘛", "嗨", "哈喽", "hello", "hi", "hey",
  "早上好", "早安", "晚上好", "晚安", "谢谢", "感谢", "多谢", "辛苦了",
  "好的", "thanks", "thank you", "ok", "okay", "好"
];

const GREETING_FILLER_RE = /(呀|啊|哦|呢|啦|嘛|哈|嘿|嗯|呜|哇)/g;

const CONTINUATION_WORDS = [
  "继续", "接着做", "接着", "下一步", "开始吧", "开始执行", "按这个做", "按上述方案",
  "确认", "同意", "可以", "没问题", "行", "好的", "ok", "okay", "continue",
  "proceed", "go ahead", "next", "yes", "y", "运行测试", "跑测试", "提交吧", "重试"
];

const DIRECT_READ_OR_CMD_RE =
  /^(?:读取|查看|打开|检查|解释|分析一下|搜索|查找|列出|运行|执行|跑一下|看看|read\b|open\b|show\b|cat\b|inspect\b|explain\b|list\b|find\b|grep\b|run\b|check\b|git\s+(?:status|diff|log)\b|npm(?:\.cmd)?\s+(?:run\s+)?(?:test|typecheck|build)\b)/i;

const MICRO_EDIT_RE = /^(把|将).{1,40}(改成|改为|替换为|换成).{1,40}$/;

const SIMPLE_QA_RE = /^(什么是|怎么用|如何|为什么|what is|how to|why )\b/i;

export function isGreetingOnly(text: string): boolean {
  const cleaned = text
    .toLowerCase()
    .replace(/[\s!！。,.，~～?？、…:：;；"'“”‘’()（）\[\]【】]/g, "");
  if (!cleaned || cleaned.length > 60) return false;
  let rest = cleaned;
  for (const word of [...GREETING_WORDS].sort((a, b) => b.length - a.length)) {
    rest = rest.split(word).join("");
  }
  rest = rest.replace(GREETING_FILLER_RE, "");
  return rest.length === 0;
}

export function isContinuationCommand(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[\s!！。,.，~～?？、…:：;；"'“”‘’()（）\[\]【】]/g, "");
  if (!normalized || normalized.length > 24) return false;
  return CONTINUATION_WORDS.some((w) => normalized === w.replace(/\s+/g, "").toLowerCase());
}

export function isSimpleDirectTask(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.length > 1500 && /\n\s*(?:1\.|[-*])\s+/.test(trimmed)) {
    return true;
  }
  if (trimmed.length <= 120) {
    if (DIRECT_READ_OR_CMD_RE.test(trimmed)) return true;
    if (MICRO_EDIT_RE.test(trimmed)) return true;
    if (SIMPLE_QA_RE.test(trimmed) && !/(设计|架构|重构|实现|开发|系统|方案)/.test(trimmed)) {
      return true;
    }
  }
  return false;
}

export function hasDriftSignal(text: string): boolean {
  return DRIFT_SIGNAL_RE.test(text);
}

export function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "");
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(stripped.slice(start, end + 1));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
