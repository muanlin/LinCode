#!/usr/bin/env node
/**
 * 模拟 C/C++ 原生扩展 NDJSON stdio Worker（遵循 LinCode native-bridge 协议）。
 * 协议：
 *   输入行: {"id": number, "tool": string, "args": object}
 *   输出行: {"id": number, "ok": boolean, "output"?: string, "error"?: string}
 */

import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.tool === "native_hash") {
    const text = String(req.args?.text ?? "");
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    process.stdout.write(
      JSON.stringify({ id: req.id, ok: true, output: (hash >>> 0).toString(16) }) + "\n"
    );
  } else if (req.tool === "native_slow") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, output: "done" }) + "\n");
    }, 5_000);
  } else {
    process.stdout.write(
      JSON.stringify({ id: req.id, ok: false, error: `未知原生工具: ${req.tool}` }) + "\n"
    );
  }
});
