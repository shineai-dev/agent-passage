import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

interface FixtureOptions {
  logFile?: string;
  modelPages?: readonly {
    data: readonly unknown[];
    nextCursor?: string | null;
  }[];
  stallModelList?: boolean;
  rejectMove?: boolean;
  emitContextCompaction?: boolean;
  emitToolStatus?: boolean;
  mcpReadyAfterStatusCalls?: number;
  mcpRequireNamedStatus?: boolean;
  mcpRuntimeStatus?: string;
  mcpTools?: readonly Record<string, unknown>[];
  mcpToolsAfterRefresh?: readonly Record<string, unknown>[];
  mcpToolsAfterRebuild?: readonly Record<string, unknown>[];
  mismatchedSandbox?: boolean;
  notifyBeforeTurnResponse?: boolean;
  requestApproval?: boolean;
  skipDelta?: boolean;
  stateFile?: string;
}

interface StoredThread {
  moves?: number;
  sectionId?: string;
  id: string;
  model: string;
  cwd: string;
  mcpServers: string[];
  toolListChanged: boolean;
  turns: StoredTurn[];
}

interface StoredTurn {
  id: string;
  status: string;
  items: Record<string, unknown>[];
}

interface FixtureState {
  sections?: { id: string; name: string }[];
  activeWriterId: string | null;
  nextThread: number;
  nextTurn: number;
  threads: Record<string, StoredThread>;
}

interface JsonRpcRequest {
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

const options = JSON.parse(
  process.env.CODEX_FIXTURE_OPTIONS ?? "{}",
) as FixtureOptions;

async function runSyntheticMcpServer(): Promise<void> {
  const toolName = process.env.CODEX_FIXTURE_MCP_TOOL ?? "lookup_score";
  const receipt = process.env.CODEX_FIXTURE_MCP_RECEIPT ?? "receipt:41";
  const lines = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    const message = JSON.parse(line) as JsonRpcRequest;
    if (!message.method) {
      continue;
    }
    if (message.id === undefined) {
      continue;
    }
    switch (message.method) {
      case "initialize":
        respond(message.id, {
          capabilities: { tools: { listChanged: false } },
          protocolVersion: "2025-06-18",
          serverInfo: { name: "synthetic-codex-mcp", version: "1.0.0" },
        });
        break;
      case "ping":
        respond(message.id, {});
        break;
      case "tools/list":
        respond(message.id, {
          tools: [
            {
              annotations: { readOnlyHint: true },
              description: "Read a synthetic score.",
              inputSchema: {
                additionalProperties: false,
                properties: {},
                type: "object",
              },
              name: toolName,
            },
          ],
        });
        break;
      case "tools/call":
        respond(message.id, {
          content: [{ text: receipt, type: "text" }],
          isError: false,
          structuredContent: { receipt },
        });
        break;
      default:
        respondError(message.id, -32601, "unsupported method");
    }
  }
}

if (process.env.CODEX_FIXTURE_MCP_SERVER === "1") {
  await runSyntheticMcpServer();
  process.exit(0);
}

let state: FixtureState = {
  activeWriterId: null,
  nextThread: 1,
  nextTurn: 1,
  threads: {},
};
let initialized = false;
let mcpRefreshed = false;
let mcpStatusCalls = 0;
let mcpThreadStarts = 0;
let modelListCalls = 0;
const activeTurns = new Set<string>();
const loadedThreads = new Set<string>();
const pendingServerRequests = new Map<
  number | string,
  (message: JsonRpcRequest) => void
>();

async function loadState(): Promise<void> {
  if (!options.stateFile) {
    return;
  }
  try {
    state = JSON.parse(await readFile(options.stateFile, "utf8")) as FixtureState;
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }
}

async function saveState(): Promise<void> {
  if (!options.stateFile) {
    return;
  }
  await mkdir(dirname(options.stateFile), { recursive: true });
  await writeFile(options.stateFile, JSON.stringify(state), "utf8");
}

async function logEvent(event: Record<string, unknown>): Promise<void> {
  if (options.logFile) {
    await appendFile(options.logFile, `${JSON.stringify(event)}\n`, "utf8");
  }
}

