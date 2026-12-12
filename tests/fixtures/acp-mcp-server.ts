const readline = process.getBuiltinModule("node:readline");

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

const toolNames = (process.env.MCP_FIXTURE_TOOL_NAMES ?? "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);

function write(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

const input = readline.createInterface({ input: process.stdin });
input.on("line", (line: string) => {
  if (!line.trim()) {
    return;
  }
  const message = JSON.parse(line) as RpcMessage;
  if (message.id === undefined) {
    return;
  }

  if (message.method === "initialize") {
    write({
      id: message.id,
      result: {
        capabilities: {
          tools: { listChanged: false },
        },
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        serverInfo: {
          name: "acp-mcp-fixture",
          version: "1.0.0",
        },
      },
    });
    return;
  }

  if (message.method === "tools/list") {
    write({
      id: message.id,
      result: {
        tools: toolNames.map((name) => ({
          description: `Fixture tool ${name}`,
          inputSchema: { type: "object" },
          name,
        })),
      },
    });
    return;
  }

  write({
    error: {
      code: -32601,
      message: `Unsupported method: ${String(message.method)}`,
    },
    id: message.id,
  });
});
