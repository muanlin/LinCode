/**
 * LinCode - P25 CLI 启动参数解析与 Web 模式覆盖装配
 *
 * 支持 `--help` / `-h`、`--version` / `-v`、`--config <path>`、`--web`、
 * `--port <1024-65535>`、`--doctor` 与 `--no-local-config`。
 */

import type { AppConfig, PluginEntryConfig } from "./app-config.ts";

export interface BootstrapCliArgs {
  help: boolean;
  version: boolean;
  doctor: boolean;
  web: boolean;
  port?: number | undefined;
  disableLocalConfig: boolean;
  configPath?: string | undefined;
}

export function parseBootstrapCliArgs(argv: readonly string[]): BootstrapCliArgs {
  let help = false;
  let version = false;
  let doctor = false;
  let web = false;
  let port: number | undefined;
  let disableLocalConfig = false;
  let configPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--version" || arg === "-v") {
      version = true;
    } else if (arg === "--doctor") {
      doctor = true;
    } else if (arg === "--web") {
      web = true;
    } else if (arg === "--no-local-config") {
      disableLocalConfig = true;
    } else if (arg === "--config" || arg.startsWith("--config=")) {
      const value = arg === "--config" ? argv[++i] : arg.slice("--config=".length);
      if (!value || value.trim() === "") {
        throw new Error("CLI 参数 --config 缺少配置文件路径");
      }
      configPath = value.trim();
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const rawPort = arg === "--port" ? argv[++i] : arg.slice("--port=".length);
      if (!rawPort || rawPort.trim() === "") {
        throw new Error("CLI 参数 --port 缺少端口号");
      }
      const parsed = Number(rawPort.trim());
      if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
        throw new Error(`非法端口号 '${rawPort}'，要求为 1024–65535 的整数`);
      }
      port = parsed;
    }
  }

  return {
    help,
    version,
    doctor,
    web,
    port,
    disableLocalConfig,
    configPath
  };
}

export function formatCliHelpText(version: string): string {
  return [
    `LinCode v${version} - 插件化本地 Coding Agent`,
    "",
    "用法:",
    "  lincode [选项]",
    "  lin [选项]",
    "",
    "选项:",
    "  --config <path>      指定应用配置文件（支持 .json / .yaml / .yml）",
    "  --web                以 Web UI 浏览器工作台模式启动（停用 CLI/TUI 前台界面）",
    "  --port <port>        配合 --web 指定本地监听端口（1024–65535，默认 3847）",
    "  --doctor             执行离线环境、API Key 与工作区安全配置自检并退出",
    "  --no-local-config    忽略当前目录 `.lincode/config.*` 局部配置覆盖",
    "  -v, --version        打印当前版本号并退出",
    "  -h, --help           显示此帮助信息并退出"
  ].join("\n");
}

/** 将基础配置中的 CLI/TUI 入口切换为 Web UI 模式，保留全部模型、策略与工具装配 */
export function applyWebModeOverride(base: AppConfig, port?: number): AppConfig {
  let hasWebUi = false;
  const plugins: PluginEntryConfig[] = base.plugins.map((entry) => {
    if (entry.id === "cli-tui" || entry.id === "cli") {
      return { ...entry, enabled: false };
    }
    if (entry.id === "web-ui") {
      hasWebUi = true;
      const prevCfg =
        typeof entry.config === "object" && entry.config !== null && !Array.isArray(entry.config)
          ? (entry.config as Record<string, unknown>)
          : {};
      return {
        ...entry,
        enabled: true,
        config: port !== undefined ? { ...prevCfg, port } : { ...prevCfg }
      };
    }
    return { ...entry };
  });

  if (!hasWebUi) {
    plugins.push({
      id: "web-ui",
      enabled: true,
      config: port !== undefined ? { port } : {}
    });
  }

  return {
    ...base,
    plugins
  };
}
