export type AgentAccess = "read-only" | "read-write";

export interface AgentToolInvocation {
  sessionId: string;
  requestId: string;
  signal?: AbortSignal;
}

export interface AgentTool<TInput = unknown, TOutput = unknown> {
  name: string;
  description?: string;
  inputSchema?: unknown;
  execute(
    input: TInput,
    invocation: AgentToolInvocation,
  ): TOutput | Promise<TOutput>;
}

export interface AgentToolSet {
  builtin?: readonly AgentTool[];
  project?: readonly AgentTool[];
}

export type NativeSessionMode = "auto" | "isolated" | "grouped" | "shared";

export interface NativeSessionPreferences {
  mode?: NativeSessionMode;
  groupName?: string;
}

export interface NativeSessionPlan {
  readonly mode: Exclude<NativeSessionMode, "auto">;
  readonly directory: string;
  readonly groupName: string;
}

export interface AgentConnectionConfig {
  nativeSessionMode?: NativeSessionMode;
  /** Set by the SDK for adapters, never supplied by applications. */
  readonly nativeSessions?: NativeSessionPlan;
  id: string;
  kind: string;
  [key: string]: unknown;
}

export interface AgentCapabilities {
  modelSelection?: "fixed" | "configurable" | "dynamic";
  mcp?: "none" | "connection" | "session";
  restore?: boolean;
  listSessions?: boolean;
  readHistory?: boolean;
  [key: string]: unknown;
}

export interface SessionCapabilities {
  workspace?: string;
  access?: AgentAccess;
  model?: string;
  [key: string]: unknown;
}

export interface NativeSessionOptions {
  workspace?: string;
  access?: AgentAccess;
  model?: string;
  mcpServers?: readonly unknown[];
  [key: string]: unknown;
}

export interface NativeTurn {
  message: string;
  requestId: string;
  history?: readonly unknown[];
}

export interface PermissionRequest {
  requestId: string;
  toolName?: string;
  reason?: string;
  [key: string]: unknown;
}

export type PermissionDecision = "allow" | "deny";

export type PermissionRequestHandler = (
  request: PermissionRequest,
) => PermissionDecision | Promise<PermissionDecision>;

export interface DirectToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface DirectToolSettings {
  definitions: readonly DirectToolDefinition[];
  execute(
    callId: string,
    name: string,
    argumentsValue: unknown,
    signal: AbortSignal,
  ): unknown | Promise<unknown>;
}

export interface TurnHost {
  requestPermission?(
    request: PermissionRequest,
  ): PermissionDecision | Promise<PermissionDecision>;
  directTools?: DirectToolSettings;
}

export interface TextDeltaEvent {
  type: "text-delta";
  text: string;
}

export interface FinalTextEvent {
  type: "final-text";
  text: string;
}

export interface TurnEndEvent {
  type: "turn-end";
  stopReason: string;
}

export interface ToolStatusEvent {
  type: "tool-status";
  toolCallId: string;
  status: string;
  event?: "tool_call" | "tool_call_update";
  title?: string;
  name?: string;
  kind?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
}

export interface HistoryMessageEvent {
  type: "history-message";
  role: "user" | "assistant" | "system";
  text: string;
}

export interface NativeCompactionEvent {
  type: "native-compaction";
  summary?: string;
}

export type AgentEvent =
  | FinalTextEvent
  | HistoryMessageEvent
  | NativeCompactionEvent
  | TextDeltaEvent
  | ToolStatusEvent
  | TurnEndEvent;

export interface NativeSessionInfo {
  id: string;
  [key: string]: unknown;
}

export interface NativeTranscript {
  events: readonly AgentEvent[];
  [key: string]: unknown;
}

export interface NativeSession {
  listModels?(): Promise<import("../discovery.js").ModelCatalog>;
  id: string;
  effective: SessionCapabilities;
  run(
    input: NativeTurn,
    host: TurnHost,
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent>;
  close(): Promise<void>;
}

export interface AgentConnection {
  deleteSession?(id: string): Promise<"deleted" | "unsupported">;
  listModels?(): Promise<import("../discovery.js").ModelCatalog>;
  inspect(): Promise<AgentCapabilities>;
  open(options: NativeSessionOptions): Promise<NativeSession>;
  restore?(
    id: string,
    options: NativeSessionOptions,
  ): Promise<NativeSession>;
  listSessions?(): Promise<NativeSessionInfo[]>;
  readHistory?(id: string): Promise<NativeTranscript>;
  close(): Promise<void>;
}

export interface AgentAdapter {
  readonly displayName?: string;
  readonly protocol?: string;
  readonly type?: "local" | "api";
  readonly sessionModels?: boolean;
  detect?(context: import("../discovery.js").AgentDetectContext): Promise<import("../discovery.js").DetectionReport>;
  readonly nativeSessionStrategy?: "isolated" | "grouped";
  readonly kind: string;
  connect(config: AgentConnectionConfig): Promise<AgentConnection>;
}
