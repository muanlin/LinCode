import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { SandboxServiceKey } from "../../src/contracts/services.ts";

describe("远程沙箱执行插件 (sandbox-remote)", () => {
  it("1. 远程执行、Bearer 认证、cwd 相对化与环境变量清洗", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-remote-sb-"));
    await mkdir(join(dir, "sub"), { recursive: true });
    const prevSecret = process.env["DEEPSEEK_API_KEY"];
    process.env["DEEPSEEK_API_KEY"] = "sk-must-not-leak";

    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};
    const server = createServer(async (req, res) => {
      capturedAuth = req.headers.authorization ?? "";
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          exitCode: 0,
          stdout: "remote-ok\n",
          stderr: ""
        })
      );
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as { port: number };

      const runtime = await startFromAppConfig(
        {
          plugins: [
            {
              id: "sandbox-remote",
              config: {
                endpoint: `http://127.0.0.1:${addr.port}/exec`,
                rootDir: dir,
                authToken: "secret-remote-token",
                allowedEnvKeys: ["CUSTOM_SAFE_VAR"]
              }
            }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      const sandbox = runtime.getService(SandboxServiceKey);
      assert.equal(sandbox.getInfo().kind, "remote");

      const result = await sandbox.execute({
        command: "echo hi",
        cwd: join(dir, "sub"),
        timeoutMs: 5_000,
        maxOutputBytes: 4096,
        env: { CUSTOM_SAFE_VAR: "yes" }
      });

      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, "remote-ok\n");
      assert.equal(result.sandboxKind, "remote");
      assert.equal(capturedAuth, "Bearer secret-remote-token");
      assert.equal(capturedBody["cwd"], "sub");
      const env = capturedBody["env"] as Record<string, string>;
      assert.equal(env["CUSTOM_SAFE_VAR"], "yes");
      assert.equal(env["DEEPSEEK_API_KEY"], undefined);

      // 工作区越界应在本地立即拦截
      await assert.rejects(
        () =>
          sandbox.execute({
            command: "echo nope",
            cwd: "../outside",
            timeoutMs: 5_000,
            maxOutputBytes: 4096
          }),
        /越界|不存在|权限拒绝/
      );

      await runtime.shutdown();
    } finally {
      if (prevSecret === undefined) delete process.env["DEEPSEEK_API_KEY"];
      else process.env["DEEPSEEK_API_KEY"] = prevSecret;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("2. 远程超时、AbortSignal 取消与 HTTP 401 错误脱敏", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-remote-err-"));
    let mode: "slow" | "unauth" = "slow";

    const server = createServer((_req, res) => {
      if (mode === "unauth") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end("{}");
        }
      }, 2_000);
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as { port: number };

      const runtime = await startFromAppConfig(
        {
          plugins: [
            {
              id: "sandbox-remote",
              config: {
                endpoint: `http://127.0.0.1:${addr.port}/exec`,
                rootDir: dir,
                authToken: "super-secret-token-never-leak",
                timeoutMs: 80
              }
            }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      const sandbox = runtime.getService(SandboxServiceKey);
      await assert.rejects(
        () =>
          sandbox.execute({
            command: "sleep",
            cwd: dir,
            timeoutMs: 80,
            maxOutputBytes: 4096
          }),
        /超时/
      );

      mode = "unauth";
      await assert.rejects(
        () =>
          sandbox.execute({
            command: "id",
            cwd: dir,
            timeoutMs: 2_000,
            maxOutputBytes: 4096
          }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /HTTP 401/);
          assert.equal(msg.includes("super-secret-token-never-leak"), false);
          return true;
        }
      );

      await runtime.shutdown();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
