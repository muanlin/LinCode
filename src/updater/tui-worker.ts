/** 执行可能调用同步子进程的更新，让终端主线程继续渲染。 */
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { isSeaRuntime } from "../core/shared/sea-assets.ts";
import { runUpdate, type RunUpdateOptions, type RunUpdateResult } from "./index.ts";

type WorkerOptions = Omit<RunUpdateOptions, "fetchImpl" | "gitRunner" | "packageManagerRunner" | "onProgress">;
type WorkerMessage = { phase: string } | { result: RunUpdateResult };

export async function runInteractiveUpdate(
  options: WorkerOptions,
  onProgress: (phase: string) => void
): Promise<RunUpdateResult> {
  if (isSeaRuntime()) {
    return await runUpdate({ ...options, onProgress });
  }
  return await new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: options, stdout: true, stderr: true });
    worker.stdout.resume();
    worker.stderr.resume();
    worker.on("message", (message: WorkerMessage) => {
      if ("phase" in message) onProgress(message.phase);
      else resolve(message.result);
    });
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`更新进程提前退出（${code}）`)));
  });
}

if (!isMainThread && parentPort && !isSeaRuntime() && process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = parentPort;
  const send = (message: WorkerMessage) => port.postMessage(message);
  const options: WorkerOptions = workerData;
  void (async () => {
    send({ result: await runUpdate({ ...options, onProgress: (phase) => send({ phase }) }) });
  })();
}
