import { describe, expect, it, vi } from "vitest";
import { agyPromptCatalog, createAgyAdapter } from "../src/adapters/agy.js";

describe("agyPromptCatalog", () => {
  it("captures the catalog for each prompt and relists after notification", async () => {
    let available = ["first"];
    const list = vi.fn(async () => available);
    const catalog = agyPromptCatalog({ list, restore: vi.fn(), rebuild: vi.fn() });
    const old = await catalog.forPrompt();
    available.push("second");
    catalog.changed();
    expect(await catalog.forPrompt()).toEqual(["first", "second"]);
    expect(old).toEqual(["first"]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("restores discovery, then rebuilds on restore failure, without replaying a turn", async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error("list")).mockResolvedValue(["new"]);
    const restore = vi.fn().mockRejectedValue(new Error("restore"));
    const rebuild = vi.fn();
    const catalog = agyPromptCatalog({list, restore, rebuild});
    expect(await catalog.forPrompt()).toEqual(["new"]);
    expect(restore).toHaveBeenCalledOnce();
    expect(rebuild).toHaveBeenCalledOnce();
  });
  it("creates a session MCP adapter", () => {
    expect(createAgyAdapter().kind).toBe("agy");
  });
});

it.runIf(process.env.AGENT_PASSAGE_LIVE_AGY === "1")("runs agy with a changing stdio catalog and cancels", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const workspace = await mkdtemp(join(tmpdir(), "agy-prompt-"));
  const log = join(workspace, "probe.jsonl");
  const records = async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const adapter = createAgyAdapter({defaultWorkspace: workspace, requestTimeoutMs: 90000});
  const connection = await adapter.connect({id: "probe", kind: "agy"});
  try {
    const session = await connection.open({workspace, mcpServers: [{
      name: "probe", command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/agy-agent.ts", import.meta.url)), log],
    }]});
    const prompt = async (message: string, signal = new AbortController().signal) => {
      let text = "";
      for await (const event of session.run({message, requestId: crypto.randomUUID()}, {
        requestPermission: request => /(?:^|[^a-z0-9])probe_(first|second)(?:$|[^a-z0-9])/i.test([request.toolName, request.reason].join(" ")) ? "allow" : "deny",
      }, signal)) {
        if (event.type === "text-delta" || event.type === "final-text") text += event.text;
      }
      return text;
    };
    await expect.poll(records).toContainEqual({listed: ["probe_first"]});
    expect(await prompt("Reply only PROBE_OK. Do not use tools.")).toContain("PROBE_OK");
    for (const name of ["probe_first", "probe_second"]) {
      const reply = await prompt(`Use the MCP server named probe to invoke its ${name} tool with an empty object exactly once. Return only the synthetic value it gives you. Never use filesystem or shell tools.`);
      const calls = (await records()).filter(entry => entry.called === name);
      expect(calls, name).toHaveLength(1);
      expect(reply).toContain(calls[0].value);
    }
    expect(await records()).toContainEqual({listed: ["probe_first", "probe_second"]});
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("probe cancelled")), 300);
    try {
      await expect(prompt("Write a long poem without tools.", controller.signal)).rejects.toThrow("probe cancelled");
    } finally { clearTimeout(timer); }
  } finally {
    await connection.close();
    await rm(workspace, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});
  }
}, 210000);

it("keeps catalog recovery ahead of ACP prompt dispatch", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const workspace = await mkdtemp(join(tmpdir(), "agy-recovery-"));
  const log = join(workspace, "acp.jsonl");
  const list = vi.fn().mockRejectedValueOnce(new Error("list failed")).mockResolvedValue(["probe"]);
  const rebuild = vi.fn().mockRejectedValueOnce(new Error("rebuild failed"));
  const catalog = agyPromptCatalog({ list, restore: vi.fn().mockRejectedValue(new Error("restore failed")), rebuild });
  const adapter = createAgyAdapter({
    defaultWorkspace: workspace,
    command: {executable: process.execPath, args: [
      fileURLToPath(new URL("./fixtures/acp-agent.ts", import.meta.url)), "--log=" + log,
    ]},
    catalogForSession: () => catalog,
  });
  const connection = await adapter.connect({id: "test", kind: "agy"});
  try {
    const session = await connection.open({workspace});
    const run = async () => {
      for await (const _ of session.run({message: "hello", requestId: "test"}, {}, new AbortController().signal)) {
        // Consume the complete turn.
      }
    };
    await expect(run()).rejects.toThrow("rebuild failed");
    await run();
    const rows = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(rows.filter(row => row.type === "prompt")).toHaveLength(1);
  } finally {
    await connection.close();
    await rm(workspace, {recursive: true, force: true, maxRetries: 5});
  }
});
