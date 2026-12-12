import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { EventEmitter } from "node:events";

const DEFAULT_REQUEST_TIMEOUT_MS = 90_000;
const MAX_JSON_LINE_LENGTH = 4 * 1024 * 1024;
const MAX_STDERR_LENGTH = 16 * 1024;

export interface AcpProcessCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface JsonRpcNotification {
  readonly method: string;
  readonly params: unknown;
}

export interface JsonRpcRemoteRequest {
  readonly id: number | string;
  readonly method: string;
  readonly params: unknown;
}

export type JsonRpcRequestHandler = (
  request: JsonRpcRemoteRequest,
) => Promise<unknown> | unknown;

export interface JsonRpcProcessOptions {
  readonly command: AcpProcessCommand;
  readonly cwd: string;
  readonly onNotification?: (notification: JsonRpcNotification) => void;
  readonly onRequest?: JsonRpcRequestHandler;
  readonly requestTimeoutMs?: number;
}

export interface JsonRpcRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

interface PendingRequest {
  readonly method: string;
  readonly reject: (error: Error) => void;
  readonly resolve: (result: unknown) => void;
  readonly signalCleanup: () => void;
  readonly timeout: NodeJS.Timeout;
}

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export class JsonRpcProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly events = new EventEmitter();
  private readonly onNotification:
    | ((notification: JsonRpcNotification) => void)
    | undefined;
  private readonly onRequest: JsonRpcRequestHandler | undefined;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly requestTimeoutMs: number;
  private buffer = "";
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private failure: Error | undefined;
  private nextRequestId = 1;
  private stderr = "";

  private constructor(
    child: ChildProcessWithoutNullStreams,
    options: JsonRpcProcessOptions,
  ) {
    this.child = child;
    this.onNotification = options.onNotification;
    this.onRequest = options.onRequest;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.read(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-MAX_STDERR_LENGTH);
    });
    child.stdin.on("error", (error) => {
      this.fail(new Error("ACP process stdin failed.", { cause: error }));
    });
    child.on("error", (error) => {
      this.fail(new Error("ACP process failed.", { cause: error }));
    });
    child.once("close", (code, signal) => {
      if (!this.closing) {
        const suffix = [
          code === null ? undefined : `code ${code}`,
          signal === null ? undefined : `signal ${signal}`,
          this.stderr.trim() || undefined,
        ]
          .filter(Boolean)
          .join(", ");
        this.fail(
          new Error(
            suffix
              ? `ACP process exited before shutdown (${suffix}).`
              : "ACP process exited before shutdown.",
          ),
        );
      }
    });
  }

  static async open(options: JsonRpcProcessOptions): Promise<JsonRpcProcess> {
    const child = spawn(options.command.executable, [...options.command.args], {
      cwd: options.cwd,
      env: {
        ...process.env,
        ...options.command.env,
      },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    try {
      await waitForSpawn(child);
    } catch (error) {
      await killProcessTree(child);
      throw error;
    }

    return new JsonRpcProcess(child, options);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  onFailure(listener: (error: Error) => void): () => void {
    if (this.failure) {
      listener(this.failure);
      return () => {};
    }

    this.events.on("failure", listener);
    return () => {
      this.events.removeListener("failure", listener);
    };
  }

  notify(method: string, params: unknown = {}): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  request(
    method: string,
    params: unknown,
    options: JsonRpcRequestOptions = {},
  ): Promise<unknown> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    if (this.closing) {
      return Promise.reject(new Error("ACP process is closed."));
    }
    options.signal?.throwIfAborted();

    const id = this.nextRequestId++;
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) {
          return;
        }
        this.notify("$/cancel_request", { requestId: id });
        reject(
          options.signal?.reason ??
            new Error(`ACP request "${method}" was cancelled.`),
        );
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const timeout = setTimeout(() => {
        if (!this.pending.delete(id)) {
          return;
        }
        options.signal?.removeEventListener("abort", onAbort);
        this.notify("$/cancel_request", { requestId: id });
        reject(new Error(`ACP request "${method}" timed out.`));
      }, timeoutMs);
      timeout.unref();

      this.pending.set(id, {
        method,
        reject,
        resolve,
        signalCleanup: () => {
          options.signal?.removeEventListener("abort", onAbort);
        },
        timeout,
      });

      try {
        this.write({ id, jsonrpc: "2.0", method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", onAbort);
        reject(error);
      }
    });
  }

  respond(id: number | string, result: unknown): void {
    this.write({ id, jsonrpc: "2.0", result });
  }

  respondError(
    id: number | string,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    this.write({
      error: {
        ...(data === undefined ? {} : { data }),
        code,
        message,
      },
      id,
      jsonrpc: "2.0",
    });
  }

  close(): Promise<void> {
    this.closePromise ??= this.closeResources();
    return this.closePromise;
  }

  private async closeResources(): Promise<void> {
    this.closing = true;
    const error = new Error("ACP process is closed.");
    this.rejectPending(error);
    await killProcessTree(this.child);
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (
        (newline < 0 ? this.buffer.length : newline) >
        MAX_JSON_LINE_LENGTH
      ) {
        this.buffer = "";
        this.fail(new Error("ACP returned an oversized JSON-RPC message."));
        return;
      }
      if (newline < 0) {
        return;
      }

      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) {
        continue;
      }

      let message: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object") {
          throw new Error("JSON-RPC message must be an object.");
        }
        message = parsed as Record<string, unknown>;
      } catch (error) {
        this.fail(new Error("ACP returned malformed JSON-RPC.", { cause: error }));
        return;
      }

      this.dispatch(message);
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    if (this.failure) {
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    if (typeof message.method === "string" && hasId) {
      const id = message.id;
      if (typeof id !== "number" && typeof id !== "string") {
        this.write({
          error: { code: -32600, message: "Invalid JSON-RPC request id." },
          id: null,
          jsonrpc: "2.0",
        });
        return;
      }
      void this.handleRemoteRequest(id, message.method, message.params);
      return;
    }

    if (hasId && typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);
      clearTimeout(pending.timeout);
      pending.signalCleanup();

      if (message.error !== undefined) {
        const remoteError =
          message.error && typeof message.error === "object"
            ? (message.error as Record<string, unknown>)
            : {};
        pending.reject(
          new JsonRpcError(
            typeof remoteError.code === "number" ? remoteError.code : -32603,
            typeof remoteError.message === "string"
              ? remoteError.message
              : `ACP request "${pending.method}" failed.`,
            remoteError.data,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === "string") {
      this.onNotification?.({
        method: message.method,
        params: message.params,
      });
    }
  }

  private async handleRemoteRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (!this.onRequest) {
      this.respondError(id, -32601, `Unsupported client method: ${method}`);
      return;
    }

    try {
      const result = await this.onRequest({ id, method, params });
      this.respond(id, result ?? {});
    } catch (error) {
      if (error instanceof JsonRpcError) {
        this.respondError(id, error.code, error.message, error.data);
        return;
      }
      this.respondError(
        id,
        -32603,
        error instanceof Error ? error.message : "ACP client request failed.",
      );
    }
  }

  private write(message: unknown): void {
    if (this.failure) {
      throw this.failure;
    }
    if (this.closing || this.child.stdin.destroyed) {
      throw new Error("ACP process is closed.");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private fail(error: Error): void {
    if (this.failure || this.closing) {
      return;
    }
    this.failure = error;
    this.rejectPending(error);
    this.events.emit("failure", error);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.signalCleanup();
      pending.reject(error);
    }
    this.pending.clear();
  }
}

async function waitForSpawn(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      child.removeListener("spawn", onSpawn);
      child.removeListener("error", onError);
    };
    const onSpawn = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(new Error("Unable to start ACP process.", { cause: error }));
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

async function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timeout);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  if (process.platform === "win32") {
    const taskkill = spawn(
      `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`,
      ["/PID", String(child.pid), "/T", "/F"],
      {
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    await new Promise<void>((resolve) => {
      taskkill.once("error", () => resolve());
      taskkill.once("exit", () => resolve());
    });
    if (!(await waitForExit(child, 2_000))) {
      child.kill();
      await waitForExit(child, 1_000);
    }
    return;
  }

  child.kill("SIGTERM");
  if (!(await waitForExit(child, 2_000))) {
    child.kill("SIGKILL");
    await waitForExit(child, 1_000);
  }
}
