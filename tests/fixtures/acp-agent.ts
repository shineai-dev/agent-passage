const fs = process.getBuiltinModule("node:fs");
const readline = process.getBuiltinModule("node:readline");
const childProcess = process.getBuiltinModule("node:child_process");

interface Session {
  cancelled: boolean;
  id: string;
  mcpServers: unknown[];
  model: string;
  pendingPromptId?: number;
}

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

const logFile = process.argv.find((argument) => argument.startsWith("--log="))
  ?.slice("--log=".length);
const sessions = new Map<string, Session>();
const pendingClientRequests = new Map<number, (message: RpcMessage) => void>();
let nextSessionId = 1;
let nextServerRequestId = 1_000;

function log(entry: Record<string, unknown>): void {
  if (logFile) {
    fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
  }
}

function write(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function respond(id: number | string | undefined, result: unknown): void {
  if (id !== undefined) {
    write({ id, result });
  }
}

function fail(
  id: number | string | undefined,
  code: number,
  message: string,
): void {
  if (id !== undefined) {
    write({ error: { code, message }, id });
  }
}

function update(
  sessionId: string,
  updateValue: Record<string, unknown>,
): void {
  write({
    method: "session/update",
    params: { sessionId, update: updateValue },
  });
}

function configOptions(model: string): Record<string, unknown>[] {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { name: "Native default", value: "fixture-native-default" },
        { name: "Dynamic Alpha", value: "dynamic-alpha" },
        { name: "Dynamic Beta", value: "dynamic-beta" },
      ],
    },
  ];
}

function askPermission(
  sessionId: string,
  toolCall: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = nextServerRequestId++;
  const promise = new Promise<Record<string, unknown>>((resolve) => {
    pendingClientRequests.set(id, (message) => {
      const result =
        message.result && typeof message.result === "object"
          ? (message.result as Record<string, unknown>)
          : {};
      const outcome =
        result.outcome && typeof result.outcome === "object"
          ? (result.outcome as Record<string, unknown>)
          : {};
      log({ id, outcome, type: "permission-response" });
      resolve(outcome);
    });
  });

  write({
    id,
    method: "session/request_permission",
    params: {
      options: [
        { kind: "allow_once", name: "Allow once", optionId: "allow-once" },
        { kind: "reject_once", name: "Reject once", optionId: "reject-once" },
      ],
      sessionId,
      toolCall,
    },
  });
  return promise;
}

