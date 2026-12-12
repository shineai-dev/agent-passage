import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedModelRequest {
  readonly path: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Record<string, unknown>;
}

export interface ModelToolCallReply {
  readonly id?: string;
  readonly name: string;
  readonly arguments: string;
}

export type ModelReply =
  | {
      readonly kind: "text";
      readonly chunks: readonly string[];
    }
  | {
      readonly kind: "tool-calls";
      readonly calls: readonly ModelToolCallReply[];
    };

export interface ModelServer {
  readonly baseUrl: string;
  readonly requests: readonly RecordedModelRequest[];
  close(): Promise<void>;
}

export async function startModelServer(
  replies: readonly ModelReply[],
): Promise<ModelServer> {
  const pending = [...replies];
  const requests: RecordedModelRequest[] = [];
  const server = createServer(async (request, response) => {
    try {
      const body = await readJsonBody(request);
      requests.push({
        path: request.url ?? "",
        headers: request.headers,
        body,
      });
      const reply = pending.shift();
      if (!reply) {
        writeJsonError(response, 500, "No scripted model reply remains.");
        return;
      }
      writeStream(response, reply, body.model);
    } catch (error) {
      writeJsonError(
        response,
        400,
        error instanceof Error ? error.message : "Invalid model request.",
      );
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => closeServer(server),
  };
}

async function readJsonBody(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!isRecord(value)) {
    throw new TypeError("The request body must be a JSON object.");
  }
  return value;
}

function writeStream(
  response: ServerResponse,
  reply: ModelReply,
  model: unknown,
): void {
  response.writeHead(200, {
    "cache-control": "no-cache",
    connection: "keep-alive",
    "content-type": "text/event-stream",
  });

  const id = "chatcmpl-pi-fixture";
  const created = 1_800_000_000;
  writeChunk(response, {
    id,
    object: "chat.completion.chunk",
    created,
    model: typeof model === "string" ? model : "fixture-model",
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });

  if (reply.kind === "text") {
    for (const content of reply.chunks) {
      writeChunk(response, {
        id,
        object: "chat.completion.chunk",
        created,
        model: typeof model === "string" ? model : "fixture-model",
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      });
    }
    writeChunk(response, {
      id,
      object: "chat.completion.chunk",
      created,
      model: typeof model === "string" ? model : "fixture-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    });
  } else {
    reply.calls.forEach((call, index) => {
      const toolCall: Record<string, unknown> = {
        index,
        type: "function",
        function: {
          name: call.name,
          arguments: call.arguments,
        },
      };
      if (call.id !== undefined) {
        toolCall.id = call.id;
      }
      writeChunk(response, {
        id,
        object: "chat.completion.chunk",
        created,
        model: typeof model === "string" ? model : "fixture-model",
        choices: [
          {
            index: 0,
            delta: { tool_calls: [toolCall] },
            finish_reason: null,
          },
        ],
      });
    });
    writeChunk(response, {
      id,
      object: "chat.completion.chunk",
      created,
      model: typeof model === "string" ? model : "fixture-model",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    });
  }

  response.end("data: [DONE]\n\n");
}

function writeChunk(response: ServerResponse, chunk: unknown): void {
  response.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

function writeJsonError(
  response: ServerResponse,
  status: number,
  message: string,
): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { message } }));
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return;
  }
  server.close();
  await once(server, "close");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
