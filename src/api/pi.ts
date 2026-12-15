import { randomUUID } from "node:crypto";
import { serverSearchHook } from "./server-search.js";

import {
  createModels,
  createProvider,
  type Api,
  type AssistantMessage,
  type Context,
  type JsonObject,
  type JsonValue,
  type Message,
  type Model,
  type Models,
  type ProviderStreams,
  type StreamOptions,
  type TextContent,
  type ThinkingContent,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type Usage,
  validateToolCall,
} from "@earendil-works/pi-ai";
import {
  builtinModels,
  builtinProviders,
} from "@earendil-works/pi-ai/providers/all";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { bedrockConverseStreamApi } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { piMessagesApi } from "@earendil-works/pi-ai/api/pi-messages.lazy";

import type {
  AgentAdapter,
  AgentCapabilities,
  AgentConnection,
  AgentConnectionConfig,
  AgentEvent,
  DirectToolDefinition,
  DirectToolSettings,
  NativeSession,
  NativeSessionOptions,
  NativeTurn,
  SessionCapabilities,
  TurnHost,
} from "../adapters/types.js";
import type { ModelCatalog } from "../discovery.js";

export type PiChatApi =
  | "anthropic-messages"
  | "azure-openai-responses"
  | "bedrock-converse-stream"
  | "google-generative-ai"
  | "google-vertex"
  | "mistral-conversations"
  | "openai-codex-responses"
  | "openai-completions"
  | "openai-responses"
  | "pi-messages";

export interface PiConnectionConfig extends AgentConnectionConfig {
  kind: typeof PI_KIND;
  webSearch?: boolean;
  provider?: string;
  providerId?: string;
  providerName?: string;
  model?: string;
  modelId?: string;
  api?: PiChatApi;
  protocol?: PiChatApi;
  baseUrl?: string;
  endpoint?: string;
  apiKey?: string;
  apiKeyEnv?: string | readonly string[];
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: readonly ("text" | "image")[];
  headers?: Readonly<Record<string, string | null>>;
  maxToolSteps?: number;
}

export type PiAdapterErrorCode =
  | "invalid-config"
  | "invalid-history"
  | "invalid-response"
  | "request-failed"
  | "session-closed"
  | "unknown-model"
  | "unknown-provider"
  | "unsupported-api";

export class PiAdapterError extends Error {
  readonly code: PiAdapterErrorCode;

  constructor(
    code: PiAdapterErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PiAdapterError";
    this.code = code;
  }
}

interface NormalizedPiConfig {
  readonly webSearch: boolean;
  readonly connectionId: string;
  readonly providerId: string;
  readonly modelId?: string;
  readonly api?: PiChatApi;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly apiKeyEnv: readonly string[];
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly reasoning?: boolean;
  readonly input?: readonly ("text" | "image")[];
  readonly headers?: Readonly<Record<string, string | null>>;
  readonly maxToolSteps: number;
}

interface PiModelSelection {
  readonly search?: NonNullable<StreamOptions["onPayload"]>;
  readonly models: Models;
  readonly model: Model<Api>;
}

interface HistoryEntry {
  readonly value: unknown;
  readonly index: number;
  readonly sequence?: number;
}

const DEFAULT_CONTEXT_WINDOW = 32_768;
const DEFAULT_MAX_TOKENS = 4_096;
const DEFAULT_MAX_TOOL_STEPS = 16;
const ZERO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
} as const;

const PI_CHAT_APIS = new Set<PiChatApi>([
  "anthropic-messages",
  "azure-openai-responses",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-vertex",
  "mistral-conversations",
  "openai-codex-responses",
  "openai-completions",
  "openai-responses",
  "pi-messages",
]);

export const PI_KIND = "pi" as const;

export function createPiAdapter(): AgentAdapter {
  return {
    kind: PI_KIND,
    protocol: "api",
    type: "api",
    async connect(config: AgentConnectionConfig): Promise<AgentConnection> {
      return new PiAgentConnection(normalizePiConfig(config));
    },
  };
}

class PiAgentConnection implements AgentConnection {
  readonly #config: NormalizedPiConfig;
  #closed = false;

  constructor(config: NormalizedPiConfig) {
    this.#config = config;
  }

  async inspect(): Promise<AgentCapabilities> {
    this.assertOpen();
    return {
      modelSelection: "configurable",
      mcp: "none",
      restore: false,
      listSessions: false,
      readHistory: false,
      historyReplay: true,
      nativeTools: true,
      directToolExecution: "turn-host",
    };
  }