async function prompt(
  id: number | string | undefined,
  params: Record<string, unknown>,
): Promise<void> {
  const sessionId =
    typeof params.sessionId === "string" ? params.sessionId : "";
  const session = sessions.get(sessionId);
  if (!session) {
    fail(id, -32602, "Unknown session");
    return;
  }

  const content = Array.isArray(params.prompt) ? params.prompt : [];
  const text = content
    .map((item) =>
      item && typeof item === "object"
        ? (item as Record<string, unknown>)
        : {},
    )
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text as string)
    .join("\n");

  log({ id, mcpServers: session.mcpServers, text, type: "prompt" });
  if (text === "clear model options") {
    update(sessionId, { sessionUpdate: "config_option_update", configOptions: [] });
    respond(id, { stopReason: "end_turn" });
    return;
  }
  const toolCallId = `tool-${String(id)}`;

  update(sessionId, {
    kind: "read",
    name: "lookup_fixture",
    sessionUpdate: "tool_call",
    status: "pending",
    title: "Look up fixture data",
    toolCallId,
  });

  if (text.includes("cancel")) {
    session.cancelled = false;
    session.pendingPromptId = typeof id === "number" ? id : undefined;
    update(sessionId, {
      content: { text: "working", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    return;
  }

  if (text.includes("permission")) {
    const outcome = await askPermission(sessionId, text.includes("deferred permission") ? {
      toolCallId,
      _meta: { "codebuddy.ai/toolName": "DeferExecuteTool" },
      rawInput: { toolName: "mcp__agent-passage__get_receipt", params: {} },
    } : {
      kind: "read",
      name: "lookup_fixture",
      title: "Look up fixture data",
      toolCallId,
    });
    if (session.cancelled) {
      return;
    }
    const selected =
      outcome.outcome === "selected" &&
      outcome.optionId === "allow-once";
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        text: selected ? "permission allowed" : "permission denied",
        type: "text",
      },
    });
    respond(id, { stopReason: "end_turn" });
    return;
  }

  if (text.includes("compaction")) {
    update(sessionId, {
      compactionId: "compaction-1",
      sessionUpdate: "compaction_update",
      status: "completed",
      summary: "Fixture summary",
    });
    update(sessionId, {
      content: { text: "compacted answer", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    respond(id, { stopReason: "end_turn" });
    return;
  }

  if (text.includes("final fallback")) {
    respond(id, {
      finalText: "Only final text",
      stopReason: "end_turn",
    });
    return;
  }

  update(sessionId, {
    sessionUpdate: "tool_call_update",
    status: "in_progress",
    toolCallId,
  });
  update(sessionId, {
    content: { text: "Hello ", type: "text" },
    sessionUpdate: "agent_message_chunk",
  });
  update(sessionId, {
    content: [
      {
        content: { text: "fixture data", type: "text" },
        type: "content",
      },
    ],
    sessionUpdate: "tool_call_update",
    status: "completed",
    toolCallId,
  });
  update(sessionId, {
    content: { text: "from fixture", type: "text" },
    sessionUpdate: "agent_message_chunk",
  });
  respond(id, { stopReason: "end_turn" });
}

const mcpCleanup = new Map<string, Set<() => void>>();

async function discoverMcp(
  sessionId: string,
  servers: readonly unknown[],
): Promise<void> {
  if (process.env.ACP_FIXTURE_DISCOVER_MCP !== "1") {
    return;
  }

  for (const value of servers) {
    const server =
      value && typeof value === "object"
        ? (value as Record<string, unknown>)
        : {};
    if (
      typeof server.command !== "string" ||
      typeof server.name !== "string"
    ) {
      continue;
    }
    const args = Array.isArray(server.args)
      ? server.args.filter((argument): argument is string =>
          typeof argument === "string",
        )
      : [];
    const env = Object.fromEntries(
      (Array.isArray(server.env) ? server.env : []).flatMap((entry) => {
        const variable =
          entry && typeof entry === "object"
            ? (entry as Record<string, unknown>)
            : {};
        return typeof variable.name === "string" &&
          typeof variable.value === "string"
          ? [[variable.name, variable.value] as const]
          : [];
      }),
    );
    const child = childProcess.spawn(server.command, args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const lines = readline.createInterface({ input: child.stdout });
    const iterator = lines[Symbol.asyncIterator]();
    let nextId = 0;
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4096);
    });

    const nextResponse = async (expectedId: number) => {
      for (;;) {
        const next = await iterator.next();
        if (next.done) {
          throw new Error(
            `MCP fixture ${server.name} exited before response ${expectedId}. ${stderr}`,
          );
        }
        const message = JSON.parse(String(next.value)) as RpcMessage;
        if (message.id === expectedId) {
          return message;
        }
      }
    };
    const request = async (
      method: string,
      params: Record<string, unknown>,
    ) => {
      const id = ++nextId;
      child.stdin.write(
        `${JSON.stringify({ id, jsonrpc: "2.0", method, params })}\n`,
      );
      const response = await nextResponse(id);
      if (response.error !== undefined) {
        throw new Error(
          `MCP fixture ${server.name} rejected ${method}: ${JSON.stringify(response.error)}`,
        );
      }
      return response.result;
    };

    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      await request("initialize", {
        capabilities: {},
        clientInfo: {
          name: "acp-fixture",
          version: "1.0.0",
        },
        protocolVersion: "2025-06-18",
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        })}\n`,
      );
      const catalog = await request("tools/list", {});
      const result =
        catalog && typeof catalog === "object"
          ? (catalog as Record<string, unknown>)
          : {};
      const tools = Array.isArray(result.tools)
        ? result.tools.flatMap((tool) => {
            const definition =
              tool && typeof tool === "object"
                ? (tool as Record<string, unknown>)
                : {};
            return typeof definition.name === "string"
              ? [definition.name]
              : [];
          })
        : [];
      log({
        name: server.name,
        sessionId,
        tools: tools.sort(),
        type: "mcp-catalog",
      });
    } catch (error) {
      log({
        error: String(error),
        name: server.name,
        sessionId,
        type: "mcp-discovery-error",
      });
    } finally {
      lines.close();
      // The bridge acknowledges delivery after writing stdout. Keep its pipe
      // open until the ACP session ends so we cannot kill an in-flight receipt.
      const cleanup = mcpCleanup.get(sessionId) ?? new Set<() => void>();
      mcpCleanup.set(sessionId, cleanup);
      cleanup.add(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.stdin.end();
        const timer = setTimeout(() => child.kill(), 2000);
        timer.unref();
        child.once("exit", () => clearTimeout(timer));
      });
    }
  }
}

async function newSession(
  params: Record<string, unknown>,
  method: "session/new" | "session/load" | "session/resume",
  id?: number | string,
): Promise<Session | undefined> {
  const requestedId =
    typeof params.sessionId === "string" && params.sessionId
      ? params.sessionId
      : `fixture-session-${nextSessionId++}`;
  const session: Session = {
    cancelled: false,
    id: requestedId,
    mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
    model: "fixture-native-default",
  };
  sessions.set(session.id, session);
  log({
    cwd: params.cwd,
    mcpServers: session.mcpServers,
    method,
    sessionId: session.id,
    type: method,
  });

  if (method === "session/new") {
    await discoverMcp(session.id, session.mcpServers);
  }

  if (method === "session/load") {
    update(session.id, {
      content: { text: "Earlier question", type: "text" },
      sessionUpdate: "user_message_chunk",
    });
    update(session.id, {
      content: { text: "Earlier answer", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    respond(id, { configOptions: configOptions(session.model) });
  } else if (method === "session/resume") {
    respond(id, { configOptions: configOptions(session.model) });
  } else {
    respond(id, {
      ...(process.argv.includes("--legacy-models")
        ? { models: { availableModels: [{ modelId: "old", name: "Older model" }], currentModelId: "old" } }
        : { configOptions: configOptions(session.model) }),
      sessionId: session.id,
      modes: { currentModeId: "ask" },
    });
  }
  return session;
}

async function handle(message: RpcMessage): Promise<void> {
  if (
    message.method === undefined &&
    (message.result !== undefined || message.error !== undefined) &&
    message.id !== undefined
  ) {
    pendingClientRequests.get(Number(message.id))?.(message);
    pendingClientRequests.delete(Number(message.id));
    return;
  }

  if (message.method === undefined) {
    return;
  }

  if (message.method === "initialize") {
    log({ type: "initialize" });
    if (process.argv.includes("--stall-initialize")) return;
    respond(message.id, {
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: false, sse: false },
        promptCapabilities: {},
        sessionCapabilities: {
          ...(process.argv.includes("--allow-delete") ? {delete:{}} : {}),
          close: {},
          list: {},
          resume: {},
        },
      },
      agentInfo: {
        name: "fixture-acp-agent",
        title: "Fixture ACP Agent",
        version: "1.0.0",
      },
      authMethods: [],
      protocolVersion: 1,
    });
    return;
  }

  const params = message.params ?? {};
  if (message.method === "session/new") {
    await newSession(params, message.method, message.id);
    return;
  }
  if (message.method === "session/load" || message.method === "session/resume") {
    await newSession(params, message.method, message.id);
    return;
  }
  if (message.method === "session/set_config_option") {
    const sessionId =
      typeof params.sessionId === "string" ? params.sessionId : "";
    const session = sessions.get(sessionId);
    const value = typeof params.value === "string" ? params.value : "";
    if (!session || !["fixture-native-default", "dynamic-alpha", "dynamic-beta"].includes(value)) {
      fail(message.id, -32602, "Invalid model");
      return;
    }
    session.model = value;
    log({ sessionId, type: "set-config", value });
    respond(message.id, { configOptions: configOptions(session.model) });
    return;
  }
  if (message.method === "session/prompt") {
    await prompt(message.id, params);
    return;
  }
  if (message.method === "session/cancel") {
    const sessionId =
      typeof params.sessionId === "string" ? params.sessionId : "";
    const session = sessions.get(sessionId);
    log({ sessionId, type: "cancel" });
    if (session?.pendingPromptId !== undefined) {
      session.cancelled = true;
      const promptId = session.pendingPromptId;
      session.pendingPromptId = undefined;
      respond(promptId, { stopReason: "cancelled" });
    }
    return;
  }
  if (message.method === "session/delete") {
    log({type:"delete",sessionId:params.sessionId});
    respond(message.id,{});
    return;
  }
  if (message.method === "session/close") {
    const sessionId =
      typeof params.sessionId === "string" ? params.sessionId : "";
    sessions.delete(sessionId);
    for (const close of mcpCleanup.get(sessionId) ?? []) close();
    mcpCleanup.delete(sessionId);
    log({ sessionId, type: "session/close" });
    respond(message.id, {});
    return;
  }
  if (message.method === "session/list") {
    respond(message.id, {
      sessions: [
        {
          cwd: params.cwd ?? process.cwd(),
          sessionId: "fixture-session-1",
          title: "Fixture session",
        },
      ],
    });
    return;
  }

  fail(message.id, -32601, `Unsupported method: ${message.method}`);
}

const input = readline.createInterface({ input: process.stdin });
input.on("line", (line: string) => {
  if (!line.trim()) {
    return;
  }
  try {
    void handle(JSON.parse(line) as RpcMessage);
  } catch (error) {
    log({ error: String(error), type: "parse-error" });
  }
});

if (process.argv.includes("--record-storage")) {
  log({type:"storage", args:process.argv.slice(2), directory:process.env.CODEBUDDY_CONFIG_DIR});
}
log({ pid: process.pid, type: "start" });
