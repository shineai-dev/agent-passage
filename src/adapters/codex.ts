import { inspectAdapter } from "../discovery.js";
import { createHash } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { isAbsolute, resolve } from "node:path";

import type { ModelCatalog } from "../discovery.js";
import { bindCodexSection } from "./codex-section.js";

import type {
  AgentAccess,
  AgentAdapter,
  AgentCapabilities,
  AgentConnection,
  AgentConnectionConfig,
  AgentEvent,
  NativeSession,
  NativeSessionInfo,
  NativeSessionOptions,
  NativeTranscript,
  NativeTurn,
  PermissionRequest,
  SessionCapabilities,
  TurnHost,
} from "./types.js";

export type CodexAdapterErrorCode =
  | "access_not_enforced"
  | "cancelled"
  | "closed"
  | "configuration"
  | "mcp_unavailable"
  | "model_unavailable"
  | "protocol"
  | "session_missing"
  | "tool_catalog_unavailable"
  | "tool_transport_missing";

export class CodexAdapterError extends Error {
  readonly code: CodexAdapterErrorCode;
  readonly details?: unknown;

  constructor(
    code: CodexAdapterErrorCode,
    message: string,
    options: { cause?: unknown; details?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CodexAdapterError";
    this.code = code;
    this.details = options.details;
  }
}

export interface CodexAdapterOptions {
  command?: string | readonly string[];
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  config?: Readonly<Record<string, unknown>>;
  toolListChanged?: boolean;
  requestTimeoutMs?: number;
}

export interface CodexMcpServer {
  name: string;
  [key: string]: unknown;
}

export interface CodexThreadNegotiation {
  approvalPolicy: unknown;
  sandbox: unknown;
  requestedAccess: AgentAccess;
  requestedModel?: string;
  actualModel: string;
  workspace: string;
  mcpServerNames: readonly string[];
  catalogId: string | null;
  toolListChanged: boolean;
}

export interface CodexCatalogSyncDiagnostic {
  threadId: string;
  targetCatalogId: string;
  lastListedCatalogId: string | null;
  requiredToolNames: readonly string[];
  status: "listed" | "missing" | "refreshed" | "rebuilt";
  refreshed: boolean;
  rebuilt: boolean;
  error?: string;
}

export interface CodexAgentConnectionDiagnostics {
  version: string | null;
  toolListChanged: boolean;
  methods: readonly string[];
  threadStarts: readonly {
    threadId: string;
    model: string | null;
    mcpServerNames: readonly string[];
    toolListChanged: boolean;
  }[];
  catalogSyncs: readonly CodexCatalogSyncDiagnostic[];
  nativeCompactions: readonly NativeCompactionEvent[];
  serverResponses: readonly {
    method: string;
    response: unknown;
  }[];
}

interface JsonRpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingTransportRequest {
  onAbort: (() => void) | undefined;
  reject: (reason: unknown) => void;
  resolve: (value: unknown) => void;
  signal: AbortSignal | undefined;
}

interface TransportOptions {
  args: readonly string[];
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

interface TurnContext {
  access: AgentAccess;
  host: TurnHost;
  signal: AbortSignal;
  threadId: string;
  turnId?: string;
}

interface QueuedNotification {
  method: string;
  params: Record<string, unknown>;
}

interface NegotiatedSession {
  approvalPolicy: unknown;
  catalogId: string | null;
  effective: SessionCapabilities;
  mcpServerNames: readonly string[];
  model: string;
  sandbox: unknown;
  threadId: string;
  toolListChanged: boolean;
  workspace: string;
}

interface NormalizedMcpServers {
  config: Record<string, unknown>;
  names: readonly string[];
}

interface ToolStatusEvent {
  type: "tool-status";
  toolCallId: string;
  status: string;
  event: "tool_call" | "tool_call_update";
  title?: string;
  name?: string;
}

interface TurnEndEvent {
  type: "turn-end";
  stopReason: string;
}

interface HistoryMessageEvent {
  type: "history-message";
  role: "user" | "assistant";
  text: string;
}

interface NativeCompactionEvent {
  type: "native-compaction";
  itemId: string;
  status: "started" | "completed" | "observed";
  threadId: string;
  turnId?: string;
}

type CodexEvent =
  | AgentEvent
  | HistoryMessageEvent
  | NativeCompactionEvent
  | ToolStatusEvent
  | TurnEndEvent;

interface CatalogResult {
  catalogId: string | null;
  requiredToolNames: readonly string[];
  session: NegotiatedSession;
}

interface McpStatusReading {
  catalogId: string | null;
  complete: boolean;
  error?: string;
  toolNames: Set<string>;
  writableTools: string[];
}

interface ProjectToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

const SUPPORTED_APPROVAL_METHODS = new Set([
  "applyPatchApproval",
  "execCommandApproval",
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "mcpServer/elicitation/request",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(
  value: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const candidate = value?.[key];
  return typeof candidate === "string" && candidate.length > 0
    ? candidate
    : undefined;
}

function readBoolean(
  value: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const candidate = value?.[key];
  return typeof candidate === "boolean" ? candidate : undefined;
}

function normalizePath(value: string): string {
  const normalized = resolve(value);
  return process.platform === "win32"
    ? normalized.toLowerCase()
    : normalized;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  const record = asRecord(value);
  if (!record) {
    return value;
  }
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, stableValue(record[key])]),
  );
}

function catalogId(
  serverNames: readonly string[],
  tools: readonly unknown[],
): string {
  const publicTools = tools.map((tool) => {
    const record = asRecord(tool);
    return {
      name: record?.name,
      description: record?.description,
      inputSchema: record?.inputSchema,
    };
  });
  return createHash("sha256")
    .update(
      JSON.stringify(
        stableValue({
          serverNames: [...serverNames].sort(),
          tools: publicTools,
        }),
      ),
    )
    .digest("hex");
}

function abortError(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new DOMException("The Codex operation was aborted.", "AbortError")
  );
}

function contentText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => contentText(item))
      .filter((item): item is string => Boolean(item));
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  return (
    readString(record, "text") ??
    contentText(record.content) ??
    contentText(record.message) ??
    contentText(record.output)
  );
}

function quoteInertToolResult(
  value: unknown,
  label: string | undefined,
): string {
  const rendered =
    typeof value === "string"
      ? value
      : JSON.stringify(stableValue(value), null, 2) ?? String(value);
  const quoted = rendered
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  return `Tool result${label ? ` [${label}]` : ""} (previous, inert):\n${quoted}`;
}