  async listModels(): Promise<ModelCatalog> {
    this.assertOpen();
    if (this.#config.baseUrl !== undefined) {
      return configuredModelCatalog(this.#config, this.#config.baseUrl);
    }

    const provider = builtinProviders().find(
      (candidate) => candidate.id === this.#config.providerId,
    );
    if (!provider) {
      throw new PiAdapterError(
        "unknown-provider",
        `Pi provider "${this.#config.providerId}" was not found in the built-in catalog.`,
      );
    }

    const models = provider
      .getModels()
      .filter(
        (model) =>
          this.#config.api === undefined ||
          model.api === this.#config.api,
      )
      .map(catalogModel);
    const defaultModelId =
      this.#config.modelId !== undefined &&
      models.some((model) => model.id === this.#config.modelId)
        ? this.#config.modelId
        : undefined;
    return {
      status: "available",
      source: "catalog",
      models,
      ...(defaultModelId === undefined ? {} : { defaultModelId }),
    };
  }

  async open(options: NativeSessionOptions): Promise<NativeSession> {
    this.assertOpen();
    const selection = createModelSelection(this.#config, options.model);
    const { provider, api, id } = selection.model;
    const search = this.#config.webSearch ? serverSearchHook(provider, api, id) : undefined;
    if (this.#config.webSearch && !search) {
      throw new PiAdapterError("unsupported-api", `Unsupported webSearch route: ${provider}/${api}/${id}.`);
    }
    const effective: SessionCapabilities = {
      ...(options.workspace === undefined
        ? {}
        : { workspace: options.workspace }),
      ...(options.access === undefined ? {} : { access: options.access }),
      model: selection.model.id,
      provider: selection.model.provider,
      api: selection.model.api,
      historyReplay: true,
      nativeTools: true,
      directToolExecution: "turn-host",
    };
    return new PiSession(randomUUID(), search ? { ...selection, search } : selection, effective, this.#config);
  }

  async close(): Promise<void> {
    this.#closed = true;
  }

  private assertOpen(): void {
    if (this.#closed) {
      throw new PiAdapterError(
        "invalid-config",
        "The Pi connection is closed.",
      );
    }
  }
}

class PiSession implements NativeSession {
  readonly id: string;
  readonly effective: SessionCapabilities;

  readonly #selection: PiModelSelection;
  readonly #config: NormalizedPiConfig;
  #history: readonly Message[] = [];
  #closed = false;

  constructor(
    id: string,
    selection: PiModelSelection,
    effective: SessionCapabilities,
    config: NormalizedPiConfig,
  ) {
    this.id = id;
    this.effective = effective;
    this.#selection = selection;
    this.#config = config;
  }

  async *run(
    input: NativeTurn,
    host: TurnHost,
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    this.assertOpen();
    signal.throwIfAborted();
    assertTurnInput(input);

    const tools = host.directTools
      ? toPiTools(host.directTools.definitions)
      : [];
    if (this.#selection.search && tools.some(t => ["web_search", "deepseek_web_search"].includes(t.name))) {
      throw new PiAdapterError("invalid-config", "Local tool conflicts with hosted webSearch.");
    }
    const messages = input.history === undefined
      ? [...this.#history]
      : messagesFromHistory(input.history, this.#selection.model);
    messages.push({
      role: "user",
      content: input.message,
      timestamp: Date.now(),
    });

    const context: Context = {
      messages,
      ...(tools.length === 0 ? {} : { tools }),
    };

    let finalMessage: AssistantMessage | undefined;
    for (let step = 0; step < this.#config.maxToolSteps; step += 1) {
      signal.throwIfAborted();
      finalMessage = yield* this.runModelStep(context, signal);

      if (finalMessage.stopReason === "aborted") {
        signal.throwIfAborted();
        throw new PiAdapterError("request-failed", "Pi aborted the response.");
      }
      if (finalMessage.stopReason === "error") {
        throw new PiAdapterError(
          "request-failed",
          finalMessage.errorMessage ?? "Pi could not complete the response.",
        );
      }
      if (
        finalMessage.stopReason === "pending" ||
        finalMessage.stopReason === "deferred"
      ) {
        throw invalidResponse(
          `Pi returned unsupported stop reason "${finalMessage.stopReason}".`,
        );
      }

      context.messages.push(finalMessage);
      const toolCalls = toolCallsFrom(finalMessage);
      if (finalMessage.stopReason !== "toolUse") {
        if (toolCalls.length > 0) {
          throw invalidResponse(
            "Pi returned tool calls without a toolUse stop reason.",
          );
        }
        this.#history = [...context.messages];
        yield { type: "turn-end", stopReason: finalMessage.stopReason };
        return;
      }
      if (toolCalls.length === 0) {
        throw invalidResponse(
          "Pi stopped for tool use without returning a native tool call.",
        );
      }

      for (const call of toolCalls) {
        signal.throwIfAborted();
        const event = { type: "tool-status" as const, toolCallId: call.id, name: call.name };
        yield { ...event, status: "in_progress" };
        signal.throwIfAborted();
        const result = await this.executeToolCall(
          call,
          tools,
          host.directTools,
          signal,
        );
        signal.throwIfAborted();
        context.messages.push(result);
        yield { ...event, status: result.isError ? "failed" : "completed" };
      }
    }

    throw new PiAdapterError(
      "request-failed",
      `Pi exceeded ${this.#config.maxToolSteps} tool continuations in one turn.`,
    );
  }

  async close(): Promise<void> {
    this.#closed = true;
  }

  private async *runModelStep(
    context: Context,
    signal: AbortSignal,
  ): AsyncGenerator<AgentEvent, AssistantMessage, void> {
    let finalMessage: AssistantMessage | undefined;
    const options = this.requestOptions(signal);

    try {
      const stream = this.#selection.models.stream(
        this.#selection.model,
        context,
        options,
      );
      for await (const event of stream) {
        signal.throwIfAborted();
        switch (event.type) {
          case "text_delta":
            if (typeof event.delta !== "string") {
              throw invalidResponse("Pi returned a non-string text delta.");
            }
            yield { type: "text-delta", text: event.delta };
            break;
          case "done":
            finalMessage = normalizeAssistantMessage(
              event.message,
              this.#selection.model,
            );
            break;
          case "error":
            if (event.reason === "aborted" || signal.aborted) {
              signal.throwIfAborted();
              throw new PiAdapterError(
                "request-failed",
                "Pi aborted the response.",
              );
            }
            throw new PiAdapterError(
              "request-failed",
              typeof event.error?.errorMessage === "string"
                ? event.error.errorMessage
                : "Pi returned an error response.",
            );
          default:
            break;
        }
      }
      finalMessage ??= normalizeAssistantMessage(
        await stream.result(),
        this.#selection.model,
      );
    } catch (error) {
      if (error instanceof PiAdapterError) {
        throw error;
      }
      signal.throwIfAborted();
      throw new PiAdapterError(
        "request-failed",
        errorMessage(error, "The Pi model request failed."),
        { cause: error },
      );
    }

    if (!finalMessage) {
      throw invalidResponse("Pi ended without a final assistant message.");
    }
    return finalMessage;
  }

  private async executeToolCall(
    call: ToolCall,
    tools: readonly Tool[],
    directTools: DirectToolSettings | undefined,
    signal: AbortSignal,
  ): Promise<ToolResultMessage> {
    let argumentsValue: unknown;
    try {
      argumentsValue = validateToolCall([...tools], call);
    } catch (error) {
      return toolResult(
        call,
        errorMessage(error, "Tool arguments are invalid."),
        true,
      );
    }

    if (!directTools) {
      return toolResult(
        call,
        `No direct tool executor is configured for "${call.name}".`,
        true,
      );
    }

    try {
      const result = await directTools.execute(
        call.id,
        call.name,
        argumentsValue,
        signal,
      );
      signal.throwIfAborted();
      return toolResult(call, serializeToolResult(result), false);
    } catch (error) {
      signal.throwIfAborted();
      return toolResult(
        call,
        errorMessage(error, `Tool "${call.name}" failed.`),
        true,
      );
    }
  }

  private requestOptions(signal: AbortSignal): StreamOptions {
    const apiKey = configuredApiKey(this.#config);
    return {
      signal,
      sessionId: this.id,
      ...(this.#selection.search && { onPayload: this.#selection.search }),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(this.#config.headers === undefined
        ? {}
        : { headers: { ...this.#config.headers } }),
    };
  }

  private assertOpen(): void {
    if (this.#closed) {
      throw new PiAdapterError("session-closed", "The Pi session is closed.");
    }
  }
}

function normalizePiConfig(config: AgentConnectionConfig): NormalizedPiConfig {
  if (config.kind !== "pi") {
    throw new PiAdapterError(
      "invalid-config",
      `Pi adapter cannot connect a "${config.kind}" connection.`,
    );
  }

  const baseUrl = readAliasString(config, ["baseUrl", "endpoint"], "endpoint");
  const explicitProvider = readAliasString(
    config,
    ["provider", "providerId", "providerName"],
    "provider",
  );
  const providerId = explicitProvider ?? (baseUrl ? config.id : undefined);
  if (!providerId) {
    throw new PiAdapterError(
      "invalid-config",
      "Pi connections require a provider or a custom baseUrl.",
    );
  }

  const apiValue = readAliasString(config, ["api", "protocol"], "api");
  let api: PiChatApi | undefined;
  if (apiValue !== undefined && !isPiChatApi(apiValue)) {
    throw new PiAdapterError(
      "unsupported-api",
      `Pi API "${apiValue}" is not supported.`,
    );
  } else if (apiValue !== undefined) {
    api = apiValue;
  }

  const modelId = readAliasString(config, ["model", "modelId"], "model");
  const apiKey = readOptionalString(config.apiKey, "apiKey");
  const contextWindow = readPositiveInteger(
    config.contextWindow,
    "contextWindow",
  );
  const maxTokens = readPositiveInteger(config.maxTokens, "maxTokens");
  const maxToolSteps =
    readPositiveInteger(config.maxToolSteps, "maxToolSteps") ??
    DEFAULT_MAX_TOOL_STEPS;
  const input = readInputModalities(config.input);
  const reasoning = readOptionalBoolean(config.reasoning, "reasoning");
  const headers = readHeaders(config.headers);
  const apiKeyEnv = readApiKeyEnv(config.apiKeyEnv);

  const normalized: NormalizedPiConfig = {
    webSearch: readOptionalBoolean(config.webSearch, "webSearch") ?? false,
    connectionId: config.id,
    providerId,
    ...(modelId === undefined ? {} : { modelId }),
    ...(api === undefined ? {} : { api }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiKey === undefined ? {} : { apiKey }),
    apiKeyEnv,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(input === undefined ? {} : { input }),
    ...(headers === undefined ? {} : { headers }),
    maxToolSteps,
  };
  return normalized;
}

function configuredModelCatalog(
  config: NormalizedPiConfig,
  baseUrl: string,
): ModelCatalog {
  const modelId = config.modelId;
  if (modelId === undefined) {
    return {
      status: "available",
      source: "configured",
      models: [],
    };
  }

  const builtInModel = findBuiltInModel(config.providerId, modelId);
  const api = config.api ?? builtInModel?.api ?? "openai-completions";
  if (!isPiChatApi(api)) {
    throw new PiAdapterError(
      "unsupported-api",
      `Pi API "${api}" is not supported.`,
    );
  }
  const model = createCustomModel(
    config,
    modelId,
    api,
    baseUrl,
    builtInModel,
  );
  return {
    status: "available",
    source: "configured",
    models: [catalogModel(model)],
    defaultModelId: modelId,
  };
}

function catalogModel(model: Model<Api>) {
  const contextWindow =
    Number.isFinite(model.contextWindow) && model.contextWindow > 0
      ? model.contextWindow
      : undefined;
  const maxOutputTokens =
    Number.isFinite(model.maxTokens) && model.maxTokens > 0
      ? model.maxTokens
      : undefined;
  return {
    id: model.id,
    name: model.name,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  };
}

function createModelSelection(
  config: NormalizedPiConfig,
  requestedModel: string | undefined,
): PiModelSelection {
  const modelId = requestedModel ?? config.modelId;
  if (!modelId) {
    throw new PiAdapterError(
      "invalid-config",
      "Pi sessions require a model in the connection or open options.",
    );
  }

  const builtInModel = findBuiltInModel(config.providerId, modelId);
  if (!config.baseUrl) {
    if (!builtInModel) {
      throw new PiAdapterError(
        "unknown-model",
        `Pi model "${modelId}" was not found for provider "${config.providerId}".`,
      );
    }
    if (config.api !== undefined && config.api !== builtInModel.api) {
      throw new PiAdapterError(
        "invalid-config",
        `Pi model "${modelId}" uses "${builtInModel.api}", not "${config.api}".`,
      );
    }

    const models = builtinModels();
    const model = models.getModel(config.providerId, modelId);
    if (!model) {
      throw new PiAdapterError(
        "unknown-model",
        `Pi model "${modelId}" was not found for provider "${config.providerId}".`,
      );
    }
    return { models, model };
  }

  const api = config.api ?? builtInModel?.api ?? "openai-completions";
  if (!isPiChatApi(api)) {
    throw new PiAdapterError(
      "unsupported-api",
      `Pi API "${api}" is not supported.`,
    );
  }

  const model = createCustomModel(
    config,
    modelId,
    api,
    config.baseUrl,
    builtInModel,
  );
  const provider = createProvider({
    id: config.providerId,
    name: config.providerId,
    baseUrl: config.baseUrl,
    auth: createConfiguredAuth(config),
    models: [model],
    api: createApiImplementation(api),
    ...(config.headers === undefined
      ? {}
      : { headers: { ...config.headers } }),
  });
  const models = createModels();
  models.setProvider(provider);
  return { models, model };
}

function createCustomModel(
  config: NormalizedPiConfig,
  modelId: string,
  api: PiChatApi,
  baseUrl: string,
  builtInModel: Model<Api> | undefined,
): Model<Api> {
  const contextWindow = config.contextWindow ??
    builtInModel?.contextWindow ??
    DEFAULT_CONTEXT_WINDOW;
  const maxTokens =
    config.maxTokens ?? builtInModel?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const input = config.input ?? builtInModel?.input ?? ["text"];
  const reasoning = config.reasoning ?? builtInModel?.reasoning ?? false;

  return {
    id: modelId,
    name: builtInModel?.name ?? modelId,
    api,
    provider: config.providerId,
    baseUrl,
    reasoning,
    input: [...input],
    cost: builtInModel
      ? {
          input: builtInModel.cost.input,
          output: builtInModel.cost.output,
          cacheRead: builtInModel.cost.cacheRead,
          cacheWrite: builtInModel.cost.cacheWrite,
        }
      : { ...ZERO_COST },
    contextWindow,
    maxTokens,
    ...(builtInModel?.inputLimits === undefined
      ? {}
      : { inputLimits: builtInModel.inputLimits }),
    ...(builtInModel?.thinkingLevelMap === undefined
      ? {}
      : { thinkingLevelMap: builtInModel.thinkingLevelMap }),
    ...(builtInModel?.promptCache === undefined
      ? {}
      : { promptCache: builtInModel.promptCache }),
    ...(builtInModel?.samplingParams === undefined
      ? {}
      : { samplingParams: builtInModel.samplingParams }),
    ...(builtInModel?.samplingParamsByThinkingLevel === undefined
      ? {}
      : {
          samplingParamsByThinkingLevel:
            builtInModel.samplingParamsByThinkingLevel,
        }),
    ...(builtInModel?.compat === undefined
      ? {}
      : { compat: builtInModel.compat }),
  };
}

function createConfiguredAuth(
  config: NormalizedPiConfig,
): {
  apiKey: {
    name: string;
    resolve(input: {
      ctx: { env(name: string): Promise<string | undefined> };
      signal: AbortSignal;
    }): Promise<
      | {
          auth: { apiKey?: string };
          source?: string;
        }
      | undefined
    >;
  };
} {
  return {
    apiKey: {
      name: `${config.providerId} API key`,
      async resolve({ ctx }) {
        if (config.apiKey !== undefined) {
          return {
            auth: { apiKey: config.apiKey },
            source: "connection config",
          };
        }
        for (const name of config.apiKeyEnv) {
          const value = await ctx.env(name);
          if (value) {
            return {
              auth: { apiKey: value },
              source: `environment:${name}`,
            };
          }
        }
        return config.apiKeyEnv.length === 0
          ? { auth: {} }
          : undefined;
      },
    },
  };
}

function createApiImplementation(api: PiChatApi): ProviderStreams {
  switch (api) {
    case "anthropic-messages":
      return anthropicMessagesApi();
    case "azure-openai-responses":
      return azureOpenAIResponsesApi();
    case "bedrock-converse-stream":
      return bedrockConverseStreamApi();
    case "google-generative-ai":
      return googleGenerativeAIApi();
    case "google-vertex":
      return googleVertexApi();
    case "mistral-conversations":
      return mistralConversationsApi();
    case "openai-codex-responses":
      return openAICodexResponsesApi();
    case "openai-completions":
      return openAICompletionsApi();
    case "openai-responses":
      return openAIResponsesApi();
    case "pi-messages":
      return piMessagesApi();
  }
}

function findBuiltInModel(
  providerId: string,
  modelId: string,
): Model<Api> | undefined {
  return builtinProviders()
    .find((provider) => provider.id === providerId)
    ?.getModels()
    .find((model) => model.id === modelId);
}

function toPiTools(definitions: readonly DirectToolDefinition[]): Tool[] {
  const names = new Set<string>();
  return definitions.map((definition) => {
    if (
      typeof definition !== "object" ||
      definition === null ||
      typeof definition.name !== "string" ||
      definition.name.trim() === ""
    ) {
      throw new PiAdapterError(
        "invalid-config",
        "Each direct tool definition requires a non-empty name.",
      );
    }
    if (names.has(definition.name)) {
      throw new PiAdapterError(
        "invalid-config",
        `Direct tool "${definition.name}" is defined more than once.`,
      );
    }
    names.add(definition.name);

    if (
      definition.inputSchema !== undefined &&
      !isRecord(definition.inputSchema)
    ) {
      throw new PiAdapterError(
        "invalid-config",
        `Direct tool "${definition.name}" has a non-object inputSchema.`,
      );
    }

    return {
      name: definition.name,
      description: definition.description ?? definition.name,
      parameters:
        definition.inputSchema === undefined
          ? { type: "object", properties: {} }
          : definition.inputSchema,
    };
  });
}

function messagesFromHistory(
  history: readonly unknown[],
  model: Model<Api>,
): Message[] {
  const entries: HistoryEntry[] = history.map((value, index) => {
    const sequence =
      isRecord(value) &&
      typeof value.sequence === "number" &&
      Number.isInteger(value.sequence)
        ? value.sequence
        : undefined;
    return {
      value,
      index,
      ...(sequence === undefined ? {} : { sequence }),
    };
  });

  const allSequenced = entries.every(
    (entry) => entry.sequence !== undefined,
  );
  if (allSequenced) {
    entries.sort((left, right) => {
      const sequenceOrder =
        (left.sequence ?? 0) - (right.sequence ?? 0);
      return sequenceOrder === 0 ? left.index - right.index : sequenceOrder;
    });
  }

  return entries.map(({ value }, index) => {
    if (isPiMessage(value)) {
      return cloneMessage(value);
    }
    if (!isRecord(value)) {
      throw invalidHistory(index, "The history entry is not an object.");
    }

    const role = value.role;
    const text = value.text;
    if (typeof text !== "string") {
      throw invalidHistory(index, "The history entry requires text.");
    }
    const timestamp = historyTimestamp(value, index);
    switch (role) {
      case "system":
        return { role: "system", content: text, timestamp };
      case "user":
        return { role: "user", content: text, timestamp };
      case "assistant":
        return {
          role: "assistant",
          content: [{ type: "text", text }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: "stop",
          timestamp,
        };
      case "tool":
      case "toolResult": {
        const toolCallId = value.toolCallId;
        const toolName = value.toolName;
        if (typeof toolCallId !== "string" || toolCallId === "") {
          throw invalidHistory(
            index,
            "A tool history entry requires its original toolCallId.",
          );
        }
        if (typeof toolName !== "string" || toolName === "") {
          throw invalidHistory(
            index,
            "A tool history entry requires its original toolName.",
          );
        }
        return {
          role: "toolResult",
          toolCallId,
          toolName,
          content: [{ type: "text", text }],
          isError: value.isError === true,
          timestamp,
        };
      }
      default:
        throw invalidHistory(
          index,
          `The history role "${String(role)}" is not supported.`,
        );
    }
  });
}

function normalizeAssistantMessage(
  value: unknown,
  model: Model<Api>,
): AssistantMessage {
  if (!isRecord(value) || value.role !== "assistant") {
    throw invalidResponse("Pi returned a malformed assistant message.");
  }
  if (!Array.isArray(value.content)) {
    throw invalidResponse("Pi returned assistant content that is not an array.");
  }
  if (!isStopReason(value.stopReason)) {
    throw invalidResponse("Pi returned an invalid stop reason.");
  }
  if (!isRecord(value.usage)) {
    throw invalidResponse("Pi returned malformed usage data.");
  }
  if (
    typeof value.api !== "string" ||
    typeof value.provider !== "string" ||
    typeof value.model !== "string" ||
    typeof value.timestamp !== "number"
  ) {
    throw invalidResponse("Pi returned incomplete assistant metadata.");
  }

  if (value.api !== model.api) {
    throw invalidResponse(
      `Pi replied with API "${value.api}" instead of "${model.api}".`,
    );
  }

  const callIds = new Set<string>();
  const content = value.content.map((block) =>
    normalizeAssistantContent(block, callIds),
  );
  const responseModel = optionalString(value, "responseModel");
  const responseId = optionalString(value, "responseId");
  const providerThinkingLevel = optionalString(
    value,
    "providerThinkingLevel",
  );
  const rawStopReason = optionalString(value, "rawStopReason");
  const errorMessage = optionalString(value, "errorMessage");
  const endTurn = optionalBoolean(value, "endTurn");
  const durationMs = optionalFiniteNumber(value, "durationMs");

  return {
    role: "assistant",
    content,
    api: value.api,
    provider: value.provider,
    model: value.model,
    ...(responseModel === undefined ? {} : { responseModel }),
    ...(responseId === undefined ? {} : { responseId }),
    ...(providerThinkingLevel === undefined
      ? {}
      : { providerThinkingLevel }),
    usage: normalizeUsage(value.usage),
    stopReason: value.stopReason,
    ...(rawStopReason === undefined ? {} : { rawStopReason }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
    ...(endTurn === undefined ? {} : { endTurn }),
    timestamp: value.timestamp,
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

function toolCallsFrom(message: AssistantMessage): ToolCall[] {
  return message.content.filter(
    (block): block is ToolCall => block.type === "toolCall",
  );
}

function toolResult(
  call: ToolCall,
  text: string,
  isError: boolean,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text }],
    isError,
    timestamp: Date.now(),
  };
}

function serializeToolResult(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined) {
    return "null";
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new TypeError("The tool result is not JSON serializable.");
    }
    return serialized;
  } catch (error) {
    throw new PiAdapterError(
      "request-failed",
      errorMessage(error, "The tool result is not JSON serializable."),
      { cause: error },
    );
  }
}

function cloneMessage(message: Message): Message {
  return structuredClone(message);
}

function isPiMessage(value: unknown): value is Message {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.role) {
    case "system":
    case "user":
      return typeof value.content === "string" || Array.isArray(value.content);
    case "assistant":
      try {
        normalizeAssistantMessage(value, {
          id: String(value.model),
          name: String(value.model),
          api: String(value.api),
          provider: String(value.provider),
          baseUrl: "",
          reasoning: false,
          input: ["text"],
          cost: ZERO_COST,
          contextWindow: 0,
          maxTokens: 0,
        });
        return true;
      } catch {
        return false;
      }
    case "toolResult":
      return (
        typeof value.toolCallId === "string" &&
        value.toolCallId !== "" &&
        typeof value.toolName === "string" &&
        value.toolName !== "" &&
        Array.isArray(value.content) &&
        typeof value.isError === "boolean" &&
        typeof value.timestamp === "number"
      );
    default:
      return false;
  }
}

function normalizeAssistantContent(
  value: unknown,
  callIds: Set<string>,
): TextContent | ThinkingContent | ToolCall {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw invalidResponse("Pi returned a malformed assistant content block.");
  }
  if (value.type === "text") {
    if (typeof value.text !== "string") {
      throw invalidResponse("Pi returned a text block without text.");
    }
    const textSignature = optionalString(value, "textSignature");
    return {
      type: "text",
      text: value.text,
      ...(textSignature === undefined ? {} : { textSignature }),
    };
  }
  if (value.type === "thinking") {
    if (typeof value.thinking !== "string") {
      throw invalidResponse("Pi returned a thinking block without content.");
    }
    const thinkingSignature = optionalString(value, "thinkingSignature");
    const redacted = optionalBoolean(value, "redacted");
    return {
      type: "thinking",
      thinking: value.thinking,
      ...(thinkingSignature === undefined ? {} : { thinkingSignature }),
      ...(redacted === undefined ? {} : { redacted }),
    };
  }
  if (value.type === "toolCall") {
    if (
      typeof value.id !== "string" ||
      value.id.trim() === "" ||
      typeof value.name !== "string" ||
      value.name.trim() === "" ||
      !isRecord(value.arguments)
    ) {
      throw invalidResponse(
        "Pi returned a native tool call without a valid id, name, and object arguments.",
      );
    }
    if (callIds.has(value.id)) {
      throw invalidResponse(
        `Pi returned duplicate tool call id "${value.id}".`,
      );
    }
    callIds.add(value.id);

    const thoughtSignature = optionalString(value, "thoughtSignature");
    const namespace = optionalString(value, "namespace");
    const argumentsError = optionalString(value, "argumentsError");
    return {
      type: "toolCall",
      id: value.id,
      name: value.name,
      arguments: normalizeJsonObject(value.arguments, "tool arguments"),
      ...(thoughtSignature === undefined ? {} : { thoughtSignature }),
      ...(namespace === undefined ? {} : { namespace }),
      ...(argumentsError === undefined ? {} : { argumentsError }),
    };
  }
  throw invalidResponse(
    `Pi returned unsupported assistant content type "${value.type}".`,
  );
}

function normalizeUsage(value: Record<string, unknown>): Usage {
  const cost = requireRecord(value.cost, "usage.cost");
  const reasoning = optionalFiniteNumber(value, "reasoning");
  const imageOutput = optionalFiniteNumber(value, "imageOutput");
  const cacheWrite1h = optionalFiniteNumber(value, "cacheWrite1h");
  const totalFromProvider = optionalBoolean(cost, "totalFromProvider");

  return {
    input: requiredFiniteNumber(value, "input", "usage"),
    output: requiredFiniteNumber(value, "output", "usage"),
    cacheRead: requiredFiniteNumber(value, "cacheRead", "usage"),
    cacheWrite: requiredFiniteNumber(value, "cacheWrite", "usage"),
    totalTokens: requiredFiniteNumber(value, "totalTokens", "usage"),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(imageOutput === undefined ? {} : { imageOutput }),
    ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
    cost: {
      input: requiredFiniteNumber(cost, "input", "usage.cost"),
      output: requiredFiniteNumber(cost, "output", "usage.cost"),
      cacheRead: requiredFiniteNumber(cost, "cacheRead", "usage.cost"),
      cacheWrite: requiredFiniteNumber(cost, "cacheWrite", "usage.cost"),
      total: requiredFiniteNumber(cost, "total", "usage.cost"),
      ...(totalFromProvider === undefined ? {} : { totalFromProvider }),
    },
  };
}

function normalizeJsonObject(value: unknown, context: string): JsonObject {
  if (!isRecord(value)) {
    throw invalidResponse(`Pi returned ${context} that are not an object.`);
  }
  const result: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = normalizeJsonValue(item, `${context}.${key}`);
  }
  return result;
}

function normalizeJsonValue(value: unknown, context: string): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      normalizeJsonValue(item, `${context}[${index}]`),
    );
  }
  if (isRecord(value)) {
    return normalizeJsonObject(value, context);
  }
  throw invalidResponse(`Pi returned a non-JSON value at ${context}.`);
}

function requiredFiniteNumber(
  value: Record<string, unknown>,
  key: string,
  context: string,
): number {
  const item = value[key];
  if (typeof item !== "number" || !Number.isFinite(item)) {
    throw invalidResponse(
      `Pi returned invalid ${context}.${key} metadata.`,
    );
  }
  return item;
}

function optionalFiniteNumber(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const item = value[key];
  if (item === undefined) {
    return undefined;
  }
  if (typeof item !== "number" || !Number.isFinite(item)) {
    throw invalidResponse(`Pi returned an invalid ${key} value.`);
  }
  return item;
}

function optionalString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const item = value[key];
  if (item === undefined) {
    return undefined;
  }
  if (typeof item !== "string") {
    throw invalidResponse(`Pi returned a non-string ${key} value.`);
  }
  return item;
}

function optionalBoolean(
  value: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const item = value[key];
  if (item === undefined) {
    return undefined;
  }
  if (typeof item !== "boolean") {
    throw invalidResponse(`Pi returned a non-boolean ${key} value.`);
  }
  return item;
}

function requireRecord(
  value: unknown,
  context: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw invalidResponse(`Pi returned invalid ${context} metadata.`);
  }
  return value;
}

