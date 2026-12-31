<div align="center">

<h1>LinCode</h1>

**A Zero-Runtime-Dependency Universal TypeScript AI Agent Harness**

*Microkernel + strongly-typed plugin contracts — one foundation powering CLI, TUI, Web UI, Desktop, and custom domain agents.*

[![CI](https://github.com/muanlin/LinCode/actions/workflows/ci.yml/badge.svg)](https://github.com/muanlin/LinCode/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/muanlin/LinCode?label=release)](https://github.com/muanlin/LinCode/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933.svg)](package.json)

[简体中文](README.md) · **English**

</div>

---

LinCode is a local-first, **universal TypeScript AI Agent harness** built with **zero third-party runtime dependencies** around a **rock-solid microkernel + pluggable business plugins** architecture. The microkernel handles dependency graph resolution, scoped resource disposal, event dispatch, and fault isolation—while models, tools, permission policies, sandboxing, session storage, updates, and user interfaces are all swappable plugins assembled via configuration.

Use LinCode directly as a local coding and workspace agent, or embed it as the foundation for your own domain-specific AI agents via `lincode/sdk`, `lincode/host`, and modular sub-exports.

## Key Features

- **Microkernel & Strict Plugin Isolation**: 44 built-in composable plugins. Plugins never import each other's internals—they collaborate exclusively through `lincode/sdk` and typed `ServiceKey` contracts (enforced by CI architecture tests), with deterministic `PluginScope` cleanup and transactional hot reload.
- **Multi-Surface UIs**: Run the exact same runtime across a full-screen terminal (TUI), a local browser workbench (Web UI), a native Windows WebView2 desktop shell, or headless CI/script mode (`-p` / `--json`).
- **Extensible Agent Foundation**: Exposes `lincode/sdk`, `lincode/host`, `lincode/workspace`, `lincode/documents`, and `lincode/updater`. Downstream plugins can register tools, slash commands, custom Web API routes, Web UI panels, and dedicated Web settings sections.
- **Unified Model Management**: Connect DeepSeek, Zhipu GLM, iFlytek Spark, Alibaba Bailian, Anthropic Claude, OpenAI-compatible endpoints, or an offline Mock provider through `model-manager`, with streaming reasoning, multimodal attachments, model discovery, and live `/models` switching.
- **Defense-in-Depth Governance**: `Plan` (read-only) / `Build` (controlled write) modes, 4 permission tiers, path-traversal and sensitive-file guards, interactive approval bridges, local execution sandbox, and local credential storage (`~/.lincode/credentials.json`).
- **End-to-End Agent Capabilities**: Built-in workspace file operations, code search, shell execution, multi-file atomic patching (`apply_patch`) with `/undo` snapshots, LSP diagnostics, web search & fetch, office document tools, MCP client, subagent orchestration, task clarification, agent teams, factory repair & backup/restore, context compaction & micro-pruning, task planning, lifecycle hooks, and JSONL trajectory persistence.

## Architecture at a Glance

| Layer | Key Components | Responsibilities & Boundaries |
| --- | --- | --- |
| Surfaces | `TUI` · `Web UI` · `Windows Desktop` · `Headless` | Shares one runtime across terminal, browser workbench, native desktop host, and headless script modes |
| Pluggable Plugins | `Models` · `Tools` · `Policy` · `Storage` · `MCP` | Communicate exclusively via `lincode/sdk` and typed `ServiceKey` contracts; CI enforces zero cross-plugin imports |
| Microkernel / Core | `PluginRuntime` · `PluginScope` · `EventBus` · `DAG` | Handles dependency DAG assembly, scoped resource disposal, event dispatch, fault isolation, and transactional hot reload |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the four-layer dependency boundaries, `ServiceKey` DAG, and tool governance pipeline.

## Quick Start

Prerequisite: **Node.js >= 24.0.0** (on Windows PowerShell, use `npm.cmd` if script execution policy restricts `npm`).

```bash
git clone https://github.com/muanlin/LinCode.git
cd LinCode
npm install
npm run dev:mock:tui
```

This launches the full-screen terminal UI with an offline Mock model—**no API key required**.

### Common Entrypoints

| Mode | Command | Notes |
| --- | --- | --- |
| Offline Mock TUI | `npm run dev:mock:tui` | Full-screen terminal with zero API keys |
| Offline Mock Web UI | `npm run dev:mock:web` | Local browser workbench with zero API keys |
| Default TUI (Live Model) | `npm run dev:tui` | Loads `configs/default-tui.json` |
| Local Web Workbench | `npm run dev:web` | Loads `configs/default-web.yaml`; open the printed local URL |
| Full-Featured TUI | `npm run dev:full` | Adds lifecycle hooks and an MCP client template |
| Headless Single-Turn | `npm start -- -p "Summarize the project layout" --json` | Structured JSON output for scripts and CI |
| Environment Diagnostics | `npm start -- --doctor` | Offline health & security check (never prints secrets) |

### Connecting a Model Provider

For example, with DeepSeek (see [.env.example](.env.example) and [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for all providers):

```bash
# macOS / Linux
export DEEPSEEK_API_KEY="your_api_key"
npm run dev:tui

# Windows PowerShell
$env:DEEPSEEK_API_KEY="your_api_key"
npm.cmd run dev:tui
```

You can also manage providers and save credentials to `~/.lincode/credentials.json` interactively via `/models` in the TUI or **Settings → Models** in the Web UI / Desktop app.

### Global CLI Installation

```bash
npm run build
npm link
lincode --version
```

`lincode` / `lin` defaults to `configs/default-tui.json`. Override per workspace with `--config <path>` or a local `.lincode/config.yaml`.

## Build & Packaging

LinCode builds into an npm package, standalone Node SEA executables, a native Windows desktop app, and Windows installers:

| Target | Command | Requirements |
| --- | --- | --- |
| Compile `dist/` & `.d.ts` types | `npm run build` | Cross-platform, Node.js >= 24 |
| Standalone CLI binary (Node SEA) | `npm run build:exe` | Produces `dist/lincode.exe` (and platform binary) |
| Windows Desktop Host (WebView2) | `npm run build:desktop` | Windows + .NET 8 SDK -> `dist-desktop/` |
| Windows Installers (Desktop + CLI) | `npm run build:installer` | Windows + .NET 8 SDK + Inno Setup 6 |
| Typecheck & Tests | `npm run typecheck` · `npm test` | Deterministic, offline verification |

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for full build options, debugging tips, and embedding LinCode in downstream projects.

## Documentation

> Note: Detailed design and module docs under `docs/` are currently maintained primarily in Simplified Chinese; English contributions and translations are warmly welcomed!

| Document | Description |
| --- | --- |
| [Getting Started](docs/GETTING_STARTED.md) | 5-minute walkthrough, shortcuts, model setup & diagnostics |
| [Development & Build Guide](docs/DEVELOPMENT.md) | Repo layout, build/packaging targets, verification & host embedding |
| [Architecture Overview](docs/ARCHITECTURE.md) | 4-layer boundaries, `ServiceKey` DAG & governance pipeline |
| [Configuration Reference](docs/CONFIGURATION.md) | JSON/YAML configs, env vars, plugin specs & CLI flags |
| [Plugin Guide](docs/PLUGIN_BUILDING_GUIDE.md) · [Plugin Contract](docs/PLUGIN_CONTRACT.md) · [Examples](examples/README.md) | Build, test, and package plugins with `lincode/sdk` |
| [Testing Guide](docs/TESTING.md) | Layered test matrix & architecture boundary guards |
| [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md) | How to contribute, PR checklist, coding standards & vulnerability reporting |

## Contributing & Feedback

LinCode is actively evolving as a general-purpose AI Agent foundation, and **we warmly welcome feedback, ideas, and contributions from the community**:

- **Report Bugs & Share Ideas**: Open an issue via [GitHub Issues](https://github.com/muanlin/LinCode/issues/new/choose) for bug reports, feature/contract proposals, or usage feedback.
- **Build & Share Plugins**: Create custom tools, model providers, Web UI panels, or domain agents using `lincode/sdk` and share them with the community.
- **Submit Pull Requests**: Read [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md), make sure `npm run typecheck` and `npm test` pass, and open a PR.
- **Report Security Issues**: Please do not file public issues for security vulnerabilities—report them privately via [SECURITY.md](SECURITY.md).

If you find LinCode useful, consider giving the repository a Star or sharing it with others building local AI agents.

## License

Released under the [MIT License](LICENSE).

## Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

- **Team roles**:
  - **Committers & Authors**: `linmuan` ([@muanlin](https://github.com/muanlin)) — sole project maintainer.
  - **Reviewers**: `linmuan` ([@muanlin](https://github.com/muanlin)) — all pull requests from external contributors require maintainer review before merge.
  - **Approvers**: `linmuan` ([@muanlin](https://github.com/muanlin)) — every signed release requires manual signing approval by the maintainer.
- **Build & release integrity**: Official Windows binaries and installers are built reproducibly from this repository via GitHub Actions (`.github/workflows/release.yml`) and published with `SHA256SUMS.txt` on [GitHub Releases](https://github.com/muanlin/LinCode/releases).
- **Privacy policy**: This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. (All sessions, model configurations, and API credentials are stored locally under `~/.lincode/`; network requests are only made to user-configured LLM API endpoints, user-invoked web/MCP tools, or explicit update checks.)
