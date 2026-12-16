import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createAgentPassage, MemorySessionStore } from "../src/index.js";
import { startModelServer } from "./fixtures/model-server.js";
import * as passage from "../src/index.js";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
const npm =
  process.env.npm_execpath ??
  join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");

it("installedConsumer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-passage-install-"));
  const consumer = join(dir, "consumer");
  try {
    await mkdir(consumer);
    await writeFile(
      join(consumer, "package.json"),
      '{"private":true,"type":"module"}',
    );
    const invoke = (args: string[], cwd: string) =>
      run(process.execPath, [npm, ...args], { cwd, timeout: 300000 });
    await invoke(["run", "build"], process.cwd());
    const packed = await invoke(
      ["pack", "--json", "--pack-destination", dir],
      process.cwd(),
    );
    const tar = join(dir, JSON.parse(packed.stdout)[0].filename);
    await invoke(
      ["install", "--prefer-offline", "--no-audit", "--no-fund", tar],
      consumer,
    );
    for (const [file, translation] of [
      ["README.md", "README.zh-CN.md"],
      ["README.zh-CN.md", "README.md"],
    ] as const) {
      const readme = await readFile(join(consumer, "node_modules", "agent-passage", file), "utf8");
      expect(readme).toContain(`](${translation})`);
      const demo = readme.match(/```js\r?\n([\s\S]*?)```/)?.[1];
      if (!demo?.includes('kind: "echo"')) throw new Error(`Missing offline demo in ${file}`);
      await writeFile(join(consumer, "demo.mjs"), demo);
      await run(process.execPath, ["demo.mjs"], { cwd: consumer, timeout: 30000 });
      const guide = file.replace("README", "integration");
      expect(readme).toContain(`](docs/${guide})`);
      const body = await readFile(join(consumer, "node_modules", "agent-passage", "docs", guide), "utf8");
      const service = body.match(/```js\r?\n([\s\S]*?)```/)?.[1];
      if (!service) throw Error("Missing service example in " + guide);
      await writeFile(join(consumer, "service.mjs"), service);
      const result = await run(process.execPath, ["service.mjs", "--check"], {
        cwd: consumer, timeout: 30000, env: { ...process.env, PASSAGE_ROOT: join(consumer, "notes") },
      });
      expect(result.stdout).toContain("Local store OK");
    }
    await writeFile(join(consumer, "probe.mjs"), probe);
    await run(process.execPath, ["probe.mjs"], {
      cwd: consumer,
      timeout: 30000,
    });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}, 420000);

