import { inspectAdapter } from "../discovery.js";
import type { ModelCatalog } from "../discovery.js";
import { scopeCommand } from "./native-storage.js";
import { isAbsolute, resolve as resolvePath } from "node:path";

import type {
  AgentAccess,
  AgentAdapter,
  AgentCapabilities,
  AgentConnection,
  AgentConnectionConfig,
  AgentEvent,
  HistoryMessageEvent,
  NativeSession,
  NativeSessionInfo,
  NativeSessionOptions,
  NativeTranscript,
  NativeTurn,
  PermissionDecision,
  ToolStatusEvent,
  TurnEndEvent,
  TurnHost,
} from "./types.js";
import {
  JsonRpcError,
  JsonRpcProcess,
  type AcpProcessCommand,
  type JsonRpcNotification,
  type JsonRpcRemoteRequest,
} from "./process.js";

const PROTOCOL_VERSION = 1;

export type { AcpProcessCommand };

export interface AcpEnvVariable {
  readonly name: string;
  readonly value: string;
}

export interface AcpStdioMcpServer {
  readonly type?: "stdio";
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: readonly AcpEnvVariable[];
}

export interface AcpClientInfo {
  readonly name: string;
  readonly title?: string;
  readonly version: string;
}

export interface AcpAdapterConfig {
  permissionToolName?: (call: Record<string, unknown>) => string | undefined;
  readonly kind: string;
  readonly command:
    | AcpProcessCommand
    | (() => AcpProcessCommand | Promise<AcpProcessCommand>);
  readonly clientInfo?: AcpClientInfo;
  readonly defaultWorkspace?: string;
  readonly mcpServers?: readonly AcpStdioMcpServer[];
  readonly requestTimeoutMs?: number;
  readonly supportedAccess?: readonly AgentAccess[];
}

type ProvisionalAgentEvent = AgentEvent;

interface AcpInitializationResult {
  readonly agentCapabilities: Record<string, unknown>;
  readonly agentInfo: Record<string, unknown>;
  readonly authMethods: unknown[];
  readonly protocolVersion: number;
}

interface ActiveTurn {
  readonly host: TurnHost;
  readonly queue: AsyncQueue<ProvisionalAgentEvent | TurnFailure>;
  readonly signal: AbortSignal;
  textReceived: boolean;
}

interface TurnFailure {
  readonly error: unknown;
  readonly type: "failure";
}

interface ConfiguredModel {
  readonly current: string | undefined;
  readonly names: Map<string, string>;
  readonly advertised: boolean;
}

interface AcpSessionState {
  access?: AgentAccess;
  configOptions: unknown[];
  effective: NativeSession["effective"];
  model?: string;
}

interface AcpSessionConfiguration {
  readonly access?: AgentAccess;
  readonly cwd: string;
  readonly mcpServers: readonly AcpStdioMcpServer[];
  readonly model?: string;
}

class AcpCapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpCapabilityError";
  }
}

class AsyncQueue<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(value: T) => void> = [];

  next(): Promise<T> {
    const value = this.values.shift();
    if (value !== undefined) {
      return Promise.resolve(value);
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(value);
    } else {
      this.values.push(value);
    }
  }
}

class AcpNativeSession implements NativeSession {
  readonly id: string;
  effective: NativeSession["effective"];

  private activeTurn: ActiveTurn | undefined;
  private closed = false;
  private configOptions: unknown[];
  private readonly connection: AcpConnection;
  private initialization: AcpInitializationResult;
  private needsRecovery = false;
  private process: JsonRpcProcess;
  private recovery: Promise<void> | undefined;
  private readonly configuration: AcpSessionConfiguration;

  constructor(options: {
    connection: AcpConnection;
    configuration: AcpSessionConfiguration;
    initialization: AcpInitializationResult;
    process: JsonRpcProcess;
    sessionId: string;
    state: AcpSessionState;
  }) {
    this.connection = options.connection;
    this.configuration = options.configuration;
    this.initialization = options.initialization;
    this.process = options.process;
    this.id = options.sessionId;
    this.configOptions = options.state.configOptions;
    this.effective = options.state.effective;
  }

  async listModels(): Promise<ModelCatalog> {
    const model = configuredModel(this.configOptions);
    if (!model.advertised) return { status: "unsupported", models: [] };
    return {
      status: "available",
      source: "session",
      models: Array.from(model.names, ([id, name]) => ({ id, name })),
      ...(model.current ? { currentModelId: model.current } : {}),
    };
  }

