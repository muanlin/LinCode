/**
 * LinCode - 交互与控制面服务契约：斜杠命令、弹窗选择器与 Web UI 控制面
 */

import { defineServiceKey, type Disposer } from "../plugin.ts";
import type { ToolArtifactKind } from "../tool.ts";

export interface SlashCommandIo {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  raw(line: string): void;
}

export interface SlashCommandContextData {
  args: string[];
  rawArgs: string;
  cwd: string;
  io: SlashCommandIo;
}

export type SlashCommandOutcomeAction = "none" | "clear" | "exit" | "prompt";

export interface CommandExecutionResult {
  handled: boolean;
  action: SlashCommandOutcomeAction;
  prompt?: string | undefined;
}

export interface SlashCommandPromptOutcome {
  action: "prompt";
  prompt: string;
}

export interface SlashCommandDefinition {
  name: string;
  aliases?: readonly string[] | undefined;
  description: string;
  usage?: string | undefined;
  category?: string | undefined;
  execute(
    ctx: SlashCommandContextData
  ):
    | Promise<SlashCommandOutcomeAction | SlashCommandPromptOutcome | void>
    | SlashCommandOutcomeAction
    | SlashCommandPromptOutcome
    | void;
}

export interface CommandRegistry {
  register(command: SlashCommandDefinition): Disposer;
  list(): SlashCommandDefinition[];
  search(query: string): SlashCommandDefinition[];
  get(name: string): SlashCommandDefinition | undefined;
  execute(rawLine: string, cwd: string, io: SlashCommandIo): Promise<boolean>;
  executeWithResult(
    rawLine: string,
    cwd: string,
    io: SlashCommandIo
  ): Promise<CommandExecutionResult>;
}

/** 命令管理器契约别名（与 CommandRegistry 共享同一服务键） */
export type CommandManager = CommandRegistry;

export interface DialogActionButton {
  key: string;
  label: string;
}

export interface DialogOption {
  id: string;
  label: string;
  description?: string | undefined;
  badge?: string | undefined;
  isHeader?: boolean | undefined;
  /** 多选列表：是否渲染复选框 */
  checkbox?: boolean | undefined;
  checked?: boolean | undefined;
}

export interface ModalFormField {
  key: string;
  label: string;
  type?: "text" | "password" | "select" | "checkbox" | undefined;
  value?: string | undefined;
  placeholder?: string | undefined;
  readOnly?: boolean | undefined;
  options?: readonly { value: string; label: string }[] | undefined;
}

export interface ModalSpec {
  title: string;
  subtitle?: string | undefined;
  size?: "compact" | "medium" | "large" | undefined;
  searchable?: boolean | undefined;
  initialQuery?: string | undefined;
  inputPlaceholder?: string | undefined;
  maskInput?: boolean | undefined;
  items?: readonly DialogOption[] | undefined;
  form?: {
    fields: readonly ModalFormField[];
    submitLabel?: string | undefined;
  } | undefined;
  lines?: readonly string[] | undefined;
  actions?: readonly DialogActionButton[] | undefined;
  footerHint?: string | undefined;
  statusMessage?: string | undefined;
  onSelect?(item: DialogOption): Promise<void> | void;
  onToggleItem?(item: DialogOption, checked: boolean): Promise<void> | void;
  onSubmitForm?(values: Record<string, string>): Promise<void> | void;
  /** 按可见项/总项数动态生成副标题（如模型探测选择器“显示 12 / 共 86”） */
  dynamicSubtitle?(visibleCount: number, totalCount: number): string;
  onSubmitInput?(value: string): Promise<void> | void;
  onAction?(actionKey: string, item?: DialogOption): Promise<void> | void;
  onClose?(): void;
}

export interface DialogKeyEvent {
  name?: string | undefined;
  ctrl?: boolean | undefined;
  meta?: boolean | undefined;
  shift?: boolean | undefined;
}

export interface DialogRenderState {
  title: string;
  subtitle?: string | undefined;
  size?: "compact" | "medium" | "large" | undefined;
  searchable?: boolean | undefined;
  isInputMode?: boolean | undefined;
  inputPlaceholder?: string | undefined;
  maskInput?: boolean | undefined;
  canGoBack?: boolean | undefined;
  query: string;
  items: readonly DialogOption[];
  selectedIndex: number;
  scrollOffset: number;
  lines?: readonly string[] | undefined;
  actions?: readonly DialogActionButton[] | undefined;
  footerHint?: string | undefined;
  statusMessage?: string | undefined;
}

export interface DialogService {
  openModal(spec: ModalSpec): void;
  pushModal?(spec: ModalSpec): void;
  popModal?(): void;
  updateModal(patch: Partial<ModalSpec>): void;
  closeModal(): void;
  isModalOpen(): boolean;
  getRenderState?(): DialogRenderState | undefined;
  onRenderChange?(listener: (state: DialogRenderState | undefined) => void): Disposer;
  setViewportLimits?(limits: { maxBodyRows?: number | undefined; maxScroll?: number | undefined }): void;
  handleKey?(str: string, key: DialogKeyEvent): boolean;
  handlePaste?(text: string): boolean;
  handleScroll?(delta: number): void;
  handleSelectItem?(index: number, item: DialogOption): void;
  handleAction?(actionKey: string): void;
}