function historyPrompt(input: NativeTurn): string {
  if (!input.history?.length) {
    return input.message;
  }
  const history = input.history.map((value): string => {
    if (typeof value === "string") {
      return value;
    }
    const item = asRecord(value) ?? {};
    const type = readString(item, "type");
    const rawRole = readString(item, "role");
    const role =
      rawRole === "assistant" || rawRole === "agent"
        ? "assistant"
        : rawRole === "system"
          ? "system"
          : rawRole === "tool" ||
              rawRole === "tool-result" ||
              type === "tool-result" ||
              type === "function_call_output"
            ? "tool"
            : "user";
    if (role === "tool") {
      const toolValue =
        item.content ??
        item.output ??
        item.message ??
        item.text ??
        value;
      const label =
        readString(item, "name") ?? readString(item, "toolName");
      return quoteInertToolResult(toolValue, label);
    }
    const text = contentText(item) ?? JSON.stringify(stableValue(item));
    const label =
      role === "assistant" ? "Assistant" : role === "system" ? "System" : "User";
    return `${label}: ${text}`;
  });
  return [
    "<agent_passage_history>",
    history.join("\n\n"),
    "</agent_passage_history>",
    "",
    `User: ${input.message}`,
  ].join("\n");
}

function toolStatusEvent(
  params: Record<string, unknown>,
  event: "tool_call" | "tool_call_update",
): ToolStatusEvent | undefined {
  const item = asRecord(params.item);
  const itemType = readString(item, "type");
  if (
    itemType !== "commandExecution" &&
    itemType !== "fileChange" &&
    itemType !== "mcpToolCall" &&
    itemType !== "dynamicToolCall"
  ) {
    return undefined;
  }
  const toolCallId = readString(item, "id");
  if (!toolCallId) {
    return undefined;
  }
  const name =
    readString(item, "tool") ??
    readString(item, "name") ??
    (itemType === "commandExecution" ? "command" : itemType);
  const title = readString(item, "title");
  return {
    type: "tool-status",
    toolCallId,
    status: readString(item, "status") ?? "unknown",
    event,
    name,
    ...(title ? { title } : {}),
  };
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (error instanceof DOMException && error.name === "AbortError")
  );
}

function toolMatches(requiredName: string, actualNames: readonly string[]): boolean {
  return actualNames.some(
    (actualName) =>
      actualName === requiredName ||
      actualName.endsWith(`__${requiredName}`) ||
      actualName.endsWith(`/${requiredName}`) ||
      actualName.endsWith(`:${requiredName}`) ||
      actualName.endsWith(`.${requiredName}`),
  );
}

function missingToolNames(
  requiredNames: readonly string[],
  actualNames: readonly string[],
): readonly string[] {
  return requiredNames.filter(
    (requiredName) => !toolMatches(requiredName, actualNames),
  );
}

function readAccess(options: NativeSessionOptions, fallback: unknown): AgentAccess {
  const requested = options.access ?? fallback ?? "read-only";
  if (requested !== "read-only" && requested !== "read-write") {
    throw new CodexAdapterError(
      "configuration",
      `Unsupported Codex access value "${String(requested)}".`,
    );
  }
  return requested;
}

function projectTools(
  options: NativeSessionOptions,
): readonly ProjectToolDefinition[] {
  const tools = asRecord(options.tools);
  if (!Array.isArray(tools?.project)) {
    return [];
  }
  return tools.project.flatMap((value) => {
    const tool = asRecord(value);
    const name = readString(tool, "name");
    if (!name) {
      return [];
    }
    const description = readString(tool, "description");
    return [
      {
        name,
        ...(description ? { description } : {}),
        ...(tool?.inputSchema !== undefined
          ? { inputSchema: tool.inputSchema }
          : {}),
      },
    ];
  });
}

function hasProjectTools(options: NativeSessionOptions): boolean {
  const tools = asRecord(options.tools);
  return Array.isArray(tools?.project) && tools.project.length > 0;
}

function requestedSandbox(access: AgentAccess): "read-only" | "workspace-write" {
  return access === "read-only" ? "read-only" : "workspace-write";
}

function requestedApprovalPolicy(access: AgentAccess): "never" | "on-request" {
  return access === "read-only" ? "never" : "on-request";
}

function normalizeSandbox(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  return readString(asRecord(value), "type");
}

function normalizeApprovalPolicy(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  const record = asRecord(value);
  return record ? Object.keys(record)[0] ?? "unknown" : "unknown";
}

function normalizeMcpServers(
  servers: readonly unknown[] | undefined,
): NormalizedMcpServers {
  if (!servers || servers.length === 0) {
    return { config: {}, names: [] };
  }

  const config: Record<string, unknown> = {};
  const names: string[] = [];
  for (const value of servers) {
    const server = asRecord(value);
    const name = readString(server, "name");
    if (!server || !name) {
      throw new CodexAdapterError(
        "configuration",
        "Every Codex MCP server must have a non-empty name.",
      );
    }
    if (server.enabled === false) {
      continue;
    }

    const transport = asRecord(server.transport);
    const normalized: Record<string, unknown> = {};
    const command =
      readString(server, "command") ?? readString(transport, "command");
    const url = readString(server, "url") ?? readString(transport, "url");
    const args = server.args ?? transport?.args;
    const env = server.env ?? transport?.env;
    const cwd = server.cwd ?? transport?.cwd;

    if (command) {
      normalized.command = command;
    }
    if (url) {
      normalized.url = url;
    }
    if (!command && !url) {
      throw new CodexAdapterError(
        "configuration",
        `Codex MCP server "${name}" has neither a command nor a URL.`,
      );
    }
    if (Array.isArray(args)) {
      normalized.args = [...args];
    }
    if (env && typeof env === "object" && !Array.isArray(env)) {
      normalized.env = { ...env };
    }
    if (typeof cwd === "string" && cwd) {
      normalized.cwd = cwd;
    }
    for (const key of [
      "bearer_token_env_var",
      "enabled",
      "http_headers",
      "startup_timeout_sec",
      "tool_timeout_sec",
    ] as const) {
      if (server[key] !== undefined) {
        normalized[key] = server[key];
      }
    }
    config[name] = normalized;
    names.push(name);
  }
  names.sort();
  return { config, names };
}

class AsyncQueue<T> {
  private readonly values: T[] = [];
  private readonly waiters: {
    reject: (reason: unknown) => void;
    resolve: (value: T) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }[] = [];

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      this.cleanup(waiter);
      waiter.resolve(value);
    } else {
      this.values.push(value);
    }
  }

  next(signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      return Promise.reject(abortError(signal));
    }
    const value = this.values.shift();
    if (value !== undefined) {
      return Promise.resolve(value);
    }
    return new Promise<T>((resolveValue, reject) => {
      const waiter = {
        reject,
        resolve: resolveValue,
        signal,
        onAbort: () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) {
            this.waiters.splice(index, 1);
          }
          reject(abortError(signal));
        },
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private cleanup(waiter: {
    signal?: AbortSignal;
    onAbort?: () => void;
  }): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
  }
}

class CodexTransport {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #failureListeners = new Set<(error: Error) => void>();
  readonly #notificationListeners = new Set<
    (notification: QueuedNotification) => void
  >();
  readonly #pending = new Map<number | string, PendingTransportRequest>();
  readonly #requestHandler: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  #closed = false;
  #nextId = 1;
  #stderr = "";