  async *run(
    input: NativeTurn,
    host: TurnHost,
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    if (this.closed) {
      throw new Error(`ACP session "${this.id}" is closed.`);
    }
    if (this.activeTurn) {
      throw new Error(`ACP session "${this.id}" already has an active turn.`);
    }
    signal.throwIfAborted();
    await this.recoverIfNeeded();

    const queue = new AsyncQueue<ProvisionalAgentEvent | TurnFailure>();
    const activeTurn: ActiveTurn = {
      host,
      queue,
      signal,
      textReceived: false,
    };
    this.activeTurn = activeTurn;

    const cancel = () => {
      try {
        this.process.notify("session/cancel", { sessionId: this.id });
      } catch {
        queue.push({ error: signal.reason, type: "failure" });
      }
    };
    signal.addEventListener("abort", cancel, { once: true });

    const prompt = formatPrompt(input);
    void this.process
      .request(
        "session/prompt",
        {
          ...(input.requestId ? { _meta: { requestId: input.requestId } } : {}),
          prompt: [{ text: prompt, type: "text" }],
          sessionId: this.id,
        },
        { timeoutMs: this.connection.requestTimeoutMs },
      )
      .then(
        (result) => {
          const response =
            result && typeof result === "object"
              ? (result as Record<string, unknown>)
              : {};
          const stopReason =
            typeof response.stopReason === "string"
              ? response.stopReason
              : "unknown";

          if (stopReason === "cancelled") {
            this.needsRecovery = true;
            void this.connection.retireProcess(this.process);
            queue.push({
              error:
                signal.reason ??
                new Error(`ACP turn in session "${this.id}" was cancelled.`),
              type: "failure",
            });
            return;
          }
          if (
            ![
              "end_turn",
              "max_tokens",
              "max_turn_requests",
              "refusal",
            ].includes(stopReason)
          ) {
            queue.push({
              error: new Error(`ACP returned unsupported stop reason "${stopReason}".`),
              type: "failure",
            });
            return;
          }
          if (!activeTurn.textReceived) {
            const finalText =
              typeof response.finalText === "string"
                ? response.finalText
                : typeof response.text === "string"
                  ? response.text
                  : undefined;
            if (finalText) {
              queue.push({ text: finalText, type: "final-text" });
            }
          }
          queue.push({ stopReason, type: "turn-end" });
        },
        (error: unknown) => {
          queue.push({ error: signal.reason ?? error, type: "failure" });
        },
      )
      .finally(() => {
        signal.removeEventListener("abort", cancel);
      });

    try {
      for (;;) {
        const event = await queue.next();
        if (isTurnFailure(event)) {
          throw event.error;
        }
        if (event.type === "turn-end") {
          yield event;
          return;
        }
        if (signal.aborted) {
          continue;
        }
        yield event;
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      if (this.activeTurn === activeTurn) {
        this.activeTurn = undefined;
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.activeTurn) {
      try {
        this.process.notify("session/cancel", { sessionId: this.id });
      } catch {
        // The transport may already be closed.
      }
    }

    if (hasCapability(this.initialization.agentCapabilities, "close")) {
      try {
        await this.process.request(
          "session/close",
          { sessionId: this.id },
          { timeoutMs: this.connection.requestTimeoutMs },
        );
      } catch {
        // Connection shutdown will still terminate the shared process.
      }
    }
    this.connection.forgetSession(this.id);
    await this.connection.releaseProcess(this.process);
  }

  configurationForRecovery(): AcpSessionConfiguration {
    return this.configuration;
  }

  replaceResources(options: {
    initialization: AcpInitializationResult;
    process: JsonRpcProcess;
    state: AcpSessionState;
  }): void {
    this.initialization = options.initialization;
    this.process = options.process;
    this.configOptions = options.state.configOptions;
    this.effective = options.state.effective;
    this.needsRecovery = false;
  }

  private async recoverIfNeeded(): Promise<void> {
    if (!this.needsRecovery) {
      return;
    }
    this.recovery ??= this.connection
      .recoverSession(this)
      .finally(() => {
        this.recovery = undefined;
      });
    await this.recovery;
  }

  acceptNotification(notification: JsonRpcNotification): void {
    if (notification.method !== "session/update") {
      return;
    }
    const params = record(notification.params);
    if (params.sessionId !== this.id) {
      return;
    }

    const update = record(params.update);
    if (
      update.sessionUpdate === "compaction_update" ||
      update.sessionUpdate === "compaction_summary_chunk"
    ) {
      const activeTurn = this.activeTurn;
      if (activeTurn) {
        const summary =
          update.sessionUpdate === "compaction_summary_chunk"
            ? contentText(update.content)
            : typeof update.summary === "string"
              ? update.summary
              : undefined;
        activeTurn.queue.push({
          ...(summary ? { summary } : {}),
          type: "native-compaction",
        });
      }
      return;
    }
    if (update.sessionUpdate === "config_option_update") {
      const options = Array.isArray(update.configOptions)
        ? update.configOptions
        : this.configOptions;
      this.configOptions = options;
      const model = configuredModel(options);
      this.effective = {
        ...this.effective,
        ...(model.current ? { model: model.current } : {}),
      };
      this.connection.updateSessionModel(this.id, model.current);
      return;
    }

    const activeTurn = this.activeTurn;
    if (!activeTurn) {
      return;
    }

    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_message"
    ) {
      const text = contentText(update.content);
      if (text) {
        activeTurn.textReceived = true;
        activeTurn.queue.push({ text, type: "text-delta" });
      }
      return;
    }

    if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      if (typeof update.toolCallId !== "string") {
        return;
      }
      const status =
        typeof update.status === "string"
          ? update.status
          : update.sessionUpdate === "tool_call"
            ? "pending"
            : undefined;
      if (!status) {
        return;
      }
      activeTurn.queue.push({
        event: update.sessionUpdate,
        ...(update.content === undefined ? {} : { content: update.content }),
        ...(typeof update.kind === "string" ? { kind: update.kind } : {}),
        ...(typeof update.name === "string" ? { name: update.name } : {}),
        ...(update.rawInput === undefined ? {} : { rawInput: update.rawInput }),
        ...(update.rawOutput === undefined
          ? {}
          : { rawOutput: update.rawOutput }),
        status,
        ...(typeof update.title === "string" ? { title: update.title } : {}),
        toolCallId: update.toolCallId,
        type: "tool-status",
      });
    }
  }