const probe = String.raw`
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { createAgentPassage, SqliteSessionStore, CODEX_KIND, CODEBUDDY_KIND, AGY_KIND, DEEPSEEK_HARNESS_KIND, PI_KIND } from "agent-passage";
let calls = 0;
const receipt = randomUUID();
let disposed = 0,
  disconnected = 0;
const tool = {
  name: "citation",
  description: "Read a line",
  inputSchema: { type: "object", properties: {} },
  execute() {
    calls++;
    return receipt;
  },
};
const config = {
  projectId: "consumer",
  store: "state.sqlite",
  connections: [{ id: "local", kind: "external" }],
  tools: { project: [tool] },
};
const sdk = createAgentPassage({ autoDetect: false, ...config, directory: ".agents" });
const adapter = {
  kind: "external",
  async connect() {
    return {
      async inspect() {
        return { mcp: "session" };
      },
      async open(options) {
        const launch = options.mcpServers?.[0];
        assert.ok(
          launch?.command,
          "public SDK must supply the default MCP stdio launch",
        );
        const env = Array.isArray(launch.env)
          ? Object.fromEntries(launch.env.map((x) => [x.name, x.value]))
          : launch.env;
        const child = spawn(launch.command, launch.args, {
          env: { ...process.env, ...env },
          stdio: ["pipe", "pipe", "inherit"],
        });
        const lines = createInterface({ input: child.stdout })[
          Symbol.asyncIterator
        ]();
        let id = 0;
        async function rpc(method, params) {
          child.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n",
          );
          while (true) {
            const line = await lines.next();
            assert.equal(line.done, false, "stdio bridge exited");
            const reply = JSON.parse(line.value);
            if (reply.id === id) {
              assert.ok(!reply.error, JSON.stringify(reply.error));
              return reply.result;
            }
          }
        }
        try {
          await rpc("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "consumer", version: "1" },
          });
          child.stdin.write(
            '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
          );
          const catalog = await rpc("tools/list", {});
          assert.deepEqual(
            catalog.tools.map((t) => t.name),
            ["citation"],
          );
          return {
            id: randomUUID(),
            effective: { workspace: options.workspace, access: options.access },
            async *run(turn, host, signal) {
              if (turn.message === "permission") {
                const decision = await host.requestPermission({
                  requestId: turn.requestId,
                  toolName: "fixture",
                });
                yield { type: "text-delta", text: decision };
                yield { type:"turn-end",stopReason:"end_turn" };
                return;
              }
              if (turn.message === "cancel") {
                yield { type: "text-delta", text: "started" };
                signal.throwIfAborted();
                return;
              }
              const result = await rpc("tools/call", {
                name: "citation",
                arguments: {},
              });
              yield { type: "text-delta", text: result.content[0].text };
              yield { type: "turn-end", stopReason: "end_turn" };
            },
            async close() {
              disposed++;
              child.stdin.end();
              child.kill();
            },
          };
        } catch (error) {
          child.kill();
          throw error;
        }
      },
      async close() {
        disconnected++;
      },
    };
  },
};
try {
  sdk.registerAgent(adapter);
  assert.deepEqual([CODEX_KIND, CODEBUDDY_KIND, AGY_KIND, DEEPSEEK_HARNESS_KIND, PI_KIND],
    ["codex", "codebuddy", "agy", "deepseek-harness", "pi"]);
  const inspected = await sdk.inspectConnection("local");
  assert.equal(inspected.kind, "external");
  assert.equal(inspected.connectionId, "local");
  assert.equal("name" in inspected, false);
  assert.equal(disconnected, 1, "inspection releases its own connection");
  const session = await sdk.openSession({
    id: "one",
    connection: "local",
    workspace: process.cwd(),
    access: "read-only",
  });
  const result = await session.send("Read the citation", {
    requestId: "first",
  });
  assert.ok(result.text.includes(receipt));
  assert.equal(
    (await session.send("permission", { onPermissionRequest: () => "deny" }))
      .text,
    "deny",
  );
  await assert.rejects(
    session.send("cancel", {
      onEvent(e) {
        if (e.type === "text-delta") session.cancel();
      },
    }),
    /abort|cancel/i,
  );
  assert.equal(calls, 1);
} finally {
  await sdk.close();
}
assert.ok(disposed > 0);
assert.equal(disconnected, 2);
const admin = createAgentPassage({directory:".agents",autoDetect:false,projectId:"maintenance",store:"state.sqlite"});
try {
  const temp = await admin.openSession({id:"one",connection:"codex"});
  await temp.close();
  assert.equal((await admin.getStorageStats()).sessionCount,1);
  assert.equal((await admin.deleteSession("one")).deleted,true);
  await admin.vacuum();
  assert.equal((await admin.getStorageStats()).sessionCount,0);
} finally { await admin.close(); }
const store = new SqliteSessionStore("state.sqlite");
try {
  const saved = await store.get({ projectId: "consumer", sessionId: "one" });
  assert.ok(
    saved.state.messages.some((m) => JSON.stringify(m).includes(receipt)),
  );
} finally {
  store.close();
}
`;

it("Document citation and interview JSON use one project tool invocation", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agent-passage-citation-"));
  const quote = randomUUID();
  const report = JSON.stringify({
    tool_calls: [{ name: "cite", arguments: {} }],
    score: 7,
  });
  const server = await startModelServer([
    {
      kind: "tool-calls",
      calls: [{ id: "call-1", name: "cite", arguments: '{"query":"target"}' }],
    },
    { kind: "text", chunks: ["notes.md:2"] },
    { kind: "text", chunks: [report] },
  ]);
  let calls = 0;
  const sdk = createAgentPassage({ autoDetect: false,
    directory: ".passage-test",
    store: new MemorySessionStore(),
    connections: [
      {
        id: "local",
        kind: "pi",
        provider: "fixture",
        api: "openai-completions",
        model: "fixture",
        baseUrl: server.baseUrl,
        apiKey: "local",
      },
    ],
    tools: {
      project: [
        {
          name: "cite",
          description: "Find a matching line in notes.md",
          inputSchema: {
            type: "object",
            required: ["query"],
            properties: { query: { type: "string" } },
          },
          async execute(input) {
            const {query} = input as {query: string};
            calls++;
            const lines = (
              await readFile(join(workspace, "notes.md"), "utf8")
            ).split("\n");
            const index = lines.findIndex((line) => line.includes(query));
            return { path: "notes.md", line: index + 1, quote: lines[index] };
          },
        },
      ],
    },
  });
  try {
    await writeFile(join(workspace, "notes.md"), "header\ntarget " + quote);
    const session = await sdk.openSession({
      id: "learn",
      connection: "local",
      workspace,
      access: "read-only",
    });
    expect((await session.send("Cite the target line")).text).toBe(
      "notes.md:2",
    );
    const delivered = server.requests[1]?.body.messages as {
      role: string;
      content: string;
    }[];
    const result = delivered.find((m) => m.role === "tool");
    expect(JSON.parse(result!.content)).toEqual({
      path: "notes.md",
      line: 2,
      quote: "target " + quote,
    });
    expect(
      (await session.send("Return the interview report as JSON")).text,
    ).toBe(report);
    expect(calls).toBe(1);
    expect(server.requests).toHaveLength(3);
  } finally {
    await sdk.close();
    await server.close();
    await rm(workspace, { recursive: true, force: true });
  }
}, 30000);