  constructor(
    options: TransportOptions,
    requestHandler: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>,
  ) {
    this.#requestHandler = requestHandler;
    this.#child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const lines = createInterface({
      input: this.#child.stdout,
      crlfDelay: Infinity,
    });
    lines.on("line", (line) => this.#onLine(line));
    this.#child.stderr.on("data", (chunk: Buffer | string) => {
      this.#stderr = `${this.#stderr}${chunk.toString()}`.slice(-8_000);
    });
    this.#child.on("error", (error) => this.#fail(error));
    this.#child.on("exit", (code, signal) => {
      if (!this.#closed) {
        this.#fail(
          new CodexAdapterError(
            "protocol",
            `Codex app-server exited${code === null ? "" : ` with code ${code}`}${signal ? ` (${signal})` : ""}.${this.#stderr ? ` ${this.#stderr}` : ""}`,
          ),
        );
      }
    });
  }

  onFailure(listener: (error: Error) => void): () => void {
    this.#failureListeners.add(listener);
    return () => this.#failureListeners.delete(listener);
  }

  onNotification(
    listener: (notification: QueuedNotification) => void,
  ): () => void {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.#write({ jsonrpc: "2.0", method, params });
  }

  request(
    method: string,
    params: unknown = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(
        new CodexAdapterError("closed", "Codex connection is closed."),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(abortError(signal));
    }
    const id = this.#nextId++;
    return new Promise((resolveValue, reject) => {
      const pending = {
        reject,
        resolve: resolveValue,
        signal,
        onAbort: () => {
          this.#pending.delete(id);
          reject(abortError(signal!));
        },
      };
      signal?.addEventListener("abort", pending.onAbort, { once: true });
      this.#pending.set(id, pending);
      try {
        this.#write({ id, jsonrpc: "2.0", method, params });
      } catch (error) {
        this.#pending.delete(id);
        if (signal && pending.onAbort) {
          signal.removeEventListener("abort", pending.onAbort);
        }
        reject(error);
      }
    });
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#fail(
      new CodexAdapterError("closed", "Codex connection is closed."),
    );
    const exited = new Promise<void>((resolveExit) => {
      if (this.#child.exitCode !== null) {
        resolveExit();
      } else {
        this.#child.once("exit", () => resolveExit());
      }
    });
    this.#child.stdin.end();
    const timer = setTimeout(() => {
      if (this.#child.exitCode === null) {
        this.#child.kill();
      }
    }, 250);
    timer.unref();
    await exited;
    clearTimeout(timer);
  }

  #write(message: Record<string, unknown>): void {
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #fail(error: Error): void {
    for (const pending of this.#pending.values()) {
      if (pending.signal && pending.onAbort) {
        pending.signal.removeEventListener("abort", pending.onAbort);
      }
      pending.reject(error);
    }
    this.#pending.clear();
    for (const listener of this.#failureListeners) {
      listener(error);
    }
  }

  #onLine(line: string): void {
    if (!line.trim()) {
      return;
    }
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch (error) {
      this.#fail(
        new CodexAdapterError("protocol", "Codex emitted invalid JSON.", {
          cause: error,
        }),
      );
      return;
    }

    if (message.id !== undefined && message.method) {
      void this.#answerServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (!pending) {
        return;
      }
      this.#pending.delete(message.id);
      if (pending.signal && pending.onAbort) {
        pending.signal.removeEventListener("abort", pending.onAbort);
      }
      if (message.error) {
        pending.reject(
          new CodexAdapterError(
            "protocol",
            message.error.message ?? "Codex request failed.",
            { details: message.error },
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message.method) {
      const params = asRecord(message.params) ?? {};
      for (const listener of this.#notificationListeners) {
        listener({ method: message.method, params });
      }
    }
  }

  async #answerServerRequest(message: JsonRpcMessage): Promise<void> {
    const id = message.id!;
    try {
      const result = await this.#requestHandler(
        message.method!,
        asRecord(message.params) ?? {},
      );
      this.#write({ id, jsonrpc: "2.0", result });
    } catch (error) {
      this.#write({
        error: {
          code: -32601,
          message: error instanceof Error ? error.message : "Unsupported request.",
        },
        id,
        jsonrpc: "2.0",
      });
    }
  }
}

export class CodexNativeSession implements NativeSession {
  readonly #connection: CodexAgentConnection;
  readonly #options: NativeSessionOptions;
  #activeClose: (() => Promise<void>) | undefined;
  #closed = false;
  #negotiated: NegotiatedSession;

  constructor(
    connection: CodexAgentConnection,
    options: NativeSessionOptions,
    negotiated: NegotiatedSession,
  ) {
    this.#connection = connection;
    this.#options = options;
    this.#negotiated = negotiated;
  }

  get id(): string {
    return this.#negotiated.threadId;
  }

  get effective(): SessionCapabilities {
    return this.#negotiated.effective;
  }

  async *run(
    input: NativeTurn,
    host: TurnHost,
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    if (this.#closed) {
      throw new CodexAdapterError(
        "closed",
        `Codex session "${this.id}" is closed.`,
      );
    }
    if (this.#activeClose) {
      throw new CodexAdapterError(
        "protocol",
        `Codex session "${this.id}" already has a turn in progress.`,
      );
    }
    signal.throwIfAborted();

    const catalog = await this.#connection.syncCatalog(
      this.#negotiated,
      this.#options,
    );
    this.#negotiated = catalog.session;

    const queue = new AsyncQueue<
      QueuedNotification | { error: Error } | { aborted: true }
    >();
    const transport = await this.#connection.transport();
    const removeNotification = transport.onNotification((notification) => {
      if (notification.params.threadId !== this.#negotiated.threadId) {
        return;
      }
      if (
        notification.method === "item/agentMessage/delta" ||
        notification.method === "item/started" ||
        notification.method === "item/completed" ||
        notification.method === "model/rerouted" ||
        notification.method === "error" ||
        notification.method === "turn/completed"
      ) {
        queue.push(notification);
      }
    });
    const removeFailure = transport.onFailure((error) => {
      queue.push({ error });
    });