  async acceptRequest(request: JsonRpcRemoteRequest): Promise<unknown> {
    if (request.method !== "session/request_permission") {
      throw new JsonRpcError(
        -32601,
        `Unsupported ACP client method: ${request.method}`,
      );
    }

    const params = record(request.params);
    if (params.sessionId !== this.id) {
      throw new JsonRpcError(-32602, "Permission request used a different session.");
    }

    const activeTurn = this.activeTurn;
    if (!activeTurn || activeTurn.signal.aborted) {
      return { outcome: { outcome: "cancelled" } };
    }

    const toolCall = record(params.toolCall);
    const toolName = this.connection.adapterConfig.permissionToolName?.(toolCall) ?? toolCall.name;
    const permissionOptions = Array.isArray(params.options)
      ? params.options.map(record)
      : [];
    const decision = await decisionOrCancellation(
      activeTurn.host,
      {
        requestId: String(request.id),
        ...(typeof toolCall.title === "string"
          ? { reason: toolCall.title }
          : {}),
        ...(typeof toolName === "string" ? { toolName } : {}),
        toolCall,
      },
      activeTurn.signal,
    );
    if (decision === undefined) {
      return { outcome: { outcome: "cancelled" } };
    }

    const optionKind =
      decision === "allow" ? "allow_once" : "reject_once";
    const option = permissionOptions.find(
      (candidate) => candidate.kind === optionKind,
    );
    if (!option || typeof option.optionId !== "string") {
      return { outcome: { outcome: "cancelled" } };
    }
    return {
      outcome: {
        optionId: option.optionId,
        outcome: "selected",
      },
    };
  }
}

class AcpConnection implements AgentConnection {
  readonly adapterConfig: AcpAdapterConfig;
  readonly requestTimeoutMs: number;

  private closed = false;
  private readonly processes = new Set<JsonRpcProcess>();
  private readonly sessions = new Map<string, AcpNativeSession>();
  private readonly supportedAccess: ReadonlySet<AgentAccess>;

  constructor(config: AcpAdapterConfig, private readonly plan?: AgentConnectionConfig["nativeSessions"]) {
    this.adapterConfig = config;
    this.requestTimeoutMs = config.requestTimeoutMs ?? 90_000;
    this.supportedAccess = new Set(config.supportedAccess ?? []);
  }

