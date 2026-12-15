import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { resolve } from "node:path";
import { mkdtemp, appendFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { createAgentPassage, type AcpStdioMcpServer } from "../src/index.js";
import { openMcpHost } from "../src/mcp/host.js";

const definition = {
  name: "append",
  description: "Append",
  inputSchema: { type: "object" },
};
async function setup(
  execute: (args: Record<string, unknown>) => Promise<unknown>,
  id = "A",
) {
  const host = await openMcpHost({
    identity: { projectId: "p", sessionId: "s", requestId: id },
    catalogId: "one",
    tools: [definition],
    entry: resolve("src/mcp/stdio.ts"),
    pageSize: 1,
    validate: (_name, args) => typeof args.key === "string",
    authorize: () => "allow",
    execute: (_name, args) => execute(args),
  });
  host.beginTurn();
  return host;
}
interface ClientEndpoint {
  launch: { command: string; args: readonly string[]; env: Record<string, string> };
}

async function client(host: ClientEndpoint) {
  const { command, args, env } = host.launch;
  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let id = 0;
  const next = async () => JSON.parse((await lines.next()).value!);
  function send(method: string, params = {}) {
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n",
    );
  }
  send("initialize", { protocolVersion: "2025-06-18" });
  expect((await next()).result.capabilities.tools.listChanged).toBe(true);
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  return { child, send, next };
}
it("lateCallAndRelist", async () => {
  let writes = 0;
  const a = await setup(async () => ++writes);
  const b = await setup(async () => ++writes, "B");
  try {
    const old = await client(a);
    old.send("tools/list");
    expect((await old.next()).result.tools).toEqual([definition]);
    await a.waitListed(1000);
    a.publish("two", [definition, { ...definition, name: "second" }]);
    expect((await old.next()).method).toBe("notifications/tools/list_changed");
    await expect(a.waitListed(15)).rejects.toThrow("two");
    old.send("tools/list");
    const cursor = (await old.next()).result.nextCursor;
    await expect(a.waitListed(15)).rejects.toThrow("two");
    a.publish("three", [definition]);
    await old.next();
    old.send("tools/list", { cursor });
    expect((await old.next()).error).toBeDefined();
    old.send("tools/list");
    await old.next();
    await a.waitListed(1000);
    const fresh = await client(b);
    a.cancel();
    old.send("tools/call", { name: "append", arguments: { key: "late" } });
    fresh.send("tools/call", { name: "append", arguments: { key: "valid" } });
    expect((await fresh.next()).result.content[0].text).toBe("1");
    expect(writes).toBe(1);
  } finally {
    await a.close();
    await b.close();
  }
});
it("recovers a lost MCP receipt through the SDK journal without repeating the append", async () => {
  const dir = await mkdtemp(resolve(tmpdir(), "mcp-receipt-"));
  const file = resolve(dir, "records");
  const database = resolve(dir, "session.sqlite");
  let notifyAppend!: () => void;
  let releaseWriter!: () => void;
  const appended = new Promise<void>((resolve) => { notifyAppend = resolve; });
  const writerCanReturn = new Promise<void>((resolve) => { releaseWriter = resolve; });
  const sdk = createAgentPassage({ autoDetect: false,
    directory: ".passage-test",
    store: database,
    connections: [{ id: "test", kind: "receipt-client" }],
    operations: { key: () => "op-42" },
    tools: { project: [{
      ...definition,
      async execute() {
        await appendFile(file, "operation\n");
        notifyAppend();
        await writerCanReturn;
        return "recorded";
      },
    }] },
  });
  sdk.registerAgent({
    kind: "receipt-client",
    async connect() {
      return {
        async inspect() { return { mcp: "session" }; },
        async open(options) {
          const descriptor = options.mcpServers![0] as AcpStdioMcpServer;
          const endpoint = { launch: {
            command: descriptor.command,
            args: [...descriptor.args ?? []],
            env: Object.fromEntries(descriptor.env!.map(({ name, value }) => [name, value])),
          } };
          let transport = await client(endpoint);
          transport.send("tools/list");
          await transport.next();
          return {
            id: "receipt-native",
            effective: { access: "read-write" as const },
            async *run() {
              const params = { name: "append", arguments: {} };
              transport.send("tools/call", params);
              await appended;
              const exited = once(transport.child, "exit");
              transport.child.kill();
              await exited;
              releaseWriter();
              await expect.poll(async () =>
                (await session.debug.inspect()).toolExecutions[0]?.status
              ).toBe("completed");
              transport = await client(endpoint);
              transport.send("tools/list");
              await transport.next();
              transport.send("tools/call", params);
              const reply = await transport.next();
              yield { type: "text-delta" as const, text: reply.result.content[0].text };
            },
            async close() { transport.child.stdin.end(); },
          };
        },
        async close() {},
      };
    },
  });
  const session = await sdk.openSession({ id: "s", connection: "test", access: "read-write" });
  try {
    expect((await session.send("append once")).text).toBe("recorded");
    await sdk.close();
    const reopened = createAgentPassage({ autoDetect: false, directory: ".passage-test", store: database, connections: [{ id: "p", kind: "pi", provider: "openai", model: "gpt-4o-mini" }] });
    try {
      const handle = await reopened.openSession({ id: "s", connection: "p" });
      const { toolExecutions } = await handle.debug.inspect();
      expect(toolExecutions).toHaveLength(1);
      expect(toolExecutions[0]).toMatchObject({ key: "op-42", status: "completed", result: "recorded" });
    } finally { await reopened.close(); }
    expect(await readFile(file, "utf8")).toBe("operation\n");
  } finally {
    releaseWriter();
    await sdk.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 15000);
it("reuses the initialized process only across a proven terminal barrier", async () => {
  const host = await setup(async () => "A");
  try {
    const cli = await client(host);
    host.finishSuccessfulTurn("A");
    cli.send("tools/call", { name: "append", arguments: { key: "idle" } });
    expect((await cli.next()).error).toBeDefined();
    host.beginTurn({
      identity: { projectId: "p", sessionId: "s", requestId: "B" },
      validate: () => true,
      authorize: () => "allow",
      execute: (_name, _args, ctx) => ctx.requestId,
    });
    cli.send("tools/call", { name: "append", arguments: { key: "next" } });
    expect((await cli.next()).result.content[0].text).toBe("B");
    host.cancel();
    expect(() => host.beginTurn({} as never)).toThrow();
  } finally {
    await host.close();
  }
});
it("rejects delayed receipts from an older publication or connection", async () => {
  const { DirectorySync } = await import("../src/mcp/sync.js");
  const dir = new DirectorySync("one", [definition], 1);
  dir.page(undefined).delivered!();
  const delayed = dir.receipt("listed");
  dir.publish("two", [definition]);
  const second = dir.receipt("listed");
  dir.publish("one", [definition]);
  delayed();
  await expect(dir.waitListed(5)).rejects.toThrow("one");
  dir.page(undefined).delivered!();
  second();
  expect(dir.state.lastListedCatalogId).toBe("one");
  const oldConnection = dir.receipt("listed");
  dir.reconnect();
  oldConnection();
  await expect(dir.waitListed(5)).rejects.toThrow("one");
});
it("revokes a pending permission before a late allow can execute", async () => {
  let allow!: (decision: "allow") => void;
  let asked = false;
  let executions = 0;
  const host = await openMcpHost({
    identity: { projectId: "p", sessionId: "s", requestId: "A" },
    tools: [definition],
    catalogId: "one",
    entry: resolve("src/mcp/stdio.ts"),
    validate: () => true,
    authorize: () =>
      new Promise((resolve) => {
        allow = resolve;
        asked = true;
      }),
    execute: () => ++executions,
  });
  host.beginTurn();
  try {
    const cli = await client(host);
    cli.send("tools/call", { name: "append", arguments: { key: "late" } });
    await expect.poll(() => asked).toBe(true);
    expect(() => host.finishSuccessfulTurn("A")).toThrow();
    host.cancel();
    allow("allow");
    await new Promise((resolve) => setImmediate(resolve));
    expect(executions).toBe(0);
  } finally {
    await host.close();
  }
});
it("allows startup discovery but refuses execution before the first prompt", async () => {
  const host = await openMcpHost({
    identity: { projectId: "p", sessionId: "s", requestId: "A" },
    tools: [definition],
    catalogId: "one",
    entry: resolve("src/mcp/stdio.ts"),
    validate: () => true,
    authorize: () => "allow",
    execute: () => "active",
  });
  try {
    const cli = await client(host);
    cli.send("tools/list");
    expect((await cli.next()).result.tools).toEqual([definition]);
    await host.waitListed(1000);
    cli.send("tools/call", { name: "append" });
    expect((await cli.next()).error?.message).toMatch(/active turn/);
    host.beginTurn();
    cli.send("tools/call", { name: "append" });
    expect((await cli.next()).result.content[0].text).toBe("active");
  } finally {
    await host.close();
  }
});
it("returns structured tool output and tool execution errors to MCP clients", async () => {
  const host = await openMcpHost({
    identity: { projectId: "p", sessionId: "s", requestId: "A" },
    tools: [{ ...definition, outputSchema: { type: "object" } }],
    catalogId: "one",
    entry: resolve("src/mcp/stdio.ts"),
    validate: () => true,
    authorize: () => "allow",
    execute: (_name, args) => {
      if (args.fail) throw new Error("append unavailable");
      return { recorded: true };
    },
  });
  try {
    host.beginTurn();
    const cli = await client(host);
    cli.send("tools/call", { name: "append", arguments: {} });
    expect((await cli.next()).result.structuredContent).toEqual({
      recorded: true,
    });
    cli.send("tools/call", { name: "append", arguments: { fail: true } });
    expect((await cli.next()).result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "append unavailable" }],
    });
  } finally {
    await host.close();
  }
});
it("denies invalid input and missing permission handlers before execution", async () => {
  let executed = 0;
  const host = await openMcpHost({
    identity: { projectId: "p", sessionId: "s", requestId: "A" },
    tools: [definition],
    catalogId: "one",
    entry: resolve("src/mcp/stdio.ts"),
    validate: (_name, args) => typeof args.key === "string",
    execute: () => ++executed,
  });
  try {
    host.beginTurn();
    const cli = await client(host);
    cli.send("tools/call", { name: "append", arguments: { key: 42 } });
    expect((await cli.next()).error.message).toMatch(/arguments/);
    cli.send("tools/call", { name: "append", arguments: { key: "valid" } });
    expect((await cli.next()).error.message).toMatch(/Permission denied/);
    expect(executed).toBe(0);
  } finally {
    await host.close();
  }
});