    let turnId: string | undefined;
    let interruptPromise: Promise<unknown> | undefined;
    let completed = false;
    let emittedText = false;
    const turnContext: TurnContext = {
      access: this.#negotiated.effective.access as AgentAccess,
      host,
      signal,
      threadId: this.#negotiated.threadId,
    };
    this.#connection.beginTurn(turnContext);
    const interrupt = (): Promise<unknown> => {
      if (interruptPromise || !turnId || completed) {
        return interruptPromise ?? Promise.resolve();
      }
      interruptPromise = this.#connection.interruptTurn(
        this.#negotiated.threadId,
        turnId,
      );
      return interruptPromise;
    };
    const onAbort = () => {
      queue.push({ aborted: true });
      void interrupt().catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    this.#activeClose = async () => {
      queue.push({ aborted: true });
      await interrupt().catch(() => undefined);
    };

    try {
      const response = asRecord(
        await this.#connection.request("turn/start", {
          clientUserMessageId: input.requestId,
          input: [{ text: historyPrompt(input), type: "text" }],
          threadId: this.#negotiated.threadId,
        }),
      );
      const turn = asRecord(response?.turn);
      turnId = readString(turn, "id");
      if (!turnId) {
        throw new CodexAdapterError(
          "protocol",
          "Codex did not return a turn identifier.",
        );
      }
      this.#connection.beginTurn({ ...turnContext, turnId });
      if (signal.aborted) {
        await interrupt();
      }

      for (;;) {
        const queued = await queue.next(signal);
        if ("aborted" in queued) {
          throw abortError(signal);
        }
        if ("error" in queued) {
          throw queued.error;
        }
        const { method, params } = queued;
        const notificationTurn = asRecord(params.turn);
        const notificationTurnId =
          readString(notificationTurn, "id") ??
          (typeof params.turnId === "string" ? params.turnId : undefined);
        if (notificationTurnId !== turnId) {
          continue;
        }

        if (method === "item/agentMessage/delta") {
          const delta = readString(params, "delta");
          if (delta) {
            emittedText = true;
            yield { type: "text-delta", text: delta };
          }
          continue;
        }

        if (method === "item/started" || method === "item/completed") {
          const item = asRecord(params.item);
          if (item?.type === "contextCompaction") {
            const itemId = readString(item, "id");
            if (itemId) {
              const nativeCompaction: NativeCompactionEvent = {
                type: "native-compaction",
                itemId,
                status: method === "item/started" ? "started" : "completed",
                threadId: this.#negotiated.threadId,
                turnId,
              };
              this.#connection.recordCompaction(nativeCompaction);
              yield nativeCompaction as AgentEvent;
            }
            continue;
          }
          const status = toolStatusEvent(
            params,
            method === "item/started" ? "tool_call" : "tool_call_update",
          );
          if (status) {
            yield status as AgentEvent;
          }
          continue;
        }

        if (method === "model/rerouted") {
          const toModel = readString(params, "toModel");
          if (toModel) {
            this.#connection.updateModel(this.#negotiated.threadId, toModel);
            this.#negotiated = {
              ...this.#negotiated,
              model: toModel,
              effective: { ...this.#negotiated.effective, model: toModel },
            };
          }
          continue;
        }

        if (method === "error") {
          const error = asRecord(params.error);
          if (params.willRetry !== true) {
            throw new CodexAdapterError(
              "protocol",
              readString(error, "message") ?? "Codex turn failed.",
            );
          }
          continue;
        }

        if (method === "turn/completed") {
          completed = true;
          const status = readString(notificationTurn, "status");
          if (signal.aborted || status === "interrupted") {
            throw abortError(signal);
          }
          if (status === "failed") {
            const error = asRecord(notificationTurn?.error);
            throw new CodexAdapterError(
              "protocol",
              readString(error, "message") ?? "Codex turn failed.",
            );
          }
          if (status !== "completed") {
            throw new CodexAdapterError(
              "protocol",
              `Codex returned unsupported turn status "${String(status)}".`,
            );
          }
          if (!emittedText) {
            const items = Array.isArray(notificationTurn?.items)
              ? notificationTurn.items
              : [];
            let fallbackText: string | undefined;
            for (const item of items) {
              const record = asRecord(item);
              if (record?.type === "agentMessage") {
                const text = readString(record, "text");
                if (text) {
                  fallbackText = text;
                  if (record.phase === "final_answer") {
                    break;
                  }
                }
              }
            }
            if (fallbackText) {
              emittedText = true;
              yield { type: "text-delta", text: fallbackText };
            }
          }
          yield {
            type: "turn-end",
            stopReason: status,
          } as AgentEvent;
          return;
        }
      }
    } finally {
      removeNotification();
      removeFailure();
      signal.removeEventListener("abort", onAbort);
      this.#connection.endTurn(this.#negotiated.threadId, turnId);
      this.#activeClose = undefined;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    await this.#activeClose?.();
    await this.#connection.closeSession(this.#negotiated.threadId);
  }
}