  async inspect(): Promise<AgentCapabilities> {
    const { initialization, process } = await this.openInitializedProcess();
    try {
      const capabilities = initialization.agentCapabilities;
      const sessionCapabilities = record(capabilities.sessionCapabilities);
      const resume = hasObjectCapability(sessionCapabilities, "resume");
      const load = capabilities.loadSession === true;

      return {
        agentInfo: initialization.agentInfo,
        ...(typeof initialization.agentInfo.version === "string"
          ? { agentVersion: initialization.agentInfo.version }
          : {}),
        authMethods: initialization.authMethods,
        listSessions: hasObjectCapability(sessionCapabilities, "list"),
        mcp: "session",
        modelSelection: "dynamic",
        protocolVersion: initialization.protocolVersion,
        readHistory: load,
        restore: resume || load,
        supportedAccess: [...this.supportedAccess],
      };
    } finally {
      await this.retireProcess(process);
    }
  }

  async open(options: NativeSessionOptions): Promise<NativeSession> {
    this.assertOpen();
    const prepared = this.prepareOptions(options);
    const { initialization, process } = await this.openInitializedProcess();
    try {
      const created = record(
        await process.request(
          "session/new",
          {
            cwd: prepared.cwd,
            mcpServers: prepared.mcpServers,
          },
          { timeoutMs: this.requestTimeoutMs },
        ),
      );
      const sessionId = created.sessionId;
      if (typeof sessionId !== "string" || !sessionId) {
        throw new Error("ACP session/new did not return a sessionId.");
      }

      const state = await this.configureModel(
        process,
        sessionId,
        created,
        options.model,
        prepared,
      );
      return this.registerSession({
        configuration: {
          ...(prepared.access === undefined ? {} : { access: prepared.access }),
          cwd: prepared.cwd,
          mcpServers: prepared.mcpServers,
          ...(options.model === undefined ? {} : { model: options.model }),
        },
        initialization,
        process,
        sessionId,
        state,
      });
    } catch (error) {
      await this.retireProcess(process);
      throw error;
    }
  }

  async restore(
    id: string,
    options: NativeSessionOptions,
  ): Promise<NativeSession> {
    this.assertOpen();
    if (!id.trim()) {
      throw new Error("ACP restore requires a native session ID.");
    }
    const prepared = this.prepareOptions(options);
    const { initialization, process } = await this.openInitializedProcess();
    try {
      const capabilities = initialization.agentCapabilities;
      const sessionCapabilities = record(capabilities.sessionCapabilities);
      const method = hasObjectCapability(sessionCapabilities, "resume")
        ? "session/resume"
        : capabilities.loadSession === true
          ? "session/load"
          : undefined;
      if (!method) {
        throw new AcpCapabilityError(
          "The ACP agent does not advertise session resume or load support.",
        );
      }

      const restored = record(
        await process.request(
          method,
          {
            cwd: prepared.cwd,
            mcpServers: prepared.mcpServers,
            sessionId: id,
          },
          { timeoutMs: this.requestTimeoutMs },
        ),
      );
      const state = await this.configureModel(
        process,
        id,
        restored,
        options.model,
        prepared,
      );
      return this.registerSession({
        configuration: {
          ...(prepared.access === undefined ? {} : { access: prepared.access }),
          cwd: prepared.cwd,
          mcpServers: prepared.mcpServers,
          ...(options.model === undefined ? {} : { model: options.model }),
        },
        initialization,
        process,
        sessionId: id,
        state,
      });
    } catch (error) {
      await this.retireProcess(process);
      throw error;
    }
  }

  async deleteSession(id: string): Promise<"deleted" | "unsupported"> {
    this.assertOpen();
    const { initialization, process } = await this.openInitializedProcess();
    try {
      const capabilities = record(initialization.agentCapabilities.sessionCapabilities);
      if (!hasObjectCapability(capabilities, "delete")) return "unsupported";
      await process.request("session/delete", { sessionId: id }, { timeoutMs: this.requestTimeoutMs });
      return "deleted";
    } catch (error) {
      if (error instanceof JsonRpcError && error.code === -32002) return "deleted";
      if (error instanceof JsonRpcError && error.code === -32601) return "unsupported";
      throw error;
    } finally {
      await this.retireProcess(process);
    }
  }