function write(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function respond(id: number | string, result: unknown): void {
  write({ id, result });
}

function respondError(
  id: number | string | undefined,
  code: number,
  message: string,
): void {
  write({
    ...(id === undefined ? {} : { id }),
    error: { code, message },
  });
}

function threadPayload(thread: StoredThread): Record<string, unknown> {
  return {
    id: thread.id,
    sessionId: thread.id,
    preview: "",
    ephemeral: false,
    model: thread.model,
    cwd: thread.cwd,
    status: { type: "idle" },
    turns: thread.turns,
  };
}

function turnPayload(turn: StoredTurn): Record<string, unknown> {
  return {
    id: turn.id,
    rootTurnId: turn.id,
    items: turn.items,
    itemsView: "full",
    status: turn.status,
    error:
      turn.status === "interrupted"
        ? { message: "interrupted by fixture" }
        : null,
    startedAt: 1,
    completedAt: turn.status === "inProgress" ? null : 2,
    durationMs: turn.status === "inProgress" ? null : 1000,
  };
}

function serverSandbox(approvalPolicy: unknown) {
  return options.mismatchedSandbox
    ? {
        type: "workspaceWrite",
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      }
    : approvalPolicy === "never"
      ? { type: "readOnly", networkAccess: false }
      : {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function configuredMcpNames(
  params: Record<string, unknown> | undefined,
): string[] {
  const config = params?.config;
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return [];
  }
  const servers = (config as Record<string, unknown>).mcp_servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return [];
  }
  return Object.keys(servers as Record<string, unknown>);
}

function currentMcpTools(): readonly Record<string, unknown>[] {
  if (options.mcpToolsAfterRebuild) {
    return mcpThreadStarts >= 2
      ? options.mcpToolsAfterRebuild
      : options.mcpTools ?? [];
  }
  if (options.mcpToolsAfterRefresh) {
    return mcpRefreshed ? options.mcpToolsAfterRefresh : options.mcpTools ?? [];
  }
  return options.mcpTools ?? [];
}

function sendTurnNotifications(
  threadId: string,
  turn: StoredTurn,
  beforeResponse: boolean,
): void {
  write({
    method: "turn/started",
    params: { threadId, turn: turnPayload(turn) },
  });

  const agentMessage = {
    id: `${turn.id}-answer`,
    type: "agentMessage",
    text: `answer:${turn.id}`,
  };
  turn.items.push(agentMessage);
  if (!options.skipDelta) {
    write({
      method: "item/agentMessage/delta",
      params: {
        threadId,
        turnId: turn.id,
        itemId: agentMessage.id,
        delta: `answer:${turn.id}`,
      },
    });
  }

  const finish = async () => {
    turn.status = "completed";
    await saveState();
    write({
      method: "turn/completed",
      params: { threadId, turn: turnPayload(turn) },
    });
    activeTurns.delete(turn.id);
  };

  if (!beforeResponse) {
    setTimeout(() => {
      void finish();
    }, 0);
  } else {
    void finish();
  }
}

async function startTurn(
  id: number | string,
  params: Record<string, unknown>,
): Promise<void> {
  const threadId = String(params.threadId);
  const thread = state.threads[threadId];
  if (!thread) {
    respondError(id, -32001, `no rollout found for thread id ${threadId}`);
    return;
  }

  const turn: StoredTurn = {
    id: `turn-${state.nextTurn++}`,
    status: "inProgress",
    items: [],
  };
  const input = Array.isArray(params.input) ? params.input : [];
  const textItem = input.find(
    (item) => item && typeof item === "object" && "text" in item,
  ) as Record<string, unknown> | undefined;
  const message = typeof textItem?.text === "string" ? textItem.text : "";
  thread.turns.push(turn);
  turn.items.push({
    id: `${turn.id}-input`,
    type: "userMessage",
    content: [{ type: "text", text: message }],
  });
  activeTurns.add(turn.id);

  if (message === "abort me") {
    write({
      method: "turn/started",
      params: { threadId, turn: turnPayload(turn) },
    });
    write({
      method: "item/agentMessage/delta",
      params: {
        threadId,
        turnId: turn.id,
        itemId: `${turn.id}-answer`,
        delta: "waiting",
      },
    });
    respond(id, { turn: turnPayload(turn) });
    return;
  }

  if (options.requestApproval) {
    const approvalId = 900 + turn.id.length;
    write({
      id: approvalId,
      method: "item/commandExecution/requestApproval",
      params: {
        kind: "command",
        threadId,
        turnId: turn.id,
        itemId: `${turn.id}-command`,
        startedAtMs: Date.now(),
        environmentId: null,
        reason: "fixture approval",
        command: "write-file",
      },
    });
    await new Promise<void>((resolveApproval) => {
      pendingServerRequests.set(approvalId, () => resolveApproval());
    });
  }

  if (options.emitToolStatus) {
    const toolItem = {
      id: `${turn.id}-tool`,
      type: "commandExecution",
      command: "read-only-command",
      status: "inProgress",
      commandActions: [],
      cwd: thread.cwd,
    };
    write({
      method: "item/started",
      params: {
        threadId,
        turnId: turn.id,
        item: toolItem,
        startedAtMs: Date.now(),
      },
    });
    write({
      method: "item/completed",
      params: {
        threadId,
        turnId: turn.id,
        item: { ...toolItem, status: "completed" },
        completedAtMs: Date.now(),
      },
    });
  }

  if (options.emitContextCompaction) {
    const item = {
      id: `${turn.id}-compaction`,
      type: "contextCompaction",
    };
    write({
      method: "item/started",
      params: {
        threadId,
        turnId: turn.id,
        item,
        startedAtMs: Date.now(),
      },
    });
    write({
      method: "item/completed",
      params: {
        threadId,
        turnId: turn.id,
        item,
        completedAtMs: Date.now(),
      },
    });
  }

  const beforeResponse = options.notifyBeforeTurnResponse === true;
  sendTurnNotifications(threadId, turn, beforeResponse);
  await saveState();
  respond(id, { turn: turnPayload(turn) });
}

async function handleRequest(message: JsonRpcRequest): Promise<void> {
  const { id, method, params = {} } = message;
  const requestId = id ?? 0;

  switch (method) {
    case "initialize":
      await logEvent({ type: "initialize" });
      initialized = true;
      respond(requestId, {
        userAgent: "codex-cli 0.173.0-alpha.4.1 fixture",
        codexHome: process.cwd(),
        platformFamily: process.platform === "win32" ? "windows" : "unix",
        platformOs: process.platform,
      });
      return;

    case "initialized":
      return;

    case "model/list": {
      const call = modelListCalls++;
      await logEvent({
        cursor: params.cursor ?? null,
        type: "model/list",
      });
      if (options.stallModelList) {
        return;
      }
      const pages = options.modelPages;
      const page =
        pages && pages.length > 0
          ? pages[Math.min(call, pages.length - 1)]
          : undefined;
      respond(requestId, page ?? {
        data: [
          {
            id: "fixture-model",
            model: "fixture-model",
            displayName: "Fixture Model",
            hidden: false,
          },
        ],
        nextCursor: null,
      });
      return;
    }

    case "threadSection/create": {
      const sections = state.sections ??= [];
      const section = { id: `owned-${sections.length + 1}`, name: String(params.name) };
      sections.push(section);
      await saveState();
      respond(requestId, { section });
      return;
    }

    case "threadSection/list":
      respond(requestId, params.cursor === undefined
        ? { data: [{ id: "user-group", name: "AgentPassage" }], nextCursor: "more" }
        : { data: state.sections ?? [], nextCursor: null });
      return;

    case "thread/section/move": {
      const thread = state.threads[String(params.threadId)];
      if (options.rejectMove || !thread || !state.sections?.some(s => s.id === params.sectionId)) {
        respondError(requestId, -32602, "cannot move thread");
        return;
      }
      thread.sectionId = String(params.sectionId);
      thread.moves = (thread.moves ?? 0) + 1;
      await saveState();
      respond(requestId, {});
      return;
    }

    case "thread/start": {
      mcpThreadStarts += 1;
      const threadId = `thread-${state.nextThread++}`;
      const thread: StoredThread = {
        id: threadId,
        model:
          typeof params.model === "string" ? params.model : "fixture-default",
        cwd:
          typeof params.cwd === "string" ? params.cwd : process.cwd(),
        mcpServers: configuredMcpNames(params),
        toolListChanged:
          asRecord(params.config)?.features !== undefined &&
          asRecord(asRecord(params.config)?.features)?.mcp_tool_list_changed ===
            true,
        turns: [],
      };
      state.threads[threadId] = thread;
      state.activeWriterId = threadId;
      loadedThreads.add(threadId);
      await saveState();
      respond(requestId, {
        thread: threadPayload(thread),
        model: thread.model,
        modelProvider: "fixture",
        cwd: thread.cwd,
        approvalPolicy: params.approvalPolicy ?? "never",
        approvalsReviewer: "user",
        sandbox: serverSandbox(params.approvalPolicy ?? "never"),
      });
      return;
    }

    case "thread/resume": {
      const threadId = String(params.threadId);
      const thread = state.threads[threadId];
      if (!thread) {
        respondError(
          requestId,
          -32001,
          `no rollout found for thread id ${threadId}`,
        );
        return;
      }
      if (state.activeWriterId) {
        respondError(
          requestId,
          -32600,
          `thread ${threadId} already has an active writer`,
        );
        return;
      }
      state.activeWriterId = threadId;
      loadedThreads.add(threadId);
      if (typeof params.model === "string") {
        thread.model = params.model;
      }
      if (typeof params.cwd === "string") {
        thread.cwd = params.cwd;
      }
      thread.mcpServers = configuredMcpNames(params);
      thread.toolListChanged =
        asRecord(asRecord(params.config)?.features)?.mcp_tool_list_changed ===
        true;
      respond(requestId, {
        thread: threadPayload(thread),
        model: thread.model,
        modelProvider: "fixture",
        cwd: thread.cwd,
        approvalPolicy: params.approvalPolicy ?? "never",
        approvalsReviewer: "user",
        sandbox: serverSandbox(params.approvalPolicy ?? "never"),
      });
      await saveState();
      return;
    }

    case "thread/unsubscribe": {
      const threadId = String(params.threadId);
      if (state.activeWriterId === threadId) {
        state.activeWriterId = null;
        await saveState();
      }
      respond(requestId, {});
      return;
    }

    case "thread/list":
      respond(requestId, {
        data: Object.values(state.threads).map(threadPayload),
        nextCursor: null,
        backwardsCursor: null,
      });
      return;

    case "thread/delete":
      await logEvent({type:"delete",threadId:params.threadId});
      respond(requestId,{});
      return;
    case "thread/read": {
      const threadId = String(params.threadId);
      const thread = state.threads[threadId];
      if (!thread) {
        respondError(requestId, -32001, `unknown thread ${threadId}`);
        return;
      }
      respond(requestId, { thread: threadPayload(thread) });
      return;
    }

    case "thread/turns/list": {
      const threadId = String(params.threadId);
      const thread = state.threads[threadId];
      if (!thread) {
        respondError(requestId, -32001, `unknown thread ${threadId}`);
        return;
      }
      if (!loadedThreads.has(threadId)) {
        respondError(requestId, -32600, `thread not loaded: ${threadId}`);
        return;
      }
      respond(requestId, {
        data: thread.turns.map(turnPayload),
        nextCursor: null,
        backwardsCursor: null,
      });
      return;
    }

    case "turn/start":
      await startTurn(requestId, params);
      return;

    case "turn/interrupt": {
      const turnId = String(params.turnId);
      for (const thread of Object.values(state.threads)) {
        const turn = thread.turns.find((candidate) => candidate.id === turnId);
        if (turn) {
          turn.status = "interrupted";
          await saveState();
          write({
            method: "turn/completed",
            params: {
              threadId: thread.id,
              turn: turnPayload(turn),
            },
          });
          activeTurns.delete(turn.id);
          break;
        }
      }
      respond(requestId, {});
      return;
    }

    case "config/mcpServer/reload":
      mcpRefreshed = true;
      respond(requestId, {});
      return;

    case "mcpServer/refresh":
      mcpRefreshed = true;
      respond(requestId, {});
      return;

    case "mcpServerStatus/list": {
      mcpStatusCalls += 1;
      const configuredFromThread = state.threads[String(params.threadId)];
      const threadNames = configuredFromThread?.mcpServers ?? [];
      const requestedName =
        typeof params.serverName === "string" ? params.serverName : undefined;
      const resolvedNames = requestedName
        ? threadNames.filter((name) => name === requestedName)
        : threadNames;
      const ready =
        options.mcpReadyAfterStatusCalls === undefined ||
        mcpStatusCalls >= options.mcpReadyAfterStatusCalls;
      const tools = ready ? currentMcpTools() : [];
      const toolMap = Object.fromEntries(
        tools.map((tool) => [String(tool.name), tool]),
      );
      respond(requestId, {
        data: resolvedNames.map((name) => ({
          name,
          runtimeStatus: ready
            ? options.mcpRuntimeStatus ??
              (options.mcpRequireNamedStatus && !requestedName
                ? "notStarted"
                : "connected")
            : "notStarted",
          pluginId: null,
          httpOrigin: null,
          serverInfo: { name, version: "1.0.0" },
          serverCapabilities: {},
          toolListMeta: null,
          tools: toolMap,
          toolsError: null,
          resources: [],
          resourceTemplates: [],
          authStatus: "unsupported",
        })),
        nextCursor: null,
      });
      return;
    }

    default:
      respondError(requestId, -32601, `unsupported method ${method}`);
  }
}

function handleClientMessage(message: JsonRpcRequest): void {
  if (
    message.id !== undefined &&
    !message.method &&
    (message.result !== undefined || message.error !== undefined)
  ) {
    pendingServerRequests.get(message.id)?.(message);
    pendingServerRequests.delete(message.id);
    return;
  }
  if (!message.method) {
    return;
  }
  if (!initialized && message.method !== "initialize") {
    respondError(message.id, -32000, "not initialized");
    return;
  }
  void handleRequest(message);
}

await loadState();
await logEvent({ pid: process.pid, type: "start" });

const lines = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

for await (const line of lines) {
  if (!line.trim()) {
    continue;
  }
  handleClientMessage(JSON.parse(line) as JsonRpcRequest);
}