function assertTurnInput(input: NativeTurn): void {
  if (typeof input.message !== "string") {
    throw new PiAdapterError(
      "invalid-config",
      "Pi turns require a string message.",
    );
  }
  if (typeof input.requestId !== "string" || input.requestId === "") {
    throw new PiAdapterError(
      "invalid-config",
      "Pi turns require a non-empty requestId.",
    );
  }
}

function configuredApiKey(
  config: NormalizedPiConfig,
): string | undefined {
  if (config.apiKey !== undefined) {
    return config.apiKey;
  }
  for (const name of config.apiKeyEnv) {
    const value = process.env[name];
    if (value) {
      return value;
    }
  }
  return undefined;
}

function readApiKeyEnv(value: unknown): readonly string[] {
  if (value === undefined) {
    return [];
  }
  const values = typeof value === "string" ? [value] : value;
  if (!Array.isArray(values)) {
    throw new PiAdapterError(
      "invalid-config",
      "apiKeyEnv must be an environment variable name or an array of names.",
    );
  }
  return values.map((item) => {
    if (typeof item !== "string" || item.trim() === "") {
      throw new PiAdapterError(
        "invalid-config",
        "apiKeyEnv entries must be non-empty environment variable names.",
      );
    }
    return item;
  });
}

function readInputModalities(
  value: unknown,
): readonly ("text" | "image")[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new PiAdapterError(
      "invalid-config",
      "input must be a non-empty array of text and image modalities.",
    );
  }
  const result: ("text" | "image")[] = [];
  for (const item of value) {
    if (item !== "text" && item !== "image") {
      throw new PiAdapterError(
        "invalid-config",
        `Pi input modality "${String(item)}" is not supported.`,
      );
    }
    result.push(item);
  }
  return result;
}