  async listSessions(): Promise<NativeSessionInfo[]> {
    this.assertOpen();
    const { initialization, process } = await this.openInitializedProcess();
    try {
      const sessionCapabilities = record(
        initialization.agentCapabilities.sessionCapabilities,
      );
      if (!hasObjectCapability(sessionCapabilities, "list")) {
        throw new AcpCapabilityError(
          "The ACP agent does not advertise session listing support.",
        );
      }

      const result = record(
        await process.request(
          "session/list",
          {},
          { timeoutMs: this.requestTimeoutMs },
        ),
      );
      const listed = Array.isArray(result.sessions) ? result.sessions : [];
      return listed.flatMap((value): NativeSessionInfo[] => {
        const session = record(value);
        return typeof session.sessionId === "string"
          ? [{ ...session, id: session.sessionId }]
          : [];
      });
    } finally {
      await this.retireProcess(process);
    }
  }

  async readHistory(id: string): Promise<NativeTranscript> {
    this.assertOpen();
    const command = await this.resolveCommand();
    const workspace = this.defaultWorkspace();
    const events: AgentEvent[] = [];
    const process = await JsonRpcProcess.open({
      command,
      cwd: processCwd(workspace),
      onNotification(notification) {
        if (notification.method !== "session/update") {
          return;
        }
        const params = record(notification.params);
        if (params.sessionId !== id) {
          return;
        }
        const update = record(params.update);
        const role =
          update.sessionUpdate === "user_message_chunk"
            ? "user"
            : update.sessionUpdate === "agent_message_chunk"
              ? "assistant"
              : undefined;
        if (!role) {
          return;
        }
        const text = contentText(update.content);
        if (text) {
          events.push({ role, text, type: "history-message" });
        }
      },
      requestTimeoutMs: this.requestTimeoutMs,
    });

    try {
      const initialization = await initializeProcess(
        process,
        this.adapterConfig.clientInfo,
        this.requestTimeoutMs,
      );
      if (initialization.agentCapabilities.loadSession !== true) {
        throw new AcpCapabilityError(
          "The ACP agent does not advertise session history loading support.",
        );
      }
      await process.request(
        "session/load",
        {
          cwd: workspace,
          mcpServers: normalizeMcpServers(
            this.adapterConfig.mcpServers,
            undefined,
          ),
          sessionId: id,
        },
        { timeoutMs: this.requestTimeoutMs },
      );
      return {
        events,
        sessionId: id,
      };
    } finally {
      await process.close();
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.sessions.clear();
    const processes = [...this.processes];
    this.processes.clear();
    await Promise.allSettled(processes.map((process) => process.close()));
  }

  forgetSession(id: string): void {
    this.sessions.delete(id);
  }

  async retireProcess(process: JsonRpcProcess): Promise<void> {
    this.processes.delete(process);
    await process.close();
  }

  releaseProcess(process: JsonRpcProcess): Promise<void> {
    return this.retireProcess(process);
  }

  async recoverSession(session: AcpNativeSession): Promise<void> {
    this.assertOpen();
    const { initialization, process } = await this.openInitializedProcess();
    const configuration = session.configurationForRecovery();
    try {
      const capabilities = initialization.agentCapabilities;
      const sessionCapabilities = record(capabilities.sessionCapabilities);
      const method = hasObjectCapability(sessionCapabilities, "resume")
        ? "session/resume"
        : capabilities.loadSession === true
          ? "session/load"
          : undefined;
      if (!method) {
        throw new AcpCapabilityError(
          `ACP session "${session.id}" cannot be recovered after cancellation.`,
        );
      }

      const restored = record(
        await process.request(
          method,
          {
            cwd: configuration.cwd,
            mcpServers: configuration.mcpServers,
            sessionId: session.id,
          },
          { timeoutMs: this.requestTimeoutMs },
        ),
      );
      const state = await this.configureModel(
        process,
        session.id,
        restored,
        configuration.model,
        configuration,
      );
      session.replaceResources({ initialization, process, state });
    } catch (error) {
      await this.retireProcess(process);
      throw error;
    }
  }

  updateSessionModel(id: string, model: string | undefined): void {
    const session = this.sessions.get(id);
    if (!session) {
      return;
    }
    session.effective = {
      ...session.effective,
      ...(model === undefined ? {} : { model }),
    };
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`ACP connection "${this.adapterConfig.kind}" is closed.`);
    }
  }

  private async openInitializedProcess(): Promise<{
    initialization: AcpInitializationResult;
    process: JsonRpcProcess;
  }> {
    this.assertOpen();
    const command = await this.resolveCommand();
    this.assertOpen();
    const process = await JsonRpcProcess.open({
      command,
      cwd: processCwd(
        this.adapterConfig.defaultWorkspace ?? globalThis.process.cwd(),
      ),
      onNotification: (notification) => {
        for (const session of this.sessions.values()) {
          session.acceptNotification(notification);
        }
      },
      onRequest: async (request) => {
        const params = record(request.params);
        const session =
          typeof params.sessionId === "string"
            ? this.sessions.get(params.sessionId)
            : undefined;
        if (!session) {
          throw new JsonRpcError(
            -32602,
            "ACP client request referenced an unknown or inactive session.",
          );
        }
        return session.acceptRequest(request);
      },
      requestTimeoutMs: this.requestTimeoutMs,
    });

    try {
      this.assertOpen();
      this.processes.add(process);
      const initialization = await initializeProcess(
        process,
        this.adapterConfig.clientInfo,
        this.requestTimeoutMs,
      );
      this.assertOpen();
      return { initialization, process };
    } catch (error) {
      await this.retireProcess(process);
      throw error;
    }
  }

  private async resolveCommand(): Promise<AcpProcessCommand> {
    const command =
      typeof this.adapterConfig.command === "function"
        ? await this.adapterConfig.command()
        : this.adapterConfig.command;
    if (!command.executable.trim()) {
      throw new Error("ACP command executable must not be empty.");
    }
    return scopeCommand(this.adapterConfig.kind, command, this.plan);
  }

  private prepareOptions(options: NativeSessionOptions): {
    access?: AgentAccess;
    cwd: string;
    mcpServers: AcpStdioMcpServer[];
  } {
    if (options.access !== undefined) {
      if (
        options.access !== "read-only" &&
        options.access !== "read-write"
      ) {
        throw new AcpCapabilityError(
          `ACP access policy "${String(options.access)}" is not supported.`,
        );
      }
      if (!this.supportedAccess.has(options.access)) {
        throw new AcpCapabilityError(
          `ACP connection cannot enforce the explicit "${options.access}" access policy.`,
        );
      }
    }

    const cwd = options.workspace
      ? resolvePath(options.workspace)
      : this.defaultWorkspace();
    return {
      ...(options.access === undefined ? {} : { access: options.access }),
      cwd,
      mcpServers: normalizeMcpServers(
        this.adapterConfig.mcpServers,
        options.mcpServers,
      ),
    };
  }

  private defaultWorkspace(): string {
    return resolvePath(
      this.adapterConfig.defaultWorkspace ?? globalThis.process.cwd(),
    );
  }

  private async configureModel(
    process: JsonRpcProcess,
    sessionId: string,
    result: Record<string, unknown>,
    requestedModel: string | undefined,
    prepared: {
      access?: AgentAccess;
      cwd: string;
    },
  ): Promise<AcpSessionState> {
    let options = Array.isArray(result.configOptions) ? result.configOptions : [];
    let model = configuredModel(options);
    if (requestedModel !== undefined) {
      if (
        !model.current &&
        model.names.size === 0
      ) {
        throw new AcpCapabilityError(
          "The ACP session does not advertise a model option.",
        );
      }
      if (
        requestedModel !== model.current &&
        !model.names.has(requestedModel)
      ) {
        throw new AcpCapabilityError(
          `ACP model "${requestedModel}" is not advertised by this session.`,
        );
      }
      if (requestedModel !== model.current) {
        const selected = record(
          await process.request(
            "session/set_config_option",
            {
              configId: "model",
              sessionId,
              value: requestedModel,
            },
            { timeoutMs: this.requestTimeoutMs },
          ),
        );
        options = Array.isArray(selected.configOptions)
          ? selected.configOptions
          : options;
        model = configuredModel(options);
        if (model.current !== requestedModel) {
          throw new AcpCapabilityError(
            `ACP did not apply model "${requestedModel}" to the session.`,
          );
        }
      }
    }

    const legacy = record(result.models);
    if (!model.advertised && Array.isArray(legacy.availableModels)) {
      options = [...options, {
        id: "model",
        currentValue: legacy.currentModelId,
        options: legacy.availableModels.map((entry: unknown) => {
          const item = record(entry);
          return { value: item.modelId, name: item.name };
        }),
      }];
    }
    return {
      ...(prepared.access === undefined ? {} : { access: prepared.access }),
      configOptions: options,
      effective: {
        ...(prepared.access === undefined ? {} : { access: prepared.access }),
        ...(model.current === undefined ? {} : { model: model.current }),
        workspace: prepared.cwd,
      },
      ...(model.current === undefined ? {} : { model: model.current }),
    };
  }

  private registerSession(options: {
    configuration: AcpSessionConfiguration;
    initialization: AcpInitializationResult;
    process: JsonRpcProcess;
    sessionId: string;
    state: AcpSessionState;
  }): AcpNativeSession {
    const session = new AcpNativeSession({
      connection: this,
      configuration: options.configuration,
      initialization: options.initialization,
      process: options.process,
      sessionId: options.sessionId,
      state: options.state,
    });
    this.sessions.set(session.id, session);
    return session;
  }
}

