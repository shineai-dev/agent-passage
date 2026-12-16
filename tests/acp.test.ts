import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import {
  createAcpAdapter,
  type AcpProcessCommand,
  type AcpStdioMcpServer,
} from "../src/adapters/acp.js";
import {
  createCodeBuddyAdapter,
  resolveCodeBuddyCommand,
} from "../src/adapters/codebuddy.js";
import {
  createDeepSeekHarnessAdapter,
  resolveDeepSeekHarnessCommand,
} from "../src/adapters/deepseek-harness.js";
import { createAgentPassage, type AgentEvent, type AgentToolSet } from "../src/index.js";
import { MemorySessionStore } from "../src/store/memory.js";

const fixturePath = fileURLToPath(
  new URL("./fixtures/acp-agent.ts", import.meta.url),
);
const mcpFixturePath = fileURLToPath(
  new URL("./fixtures/acp-mcp-server.ts", import.meta.url),
);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
});

async function temporaryWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agent passage acp "));
  temporaryDirectories.push(directory);
  return directory;
}

function fixtureCommand(logFile: string): AcpProcessCommand {
  return {
    args: [
      "--experimental-strip-types",
      fixturePath,
      `--log=${logFile}`,
    ],
    executable: process.execPath,
  };
}

function isolatedSdk(projectId: string) {
  return createAgentPassage({ autoDetect: false,
    directory: ".passage-test",
    projectId,
    store: new MemorySessionStore(),
  });
}

