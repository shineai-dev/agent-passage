import { expect, it, vi } from "vitest";

import {
  createPiAdapter,
  PiAdapterError,
} from "../src/api/pi.js";
import type {
  AgentConnection,
  NativeSession,
  NativeTurn,
  TurnHost,
} from "../src/adapters/types.js";
import {
  startModelServer,
  type ModelReply,
  type ModelServer,
} from "./fixtures/model-server.js";

it("nativeToolRoundTrip keeps the Pi call id and executes only native calls", async () => {
  const server = await startModelServer([
    {
      kind: "tool-calls",
      calls: [
        {
          id: "call-score-7",
          name: "lookup_score",
          arguments: "{\"candidateId\":\"candidate-7\"}",
        },
      ],
    },
    {
      kind: "text",
      chunks: ["{\"tool_calls\":", "\"ignored\"}"],
    },
  ]);
  const connection = await connectMock(server, "pi-tool-round-trip");
  const session = await connection.open({
    workspace: "C:/workspace",
    access: "read-only",
  });
  const executions: unknown[] = [];

  const result = await drain(
    session,
    { message: "Score candidate seven.", requestId: "request-tool" },
    {
      directTools: {
        definitions: [
          {
            name: "lookup_score",
            description: "Read a candidate score.",
            inputSchema: {
              type: "object",
              additionalProperties: false,
              required: ["candidateId"],
              properties: { candidateId: { type: "string" } },
            },
          },
        ],
        async execute(callId, name, argumentsValue, signal) {
          expect(signal.aborted).toBe(false);
          executions.push({ callId, name, argumentsValue });
          return { score: 7 };
        },
      },
    },
  );

  expect(result.text).toBe("{\"tool_calls\":\"ignored\"}");
  expect(result.events).toEqual([
    expect.objectContaining({ type: "tool-status", toolCallId: "call-score-7", status: "in_progress" }),
    expect.objectContaining({ type: "tool-status", toolCallId: "call-score-7", status: "completed" }),
    { type: "text-delta", text: "{\"tool_calls\":" },
    { type: "text-delta", text: "\"ignored\"}" },
    { type: "turn-end", stopReason: "stop" },
  ]);
  expect(executions).toEqual([
    {
      callId: "call-score-7",
      name: "lookup_score",
      argumentsValue: { candidateId: "candidate-7" },
    },
  ]);
  expect(server.requests).toHaveLength(2);
  expect(server.requests[0]?.headers.authorization).toBe(
    "Bearer fixture-secret",
  );
  expect(server.requests[1]?.body.messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: "assistant",
        tool_calls: [
          expect.objectContaining({
            id: "call-score-7",
            function: expect.objectContaining({ name: "lookup_score" }),
          }),
        ],
      }),
      expect.objectContaining({
        role: "tool",
        tool_call_id: "call-score-7",
        content: "{\"score\":7}",
      }),
    ]),
  );

  await session.close();
  await connection.close();
  await server.close();
});

it("replays the supplied effective history and replaces stale local turns", async () => {
  const server = await startModelServer([
    { kind: "text", chunks: ["first api answer"] },
    { kind: "text", chunks: ["continued api answer"] },
    { kind: "text", chunks: ["compacted api answer"] },
  ]);
  const connection = await connectMock(server, "pi-history");
  const session = await connection.open({ access: "read-only" });

  await drain(
    session,
    { message: "first question", requestId: "request-1" },
    {},
  );
  await drain(
    session,
    {
      message: "continue after Agent A",
      requestId: "request-2",
      history: [
        message("m1", "user", "agent A question", 1),
        message("m2", "assistant", "agent A answer", 2),
        message("m3", "system", "compaction summary", 3),
        message("m4", "user", "retained question", 4),
        message("m5", "assistant", "retained answer", 5),
      ],
    },
    {},
  );
  await drain(
    session,
    {
      message: "continue after compaction",
      requestId: "request-3",
      history: [
        message("m6", "system", "replacement compaction summary", 6),
        message("m7", "user", "new retained question", 7),
      ],
    },
    {},
  );

  const switchedHistory = JSON.stringify(server.requests[1]?.body.messages);
  expect(switchedHistory).toContain("agent A question");
  expect(switchedHistory).toContain("agent A answer");
  expect(switchedHistory).toContain("compaction summary");
  expect(switchedHistory).toContain("retained question");
  expect(switchedHistory).toContain("retained answer");
  expect(switchedHistory).toContain("continue after Agent A");
  expect(switchedHistory).not.toContain("first api answer");

  const compactedHistory = JSON.stringify(server.requests[2]?.body.messages);
  expect(compactedHistory).toContain("replacement compaction summary");
  expect(compactedHistory).toContain("new retained question");
  expect(compactedHistory).toContain("continue after compaction");
  expect(compactedHistory).not.toContain("agent A answer");
  expect(compactedHistory).not.toContain("continued api answer");

  await session.close();
  await connection.close();
  await server.close();
});