it("A to B to A and five post-compression wire inputs", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agent-passage-wire-"));
  const store = new MemorySessionStore();
  const key = { projectId: "matrix", sessionId: "business" };
  const server = await startModelServer([
    { kind: "text", chunks: ["pi-final"] },
  ]);
  const pi = {
    id: "pi",
    kind: "pi",
    model: "fixture",
    provider: "fixture",
    api: "openai-completions",
    baseUrl: server.baseUrl,
    apiKey: "local",
  };
  const sdk = createAgentPassage({ autoDetect: false,
    directory: ".passage-test",
    projectId: key.projectId,
    store,
    connections: [pi],
  });
  const paths = new Map<string, string>();
  const handles = new Map<string, passage.AgentSession>();
  const acpFixture = join(workspace, "acp-agent.ts");
  const command = (kind: string) => {
    const log = join(workspace, kind + ".jsonl");
    paths.set(kind, log);
    return {
      executable: process.execPath,
      args: [acpFixture, "--log=" + log],
    };
  };
  const codexState = join(workspace, "codex.json");
  const input = async (kind: string) => {
    if (kind === "pi")
      return JSON.stringify(server.requests.at(-1)?.body.messages);
    if (kind === "codex") {
      const state = JSON.parse(await readFile(codexState, "utf8"));
      const thread = Object.values(state.threads).at(-1) as {
        turns: { items: { type: string; content: unknown }[] }[];
      };
      return JSON.stringify(
        thread.turns.at(-1)?.items.find((item) => item.type === "userMessage")
          ?.content,
      );
    }
    const rows = (await readFile(paths.get(kind)!, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    return rows.filter((row) => row.type === "prompt").at(-1)?.text;
  };
  try {
    // The base fixture restarts its native ID counter in each process.
    const script = await readFile(resolve("tests/fixtures/acp-agent.ts"), "utf8");
    await writeFile(acpFixture, script.replace("let nextSessionId = 1;", "let nextSessionId = process.pid * 10000;"));
    const agents = [
      passage.createCodeBuddyAdapter({ command: command("codebuddy") }),
      passage.createDeepSeekHarnessAdapter({
        command: command("deepseek-harness"),
      }),
      passage.createCodexAdapter({
        command: process.execPath,
        args: [resolve("tests/fixtures/codex-app-server.ts")],
        env: {
          CODEX_FIXTURE_OPTIONS: JSON.stringify({ stateFile: codexState }),
        },
      }),
      passage.createAgyAdapter({ command: command("agy") }),
    ];
    for (const adapter of agents) {
      sdk.registerAgent({ ...adapter, kind: "fixture-" + adapter.kind });
      sdk.registerConnection({
        id: adapter.kind,
        kind: "fixture-" + adapter.kind,
      });
    }
    const send = async (kind: string, message: string) => {
      if (!handles.has(kind))
        handles.set(
          kind,
          await sdk.openSession({
            id: key.sessionId,
            connection: kind,
            workspace,
          }),
        );
      await handles.get(kind)!.send(message);
      return input(kind);
    };
    await send("codebuddy", "retain-before");
    await send("codebuddy", "obsolete-secret");
    const bindingA = async () => (await handles.get("codebuddy")!.debug.inspect()).bindings.find((binding) => binding.id === "codebuddy")!;
    const initialA = await bindingA();
    const switched = await send("deepseek-harness", "retain-after");
    expect(switched).toContain("retain-before");
    expect(switched).toContain("obsolete-secret");
    const back = await send("codebuddy", "back-on-A");
    expect(back).toContain("retain-after");
    const rebuiltA = await bindingA();
    expect(rebuiltA.nativeId).not.toBe(initialA.nativeId);
    expect(rebuiltA.reason).toBe("unverified-tail");
    expect(back).toContain("retain-before");
    expect(back).toContain("obsolete-secret");
    const state = (await store.get(key))!.state;
    const index = state.messages.findIndex((m) => m.text === "obsolete-secret");
    expect(index).toBeGreaterThan(0);
    await handles.get("codebuddy")!.compactContext({
      fromMessageId: state.messages[index]!.id,
      toMessageId: state.messages[index + 1]!.id,
      summary: "replacement-summary",
    });
    for (const kind of [
      "codebuddy",
      "deepseek-harness",
      "codex",
      "agy",
      "pi",
    ]) {
      const wire = await send(kind, "next-" + kind);
      expect(wire).toContain("retain-before");
      expect(wire).toContain("replacement-summary");
      expect(wire).toContain("retain-after");
      expect(wire).not.toContain("obsolete-secret");
    }
    expect((await store.get(key))!.state.toolExecutions).toHaveLength(0);
  } finally {
    await sdk.close();
    await server.close();
    await rm(workspace, { recursive: true, force: true });
  }
}, 60000);
