/**
 * LinCode - 远程沙箱执行插件 (sandbox-remote)
 *
 * 通过受控 HTTP JSON 协议将命令委托给远程隔离沙箱节点执行：
 * - 本地预先校验 cwd 工作区边界，仅传递相对路径，防止路径穿越；
 * - 复用 sanitizeSandboxEnv 剥离宿主机密钥，仅透传白名单环境变量；
 * - 支持 Bearer Token 认证（支持环境变量注入）、超时与 AbortSignal 取消传播；
 * - 严格截断输出字节数，且任何错误消息绝不回显认证令牌。
 */

import { realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  SandboxServiceKey,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxService
} from "../contracts/services.ts";
import { resolveSafeExistingPath } from "../core/shared/path-guard.ts";
import { sanitizeSandboxEnv, truncateUtf8 } from "../tools/sandbox-local.ts";

export interface RemoteSandboxPluginConfig {
  endpoint: string;
  rootDir: string;
  authToken?: string | undefined;
  authTokenEnv?: string | undefined;
  networkEnabled: boolean;
  timeoutMs: number;
  maxOutputBytes: number;
  allowedEnvKeys?: readonly string[] | undefined;
}

export function createRemoteSandboxPlugin(): PluginDefinition<RemoteSandboxPluginConfig> {
  return {
    id: "sandbox-remote",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [SandboxServiceKey],

    validateConfig(raw: unknown): RemoteSandboxPluginConfig {
      if (typeof raw !== "object" || raw === null) {
        throw new Error("sandbox-remote 配置必须是对象");
      }
      const r = raw as Record<string, unknown>;
      const endpointRaw = typeof r["endpoint"] === "string" ? r["endpoint"].trim() : "";
      if (!endpointRaw) {
        throw new Error("sandbox-remote 必须提供非空 endpoint URL");
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(endpointRaw);
      } catch {
        throw new Error(`sandbox-remote endpoint 不是合法 URL: '${endpointRaw}'`);
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new Error("sandbox-remote endpoint 仅支持 http: 或 https: 协议");
      }

      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? resolve(r["rootDir"])
          : process.cwd();
      const authToken =
        typeof r["authToken"] === "string" && r["authToken"].trim() !== ""
          ? r["authToken"].trim()
          : undefined;
      const authTokenEnv =
        typeof r["authTokenEnv"] === "string" && r["authTokenEnv"].trim() !== ""
          ? r["authTokenEnv"].trim()
          : undefined;
      const timeoutMs =
        typeof r["timeoutMs"] === "number" && Number.isFinite(r["timeoutMs"]) && r["timeoutMs"] > 0
          ? Math.floor(r["timeoutMs"])
          : 30_000;
      const maxOutputBytes =
        typeof r["maxOutputBytes"] === "number" &&
        Number.isFinite(r["maxOutputBytes"]) &&
        r["maxOutputBytes"] > 0
          ? Math.floor(r["maxOutputBytes"])
          : 65_536;
      const allowedEnvKeys = Array.isArray(r["allowedEnvKeys"])
        ? r["allowedEnvKeys"].filter((k): k is string => typeof k === "string")
        : undefined;

      return {
        endpoint: parsedUrl.toString(),
        rootDir,
        authToken,
        authTokenEnv,
        networkEnabled: r["networkEnabled"] === true,
        timeoutMs,
        maxOutputBytes,
        allowedEnvKeys
      };
    },

    activate(ctx, config) {
      const resolveToken = (): string | undefined => {
        if (config.authToken) {
          return config.authToken;
        }
        if (config.authTokenEnv) {
          const val = process.env[config.authTokenEnv];
          return val && val.trim() !== "" ? val.trim() : undefined;
        }
        return undefined;
      };

      const service: SandboxService = {
        getInfo() {
          return {
            kind: "remote",
            rootDir: config.rootDir,
            networkEnabled: config.networkEnabled,
            description: `远程沙箱节点 (${new URL(config.endpoint).host})`
          };
        },

        async execute(
          request: SandboxExecRequest,
          signal?: AbortSignal
        ): Promise<SandboxExecResult> {
          if (signal?.aborted) {
            throw new Error("远程沙箱执行已取消");
          }

          const safeCwd = await resolveSafeExistingPath(config.rootDir, request.cwd);
          const realRoot = await realpath(config.rootDir);
          const relCwd = relative(realRoot, safeCwd).replace(/\\/g, "/") || ".";
          const effectiveTimeout = Math.min(request.timeoutMs, config.timeoutMs);
          const maxBytes = Math.min(request.maxOutputBytes, config.maxOutputBytes);
          const sanitizedEnv = sanitizeSandboxEnv(
            { ...process.env, ...(request.env ?? {}) },
            config.allowedEnvKeys
          );

          const timeoutSignal = AbortSignal.timeout(effectiveTimeout);
          const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

          const headers: Record<string, string> = {
            "Content-Type": "application/json"
          };
          const token = resolveToken();
          if (token) {
            headers["Authorization"] = `Bearer ${token}`;
          }

          let response: Response;
          try {
            response = await fetch(config.endpoint, {
              method: "POST",
              headers,
              body: JSON.stringify({
                command: request.command,
                cwd: relCwd,
                timeoutMs: effectiveTimeout,
                maxOutputBytes: maxBytes,
                networkEnabled: config.networkEnabled,
                env: sanitizedEnv
              }),
              signal: combined
            });
          } catch (err: unknown) {
            if (timeoutSignal.aborted) {
              throw new Error(`远程沙箱执行超时 (${effectiveTimeout}ms)`);
            }
            if (signal?.aborted) {
              throw new Error("远程沙箱执行已被取消");
            }
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`远程沙箱连接失败: ${msg}`);
          }

          if (!response.ok) {
            throw new Error(`远程沙箱请求失败 (HTTP ${response.status})`);
          }

          const rawBody: unknown = await response.json().catch(() => {
            throw new Error("远程沙箱返回了非法的 JSON 响应");
          });
          if (typeof rawBody !== "object" || rawBody === null) {
            throw new Error("远程沙箱响应格式非法");
          }
          const body = rawBody as Record<string, unknown>;
          const exitCode = typeof body["exitCode"] === "number" ? body["exitCode"] : 1;
          const rawStdout = typeof body["stdout"] === "string" ? body["stdout"] : "";
          const rawStderr = typeof body["stderr"] === "string" ? body["stderr"] : "";

          const outTrunc = truncateUtf8(rawStdout, maxBytes);
          const errTrunc = truncateUtf8(rawStderr, maxBytes);

          return {
            exitCode,
            stdout: outTrunc.text,
            stderr: errTrunc.text,
            truncated: body["truncated"] === true || outTrunc.truncated || errTrunc.truncated,
            sandboxKind: "remote"
          };
        }
      };

      ctx.provide(SandboxServiceKey, service);
    }
  };
}