export function createAcpAdapter(config: AcpAdapterConfig): AgentAdapter {
  return {
    protocol: "acp",
    type: "local",
    detect(context) { return inspectAdapter(this, context); },
    kind: config.kind,
    async connect(connection: AgentConnectionConfig) {
      return new AcpConnection(config, connection.nativeSessions);
    },
  };
}

async function initializeProcess(
  process: JsonRpcProcess,
  clientInfo: AcpClientInfo | undefined,
  requestTimeoutMs: number,
): Promise<AcpInitializationResult> {
  const result = record(
    await process.request(
      "initialize",
      {
        clientCapabilities: {
          session: {
            compaction: {},
          },
        },
        clientInfo: clientInfo ?? {
          name: "AgentPassage",
          title: "AgentPassage",
          version: "0.1.0",
        },
        protocolVersion: PROTOCOL_VERSION,
      },
      { timeoutMs: requestTimeoutMs },
    ),
  );
  if (result.protocolVersion !== PROTOCOL_VERSION) {
    throw new AcpCapabilityError(
      `ACP protocol version ${String(result.protocolVersion)} is not supported.`,
    );
  }
  return {
    agentCapabilities: record(result.agentCapabilities),
    agentInfo: record(result.agentInfo),
    authMethods: Array.isArray(result.authMethods) ? result.authMethods : [],
    protocolVersion: result.protocolVersion,
  };
}

