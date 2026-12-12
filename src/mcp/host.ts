import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Socket, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { DirectorySync } from "./sync.js";
import {
  invoke,
  object,
  type Definition,
  type TurnCallbacks,
} from "./server.js";

export interface McpOptions extends TurnCallbacks {
  catalogId: string;
  tools: Definition[];
  pageSize?: number;
  entry?: string;
}
function activate(turn: TurnCallbacks, tools: Definition[]) {
  return {
    callbacks: { ...turn, identity: { ...turn.identity } },
    controller: new AbortController(),
    tools,
  };
}
export async function openMcpHost(options: McpOptions) {
  const directory = new DirectorySync(
    options.catalogId,
    options.tools,
    options.pageSize ?? 100,
  );
  const binding = { ...options.identity };
  let prepared: TurnCallbacks | undefined = { ...options, identity: binding };
  let active: ReturnType<typeof activate> | undefined;
  let retired = false;
  let pending = 0;
  const token = randomBytes(32).toString("hex");
  const sockets = new Set<Socket>();
  let peer: Socket | undefined;
  let notify: (() => void) | undefined;
  const server = createServer((socket) => {
    sockets.add(socket);
    let handshaken = false;
    let initialized = false;
    const lost = new AbortController();
    const receipts = new Map<string, () => void>();
    function send(message: unknown, delivered?: () => void) {
      if (socket.destroyed) return;
      const ack = delivered ? randomUUID() : undefined;
      if (ack && delivered) receipts.set(ack, delivered);
      socket.write(JSON.stringify({ message, ack }) + "\n");
    }
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      lost.abort();
      sockets.delete(socket);
      if (peer === socket) {
        peer = notify = undefined;
        directory.reconnect();
      }
    });
    async function handle(line: string) {
      let id: unknown = null;
      try {
        const frame = JSON.parse(line);
        if (!object(frame) || frame.token !== token || retired) {
          socket.destroy();
          return;
        }
        if (!handshaken) {
          if (frame.hello !== true) {
            socket.destroy();
            return;
          }
          handshaken = true;
          peer?.destroy();
          peer = socket;
          directory.reconnect();
          notify = () => {
            if (initialized)
              send(
                { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
                directory.receipt("notified"),
              );
          };
          socket.write('{"ready":true}\n');
          return;
        }
        if (peer !== socket) {
          socket.destroy();
          return;
        }
        if (typeof frame.ack === "string") {
          receipts.get(frame.ack)?.();
          receipts.delete(frame.ack);
          return;
        }
        if (typeof frame.line !== "string") throw new Error("Missing request");
        const req = JSON.parse(frame.line);
        if (
          !object(req) ||
          req.jsonrpc !== "2.0" ||
          typeof req.method !== "string"
        )
          throw new Error("Invalid request");
        if (req.id === undefined) return;
        if (typeof req.id !== "number" && typeof req.id !== "string")
          throw new Error("Invalid request ID");
        id = req.id;
        const params = req.params ?? {};
        if (!object(params)) throw new Error("Invalid parameters");
        let result: unknown;
        let delivered: (() => void) | undefined;
        if (req.method === "initialize") {
          initialized = true;
          const versions = [
            "2025-11-25",
            "2025-06-18",
            "2025-03-26",
            "2024-11-05",
          ];
          const version = String(params.protocolVersion);
          result = {
            protocolVersion: versions.includes(version) ? version : versions[0],
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "agent-passage", version: "0.1.0" },
          };
        } else if (req.method === "ping") result = {};
        else if (initialized && req.method === "tools/list") {
          const page = directory.page(params.cursor);
          result = page.result;
          delivered = page.delivered;
        } else if (initialized && req.method === "tools/call") {
          if (!active) throw new Error("No active turn");
          const signal = AbortSignal.any([
            active.controller.signal,
            lost.signal,
          ]);
          pending++;
          try {
            result = await invoke(
              active.callbacks,
              active.tools,
              params,
              signal,
            );
          } finally {
            pending--;
          }
        } else {
          send({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: "Unsupported method or uninitialized connection",
            },
          });
          return;
        }
        send({ jsonrpc: "2.0", id, result }, delivered);
      } catch (error) {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: error instanceof Error ? error.message : "Request failed",
          },
        });
      }
    }
    let buffer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => {
      if (!handshaken) socket.destroy();
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        if (end > 4_194_304) {
          socket.destroy();
          return;
        }
        void handle(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > 4_194_304) socket.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  function cancel() {
    retired = true;
    active?.controller.abort();
    active = undefined;
    for (const socket of sockets) socket.destroy();
  }
  return {
    launch: {
      command: process.execPath,
      args: [
        options.entry ?? fileURLToPath(new URL("./stdio.js", import.meta.url)),
      ],
      env: {
        AGENT_PASSAGE_TOKEN: token,
        AGENT_PASSAGE_PORT: String((server.address() as AddressInfo).port),
      },
    },
    debug: () => directory.state,
    waitListed: (timeoutMs: number) => directory.waitListed(timeoutMs),
    publish(id: string, tools: Definition[]) {
      if (retired) throw new Error("Retired binding");
      if (directory.state.targetCatalogId === id) return;
      directory.publish(id, tools);
      notify?.();
    },
    finishSuccessfulTurn(requestId: string) {
      if (
        !active ||
        active.callbacks.identity.requestId !== requestId ||
        pending
      )
        throw new Error("Turn not drained");
      active.controller.abort();
      active = undefined;
    },
    beginTurn(turn: TurnCallbacks | undefined = prepared) {
      if (
        retired ||
        active ||
        !turn ||
        turn.identity.projectId !== binding.projectId ||
        turn.identity.sessionId !== binding.sessionId
      )
        throw new Error("Invalid turn transition");
      prepared = undefined;
      active = activate(turn, directory.tools);
    },
    cancel,
    async close() {
      cancel();
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