/** TUI 欢迎页 Logo，由应用插件提供。 */
export interface TuiLogo {
  /** 同步返回 Logo 行。useColor 为 false 时使用纯文本，着色行须自行重置 ANSI SGR 样式。 */
  renderLines(useColor: boolean): readonly string[];
}

/** 本地 Web UI HTTP/SSE 控制面运行信息（不含任何敏感令牌） */
export interface WebServerInfo {
  host: string;
  port: number;
  url: string;
  running: boolean;
  connectedClients: number;
}

/** 插件向 Web 控制面注册的受控 HTTP 请求上下文（已通过 Bearer Token + Host/Origin 安全校验） */
export interface WebPluginRouteRequest {
  method: string;
  pathname: string;
  query: URLSearchParams;
  body?: unknown;
}

export interface WebPluginRouteResponse {
  status?: number | undefined;
  contentType?: string | undefined;
  body: unknown;
}

/** 业务插件向 Web UI 挂载的自定义路由（自动限定于 `/api/plugins/<pluginId>/<subpath>`） */
export interface WebPluginRoute {
  pluginId: string;
  method: "GET" | "POST";
  /** 相对于 `/api/plugins/<pluginId>/` 的子路径，例如 `"preview"` 或 `"bom"` */
  subpath: string;
  handler(req: WebPluginRouteRequest): Promise<WebPluginRouteResponse> | WebPluginRouteResponse;
}

/** 业务插件向 Web 工作台声明的自定义预览面板描述 */
export interface WebPanelSpec {
  id: string;
  pluginId: string;
  title: string;
  description?: string | undefined;
  artifactKinds?: readonly ToolArtifactKind[] | undefined;
  /** 可选数据拉取接口路径（相对于宿主根路径，如 `/api/plugins/my-plugin/summary`） */
  apiPath?: string | undefined;
}

/** 插件管理页分类元数据（可由下游应用通过 web-ui 配置自定义增删、排序、改名与配色） */
export interface PluginCategorySpec {
  readonly id: string;
  readonly label: string;
  readonly title?: string | undefined;
  readonly color?: string | undefined;
  readonly order?: number | undefined;
}

/** 工具目录页签的阶段分组映射（可由下游应用按业务工作流自定义） */
export interface ToolCatalogStageSpec {
  readonly id: string;
  readonly title: string;
  readonly color?: string | undefined;
  readonly groups: readonly string[];
}

/** 插件页与工具目录配置（挂载于 web-ui.config.pluginCatalog，供下游项目完全定制） */
export interface WebPluginCatalogConfig {
  readonly categories?: readonly PluginCategorySpec[] | undefined;
  readonly toolCatalogTitle?: string | undefined;
  readonly toolCatalogStages?: readonly ToolCatalogStageSpec[] | undefined;
}

/** 业务插件向 Web 设置弹窗声明的单个表单字段 */
export interface WebSettingsFieldSpec {
  readonly key: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly type: "text" | "path" | "select";
  readonly placeholder?: string | undefined;
  readonly options?: readonly { readonly value: string; readonly label: string }[] | undefined;
}

/** 业务插件向 Web 设置弹窗声明的快捷操作按钮 */
export interface WebSettingsActionSpec {
  readonly id: string;
  readonly label: string;
  readonly variant?: "default" | "primary" | "danger" | undefined;
  readonly apiPath: string;
  readonly method?: "POST" | "GET" | undefined;
}

/** 业务插件向 Web 设置弹窗注册的独立配置页描述 */
export interface WebSettingsSectionSpec {
  readonly id: string;
  readonly pluginId: string;
  readonly navLabel: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly statusApiPath: string;
  readonly saveApiPath: string;
  readonly saveLabel?: string | undefined;
  readonly fields: readonly WebSettingsFieldSpec[];
  readonly actions?: readonly WebSettingsActionSpec[] | undefined;
}

/** Web 控制面服务契约；getAuthToken 仅供进程内测试/集成方读取，严禁写入日志 */
export interface WebServerService {
  getInfo(): WebServerInfo;
  getAuthToken(): string;
  registerRoute?(route: WebPluginRoute): Disposer;
  registerPanel?(panel: WebPanelSpec): Disposer;
  listPanels?(): readonly WebPanelSpec[];
  registerSettingsSection?(section: WebSettingsSectionSpec): Disposer;
  listSettingsSections?(): readonly WebSettingsSectionSpec[];
}

export const CommandRegistryKey = defineServiceKey<CommandRegistry>("command.registry");
export const CommandManagerKey = CommandRegistryKey;
export const DialogServiceKey = defineServiceKey<DialogService>("ui.dialog");
export const TuiLogoKey = defineServiceKey<TuiLogo>("ui.tui.logo");
export const WebServerServiceKey = defineServiceKey<WebServerService>("ui.web.server");