function formatPrompt(input: NativeTurn): string {
  if (!input.history?.length) {
    return input.message;
  }

  const history = input.history.map((item) => {
    if (typeof item === "string") {
      return item;
    }
    const message = record(item);
    let role = "User";
    if (message.role === "assistant") {
      role = "Assistant";
    } else if (message.role === "tool") {
      role = "Tool result";
    } else if (message.role === "system") {
      role = "System";
    }
    let content: string;
    if (typeof message.text === "string") {
      content = message.text;
    } else if (typeof message.content === "string") {
      content = message.content;
    } else if (typeof message.message === "string") {
      content = message.message;
    } else {
      content = JSON.stringify(item);
    }
    return `${role}: ${content}`;
  });
  return `${history.join("\n\n")}\n\nUser: ${input.message}`;
}

function configuredModel(configOptions: readonly unknown[]): ConfiguredModel {
  const option = configOptions.map(record).find(
    (candidate) =>
      candidate.id === "model" ||
      (!configOptions.some((value) => record(value).id === "model") &&
        candidate.category === "model"),
  );
  if (!option) {
    return { current: undefined, names: new Map(), advertised: false };
  }

  const current =
    typeof option.currentValue === "string" ? option.currentValue : undefined;
  const names = new Map<string, string>();
  const values = Array.isArray(option.options) ? option.options : [];
  for (const value of values) {
    const group = record(value);
    for (const entry of Array.isArray(group.options) ? group.options : [value]) {
      const { value: id, name } = record(entry);
      if (typeof id === "string" && id) {
        names.set(id, typeof name === "string" && name ? name : id);
      }
    }
  }
  if (current && !names.has(current)) names.set(current, current);
  return { current, names, advertised: true };
}

