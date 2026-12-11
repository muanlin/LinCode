import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { resolveSafeWritePath } from "../core/shared/path-guard.ts";
import { findLatestSessionId, JsonlSessionStore } from "../storage/jsonl-store.ts";
import { buildSessionTranscript } from "../storage/session-transcript.ts";
import { formatAsMarkdown } from "../storage/session-markdown.ts";

export const SESSION_EXPORT_USAGE =
  "lincode export [sessionId] [--format transcript|jsonl|md] [--out <path>] [--config <path>] [--no-local-config]";

export function parseSessionExportArgs(args: readonly string[]) {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      format: { type: "string", default: "transcript" },
      out: { type: "string" },
      config: { type: "string" },
      "no-local-config": { type: "boolean" },
      help: { type: "boolean", short: "h" }
    }
  });
  if (positionals.length > 1) {
    throw new Error(SESSION_EXPORT_USAGE);
  }
  const format = values.format;
  if (format !== "transcript" && format !== "jsonl" && format !== "md") {
    throw new Error("导出格式仅支持 transcript / jsonl / md");
  }
  if (values.out === "" || values.config === "") {
    throw new Error("--out 和 --config 需要非空路径");
  }
  return {
    sessionId: positionals[0],
    format,
    outputPath: values.out,
    configPath: values.config,
    disableLocalConfig: values["no-local-config"],
    help: values.help
  } as const;
}

export async function runSessionExport(
  options: ReturnType<typeof parseSessionExportArgs>,
  directory: string,
  sessionDir: string
): Promise<void> {
  const sessionId = options.sessionId ?? await findLatestSessionId(sessionDir);
  if (!sessionId) {
    throw new Error("未找到已保存的会话");
  }
  const events = await new JsonlSessionStore(sessionDir, sessionId).readTimelineEvents();
  if (!events) {
    throw new Error(`会话 '${sessionId}' 不存在`);
  }

  let content: string;
  switch (options.format) {
    case "transcript":
      content = JSON.stringify(buildSessionTranscript(events, { sessionId, directory }), null, 2) + "\n";
      break;
    case "jsonl":
      content = events.map((event) => JSON.stringify(event) + "\n").join("");
      break;
    case "md":
      content = formatAsMarkdown(
        sessionId,
        events.flatMap((event) => event.type === "message" ? [event.message] : []),
        events.filter((event) => event.type === "turn_end")
      );
      break;
  }
  if (options.outputPath === undefined) {
    process.stdout.write(content);
    return;
  }
  const path = await resolveSafeWritePath(directory, options.outputPath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { encoding: "utf-8", flag: "wx" });
}
