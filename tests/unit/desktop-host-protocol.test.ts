import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { parseBootstrapCliArgs } from "../../src/config/cli-args.ts";

describe("Desktop 宿主握手协议与动态端口校验", () => {
  it("parseBootstrapCliArgs 允许 --port 0（系统随机端口），仍拒绝 1–1023", () => {
    const ok = parseBootstrapCliArgs(["--web", "--port", "0"]);
    assert.equal(ok.web, true);
    assert.equal(ok.port, 0);

    assert.throws(() => parseBootstrapCliArgs(["--port", "80"]), /1024–65535/);
    assert.throws(() => parseBootstrapCliArgs(["--port", "70000"]), /1024–65535/);
  });

  it("LINCODE_DESKTOP_HOST=1 模式：动态回环端口、就绪消息无令牌泄露、Bearer 鉴权通过且 stdin 关闭优雅退出", async () => {
    const token = "a".repeat(64);
    const rootDir = resolve(process.cwd());
    const bootstrapPath = resolve(rootDir, "src", "bootstrap.ts");
    const mockConfig = resolve(rootDir, "configs", "mock-web.yaml");

    const child = spawn(
      process.execPath,
      [bootstrapPath, "--config", mockConfig, "--web", "--port", "0", "--no-update-check"],
      {
        cwd: rootDir,
        env: {
          ...process.env,
          LINCODE_WEB_TOKEN: token,
          LINCODE_DESKTOP_HOST: "1"
        },
        stdio: ["pipe", "pipe", "pipe"]
      }
    );

    let stdoutAll = "";
    let stderrAll = "";

    const ready = await new Promise<{ host: string; port: number; url: string; pid: number }>((res, rej) => {
      const timer = setTimeout(() => {
        rej(new Error(`等待 LINCODE_DESKTOP_READY 超时\nstdout: ${stdoutAll}\nstderr: ${stderrAll}`));
      }, 15_000);

      let buffer = "";
      child.stdout.setEncoding("utf-8");
      child.stdout.on("data", (chunk: string) => {
        stdoutAll += chunk;
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith("LINCODE_DESKTOP_READY ")) {
            clearTimeout(timer);
            res(JSON.parse(line.slice("LINCODE_DESKTOP_READY ".length)) as {
              host: string;
              port: number;
              url: string;
              pid: number;
            });
            return;
          }
        }
      });

      child.stderr.setEncoding("utf-8");
      child.stderr.on("data", (chunk: string) => {
        stderrAll += chunk;
      });

      child.once("exit", (code) => {
        clearTimeout(timer);
        rej(new Error(`子进程提前退出 (code=${code})\nstdout: ${stdoutAll}\nstderr: ${stderrAll}`));
      });
    });

    try {
      assert.equal(ready.host, "127.0.0.1");
      assert.ok(ready.port >= 1024 && ready.port <= 65535);
      assert.equal(ready.pid, child.pid);
      assert.equal(ready.url, `http://127.0.0.1:${ready.port}/`);

      // 令牌绝不能出现在 stdout 或 stderr 中
      assert.equal(stdoutAll.includes(token), false, "令牌不得泄露到 stdout");
      assert.equal(stderrAll.includes(token), false, "令牌不得泄露到 stderr");

      // 未鉴权请求被拒绝
      const unauth = await fetch(`${ready.url}api/state`);
      assert.equal(unauth.status, 401);

      // Bearer 鉴权请求放行
      const auth = await fetch(`${ready.url}api/state`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(auth.status, 200);
      const stateJson = (await auth.json()) as { mode?: unknown };
      assert.equal(typeof stateJson.mode, "string");

      // 关闭 stdin 触发优雅停机
      const exitCode = await new Promise<number | null>((res, rej) => {
        const timer = setTimeout(() => rej(new Error("stdin 关闭后子进程未在 5 秒内优雅退出")), 5000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          res(code);
        });
        child.stdin.end();
      });
      assert.equal(exitCode, 0);
    } finally {
      if (child.exitCode === null) {
        child.kill();
      }
    }
  });
});