function contentText(value: unknown): string {
  const content = record(value);
  if (content.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  if (Array.isArray(value)) {
    return value.map(contentText).join("");
  }
  return "";
}

async function decisionOrCancellation(
  host: TurnHost,
  request: {
    requestId: string;
    reason?: string;
    toolCall: Record<string, unknown>;
    toolName?: string;
  },
  signal: AbortSignal,
): Promise<PermissionDecision | undefined> {
  if (signal.aborted) {
    return undefined;
  }
  if (!host.requestPermission) {
    return "deny";
  }

  return new Promise((resolve) => {
    const finish = (decision: PermissionDecision | undefined) => {
      signal.removeEventListener("abort", onAbort);
      resolve(decision);
    };
    const onAbort = () => finish(undefined);
    signal.addEventListener("abort", onAbort, { once: true });

    void Promise.resolve(
      host.requestPermission?.({
        requestId: request.requestId,
        ...(request.reason === undefined ? {} : { reason: request.reason }),
        toolCall: request.toolCall,
        ...(request.toolName === undefined
          ? {}
          : { toolName: request.toolName }),
      }),
    ).then(
      (decision) => finish(decision === "allow" ? "allow" : "deny"),
      () => finish("deny"),
    );
  });
}

function normalizeMcpServers(
  configured: readonly AcpStdioMcpServer[] | undefined,
  session: readonly unknown[] | undefined,
): AcpStdioMcpServer[] {
  if (session === undefined && configured === undefined) {
    return [];
  }

  const servers = new Map<string, AcpStdioMcpServer>();
  for (const server of configured ?? []) {
    const normalized = normalizeMcpServer(server);
    servers.set(normalized.name, normalized);
  }
  for (const server of session ?? []) {
    const normalized = normalizeMcpServer(server);
    servers.set(normalized.name, normalized);
  }
  return [...servers.values()];
}

function normalizeMcpServer(value: unknown): AcpStdioMcpServer {
  const server = record(value);
  if (server.type !== undefined && server.type !== "stdio") {
    throw new AcpCapabilityError(
      `ACP adapter supports stdio MCP servers only, not "${String(server.type)}".`,
    );
  }
  if (typeof server.name !== "string" || !server.name.trim()) {
    throw new AcpCapabilityError("ACP MCP server name is required.");
  }
  if (
    typeof server.command !== "string" ||
    !server.command.trim() ||
    !isAbsolute(server.command)
  ) {
    throw new AcpCapabilityError(
      `ACP stdio MCP server "${server.name}" requires an absolute command path.`,
    );
  }

  const args = Array.isArray(server.args)
    ? server.args.flatMap((argument): string[] =>
        typeof argument === "string" ? [argument] : [],
      )
    : [];
  if (Array.isArray(server.args) && args.length !== server.args.length) {
    throw new AcpCapabilityError(
      `ACP stdio MCP server "${server.name}" has a non-string argument.`,
    );
  }

  const env = normalizeMcpEnvironment(server.env, server.name);
  return {
    args,
    command: server.command,
    ...(env.length === 0 ? {} : { env }),
    name: server.name,
  };
}

function normalizeMcpEnvironment(
  value: unknown,
  serverName: string,
): AcpEnvVariable[] {
  if (value === undefined) {
    return [];
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value as Record<string, unknown>).flatMap(
      ([name, entry]): AcpEnvVariable[] =>
        typeof entry === "string" ? [{ name, value: entry }] : [],
    );
  }
  if (!Array.isArray(value)) {
    throw new AcpCapabilityError(
      `ACP stdio MCP server "${serverName}" has invalid env entries.`,
    );
  }

  return value.map((entry) => {
    const variable = record(entry);
    if (
      typeof variable.name !== "string" ||
      typeof variable.value !== "string"
    ) {
      throw new AcpCapabilityError(
        `ACP stdio MCP server "${serverName}" has invalid env entries.`,
      );
    }
    return { name: variable.name, value: variable.value };
  });
}

function processCwd(workspace: string): string {
  return isAbsolute(workspace) ? workspace : resolvePath(workspace);
}

function hasCapability(
  capabilities: Record<string, unknown>,
  key: string,
): boolean {
  return hasObjectCapability(record(capabilities.sessionCapabilities), key);
}

function hasObjectCapability(
  capabilities: Record<string, unknown>,
  key: string,
): boolean {
  return (
    Object.prototype.hasOwnProperty.call(capabilities, key) &&
    capabilities[key] !== null &&
    capabilities[key] !== false
  );
}

function isTurnFailure(
  value: ProvisionalAgentEvent | TurnFailure,
): value is TurnFailure {
  return value.type === "failure";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}