function readHeaders(
  value: unknown,
): Readonly<Record<string, string | null>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new PiAdapterError(
      "invalid-config",
      "headers must be a string-to-string-or-null object.",
    );
  }
  const headers: Record<string, string | null> = {};
  for (const [name, headerValue] of Object.entries(value)) {
    if (typeof headerValue !== "string" && headerValue !== null) {
      throw new PiAdapterError(
        "invalid-config",
        `Header "${name}" must be a string or null.`,
      );
    }
    headers[name] = headerValue;
  }
  return headers;
}

function readAliasString(
  config: AgentConnectionConfig,
  names: readonly string[],
  label: string,
): string | undefined {
  let selected: string | undefined;
  for (const name of names) {
    const value = readOptionalString(config[name], name);
    if (value === undefined) {
      continue;
    }
    if (selected !== undefined && selected !== value) {
      throw new PiAdapterError(
        "invalid-config",
        `Conflicting Pi ${label} aliases were provided.`,
      );
    }
    selected = value;
  }
  return selected;
}

function readOptionalString(
  value: unknown,
  name: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new PiAdapterError(
      "invalid-config",
      `${name} must be a non-empty string.`,
    );
  }
  return value;
}

function readOptionalBoolean(
  value: unknown,
  name: string,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new PiAdapterError(
      "invalid-config",
      `${name} must be a boolean.`,
    );
  }
  return value;
}

function readPositiveInteger(
  value: unknown,
  name: string,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new PiAdapterError(
      "invalid-config",
      `${name} must be a positive integer.`,
    );
  }
  return value as number;
}

function historyTimestamp(
  value: Record<string, unknown>,
  index: number,
): number {
  if (typeof value.createdAt === "string") {
    const parsed = Date.parse(value.createdAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return index;
}

function isStopReason(value: unknown): value is AssistantMessage["stopReason"] {
  return (
    value === "pending" ||
    value === "stop" ||
    value === "length" ||
    value === "toolUse" ||
    value === "error" ||
    value === "aborted" ||
    value === "deferred"
  );
}

function isPiChatApi(value: string): value is PiChatApi {
  return PI_CHAT_APIS.has(value as PiChatApi);
}

function invalidHistory(index: number, message: string): PiAdapterError {
  return new PiAdapterError(
    "invalid-history",
    `Pi history entry ${index} is invalid: ${message}`,
  );
}

function invalidResponse(message: string): PiAdapterError {
  return new PiAdapterError("invalid-response", message);
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message
    ? error.message
    : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