it("returns tool validation errors to Pi without executing the callback", async () => {
  const server = await startModelServer([
    {
      kind: "tool-calls",
      calls: [
        {
          id: "call-invalid",
          name: "lookup_score",
          arguments: "{}",
        },
      ],
    },
    { kind: "text", chunks: ["I could not score that candidate."] },
  ]);
  const connection = await connectMock(server, "pi-validation");
  const session = await connection.open({ access: "read-only" });
  let executions = 0;

  await drain(
    session,
    { message: "Find a missing score.", requestId: "request-invalid" },
    {
      directTools: {
        definitions: [
          {
            name: "lookup_score",
            description: "Read a candidate score.",
            inputSchema: {
              type: "object",
              additionalProperties: false,
              required: ["candidateId"],
              properties: { candidateId: { type: "string" } },
            },
          },
        ],
        async execute() {
          executions += 1;
          return 7;
        },
      },
    },
  );

  expect(executions).toBe(0);
  expect(server.requests[1]?.body.messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: "tool",
        tool_call_id: "call-invalid",
        content: expect.stringContaining("candidateId"),
      }),
    ]),
  );

  await session.close();
  await connection.close();
  await server.close();
});

it("rejects malformed native tool calls before executing the host callback", async () => {
  const server = await startModelServer([
    {
      kind: "tool-calls",
      calls: [
        {
          name: "lookup_score",
          arguments: "{\"candidateId\":\"candidate-7\"}",
        },
      ],
    },
  ]);
  const connection = await connectMock(server, "pi-malformed");
  const session = await connection.open({ access: "read-only" });
  let executions = 0;

  await expect(
    drain(
      session,
      { message: "Score candidate seven.", requestId: "request-malformed" },
      {
        directTools: {
          definitions: [
            {
              name: "lookup_score",
              description: "Read a candidate score.",
              inputSchema: { type: "object" },
            },
          ],
          async execute() {
            executions += 1;
            return 7;
          },
        },
      },
    ),
  ).rejects.toMatchObject<Partial<PiAdapterError>>({
    code: "invalid-response",
  });

  expect(executions).toBe(0);
  expect(server.requests).toHaveLength(1);

  await session.close();
  await connection.close();
  await server.close();
});

it("does not start a continuation after cancellation during tool execution", async () => {
  const server = await startModelServer([
    {
      kind: "tool-calls",
      calls: [
        {
          id: "call-abort",
          name: "lookup_score",
          arguments: "{\"candidateId\":\"candidate-7\"}",
        },
      ],
    },
  ]);
  const connection = await connectMock(server, "pi-abort");
  const session = await connection.open({ access: "read-only" });
  const controller = new AbortController();
  let executions = 0;

  await expect(
    drain(
      session,
      { message: "Score candidate seven.", requestId: "request-abort" },
      {
        directTools: {
          definitions: [
            {
              name: "lookup_score",
              description: "Read a candidate score.",
              inputSchema: { type: "object" },
            },
          ],
          async execute(_callId, _name, _argumentsValue, signal) {
            executions += 1;
            expect(signal).toBe(controller.signal);
            controller.abort();
          },
        },
      },
      controller.signal,
    ),
  ).rejects.toMatchObject({ name: "AbortError" });

  expect(executions).toBe(1);
  expect(server.requests).toHaveLength(1);

  await session.close();
  await connection.close();
  await server.close();
});