async function readLog(logFile: string): Promise<Record<string, unknown>[]> {
  try {
    return (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  message: string,
): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await delay(25);
  }
  throw new Error(message);
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const mcpServer: AcpStdioMcpServer = {
  args: ["--stdio"],
  command: process.execPath,
  env: [{ name: "FIXTURE_MCP", value: "enabled" }],
  name: "agent-passage-fixture",
};

describe("acpContract", () => {
  it.each([false,true])("checks delete capability before requesting session/delete (%s)", async enabled=>{
    const log = join(await temporaryWorkspace(),"delete.log");
    const base = fixtureCommand(log);
    const adapter = createAcpAdapter({kind:"fixture",command:{...base,args:[...base.args,...(enabled?["--allow-delete"]:[])]}});
    const connection = await adapter.connect({id:"test",kind:"fixture"});
    try {
      expect(await connection.deleteSession!("native")).toBe(enabled?"deleted":"unsupported");
      expect((await readLog(log)).filter(e=>e.type==="delete")).toEqual(enabled?[{type:"delete",sessionId:"native"}]:[]);
    } finally {await connection.close();}
  });
  it("registers as a fifth adapter and preserves text plus tool status on one session", async () => {
    const directory = await temporaryWorkspace();
    const logFile = join(directory, "events.log");
    const sdk = isolatedSdk(directory);
    const adapter = createAcpAdapter({
      command: fixtureCommand(logFile),
      kind: "team-acp",
    });

    try {
      const connection = await adapter.connect({
        id: "team-local",
        kind: "team-acp",
      });
      await expect(connection.inspect()).resolves.toMatchObject({
        agentVersion: "1.0.0",
        listSessions: true,
        mcp: "session",
        readHistory: true,
        restore: true,
      });
      await connection.close();

      sdk.registerAgent(adapter);
      sdk.registerConnection({ id: "team-local", kind: "team-acp" });
      const session = await sdk.openSession({
        connection: "team-local",
        id: "interview-team",
        mcpServers: [mcpServer],
        workspace: directory,
      });

      const events: unknown[] = [];
      const result = await session.send("hello", {
        async onEvent(event) {
          events.push(event);
        },
      });

      expect(result.text).toBe("Hello from fixture");
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: "pending",
            type: "tool-status",
          }),
          expect.objectContaining({
            status: "in_progress",
            type: "tool-status",
          }),
          expect.objectContaining({
            status: "completed",
            type: "tool-status",
          }),
        ]),
      );

      const log = await readLog(logFile);
      const opened = log.find((entry) => entry.type === "session/new");
      expect(opened).toMatchObject({
        cwd: directory,
        mcpServers: [
          {
            args: ["--stdio"],
            command: process.execPath,
            env: [{ name: "FIXTURE_MCP", value: "enabled" }],
            name: "agent-passage-fixture",
          },
        ],
      });
    } finally {
      await sdk.close();
    }
  });

  it("closes the inspecting process while initialize is pending", async () => {
    const directory = await temporaryWorkspace();
    const log = join(directory, "inspect.log");
    const command = fixtureCommand(log);
    const adapter = createAcpAdapter({
      command: { ...command, args: [...(command.args ?? []), "--stall-initialize"] },
      kind: "fixture",
    });
    const connection = await adapter.connect({ id: "inspect", kind: "fixture" });
    const inspection = expect(connection.inspect()).rejects.toThrow();
    try {
      await waitFor(async () => (await readLog(log)).some(e => e.type === "initialize"), "initialize");
      const start = (await readLog(log)).find(e => e.type === "start");
      await connection.close();
      await inspection;
      expect(typeof start?.pid).toBe("number");
      expect(processExists(Number(start?.pid))).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("reads legacy models and honors a later empty config update", async () => {
    const directory = await temporaryWorkspace();
    const log = join(directory, "legacy.log");
    const command = fixtureCommand(log);
    const adapter = createAcpAdapter({
      command: { ...command, args: [...(command.args ?? []), "--legacy-models"] },
      kind: "fixture",
    });
    const connection = await adapter.connect({ id: "legacy", kind: "fixture" });
    try {
      const session = await connection.open({ workspace: directory });
      expect(await session.listModels?.()).toEqual({
        status: "available", source: "session", currentModelId: "old",
        models: [{ id: "old", name: "Older model" }],
      });
      for await (const event of session.run(
        { message: "clear model options", requestId: "clear-options" }, {}, new AbortController().signal,
      )) {
        expect(event.type).toBe("turn-end");
      }
      expect(await session.listModels?.()).toEqual({ status: "unsupported", models: [] });
      expect((await readLog(log)).filter(e => e.type === "session/new")).toHaveLength(1);
    } finally {
      await connection.close();
    }
  });

  it("uses dynamic model option IDs and preserves the native default", async () => {
    const directory = await temporaryWorkspace();
    const logFile = join(directory, "models.log");
    const adapter = createAcpAdapter({
      command: fixtureCommand(logFile),
      kind: "model-acp",
    });
    const connection = await adapter.connect({
      id: "models",
      kind: "model-acp",
    });

    try {
      const nativeDefault = await connection.open({ workspace: directory });
      expect(nativeDefault.effective.model).toBe("fixture-native-default");

      const selected = await connection.open({
        model: "dynamic-beta",
        workspace: directory,
      });
      expect(selected.effective.model).toBe("dynamic-beta");
      expect(await selected.listModels?.()).toEqual({
        status: "available",
        source: "session",
        currentModelId: "dynamic-beta",
        models: [
          { id: "fixture-native-default", name: "Native default" },
          { id: "dynamic-alpha", name: "Dynamic Alpha" },
          { id: "dynamic-beta", name: "Dynamic Beta" },
        ],
      });

      await expect(
        connection.open({ model: "not-advertised", workspace: directory }),
      ).rejects.toThrow(/model/i);

      await nativeDefault.close();
      await selected.close();

      const setConfig = (await readLog(logFile)).filter(
        (entry) => entry.type === "set-config",
      );
      expect(setConfig).toEqual([
        expect.objectContaining({ value: "dynamic-beta" }),
      ]);
    } finally {
      await connection.close();
    }
  });

  it("discovers only the MCP and runtime tools visible to each session", async () => {
    const directory = await temporaryWorkspace();
    const logFile = join(directory, "visibility.log");
    const sdk = isolatedSdk(directory);
    sdk.registerAgent(
      createAcpAdapter({
        command: {
          ...fixtureCommand(logFile),
          env: { ACP_FIXTURE_DISCOVER_MCP: "1" },
        },
        kind: "visibility-acp",
        supportedAccess: ["read-write"],
      }),
    );
    sdk.registerConnection({
      id: "visibility",
      kind: "visibility-acp",
    });

    const source = (name: string, tool: string): AcpStdioMcpServer => ({
      args: ["--experimental-strip-types", mcpFixturePath],
      command: process.execPath,
      env: [{ name: "MCP_FIXTURE_TOOL_NAMES", value: tool }],
      name,
    });
    const tools = {
      blue: { name: "blue_project", execute: () => "blue" },
      red: { name: "red_project", execute: () => "red" },
    };

    try {
      const red = await sdk.openSession({
        access: "read-write",
        connection: "visibility",
        id: "red-session",
        mcpServers: [source("red-source", "red_external")],
        tools: { project: [tools.red] },
        workspace: directory,
      });
      await red.send("red turn");

      const blue = await sdk.openSession({
        access: "read-write",
        connection: "visibility",
        id: "blue-session",
        mcpServers: [source("blue-source", "blue_external")],
        tools: { project: [tools.blue] },
        workspace: directory,
      });
      await blue.send("blue turn");

      const log = await readLog(logFile);
      const catalogs = log.filter(
        (entry) => entry.type === "mcp-catalog",
      );
      const catalogTools = (name: string) =>
        catalogs
          .filter((entry) => entry.name === name)
          .map((entry) => entry.tools);
      expect(catalogTools("red-source")).toEqual([["red_external"]]);
      expect(catalogTools("blue-source")).toEqual([["blue_external"]]);
      expect(catalogTools("agent-passage")).toEqual([
        ["red_project"],
        ["blue_project"],
      ]);
    } finally {
      await sdk.close();
    }
  });

  it("reports the deferred CodeBuddy MCP name to the host for a one-time decision", async () => {
    const workspace = await temporaryWorkspace();
    const adapter = createCodeBuddyAdapter({ command: fixtureCommand(join(workspace, "deferred.log")) });
    const connection = await adapter.connect({ id: "cb", kind: adapter.kind });
    try {
      const session = await connection.open({ workspace });
      let seen: string | undefined;
      const events = await collect(session.run(
        { message: "deferred permission", requestId: "deferred" },
        { requestPermission(request) {
          seen = request.toolName;
          return seen === "mcp__agent-passage__get_receipt" ? "allow" : "deny";
        } },
        new AbortController().signal,
      ));
      expect(seen).toBe("mcp__agent-passage__get_receipt");
      expect(textOf(events)).toBe("permission allowed");
    } finally {
      await connection.close();
    }
  });

  it("denies permission by default, forwards an allow, and leaves the session usable", async () => {
    const directory = await temporaryWorkspace();
    const logFile = join(directory, "permissions.log");
    const adapter = createAcpAdapter({
      command: fixtureCommand(logFile),
      kind: "permission-acp",
    });
    const connection = await adapter.connect({
      id: "permission",
      kind: "permission-acp",
    });

    try {
      const session = await connection.open({ workspace: directory });
      const denied = await collect(
        session.run(
          { message: "permission denied", requestId: "deny" },
          {},
          new AbortController().signal,
        ),
      );
      expect(textOf(denied)).toBe("permission denied");

      const allowed = await collect(
        session.run(
          { message: "permission allowed", requestId: "allow" },
          {
            async requestPermission(request) {
              expect(request).toMatchObject({
                toolName: "lookup_fixture",
              });
              return "allow";
            },
          },
          new AbortController().signal,
        ),
      );
      expect(textOf(allowed)).toBe("permission allowed");

      const after = await collect(
        session.run(
          { message: "hello again", requestId: "after-permission" },
          {},
          new AbortController().signal,
        ),
      );
      expect(textOf(after)).toBe("Hello from fixture");

      expect(
        (await readLog(logFile)).filter(
          (entry) => entry.type === "permission-response",
        ),
      ).toMatchObject([
        { outcome: { optionId: "reject-once", outcome: "selected" } },
        { outcome: { optionId: "allow-once", outcome: "selected" } },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("sends ACP cancellation, ends the old turn, and accepts a later turn", async () => {
    const directory = await temporaryWorkspace();
    const logFile = join(directory, "cancel.log");
    const adapter = createAcpAdapter({
      command: fixtureCommand(logFile),
      kind: "cancel-acp",
    });
    const connection = await adapter.connect({
      id: "cancel",
      kind: "cancel-acp",
    });

    try {
      const session = await connection.open({ workspace: directory });
      const controller = new AbortController();
      const cancelled = (async () => {
        for await (const event of session.run(
          { message: "cancel this", requestId: "cancel-me" },
          {},
          controller.signal,
        )) {
          if (event.type === "text-delta" && event.text === "working") {
            controller.abort(new Error("fixture cancellation"));
          }
        }
      })();

      await expect(cancelled).rejects.toThrow("fixture cancellation");

      const next = await collect(
        session.run(
          { message: "hello after recovery", requestId: "after-cancel" },
          {},
          new AbortController().signal,
        ),
      );
      expect(textOf(next)).toBe("Hello from fixture");
      const log = await readLog(logFile);
      expect(log).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "cancel" }),
          expect.objectContaining({ method: "session/resume" }),
        ]),
      );
    } finally {
      await connection.close();
    }
  });

  it("restores with resume, lists sessions, and replays history through load", async () => {
    const directory = await temporaryWorkspace();
    const logFile = join(directory, "restore.log");
    const adapter = createAcpAdapter({
      command: fixtureCommand(logFile),
      kind: "restore-acp",
    });
    const connection = await adapter.connect({
      id: "restore",
      kind: "restore-acp",
    });

    try {
      const restored = await connection.restore("saved-session", {
        mcpServers: [mcpServer],
        workspace: directory,
      });
      expect(restored.id).toBe("saved-session");

      const answer = await collect(
        restored.run(
          { message: "hello restored", requestId: "restored-turn" },
          {},
          new AbortController().signal,
        ),
      );
      expect(textOf(answer)).toBe("Hello from fixture");

      await expect(connection.listSessions?.()).resolves.toEqual([
        expect.objectContaining({ id: "fixture-session-1" }),
      ]);

      const history = await connection.readHistory?.("saved-session");
      expect(history?.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            text: "Earlier question",
            type: "history-message",
          }),
          expect.objectContaining({
            role: "assistant",
            text: "Earlier answer",
            type: "history-message",
          }),
        ]),
      );
    } finally {
      await connection.close();
    }
  });

  it("maps native compaction and final-text fallback without treating them as deltas", async () => {
    const directory = await temporaryWorkspace();
    const adapter = createAcpAdapter({
      command: fixtureCommand(join(directory, "events.log")),
      kind: "events-acp",
    });
    const connection = await adapter.connect({
      id: "events",
      kind: "events-acp",
    });

    try {
      const session = await connection.open({ workspace: directory });
      const compacted = await collect(
        session.run(
          { message: "native compaction", requestId: "compact" },
          {},
          new AbortController().signal,
        ),
      );
      expect(
        compacted.some(
          (event) =>
            (event as Record<string, unknown>).type === "native-compaction" &&
            (event as Record<string, unknown>).summary === "Fixture summary",
        ),
      ).toBe(true);
      expect(textOf(compacted)).toBe("compacted answer");
      expect(
        compacted.some(
          (event) =>
            (event as Record<string, unknown>).type === "turn-end",
        ),
      ).toBe(true);

      const fallback = await collect(
        session.run(
          { message: "final fallback", requestId: "final" },
          {},
          new AbortController().signal,
        ),
      );
      expect(
        fallback.some(
          (event) =>
            (event as Record<string, unknown>).type === "final-text" &&
            (event as Record<string, unknown>).text === "Only final text",
        ),
      ).toBe(true);
      expect(
        fallback.some(
          (event) =>
            (event as Record<string, unknown>).type === "turn-end",
        ),
      ).toBe(true);
      expect(
        fallback.some(
          (event) =>
            event &&
            typeof event === "object" &&
            (event as Record<string, unknown>).type === "text-delta",
        ),
      ).toBe(false);
      expect(textOf(fallback)).toBe("");
    } finally {
      await connection.close();
    }
  });

  it("frames prior text and tool messages without exposing storage metadata", async () => {
    const directory = await temporaryWorkspace();
    const logFile = join(directory, "history.log");
    const adapter = createAcpAdapter({
      command: fixtureCommand(logFile),
      kind: "history-acp",
    });
    const connection = await adapter.connect({
      id: "history",
      kind: "history-acp",
    });

    try {
      const session = await connection.open({ workspace: directory });
      await collect(
        session.run(
          {
            history: [
              {
                createdAt: "2026-12-04T00:00:00.000Z",
                id: "user-message-secret",
                role: "user",
                sequence: 1,
                text: "prior question",
                turn: 1,
              },
              {
                createdAt: "2026-12-04T00:00:01.000Z",
                id: "tool-message-secret",
                role: "tool",
                sequence: 2,
                text: '{"fixture":"data"}',
                turn: 1,
              },
              {
                createdAt: "2026-12-04T00:00:02.000Z",
                id: "assistant-message-secret",
                role: "assistant",
                sequence: 3,
                text: "prior answer",
                turn: 1,
              },
            ],
            message: "history framing",
            requestId: "history-turn",
          },
          {},
          new AbortController().signal,
        ),
      );

      const prompt = (await readLog(logFile)).find(
        (entry) => entry.type === "prompt",
      )?.text;
      expect(prompt).toBe(
        [
          "User: prior question",
          'Tool result: {"fixture":"data"}',
          "Assistant: prior answer",
          "User: history framing",
        ].join("\n\n"),
      );
      expect(prompt).not.toContain("user-message-secret");
      expect(prompt).not.toContain("tool-message-secret");
      expect(prompt).not.toContain("assistant-message-secret");
      expect(prompt).not.toContain("2026-12-04");
    } finally {
      await connection.close();
    }
  });

  it("fails closed for explicit unsupported access and MCP policies", async () => {
    const directory = await temporaryWorkspace();
    const adapter = createAcpAdapter({
      command: fixtureCommand(join(directory, "policy.log")),
      kind: "policy-acp",
    });
    const connection = await adapter.connect({
      id: "policy",
      kind: "policy-acp",
    });

    try {
      await expect(
        connection.open({ access: "read-only", workspace: directory }),
      ).rejects.toThrow(/access|policy/i);

      await expect(
        connection.open({
          mcpServers: [
            {
              headers: [],
              name: "remote",
              type: "http",
              url: "https://example.invalid/mcp",
            },
          ],
          workspace: directory,
        }),
      ).rejects.toThrow(/stdio|MCP/i);
    } finally {
      await connection.close();
    }
  });

  it("accepts injected commands in both built-in factories", async () => {
    const directory = await temporaryWorkspace();
    const codeBuddy = createCodeBuddyAdapter({
      command: fixtureCommand(join(directory, "codebuddy.log")),
    });
    const harness = createDeepSeekHarnessAdapter({
      command: fixtureCommand(join(directory, "harness.log")),
    });

    expect(codeBuddy.kind).toBe("codebuddy");
    expect(harness.kind).toBe("deepseek-harness");
    await expect(
      codeBuddy.connect({ id: "cb", kind: "codebuddy" }).then((connection) =>
        connection.inspect().finally(() => connection.close()),
      ),
    ).resolves.toMatchObject({ mcp: "session" });
    await expect(
      harness.connect({ id: "dsh", kind: "deepseek-harness" }).then((connection) =>
        connection.inspect().finally(() => connection.close()),
      ),
    ).resolves.toMatchObject({ mcp: "session" });
  });

  it("resolves Windows command shims and the DSH desktop host without a shell", async () => {
    const directory = await temporaryWorkspace();
    const shimDirectory = join(directory, "CodeBuddy Program");
    const codeBuddyScript = join(shimDirectory, "bin", "codebuddy");
    // Simulate Windows PATH lookup without requiring the host Node to be named node.exe.
    const nodeDirectory = join(directory, "Node Runtime");
    const nodeExecutable = join(nodeDirectory, "node.exe");
    await mkdir(nodeDirectory);
    await writeFile(nodeExecutable, "");
    await mkdir(join(shimDirectory, "bin"), { recursive: true });
    await writeFile(codeBuddyScript, "");
    await writeFile(
      join(shimDirectory, "codebuddy.cmd"),
      [
        "@echo off",
        `"%~dp0\\node.exe" "%~dp0\\${join("bin", "codebuddy")}" --acp %*`,
      ].join("\r\n"),
    );

    await expect(
      resolveCodeBuddyCommand({
        env: {
          PATH: [shimDirectory, nodeDirectory].join(";"),
        },
        platform: "win32",
      }),
    ).resolves.toEqual({
      args: [codeBuddyScript, "--acp"],
      executable: nodeExecutable,
    });

    const localAppData = join(directory, "local app data");
    const applicationRoot = join(
      localAppData,
      "Programs",
      "DeepSeek Harness",
    );
    const binDirectory = join(
      applicationRoot,
      "resources",
      "runtime",
      "cli",
      "bin",
    );
    const archive = join(applicationRoot, "resources", "app.asar");
    await mkdir(binDirectory, { recursive: true });
    await mkdir(archive, { recursive: true });
    await writeFile(join(applicationRoot, "DeepSeek Harness.exe"), "");
    await writeFile(
      join(binDirectory, "dsh.cmd"),
      "@set ELECTRON_RUN_AS_NODE=1\r\n",
    );

    await expect(
      resolveDeepSeekHarnessCommand({
        env: { LOCALAPPDATA: localAppData, PATH: "" },
        platform: "win32",
      }),
    ).resolves.toEqual({
      args: [
        "--expose-internals",
        join(
          archive,
          "dsh",
          "node_modules",
          "@deepseek-ai",
          "dsh-desktop-host",
          "lib",
          "cli.js",
        ),
        "acp",
      ],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      executable: join(applicationRoot, "DeepSeek Harness.exe"),
    });
  });

  it("shuts down a real child launched through a path containing spaces", async () => {
    const directory = await temporaryWorkspace();
    const spacedDirectory = join(directory, "program files with spaces");
    const script = join(spacedDirectory, "acp agent fixture.ts");
    const logFile = join(directory, "shutdown.log");
    await mkdir(spacedDirectory, { recursive: true });
    await writeFile(script, await readFile(fixturePath));

    const sdk = isolatedSdk(directory);
    sdk.registerAgent(
      createAcpAdapter({
        command: {
          args: [
            "--experimental-strip-types",
            script,
            `--log=${logFile}`,
          ],
          executable: process.execPath,
        },
        kind: "spaced-acp",
      }),
    );
    sdk.registerConnection({ id: "spaced", kind: "spaced-acp" });
    const session = await sdk.openSession({
      connection: "spaced",
      id: "spaced-session",
      workspace: spacedDirectory,
    });
    await session.send("hello");

    const start = (await readLog(logFile)).findLast(
      (entry) => entry.type === "start",
    );
    expect(start).toBeDefined();
    const pid = Number(start?.pid);
    expect(pid).toBeGreaterThan(0);
    await appendFile(logFile, "");
    expect(processExists(pid)).toBe(true);

    await sdk.close();
    await waitFor(
      () => !processExists(pid),
      `ACP child process ${pid} was still running after shutdown`,
    );
  });
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<unknown[]> {
  const values: unknown[] = [];
  for await (const event of events) {
    values.push(event);
  }
  return values;
}

function textOf(events: readonly unknown[]): string {
  return events
    .filter(
      (event): event is { text: string; type: "text-delta" } =>
        Boolean(
          event &&
            typeof event === "object" &&
            (event as Record<string, unknown>).type === "text-delta" &&
            typeof (event as Record<string, unknown>).text === "string",
        ),
    )
    .map((event) => event.text)
    .join("");
}
