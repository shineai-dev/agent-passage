import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CodexAdapterError,
  createCodexAdapter,
  type CodexAgentConnection,
} from "../src/adapters/codex.js";

import { bindCodexSection } from "../src/adapters/codex-section.js";

const fixture = resolve("tests/fixtures/codex-app-server.ts");
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
});

async function fixtureContext(
  options: Record<string, unknown> = {},
): Promise<{
  config: Record<string, unknown>;
  stateFile: string;
}> {
  const directory = await mkdtemp(resolve(tmpdir(), "codex-adapter-"));
  temporaryDirectories.push(directory);
  const stateFile = resolve(directory, "state.json");
  return {
    stateFile,
    config: {
      command: process.execPath,
      args: [fixture],
      env: {
        CODEX_FIXTURE_OPTIONS: JSON.stringify({ ...options, stateFile }),
      },
      toolListChanged: false,
    },
  };
}

function lookupTool() {
  return {
    name: "lookup_score",
    description: "Read a candidate score.",
    inputSchema: { type: "object" },
    execute: async () => 7,
  };
}

function readonlyMcpServer() {
  return {
    name: "passage",
    command: process.execPath,
    args: ["mcp-server.js"],
  };
}

function readonlyToolDefinition() {
  return {
    name: "lookup_score",
    description: "Read a candidate score.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  };
}

describe("codexThreadContract", () => {
  it("initializes a fresh connection before reading native thread history", async () => {
    const { config } = await fixtureContext({ skipDelta: true });
    const adapter = createCodexAdapter();
    const writer = (await adapter.connect({
      id: "codex-history-writer",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;
    const session = await writer.open({
      workspace: resolve("tests"),
      access: "read-only",
    });
    for await (const _event of session.run(
      { message: "history marker", requestId: "request-history" },
      {},
      new AbortController().signal,
    )) {
      // Drain the turn.
    }
    const sessionId = session.id;

    const reader = (await adapter.connect({
      id: "codex-history-reader",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;
    try {
      const transcript = await reader.readHistory(sessionId);

      expect(transcript.events).toEqual([
        {
          type: "history-message",
          role: "user",
          text: "history marker",
        },
        { type: "history-message", role: "assistant", text: "answer:turn-1" },
      ]);
      expect(reader.diagnostics().methods).toEqual([
        "initialize",
        "thread/read",
      ]);
    } finally {
      await reader.close();
      await session.close();
      await writer.close();
    }
  });

  it("maps threads and turns, keeps early notifications, refreshes MCP, restores, filters reads and interrupts", async () => {
    const { config, stateFile } = await fixtureContext({
      emitContextCompaction: true,
      emitToolStatus: true,
      mcpToolsAfterRefresh: [readonlyToolDefinition()],
      notifyBeforeTurnResponse: true,
    });
    const adapter = createCodexAdapter();
    let connection = (await adapter.connect({
      id: "codex-local",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;

    const capabilities = await connection.inspect();
    expect(capabilities).toMatchObject({
      accessModes: ["read-only", "read-write"],
      modelSelection: "dynamic",
      mcp: "session",
      mcpReadOnlyEnforcement: "annotations.readOnlyHint",
      mcpScope: "thread",
      restore: true,
      listSessions: true,
      readHistory: true,
      toolListChanged: false,
    });
    expect(capabilities.diagnostics).toMatchObject({
      version: "codex-cli 0.173.0-alpha.4.1 fixture",
      toolListChanged: false,
    });

    const openOptions = {
      workspace: resolve("tests"),
      access: "read-only" as const,
      model: "fixture-model",
      managedBinding: true,
      tools: { project: [lookupTool()] },
      mcpServers: [readonlyMcpServer()],
    };
    const session = await connection.open(openOptions);

    expect(session.id).toBe("thread-1");
    expect(session.effective).toMatchObject({
      access: "read-only",
      model: "fixture-model",
      workspace: resolve("tests"),
      sandbox: "read-only",
      approvalPolicy: "never",
    });

    const events = [];
    for await (const event of session.run(
      {
        message: "first turn",
        requestId: "request-1",
        history: [
          { role: "user", content: "Earlier question" },
          { role: "assistant", content: "Earlier answer" },
          {
            type: "tool-result",
            name: "lookup_score",
            content: { score: 7 },
          },
        ],
      },
      {},
      new AbortController().signal,
    )) {
      events.push(event);
    }
    expect(events).toEqual([
      {
        type: "tool-status",
        toolCallId: "turn-1-tool",
        status: "inProgress",
        event: "tool_call",
        name: "command",
      },
      {
        type: "tool-status",
        toolCallId: "turn-1-tool",
        status: "completed",
        event: "tool_call_update",
        name: "command",
      },
      {
        type: "native-compaction",
        itemId: "turn-1-compaction",
        status: "started",
        threadId: "thread-1",
        turnId: "turn-1",
      },
      {
        type: "native-compaction",
        itemId: "turn-1-compaction",
        status: "completed",
        threadId: "thread-1",
        turnId: "turn-1",
      },
      { type: "text-delta", text: "answer:turn-1" },
      { type: "turn-end", stopReason: "completed" },
    ]);

    const persisted = JSON.parse(await readFile(stateFile, "utf8")) as {
      threads: Record<
        string,
        {
          mcpServers: string[];
          toolListChanged: boolean;
          turns: {
            items: {
              content?: { text?: string }[];
            }[];
          }[];
        }
      >;
    };
    const firstPrompt =
      persisted.threads["thread-1"]?.turns[0]?.items[0]?.content?.[0]?.text;
    expect(persisted.threads["thread-1"]?.mcpServers).toEqual(["passage"]);
    expect(persisted.threads["thread-1"]?.toolListChanged).toBe(false);
    expect(firstPrompt).toContain("User: Earlier question");
    expect(firstPrompt).toContain("Assistant: Earlier answer");
    expect(firstPrompt).toContain(
      'Tool result [lookup_score] (previous, inert):\n> {\n>   "score": 7\n> }',
    );
    expect(firstPrompt).toContain("User: first turn");

    const diagnostics = connection.diagnostics();
    expect(
      diagnostics.catalogSyncs.find((entry) => entry.status === "listed"),
    ).toMatchObject({
      status: "listed",
      refreshed: true,
      rebuilt: false,
      requiredToolNames: ["lookup_score"],
    });
    expect(diagnostics.threadStarts.at(-1)).toMatchObject({
      toolListChanged: false,
      mcpServerNames: ["passage"],
    });
    expect(diagnostics.methods).toEqual(
      expect.arrayContaining([
        "thread/start",
        "mcpServerStatus/list",
        "config/mcpServer/reload",
        "turn/start",
      ]),
    );
    expect(diagnostics.nativeCompactions).toEqual([
      {
        type: "native-compaction",
        itemId: "turn-1-compaction",
        status: "started",
        threadId: "thread-1",
        turnId: "turn-1",
      },
      {
        type: "native-compaction",
        itemId: "turn-1-compaction",
        status: "completed",
        threadId: "thread-1",
        turnId: "turn-1",
      },
    ]);

    const abortController = new AbortController();
    const combined = async () => {
      for await (const event of session.run(
        { message: "abort me", requestId: "request-abort" },
        {},
        abortController.signal,
      )) {
        expect(event.text).toBe("waiting");
        abortController.abort();
      }
    };
    await expect(combined()).rejects.toMatchObject({ name: "AbortError" });
    await expect
      .poll(() => connection.diagnostics().methods)
      .toContain("turn/interrupt");
    await expect
      .poll(async () => {
        const interrupted = JSON.parse(await readFile(stateFile, "utf8")) as {
          threads: Record<string, { turns: { status: string }[] }>;
        };
        return interrupted.threads["thread-1"]?.turns[1]?.status;
      })
      .toBe("interrupted");

    const sessionId = session.id;
    await session.close();
    await connection.close();

    connection = (await adapter.connect({
      id: "codex-local",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;
    const restored = await connection.restore(sessionId, openOptions);
    expect(restored.id).toBe(sessionId);

    const sessions = await connection.listSessions();
    expect(sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: sessionId,
          workspace: resolve("tests"),
          model: "fixture-model",
        }),
      ]),
    );
    const transcript = await connection.readHistory(sessionId);
    expect(transcript.events).toEqual([
      {
        type: "history-message",
        role: "user",
        text: expect.stringContaining("User: first turn"),
      },
      { type: "history-message", role: "assistant", text: "answer:turn-1" },
      { type: "history-message", role: "user", text: "abort me" },
    ]);
    expect(JSON.stringify(transcript)).not.toContain("write-file");
    expect(connection.diagnostics().methods).toEqual(
      expect.arrayContaining(["thread/resume", "thread/read"]),
    );
    expect(connection.diagnostics().methods).not.toContain("thread/turns/list");
    expect(stateFile).toContain("state.json");

    await connection.close();
  });

  it("matches namespace-qualified MCP tools to managed binding definitions", async () => {
    const { config } = await fixtureContext({
      mcpTools: [
        {
          ...readonlyToolDefinition(),
          name: "mcp__passage__lookup_score",
        },
      ],
    });
    const adapter = createCodexAdapter();
    const connection = (await adapter.connect({
      id: "codex-namespaced",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;

    const session = await connection.open({
      workspace: resolve("tests"),
      access: "read-only",
      managedBinding: true,
      tools: { project: [lookupTool()] },
      mcpServers: [readonlyMcpServer()],
    });

    expect(connection.diagnostics().catalogSyncs.at(-1)).toMatchObject({
      requiredToolNames: ["lookup_score"],
      status: "listed",
      refreshed: false,
      rebuilt: false,
    });
    expect(session.effective.access).toBe("read-only");

    await connection.close();
  });

  it("polls the v2 MCP status until discovery completes", async () => {
    const { config } = await fixtureContext({
      mcpReadyAfterStatusCalls: 4,
      mcpTools: [readonlyToolDefinition()],
    });
    const adapter = createCodexAdapter();
    const connection = (await adapter.connect({
      id: "codex-delayed-discovery",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;

    const session = await connection.open({
      workspace: resolve("tests"),
      access: "read-only",
      managedBinding: true,
      tools: { project: [lookupTool()] },
      mcpServers: [readonlyMcpServer()],
    });

    expect(session.id).toBe("thread-1");
    expect(connection.diagnostics().catalogSyncs.at(-1)).toMatchObject({
      status: "listed",
      refreshed: true,
      rebuilt: false,
    });

    await connection.close();
  });

  it("rebuilds a thread when a disabled change notification leaves an empty MCP catalog", async () => {
    const { config } = await fixtureContext({
      mcpToolsAfterRebuild: [readonlyToolDefinition()],
    });
    const adapter = createCodexAdapter({ requestTimeoutMs: 150 });
    const connection = (await adapter.connect({
      id: "codex-rebuild",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;
    const session = await connection.open({
      workspace: resolve("tests"),
      access: "read-only",
      tools: { project: [lookupTool()] },
      mcpServers: [readonlyMcpServer()],
    });

    expect(session.id).toBe("thread-2");
    expect(connection.diagnostics().catalogSyncs.at(-1)).toMatchObject({
      status: "listed",
      refreshed: true,
      rebuilt: true,
    });
    expect(connection.diagnostics().threadStarts).toHaveLength(2);

    await connection.close();
  });

  it("starts rebuilt-thread MCP discovery by configured server name", async () => {
    const { config } = await fixtureContext({
      mcpRequireNamedStatus: true,
      mcpToolsAfterRebuild: [readonlyToolDefinition()],
    });
    const adapter = createCodexAdapter({ requestTimeoutMs: 150 });
    const connection = (await adapter.connect({
      id: "codex-named-rebuild",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;

    const session = await connection.open({
      workspace: resolve("tests"),
      access: "read-only",
      managedBinding: true,
      tools: { project: [lookupTool()] },
      mcpServers: [readonlyMcpServer()],
    });

    expect(session.id).toBe("thread-2");
    expect(connection.diagnostics().catalogSyncs.at(-1)).toMatchObject({
      status: "listed",
      refreshed: true,
      rebuilt: true,
    });

    await connection.close();
  });

  it("uses the completed agent message as fallback text when no delta was observed", async () => {
    const { config } = await fixtureContext({ skipDelta: true });
    const adapter = createCodexAdapter();
    const connection = (await adapter.connect({
      id: "codex-fallback",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;
    const session = await connection.open({
      workspace: resolve("tests"),
      access: "read-only",
    });
    const events = [];

    for await (const event of session.run(
      { message: "fallback", requestId: "request-fallback" },
      {},
      new AbortController().signal,
    )) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: "text-delta", text: "answer:turn-1" },
      { type: "turn-end", stopReason: "completed" },
    ]);

    await connection.close();
  });
});

describe("Codex access and approval policy", () => {
  it("requests host approval for a writable turn and sends the native decision", async () => {
    const { config } = await fixtureContext({ requestApproval: true });
    const adapter = createCodexAdapter();
    const connection = (await adapter.connect({
      id: "codex-write",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;
    const session = await connection.open({
      workspace: resolve("tests"),
      access: "read-write",
    });
    const requests: unknown[] = [];

    for await (const _event of session.run(
      { message: "ask", requestId: "request-permission" },
      {
        async requestPermission(request) {
          requests.push(request);
          return "allow";
        },
      },
      new AbortController().signal,
    )) {
      // Drain the turn.
    }

    expect(requests).toEqual([
      expect.objectContaining({
        toolName: "item/commandExecution/requestApproval",
        reason: "fixture approval",
      }),
    ]);
    await expect
      .poll(() => connection.diagnostics().serverResponses)
      .toEqual([
      expect.objectContaining({
        method: "item/commandExecution/requestApproval",
        response: { decision: "accept" },
      }),
      ]);

    await connection.close();
  });

  it("denies read-only approvals without consulting the host", async () => {
    const { config } = await fixtureContext({ requestApproval: true });
    const adapter = createCodexAdapter();
    const connection = (await adapter.connect({
      id: "codex-readonly",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;
    const session = await connection.open({
      workspace: resolve("tests"),
      access: "read-only",
    });
    let permissionCalls = 0;

    for await (const _event of session.run(
      { message: "ask", requestId: "request-denied" },
      {
        async requestPermission() {
          permissionCalls += 1;
          return "allow";
        },
      },
      new AbortController().signal,
    )) {
      // Drain the turn.
    }

    expect(permissionCalls).toBe(0);
    await expect
      .poll(() => connection.diagnostics().serverResponses)
      .toEqual([
      expect.objectContaining({
        method: "item/commandExecution/requestApproval",
        response: { decision: "decline" },
      }),
      ]);

    await connection.close();
  });

  it("rejects read-only when MCP tools do not declare read-only annotations", async () => {
    const { config } = await fixtureContext({
      mcpTools: [
        {
          name: "lookup_score",
          description: "Unannotated tool.",
          inputSchema: { type: "object" },
        },
      ],
    });
    const adapter = createCodexAdapter();
    const connection = (await adapter.connect({
      id: "codex-policy",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;

    await expect(
      connection.open({
        workspace: resolve("tests"),
        access: "read-only",
        tools: { project: [lookupTool()] },
        mcpServers: [readonlyMcpServer()],
      }),
    ).rejects.toMatchObject<CodexAdapterError>({
      code: "access_not_enforced",
    });

    await connection.close();
  });

  it("does not accept a non-connected MCP runtime as verified discovery", async () => {
    const { config } = await fixtureContext({
      mcpRuntimeStatus: "notStarted",
      mcpTools: [readonlyToolDefinition()],
    });
    const adapter = createCodexAdapter({ requestTimeoutMs: 150 });
    const connection = (await adapter.connect({
      id: "codex-unverified",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;

    await expect(
      connection.open({
        workspace: resolve("tests"),
        access: "read-only",
        managedBinding: true,
        tools: { project: [lookupTool()] },
        mcpServers: [readonlyMcpServer()],
      }),
    ).rejects.toMatchObject<CodexAdapterError>({
      code: "tool_catalog_unavailable",
    });

    await connection.close();
  });

  it("rejects a thread whose negotiated sandbox weakens the requested access", async () => {
    const { config } = await fixtureContext({ mismatchedSandbox: true });
    const adapter = createCodexAdapter();
    const connection = (await adapter.connect({
      id: "codex-sandbox",
      kind: "codex",
      ...config,
    })) as CodexAgentConnection;

    await expect(
      connection.open({
        workspace: resolve("tests"),
        access: "read-only",
      }),
    ).rejects.toMatchObject<CodexAdapterError>({
      code: "access_not_enforced",
    });

    await connection.close();
  });
});
it("binds grouped threads by ID on start and again after restart", async () => {
  const { config, stateFile } = await fixtureContext();
  const directory = resolve(stateFile, "..");
  const workspace = resolve("tests");
  const connect = () => createCodexAdapter().connect({
    id: "grouped", kind: "codex", ...config,
    nativeSessions: { mode: "grouped", directory, groupName: "AgentPassage" },
  });
  const first = await connect();
  const state = async () => JSON.parse(await readFile(stateFile, "utf8"));
  let id: string;
  try {
    const thread = await first.open({ workspace });
    id = thread.id;
    expect((await state()).threads[id]).toMatchObject({ sectionId: "owned-1", cwd: workspace });
    await thread.close();
  } finally {
    await first.close();
  }
  const second = await connect();
  try {
    const restored = await second.restore!(id, { workspace });
    expect((await state()).threads[id].moves).toBe(2);
    await restored.close();
    const another = await second.open({ workspace });
    expect((await state()).threads[another.id].sectionId).toBe("owned-1");
    await another.close();
  } finally {
    await second.close();
  }
});

it("rejects grouped opens and releases the writer when move fails", async () => {
  const { config, stateFile } = await fixtureContext({ rejectMove: true });
  const connection = await createCodexAdapter().connect({
    id: "grouped", kind: "codex", ...config,
    nativeSessions: { mode: "grouped", directory: resolve(stateFile, ".."), groupName: "AgentPassage" },
  });
  try {
    await expect(connection.open({})).rejects.toThrow(/move/i);
    expect(JSON.parse(await readFile(stateFile, "utf8")).activeWriterId).toBeNull();
  } finally {
    await connection.close();
  }
});

it("serializes concurrent grouped creators and replaces a deleted section only after a complete list", async () => {
  const { stateFile } = await fixtureContext();
  const directory = resolve(stateFile, "..");
  const sections = new Map<string, string>([["user", "AgentPassage"]]);
  const moves: unknown[] = [];
  let created = 0;
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const creating = new Promise<void>(resolve => { entered = resolve; });
  let broken: "cursor" | "list" | undefined;
  const request = async (method: string, params: Record<string, unknown>) => {
    if (method === "threadSection/create") {
      entered();
      await waiting;
      const id = String(++created);
      sections.set(id, String(params.name));
      return { section: { id, name: params.name } };
    }
    if (method === "threadSection/list") {
      if (broken === "list") throw new Error("unavailable");
      if (broken === "cursor") return { data: [], nextCursor: "again" };
      return { data: Array.from(sections, ([id, name]) => ({ id, name })) };
    }
    expect(method).toBe("thread/section/move");
    moves.push(params.sectionId);
    return {};
  };
  const bind = (thread: string) => bindCodexSection(directory, "AgentPassage", thread, request);
  const first = bind("first");
  await creating;
  const second = bind("second");
  release();
  await Promise.all([first, second]);
  sections.delete("1");
  broken = "cursor";
  await expect(bind("third")).rejects.toThrow(/cursor/);
  broken = "list";
  await expect(bind("third")).rejects.toThrow(/unavailable/);
  expect(created).toBe(1);
  broken = undefined;
  await bind("third");
  expect(moves).toEqual(["1", "1", "2"]);
});
