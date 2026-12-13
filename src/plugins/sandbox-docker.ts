/**
 * LinCode - L2 容器隔离沙箱适配器插件 (sandbox-docker)
 * 通过 `docker run --rm --init` 将工作区挂载到隔离容器中执行命令。
 */

import path from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  SandboxServiceKey,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxInfo,
  type SandboxService
} from "../contracts/services.ts";
import { resolveSafeExistingPath } from "../core/shared/path-guard.ts";
import {
  runSpawnInSandbox,
  sanitizeSandboxEnv,
  type SpawnSandboxOptions
} from "../tools/sandbox-local.ts";

export interface DockerSandboxPluginConfig {
  rootDir: string;
  image?: string | undefined;
  dockerBinary?: string | undefined;
  networkEnabled?: boolean | undefined;
  memoryLimit?: string | undefined;
  cpuLimit?: string | undefined;
  readOnlyRoot?: boolean | undefined;
  commandRunner?:
    | ((options: SpawnSandboxOptions, signal?: AbortSignal) => Promise<SandboxExecResult>)
    | undefined;
}

export interface DockerRunArgsInput {
  hostRootDir: string;
  hostCwd: string;
  command: string;
  image: string;
  networkEnabled: boolean;
  memoryLimit?: string | undefined;
  cpuLimit?: string | undefined;
  readOnlyRoot?: boolean | undefined;
  env?: Readonly<Record<string, string>> | undefined;
}

/**
 * 构造安全的 `docker run` 参数数组（配合 `shell: false` 使用，避免宿主机参数注入）。
 */
export function buildDockerRunArgs(input: DockerRunArgsInput): string[] {
  const rel = path.relative(input.hostRootDir, input.hostCwd);
  const relPosix = rel
    .split(path.sep)
    .filter((seg) => seg.length > 0 && seg !== ".")
    .join("/");
  const containerCwd = relPosix ? `/workspace/${relPosix}` : "/workspace";

  const args: string[] = [
    "run",
    "--rm",
    "--init",
    "--pids-limit",
    "128",
    "--cap-drop=ALL",
    "--network",
    input.networkEnabled ? "bridge" : "none"
  ];

  if (input.memoryLimit) {
    args.push("--memory", input.memoryLimit);
  }
  if (input.cpuLimit) {
    args.push("--cpus", input.cpuLimit);
  }
  if (input.readOnlyRoot) {
    args.push("--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid");
  }

  const envEntries = Object.entries({
    ...(input.env ?? {}),
    LINCODE_SANDBOX: "container"
  });
  for (const [key, value] of envEntries) {
    args.push("-e", `${key}=${value}`);
  }

  args.push(
    "-v",
    `${input.hostRootDir}:/workspace`,
    "-w",
    containerCwd,
    input.image,
    "sh",
    "-c",
    input.command
  );
  return args;
}

/**
 * 创建 L2 容器沙箱服务实例。
 */
export function createDockerSandboxService(config: DockerSandboxPluginConfig): SandboxService {
  const image = config.image ?? "node:24-alpine";
  const dockerBinary = config.dockerBinary ?? "docker";
  const networkEnabled = config.networkEnabled ?? false;
  const memoryLimit = config.memoryLimit ?? "512m";
  const cpuLimit = config.cpuLimit ?? "1";
  const readOnlyRoot = config.readOnlyRoot ?? false;
  const runner = config.commandRunner ?? runSpawnInSandbox;

  return {
    getInfo(): SandboxInfo {
      return {
        kind: "container",
        rootDir: config.rootDir,
        networkEnabled,
        description: `L2 Docker 容器沙箱 (image=${image}, network=${networkEnabled ? "bridge" : "none"})`
      };
    },

    async execute(request: SandboxExecRequest, signal?: AbortSignal): Promise<SandboxExecResult> {
      const realRoot = await resolveSafeExistingPath(config.rootDir, ".");
      const realCwd = await resolveSafeExistingPath(config.rootDir, request.cwd || ".");

      const args = buildDockerRunArgs({
        hostRootDir: realRoot,
        hostCwd: realCwd,
        command: request.command,
        image,
        networkEnabled,
        memoryLimit,
        cpuLimit,
        readOnlyRoot,
        env: request.env
      });

      const hostEnv = sanitizeSandboxEnv(process.env, ["DOCKER_HOST", "DOCKER_CONTEXT"], undefined, "container");
      return runner(
        {
          command: dockerBinary,
          args,
          shell: false,
          cwd: realRoot,
          env: hostEnv,
          timeoutMs: request.timeoutMs,
          maxOutputBytes: request.maxOutputBytes,
          sandboxKind: "container"
        },
        signal
      );
    }
  };
}

export function createDockerSandboxPlugin(): PluginDefinition<DockerSandboxPluginConfig> {
  return {
    id: "sandbox-docker",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [SandboxServiceKey],

    validateConfig(raw: unknown): DockerSandboxPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"]
          : process.cwd();
      return {
        rootDir,
        image: typeof r["image"] === "string" && r["image"].trim() ? r["image"].trim() : undefined,
        dockerBinary:
          typeof r["dockerBinary"] === "string" && r["dockerBinary"].trim()
            ? r["dockerBinary"].trim()
            : undefined,
        networkEnabled: typeof r["networkEnabled"] === "boolean" ? r["networkEnabled"] : undefined,
        memoryLimit: typeof r["memoryLimit"] === "string" ? r["memoryLimit"] : undefined,
        cpuLimit: typeof r["cpuLimit"] === "string" ? r["cpuLimit"] : undefined,
        readOnlyRoot: typeof r["readOnlyRoot"] === "boolean" ? r["readOnlyRoot"] : undefined,
        commandRunner:
          typeof r["commandRunner"] === "function"
            ? (r["commandRunner"] as DockerSandboxPluginConfig["commandRunner"])
            : undefined
      };
    },

    activate(ctx, config) {
      ctx.provide(SandboxServiceKey, createDockerSandboxService(config));
    }
  };
}