export class CodexAgentConnection implements AgentConnection {
  readonly #adapterOptions: CodexAdapterOptions;
  readonly #catalogSyncs: CodexCatalogSyncDiagnostic[] = [];
  readonly #config: AgentConnectionConfig;
  readonly #methods: string[] = [];
  readonly #nativeCompactions: NativeCompactionEvent[] = [];
  readonly #serverResponses: { method: string; response: unknown }[] = [];
  readonly #sessions = new Map<string, CodexNativeSession>();
  readonly #threadStarts: {
    threadId: string;
    model: string | null;
    mcpServerNames: readonly string[];
    toolListChanged: boolean;
  }[] = [];
  readonly #turns = new Map<string, TurnContext>();
  #closed = false;
  #initialization?: Promise<string | null>;
  #modelsPromise?: Promise<readonly Record<string, unknown>[]>;
  #toolListChanged: boolean;
  #transport?: CodexTransport;
  #version: string | null = null;

  constructor(config: AgentConnectionConfig, adapterOptions: CodexAdapterOptions) {
    this.#config = config;
    this.#adapterOptions = adapterOptions;
    this.#toolListChanged =
      readBoolean(config, "toolListChanged") ??
      adapterOptions.toolListChanged ??
      false;
  }

  async inspect(): Promise<AgentCapabilities> {
    this.#assertOpen();
    const version = await this.#initialize();
    const models = await this.#models();
    this.#assertOpen();
    return {
      // The full user agent also includes OS details.
      agentVersion: version?.match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] ?? "",
      accessModes: ["read-only", "read-write"],
      diagnostics: this.diagnostics(),
      listSessions: true,
      mcp: "session",
      mcpReadOnlyEnforcement: "annotations.readOnlyHint",
      mcpScope: "thread",
      modelSelection: "dynamic",
      models: models.map((model) => ({
        id: readString(model, "id") ?? readString(model, "model"),
        label: readString(model, "displayName") ?? readString(model, "name"),
      })),
      readHistory: true,
      restore: true,
      toolListChanged: this.#toolListChanged,
      version,
    };
  }

  async listModels(): Promise<ModelCatalog> {
    this.#assertOpen();
    await this.#initialize();
    const models = await this.#models();
    this.#assertOpen();

    let defaultModelId: string | undefined;
    const catalog = models.flatMap((model) => {
      const id = readString(model, "id") ?? readString(model, "model");
      if (!id) {
        return [];
      }
      if (
        defaultModelId === undefined &&
        readBoolean(model, "isDefault") === true
      ) {
        defaultModelId = id;
      }
      const name =
        readString(model, "displayName") ?? readString(model, "name") ?? id;
      const description = readString(model, "description");
      return [
        {
          id,
          name,
          ...(description ? { description } : {}),
        },
      ];
    });
    return {
      status: "available",
      source: "client",
      models: catalog,
      ...(defaultModelId ? { defaultModelId } : {}),
    };
  }

  async open(options: NativeSessionOptions): Promise<NativeSession> {
    this.#assertOpen();
    const negotiated = await this.#startThread(options);
    const catalog = await this.#ensureCatalog(negotiated, options, true);
    const session = new CodexNativeSession(this, { ...options }, catalog.session);
    this.#sessions.set(session.id, session);
    return session;
  }

  async restore(
    id: string,
    options: NativeSessionOptions,
  ): Promise<NativeSession> {
    this.#assertOpen();
    if (!id) {
      throw new CodexAdapterError(
        "configuration",
        "A Codex thread identifier is required for restore.",
      );
    }
    const negotiated = await this.#resumeThread(id, options);
    const catalog = await this.#ensureCatalog(negotiated, options, true);
    const session = new CodexNativeSession(this, { ...options }, catalog.session);
    this.#sessions.set(session.id, session);
    return session;
  }

  async listSessions(): Promise<NativeSessionInfo[]> {
    await this.#initialize();
    const sessions: NativeSessionInfo[] = [];
    let cursor: string | null | undefined;
    do {
      const response = asRecord(
        await this.request("thread/list", {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        }),
      );
      const data = Array.isArray(response?.data) ? response.data : [];
      for (const value of data) {
        const thread = asRecord(value);
        const id = readString(thread, "id");
        if (!id) {
          continue;
        }
        sessions.push({
          id,
          cwd: readString(thread, "cwd"),
          model: readString(thread, "model"),
          name: readString(thread, "name"),
          preview: readString(thread, "preview"),
          updatedAt: thread?.updatedAt,
          workspace: readString(thread, "cwd"),
        });
      }
      cursor =
        typeof response?.nextCursor === "string"
          ? response.nextCursor
          : null;
    } while (cursor);
    return sessions;
  }

  async deleteSession(id: string): Promise<"deleted" | "unsupported"> {
    await this.#initialize();
    try {
      await this.request("thread/delete", { threadId: id });
      return "deleted";
    } catch (error) {
      if (error instanceof CodexAdapterError && asRecord(error.details)?.code === -32601)
        return "unsupported";
      throw error;
    }
  }

  async readHistory(id: string): Promise<NativeTranscript> {
    await this.#initialize();
    const response = asRecord(
      await this.request("thread/read", {
        includeTurns: true,
        threadId: id,
      }),
    );
    const thread = asRecord(response?.thread);
    if (!thread) {
      throw new CodexAdapterError(
        "protocol",
        "Codex did not return a thread when reading history.",
      );
    }
    const events: CodexEvent[] = [];
    const turns = Array.isArray(thread.turns)
      ? thread.turns.flatMap((value) => {
          const turn = asRecord(value);
          return turn ? [turn] : [];
        })
      : [];

    for (const turn of turns) {
      const items = Array.isArray(turn.items) ? turn.items : [];
      for (const value of items) {
        const item = asRecord(value);
        if (item?.type !== "agentMessage" && item?.type !== "userMessage") {
          continue;
        }
        const text =
          item.type === "agentMessage"
            ? readString(item, "text")
            : contentText(item.content);
        if (text) {
          events.push({
            type: "history-message",
            role: item.type === "agentMessage" ? "assistant" : "user",
            text,
          });
        }
      }
    }
    return {
      events: events as AgentEvent[],
      source: "codex-app-server",
      threadId: id,
      turnCount: turns.length,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    await Promise.allSettled(
      [...this.#sessions.values()].map((session) => session.close()),
    );
    await this.#transport?.close();
  }

  diagnostics(): CodexAgentConnectionDiagnostics {
    return {
      catalogSyncs: this.#catalogSyncs.map((entry) => ({ ...entry })),
      methods: [...this.#methods],
      nativeCompactions: this.#nativeCompactions.map((entry) => ({
        ...entry,
      })),
      serverResponses: this.#serverResponses.map((entry) => ({ ...entry })),
      threadStarts: this.#threadStarts.map((entry) => ({ ...entry })),
      toolListChanged: this.#toolListChanged,
      version: this.#version,
    };
  }

  async request(method: string, params: unknown = {}, signal?: AbortSignal): Promise<unknown> {
    this.#assertOpen();
    const transport = await this.transport();
    this.#methods.push(method);
    return transport.request(method, params, signal);
  }

  async transport(): Promise<CodexTransport> {
    this.#assertOpen();
    if (this.#transport) {
      return this.#transport;
    }
    const command = this.#resolveCommand();
    const transport = new CodexTransport(
      command,
      (method, params) => this.#handleServerRequest(method, params),
    );
    this.#transport = transport;
    return transport;
  }

  beginTurn(context: TurnContext): void {
    this.#turns.set(context.threadId, context);
  }

  endTurn(threadId: string, turnId: string | undefined): void {
    const current = this.#turns.get(threadId);
    if (current && (!turnId || current.turnId === turnId)) {
      this.#turns.delete(threadId);
    }
  }

  updateModel(threadId: string, model: string): void {
    const session = this.#sessions.get(threadId);
    if (session) {
      session.effective.model = model;
    }
  }

  recordCompaction(event: NativeCompactionEvent): void {
    this.#nativeCompactions.push(event);
  }

  interruptTurn(threadId: string, turnId: string): Promise<unknown> {
    if (!this.#transport) {
      return Promise.reject(
        new CodexAdapterError("closed", "Codex transport is not available."),
      );
    }
    this.#methods.push("turn/interrupt");
    return this.#transport.request(
      "turn/interrupt",
      { threadId, turnId },
      AbortSignal.timeout(2_000),
    );
  }

  async closeSession(threadId: string): Promise<void> {
    this.#sessions.delete(threadId);
    if (!this.#transport) {
      return;
    }
    await this.#transport
      .request("thread/unsubscribe", { threadId }, AbortSignal.timeout(2_000))
      .catch(() => undefined);
  }

  async syncCatalog(
    session: NegotiatedSession,
    options: NativeSessionOptions,
  ): Promise<CatalogResult> {
    return this.#ensureCatalog(session, options, true);
  }

  async #ensureCatalog(
    session: NegotiatedSession,
    options: NativeSessionOptions,
    allowRebuild: boolean,
  ): Promise<CatalogResult> {
    if (session.mcpServerNames.length === 0) {
      return {
        catalogId: null,
        requiredToolNames: [],
        session,
      };
    }

    const tools = projectTools(options);
    const requiredToolNames = tools.map((tool) => tool.name);
    let current = session;
    let refreshed = false;
    let rebuilt = false;

    let status = await this.#readMcpStatus(current);
    if (this.#catalogReady(current, status, requiredToolNames)) {
      this.#assertReadOnlyCatalog(current, status);
      return this.#listedCatalog(current, tools, status, {
        refreshed,
        rebuilt,
      });
    }

    const initialError =
      status.error ??
      `Missing MCP tools: ${missingToolNames(
        requiredToolNames,
        [...status.toolNames],
      ).join(", ")}`;
    this.#catalogSyncs.push({
      threadId: current.threadId,
      targetCatalogId: catalogId(current.mcpServerNames, tools),
      lastListedCatalogId: status.catalogId,
      requiredToolNames,
      status: "refreshed",
      refreshed,
      rebuilt,
      error: initialError,
    });

    await this.#reloadMcp();
    refreshed = true;
    status = await this.#awaitMcpCatalog(current, requiredToolNames);
    if (this.#catalogReady(current, status, requiredToolNames)) {
      this.#assertReadOnlyCatalog(current, status);
      return this.#listedCatalog(current, tools, status, {
        refreshed,
        rebuilt,
      });
    }

    if (!allowRebuild) {
      throw new CodexAdapterError(
        "tool_catalog_unavailable",
        `Codex MCP catalog is missing required tools: ${requiredToolNames.join(", ")}.`,
        { details: { threadId: current.threadId, requiredToolNames } },
      );
    }

    await this.request("thread/unsubscribe", { threadId: current.threadId }).catch(
      () => undefined,
    );
    current = await this.#startThread(options);
    rebuilt = true;
    status = await this.#awaitMcpCatalog(current, requiredToolNames);
    const missing = missingToolNames(
      requiredToolNames,
      [...status.toolNames],
    );
    if (!this.#catalogReady(current, status, requiredToolNames)) {
      throw new CodexAdapterError(
        "tool_catalog_unavailable",
        `Codex MCP catalog could not be verified after thread rebuild: ${missing.length > 0 ? missing.join(", ") : status.error ?? "runtime is not ready"}.`,
        {
          details: {
            threadId: current.threadId,
            missing,
            ...(status.error ? { error: status.error } : {}),
          },
        },
      );
    }
    this.#assertReadOnlyCatalog(current, status);
    return this.#listedCatalog(current, tools, status, {
      refreshed,
      rebuilt,
    });
  }

  async #awaitMcpCatalog(
    session: NegotiatedSession,
    requiredToolNames: readonly string[],
  ): Promise<McpStatusReading> {
    const configuredTimeout =
      this.#adapterOptions.requestTimeoutMs ??
      (typeof this.#config.requestTimeoutMs === "number"
        ? this.#config.requestTimeoutMs
        : undefined);
    const timeoutMs =
      configuredTimeout !== undefined &&
      Number.isFinite(configuredTimeout) &&
      configuredTimeout > 0
        ? configuredTimeout
        : 10_000;
    const deadline = Date.now() + timeoutMs;
    let status = await this.#readMcpStatus(session);
    while (
      !this.#catalogReady(session, status, requiredToolNames) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(100, Math.max(10, Math.floor(timeoutMs / 20)))),
      );
      status = await this.#readMcpStatus(session);
    }
    return status;
  }

  #catalogReady(
    session: NegotiatedSession,
    status: {
      complete: boolean;
      toolNames: Set<string>;
    },
    requiredToolNames: readonly string[],
  ): boolean {
    return (
      session.mcpServerNames.length > 0 &&
      status.complete &&
      missingToolNames(requiredToolNames, [...status.toolNames]).length === 0
    );
  }

  #assertReadOnlyCatalog(
    session: NegotiatedSession,
    status: {
      writableTools: readonly string[];
    },
  ): void {
    if (
      session.effective.access === "read-only" &&
      status.writableTools.length > 0
    ) {
      throw new CodexAdapterError(
        "access_not_enforced",
        `Codex read-only access cannot be enforced for MCP tools without readOnlyHint: ${status.writableTools.join(", ")}.`,
        { details: { threadId: session.threadId, tools: status.writableTools } },
      );
    }
  }

  #listedCatalog(
    session: NegotiatedSession,
    tools: readonly ProjectToolDefinition[],
    status: {
      catalogId: string | null;
    },
    attempts: {
      refreshed: boolean;
      rebuilt: boolean;
    },
  ): CatalogResult {
    const requiredToolNames = tools.map((tool) => tool.name);
    this.#catalogSyncs.push({
      threadId: session.threadId,
      targetCatalogId: catalogId(session.mcpServerNames, tools),
      lastListedCatalogId: status.catalogId,
      requiredToolNames,
      status: "listed",
      refreshed: attempts.refreshed,
      rebuilt: attempts.rebuilt,
    });
    return {
      catalogId: status.catalogId,
      requiredToolNames,
      session: { ...session, catalogId: status.catalogId },
    };
  }

  async #readMcpStatus(
    session: NegotiatedSession,
  ): Promise<McpStatusReading> {
    const statusesRaw: unknown[] = [];
    for (const serverName of session.mcpServerNames) {
      let cursor: string | null | undefined;
      do {
        const response = asRecord(
          await this.request("mcpServerStatus/list", {
            ...(cursor ? { cursor } : {}),
            detail: "full",
            limit: 100,
            serverName,
            threadId: session.threadId,
          }),
        );
        if (Array.isArray(response?.data)) {
          statusesRaw.push(...response.data);
        }
        cursor =
          typeof response?.nextCursor === "string"
            ? response.nextCursor
            : null;
      } while (cursor);
    }
    const configured = new Set(session.mcpServerNames);
    const statuses = statusesRaw
      .map((value) => asRecord(value))
      .filter(
        (value): value is Record<string, unknown> =>
          Boolean(value && configured.has(String(value.name))),
      );
    const tools: unknown[] = [];
    const writableTools: string[] = [];
    const errors: string[] = [];

    for (const name of session.mcpServerNames) {
      const status = statuses.find((candidate) => candidate.name === name);
      if (!status) {
        errors.push(`MCP server "${name}" was not reported.`);
        continue;
      }
      if (status.runtimeStatus !== "connected") {
        errors.push(
          `MCP server "${name}" runtime status is ${String(status.runtimeStatus)}.`,
        );
      }
      if (typeof status.toolsError === "string" && status.toolsError) {
        errors.push(`MCP server "${name}": ${status.toolsError}`);
      }
      const toolMap = asRecord(status.tools);
      for (const [toolName, toolValue] of Object.entries(toolMap ?? {})) {
        tools.push(toolValue);
        const reportedName = readString(asRecord(toolValue), "name");
        const annotations = asRecord(asRecord(toolValue)?.annotations);
        if (annotations?.readOnlyHint !== true) {
          writableTools.push(reportedName ?? toolName);
        }
      }
    }
    const names = new Set(
      statuses.flatMap((status) => {
        const toolMap = asRecord(status.tools) ?? {};
        return Object.entries(toolMap).flatMap(([key, value]) => {
          const name = readString(asRecord(value), "name");
          return name ? [key, name] : [key];
        });
      }),
    );
    return {
      catalogId:
        tools.length === 0 ? null : catalogId(session.mcpServerNames, tools),
      complete: errors.length === 0,
      ...(errors.length > 0 ? { error: errors.join(" ") } : {}),
      toolNames: names,
      writableTools,
    };
  }

  async #reloadMcp(): Promise<void> {
    try {
      await this.request("config/mcpServer/reload", {});
    } catch (error) {
      if (error instanceof CodexAdapterError && error.code === "protocol") {
        await this.request("mcpServer/refresh", {});
        return;
      }
      throw error;
    }
  }

  async #initialize(): Promise<string | null> {
    if (this.#initialization) {
      return this.#initialization;
    }
    this.#initialization = (async () => {
      const transport = await this.transport();
      this.#methods.push("initialize");
      const response = asRecord(
        await transport.request("initialize", {
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
          },
          clientInfo: {
            name: "agent-passage",
            title: "AgentPassage",
            version: "0.1.0",
          },
        }),
      );
      transport.notify("initialized");
      this.#version = readString(response, "userAgent") ?? null;
      return this.#version;
    })();
    return this.#initialization;
  }

  async #models(): Promise<readonly Record<string, unknown>[]> {
    this.#modelsPromise ??= (async () => {
      const models: Record<string, unknown>[] = [];
      const seenModelIds = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const response = asRecord(
          await this.request("model/list", {
            limit: 100,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        );
        const data = Array.isArray(response?.data) ? response.data : [];
        for (const value of data) {
          const model = asRecord(value);
          if (!model) {
            continue;
          }
          const id = readString(model, "id") ?? readString(model, "model");
          if (!id || seenModelIds.has(id)) {
            continue;
          }
          seenModelIds.add(id);
          models.push(model);
        }
        const nextCursor =
          typeof response?.nextCursor === "string" && response.nextCursor
            ? response.nextCursor
            : undefined;
        if (!nextCursor || seenCursors.has(nextCursor)) {
          break;
        }
        // A repeated or cyclic cursor must not spin discovery forever.
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } while (true);
      return models;
    })();
    return this.#modelsPromise;
  }

  async #validateModel(model: string | undefined): Promise<void> {
    if (!model) {
      return;
    }
    const models = await this.#models();
    const available = models.some(
      (candidate) =>
        readString(candidate, "id") === model ||
        readString(candidate, "model") === model,
    );
    if (!available) {
      throw new CodexAdapterError(
        "model_unavailable",
        `Codex model "${model}" is not available for this connection.`,
      );
    }
  }

  async #startThread(options: NativeSessionOptions): Promise<NegotiatedSession> {
    await this.#initialize();
    const access = readAccess(options, this.#config.access);
    const workspace = this.#workspace(options);
    const requestedModel = options.model ?? readString(this.#config, "model");
    await this.#validateModel(requestedModel);
    const mcpServers = normalizeMcpServers(
      options.mcpServers ??
        (Array.isArray(this.#config.mcpServers)
          ? this.#config.mcpServers
          : undefined),
    );
    if (hasProjectTools(options) && mcpServers.names.length === 0) {
      throw new CodexAdapterError(
        "tool_transport_missing",
        "Codex project tools require at least one MCP server.",
      );
    }
    const config = this.#threadConfig(options, mcpServers);
    const response = asRecord(
      await this.request("thread/start", {
        approvalPolicy: requestedApprovalPolicy(access),
        approvalsReviewer: "user",
        config,
        cwd: workspace,
        model: requestedModel,
        sandbox: requestedSandbox(access),
      }),
    );
    return this.#negotiate(
      response,
      options,
      access,
      workspace,
      requestedModel,
      mcpServers.names,
    );
  }

  async #resumeThread(
    id: string,
    options: NativeSessionOptions,
  ): Promise<NegotiatedSession> {
    await this.#initialize();
    const access = readAccess(options, this.#config.access);
    const workspace = this.#workspace(options);
    const requestedModel = options.model ?? readString(this.#config, "model");
    await this.#validateModel(requestedModel);
    const mcpServers = normalizeMcpServers(
      options.mcpServers ??
        (Array.isArray(this.#config.mcpServers)
          ? this.#config.mcpServers
          : undefined),
    );
    if (hasProjectTools(options) && mcpServers.names.length === 0) {
      throw new CodexAdapterError(
        "tool_transport_missing",
        "Codex project tools require at least one MCP server.",
      );
    }
    let response: Record<string, unknown> | undefined;
    try {
      response = asRecord(
        await this.request("thread/resume", {
          approvalPolicy: requestedApprovalPolicy(access),
          approvalsReviewer: "user",
          config: this.#threadConfig(options, mcpServers),
          cwd: workspace,
          model: requestedModel,
          sandbox: requestedSandbox(access),
          threadId: id,
        }),
      );
    } catch (error) {
      if (
        error instanceof CodexAdapterError &&
        /no rollout found for thread id/i.test(error.message)
      ) {
        throw new CodexAdapterError("session_missing", "Codex session not found.", {
          cause: error,
        });
      }
      throw error;
    }
    return this.#negotiate(
      response,
      options,
      access,
      workspace,
      requestedModel,
      mcpServers.names,
    );
  }

  async #negotiate(
    response: Record<string, unknown> | undefined,
    options: NativeSessionOptions,
    access: AgentAccess,
    workspace: string,
    requestedModel: string | undefined,
    mcpServerNames: readonly string[],
  ): Promise<NegotiatedSession> {
    const thread = asRecord(response?.thread);
    const threadId = readString(thread, "id");
    if (!threadId) {
      throw new CodexAdapterError(
        "protocol",
        "Codex did not return a thread identifier.",
      );
    }
    const actualModel =
      readString(response, "model") ?? readString(thread, "model") ?? "unknown";
    if (requestedModel && actualModel !== requestedModel) {
      throw new CodexAdapterError(
        "model_unavailable",
        `Codex negotiated model "${actualModel}" instead of "${requestedModel}".`,
      );
    }
    const actualWorkspace = readString(response, "cwd") ?? readString(thread, "cwd");
    if (
      actualWorkspace &&
      normalizePath(actualWorkspace) !== normalizePath(workspace)
    ) {
      throw new CodexAdapterError(
        "access_not_enforced",
        `Codex negotiated workspace "${actualWorkspace}" instead of "${workspace}".`,
      );
    }

    const sandbox = normalizeSandbox(response?.sandbox);
    const expectedSandbox = requestedSandbox(access);
    if (
      (access === "read-only" && sandbox !== "readOnly") ||
      (access === "read-write" && sandbox !== "workspaceWrite")
    ) {
      throw new CodexAdapterError(
        "access_not_enforced",
        `Codex negotiated sandbox "${String(sandbox)}" for ${access} access (expected ${expectedSandbox}).`,
      );
    }
    const approvalPolicy = response?.approvalPolicy;
    const normalizedApproval = normalizeApprovalPolicy(approvalPolicy);
    if (access === "read-only" && normalizedApproval !== "never") {
      throw new CodexAdapterError(
        "access_not_enforced",
        `Codex negotiated approval policy "${normalizedApproval}" for read-only access.`,
      );
    }
    if (access === "read-write" && normalizedApproval === "never") {
      throw new CodexAdapterError(
        "access_not_enforced",
        "Codex disabled approvals for read-write access.",
      );
    }

    const native = asRecord(this.#config.nativeSessions);
    if (native?.mode === "grouped") {
      try {
        const directory = readString(native, "directory");
        const name = readString(native, "groupName");
        if (!directory || !isAbsolute(directory) || !name) {
          throw new Error("Grouped Codex sessions require an absolute directory and groupName.");
        }
        await bindCodexSection(directory, name, threadId, (method, params) =>
          this.request(method, params, AbortSignal.timeout(10_000)),
        );
      } catch (cause) {
        await this.closeSession(threadId);
        throw new CodexAdapterError("protocol", `Codex section assignment failed: ${String(cause)}`, { cause });
      }
    }

    const negotiation: CodexThreadNegotiation = {
      actualModel,
      approvalPolicy,
      catalogId: null,
      mcpServerNames,
      requestedAccess: access,
      ...(requestedModel ? { requestedModel } : {}),
      sandbox,
      toolListChanged: this.#toolListChanged,
      workspace,
    };
    const effective: SessionCapabilities = {
      access,
      approvalPolicy: normalizedApproval,
      codex: negotiation,
      model: actualModel,
      sandbox: access,
      workspace,
    };
    this.#threadStarts.push({
      threadId,
      model: actualModel,
      mcpServerNames: [...mcpServerNames],
      toolListChanged: this.#toolListChanged,
    });
    return {
      approvalPolicy,
      catalogId: null,
      effective,
      mcpServerNames,
      model: actualModel,
      sandbox,
      threadId,
      toolListChanged: this.#toolListChanged,
      workspace,
    };
  }

  #threadConfig(
    options: NativeSessionOptions,
    mcpServers: NormalizedMcpServers,
  ): Record<string, unknown> {
    const base =
      asRecord(this.#adapterOptions.config) ??
      {};
    const connectionConfig = asRecord(this.#config.config) ?? {};
    const sessionConfig =
      asRecord(options.codexConfig) ??
      asRecord(options.config) ??
      {};
    const features = {
      ...(asRecord(connectionConfig.features) ?? {}),
      ...(asRecord(sessionConfig.features) ?? {}),
      mcp_tool_list_changed: this.#toolListChanged,
    };
    return {
      ...base,
      ...connectionConfig,
      ...sessionConfig,
      features,
      mcp_servers: mcpServers.config,
    };
  }

  #workspace(options: NativeSessionOptions): string {
    const candidate =
      options.workspace ??
      readString(this.#config, "workspace") ??
      this.#config.cwd ??
      this.#adapterOptions.cwd ??
      process.cwd();
    if (typeof candidate !== "string" || !candidate) {
      throw new CodexAdapterError(
        "configuration",
        "A Codex workspace path is required.",
      );
    }
    if (!isAbsolute(candidate)) {
      throw new CodexAdapterError(
        "configuration",
        `Codex workspace must be absolute: "${candidate}".`,
      );
    }
    return resolve(candidate);
  }

  #resolveCommand(): TransportOptions {
    const configuredCommand = this.#config.command ?? this.#adapterOptions.command;
    const commandParts = Array.isArray(configuredCommand)
      ? (configuredCommand as unknown[]).map(String)
      : typeof configuredCommand === "string"
        ? [configuredCommand]
        : [];
    const command = commandParts[0] ?? "codex";
    const configuredArgs = this.#config.args ?? this.#adapterOptions.args;
    const args =
      Array.isArray(configuredArgs)
        ? (configuredArgs as unknown[]).map(String)
        : commandParts.length > 1
          ? commandParts.slice(1)
          : ["app-server", "--stdio"];
    const configuredEnv = this.#config.env ?? this.#adapterOptions.env;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(configuredEnv && typeof configuredEnv === "object"
        ? configuredEnv
        : {}),
    };
    const cwd =
      readString(this.#config, "cwd") ??
      this.#adapterOptions.cwd ??
      process.cwd();
    return { args, command, cwd: resolve(cwd), env };
  }

  async #handleServerRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const threadId =
      readString(params, "threadId") ??
      readString(params, "conversationId");
    const context = threadId ? this.#turns.get(threadId) : undefined;
    if (!context || !SUPPORTED_APPROVAL_METHODS.has(method)) {
      throw new CodexAdapterError(
        "protocol",
        `Unsupported Codex server request "${method}".`,
      );
    }
    if (context.signal.aborted) {
      return this.#denyServerRequest(method, params);
    }
    if (context.access === "read-only") {
      const response = this.#denyServerRequest(method, params);
      this.#serverResponses.push({ method, response });
      return response;
    }

    const reason = readString(params, "reason");
    const turnId = readString(params, "turnId");
    const permission: PermissionRequest = {
      codexMethod: method,
      requestId: `${method}:${String(params.itemId ?? params.callId ?? "request")}`,
      ...(reason ? { reason } : {}),
      ...(threadId ? { threadId } : {}),
      toolName: method,
      ...(turnId ? { turnId } : {}),
    };
    let decision: unknown;
    try {
      decision = await context.host.requestPermission?.(permission);
    } catch {
      decision = "deny";
    }

    const response =
      decision === "allow"
        ? this.#allowServerRequest(method, params)
        : this.#denyServerRequest(method, params);
    this.#serverResponses.push({ method, response });
    return response;
  }

  #allowServerRequest(
    method: string,
    params: Record<string, unknown>,
  ): unknown {
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        return { decision: "accept" };
      case "applyPatchApproval":
      case "execCommandApproval":
        return { decision: "approved" };
      case "item/permissions/requestApproval": {
        const permissions = asRecord(params.permissions) ?? {};
        return {
          permissions: Object.fromEntries(
            Object.entries(permissions).filter(([, value]) => value !== null),
          ),
          scope: "turn",
        };
      }
      case "mcpServer/elicitation/request":
        return { action: "accept", content: {}, _meta: null };
      default:
        throw new CodexAdapterError(
          "protocol",
          `Unsupported Codex approval request "${method}".`,
        );
    }
  }

  #denyServerRequest(
    method: string,
    _params: Record<string, unknown>,
  ): unknown {
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        return { decision: "decline" };
      case "applyPatchApproval":
      case "execCommandApproval":
        return { decision: { denied: { rejection: "Denied by AgentPassage." } } };
      case "item/permissions/requestApproval":
        return { permissions: {}, scope: "turn" };
      case "mcpServer/elicitation/request":
        return { action: "decline", content: null, _meta: null };
      default:
        throw new CodexAdapterError(
          "protocol",
          `Unsupported Codex approval request "${method}".`,
        );
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new CodexAdapterError("closed", "Codex connection is closed.");
    }
  }
}

export const CODEX_KIND = "codex" as const;

export function createCodexAdapter(
  options: CodexAdapterOptions = {},
): AgentAdapter {
  return {
    kind: CODEX_KIND,
    displayName: "Codex",
    protocol: "app-server",
    type: "local",
    detect(context) { return inspectAdapter(this, context); },
    async connect(config) {
      return new CodexAgentConnection(config, options);
    },
  };
}

export const codexAdapter = createCodexAdapter();