it("selects built-in and custom providers without exposing credentials", async () => {
  const adapter = createPiAdapter();
  expect(adapter.kind).toBe("pi");
  const builtIn = await adapter.connect({
    id: "pi-built-in",
    kind: "pi",
    provider: "deepseek",
    model: "deepseek-flash",
    apiKey: "built-in-secret",
  });
  const builtInSession = await builtIn.open({
    workspace: "C:/workspace",
    access: "read-only",
  });

  expect(await adapter.connect({
    id: "pi-inspect",
    kind: "pi",
    provider: "deepseek",
    model: "deepseek-flash",
  }).then((connection) => connection.inspect())).toMatchObject({
    modelSelection: "configurable",
    mcp: "none",
    restore: false,
    listSessions: false,
    readHistory: false,
  });
  expect(builtInSession.effective).toMatchObject({
    provider: "deepseek",
    model: "deepseek-flash",
    api: "openai-completions",
    access: "read-only",
    historyReplay: true,
    nativeTools: true,
  });
  expect(JSON.stringify(builtInSession.effective)).not.toContain(
    "built-in-secret",
  );

  const server = await startModelServer([{ kind: "text", chunks: ["custom"] }]);
  const previousKey = process.env.PI_FIXTURE_API_KEY;
  process.env.PI_FIXTURE_API_KEY = "environment-secret";
  try {
    const custom = await adapter.connect({
      id: "pi-custom",
      kind: "pi",
      provider: "local-endpoint",
      model: "fixture-model",
      protocol: "openai-completions",
      endpoint: server.baseUrl,
      apiKeyEnv: "PI_FIXTURE_API_KEY",
    });
    const customSession = await custom.open({ access: "read-only" });
    expect(customSession.effective).toMatchObject({
      provider: "local-endpoint",
      model: "fixture-model",
      api: "openai-completions",
      historyReplay: true,
      nativeTools: true,
    });
    await drain(
      customSession,
      { message: "custom request", requestId: "request-custom" },
      {},
    );
    expect(server.requests[0]?.headers.authorization).toBe(
      "Bearer environment-secret",
    );
    expect(JSON.stringify(customSession.effective)).not.toContain(
      "environment-secret",
    );
    await customSession.close();
    await custom.close();
  } finally {
    if (previousKey === undefined) {
      delete process.env.PI_FIXTURE_API_KEY;
    } else {
      process.env.PI_FIXTURE_API_KEY = previousKey;
    }
    await server.close();
  }

  await builtInSession.close();
  await builtIn.close();
});

it("lists the built-in Pi catalog without credentials or inference", async () => {
  const previousKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const connection = await createPiAdapter().connect({
    id: "pi-catalog",
    kind: "pi",
    provider: "deepseek",
    model: "deepseek-flash",
  });

  try {
    expect(await connection.listModels()).toEqual({
      status: "available",
      source: "catalog",
      defaultModelId: "deepseek-flash",
      models: [
        {
          id: "deepseek-flash",
          name: "DeepSeek V4.1 Flash",
          contextWindow: 1_000_000,
          maxOutputTokens: 384_000,
        },
        {
          id: "deepseek-v4-pro",
          name: "DeepSeek V4 Pro",
          contextWindow: 1_000_000,
          maxOutputTokens: 384_000,
        },
      ],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
    if (previousKey === undefined) {
      delete process.env.DEEPSEEK_API_KEY;
    } else {
      process.env.DEEPSEEK_API_KEY = previousKey;
    }
    await connection.close();
  }
});

it("lists a configured custom Pi model without credentials or requests", async () => {
  const server = await startModelServer([]);
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const connection = await createPiAdapter().connect({
    id: "pi-configured-catalog",
    kind: "pi",
    provider: "local-endpoint",
    model: "fixture-model",
    protocol: "openai-completions",
    endpoint: server.baseUrl,
    contextWindow: 16_384,
    maxTokens: 2_048,
  });

  try {
    expect(await connection.listModels()).toEqual({
      status: "available",
      source: "configured",
      defaultModelId: "fixture-model",
      models: [
        {
          id: "fixture-model",
          name: "fixture-model",
          contextWindow: 16_384,
          maxOutputTokens: 2_048,
        },
      ],
    });
    expect(server.requests).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
    await connection.close();
    await server.close();
  }
});

async function connectMock(
  server: ModelServer,
  id: string,
): Promise<AgentConnection> {
  return createPiAdapter().connect({
    id,
    kind: "pi",
    provider: "fixture-provider",
    model: "fixture-model",
    api: "openai-completions",
    baseUrl: server.baseUrl,
    apiKey: "fixture-secret",
    contextWindow: 32_768,
    maxTokens: 4_096,
  });
}

async function drain(
  session: NativeSession,
  turn: NativeTurn,
  host: TurnHost,
  signal = new AbortController().signal,
): Promise<{ events: readonly unknown[]; text: string }> {
  const events: unknown[] = [];
  let text = "";
  for await (const event of session.run(turn, host, signal)) {
    events.push(event);
    if (event.type === "text-delta") {
      text += event.text;
    }
  }
  return { events, text };
}

function message(
  id: string,
  role: "system" | "user" | "assistant",
  text: string,
  sequence: number,
) {
  return {
    id,
    role,
    text,
    sequence,
    turn: Math.ceil(sequence / 2),
    createdAt: "2026-12-03T00:00:00.000Z",
  };
}
