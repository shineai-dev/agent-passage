import { existsSync } from "node:fs";
import { join } from "node:path";
import { createAcpAdapter, type AcpAdapterConfig } from "./acp.js";
import type { AgentAdapter, NativeSession, NativeSessionOptions } from "./types.js";

export interface AgyCatalogSource {
  list(): Promise<readonly string[]>;
  restore(): Promise<void>;
  rebuild(): Promise<void>;
}

/** Connect changed() to the MCP host's list-change signal for this session. */
export function agyPromptCatalog(source: AgyCatalogSource) {
  let snapshot: Promise<readonly string[]> | undefined;
  async function read(): Promise<readonly string[]> {
    try {
      return Object.freeze([...await source.list()]);
    } catch {
      try {
        await source.restore();
        return Object.freeze([...await source.list()]);
      } catch {
        await source.rebuild();
        return Object.freeze([...await source.list()]);
      }
    }
  }
  return {
    changed() {
      snapshot = undefined;
    },
    forPrompt(): Promise<readonly string[]> {
      const pending = snapshot ??= read();
      void pending.catch(() => {
        if (snapshot === pending) snapshot = undefined;
      });
      return pending;
    },
  };
}

type AgyOptions = Omit<AcpAdapterConfig, "kind" | "command"> & {
  command?: AcpAdapterConfig["command"];
  catalogForSession?: (session: NativeSession, options: NativeSessionOptions) =>
    ReturnType<typeof agyPromptCatalog>;
};

export const AGY_KIND = "agy" as const;

export function createAgyAdapter(options: AgyOptions = {}): AgentAdapter {
  const { catalogForSession, command, ...config } = options;
  const adapter = createAcpAdapter({
    ...config,
    kind: AGY_KIND,
    command: command ?? (() => {
      const local = process.platform === "win32" && process.env.LOCALAPPDATA
        ? join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")
        : undefined;
      return { executable: local && existsSync(local) ? local : "agy", args: ["acp"] };
    }),
  });
  if (!catalogForSession) return adapter;

  function bind(session: NativeSession, settings: NativeSessionOptions) {
    const catalog = catalogForSession!(session, settings);
    const run = session.run.bind(session);
    session.run = async function* (input, host, signal) {
      signal.throwIfAborted();
      await catalog.forPrompt();
      yield* run(input, host, signal);
    };
    return session;
  }
  return {
    ...adapter,
    async connect(config) {
      const connection = await adapter.connect(config);
      const open = connection.open.bind(connection);
      connection.open = async settings => bind(await open(settings), settings);
      const restore = connection.restore?.bind(connection);
      if (restore) {
        connection.restore = async (id, settings) => bind(await restore(id, settings), settings);
      }
      return connection;
    },
  };
}
