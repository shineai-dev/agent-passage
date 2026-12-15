import { describe, expect, it } from "vitest";

import { createAgentPassage } from "../src/index.js";
import { MemorySessionStore } from "../src/store/memory.js";
import type {
  SessionChanges,
  SessionInfo,
  SessionKey,
  SessionState,
  SessionStore,
  StoredSession,
} from "../src/store/types.js";
import type { CatalogTool } from "../src/tools/catalog.js";
import { createEchoAgent } from "./fixtures/echo-agent.js";

class RejectOnceStore implements SessionStore {
  private rejectNextUpdate = false;

  constructor(private readonly inner = new MemorySessionStore()) {}

  rejectUpdate(): void {
    this.rejectNextUpdate = true;
  }

  create(key: SessionKey, initial: SessionState): Promise<StoredSession> {
    return this.inner.create(key, initial);
  }

  get(key: SessionKey): Promise<StoredSession | undefined> {
    return this.inner.get(key);
  }

  list(projectId: string): AsyncIterable<SessionInfo> {
    return this.inner.list(projectId);
  }

  update(
    key: SessionKey,
    expectedRevision: number,
    changes: SessionChanges,
  ): Promise<StoredSession> {
    if (this.rejectNextUpdate) {
      this.rejectNextUpdate = false;
      return Promise.reject(new Error("Injected tool persistence failure."));
    }
    return this.inner.update(key, expectedRevision, changes);
  }

  delete(key: SessionKey, expectedRevision: number): Promise<void> {
    return this.inner.delete(key, expectedRevision);
  }
}

class ConflictOnceStore extends MemorySessionStore {
  private conflictNextUpdate = false;

  conflictUpdate(): void {
    this.conflictNextUpdate = true;
  }

  override async update(
    key: SessionKey,
    expectedRevision: number,
    changes: SessionChanges,
  ): Promise<StoredSession> {
    if (this.conflictNextUpdate) {
      this.conflictNextUpdate = false;
      const current = await this.get(key);
      if (!current) {
        throw new Error("Missing conflict fixture session.");
      }
      await super.update(key, current.revision, {
        metadata: {
          ...current.state.metadata,
          concurrentWrite: true,
        },
      });
    }
    return super.update(key, expectedRevision, changes);
  }
}

function testTool(name: string): CatalogTool {
  return {
    name,
    description: `${name} test tool`,
    inputSchema: { type: "object" },
    async execute() {
      return name;
    },
  };
}

function registeredTools(
  sdk: ReturnType<typeof createAgentPassage>,
  sessionId: string,
): { builtin: string[]; project: string[] } {
  const internal = sdk as unknown as {
    tools: {
      sessionToolNames(id: string): {
        builtin: string[];
        project: string[];
      };
    };
  };
  return internal.tools.sessionToolNames(sessionId);
}

describe("SDK tool registration atomicity", () => {
  it("does not publish addTools across handles before persistence succeeds", async () => {
    const store = new RejectOnceStore();
    const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store });
    const { agent } = createEchoAgent();
    sdk.registerAgent(agent);
    sdk.registerConnection({ id: "echo-local", kind: "echo" });

    const first = await sdk.openSession({
      id: "shared-session",
      connection: "echo-local",
    });
    const second = await sdk.openSession({
      id: "shared-session",
      connection: "echo-local",
    });

    try {
      store.rejectUpdate();
      await expect(
        first.addTools({ project: [testTool("alpha")] }),
      ).rejects.toThrow("Injected tool persistence failure.");

      expect(registeredTools(sdk, "shared-session").project).toEqual([]);

      await second.addTools({ project: [testTool("beta")] });
      expect(registeredTools(sdk, "shared-session").project).toEqual(["beta"]);

      await first.addTools({ project: [testTool("alpha")] });
      expect(registeredTools(sdk, "shared-session").project).toEqual([
        "alpha",
        "beta",
      ]);
      expect(() =>
        first.addTools({ project: [testTool("alpha")] }),
      ).toThrow("Tool name conflict: alpha");

      const stored = await store.get({
        projectId: "default",
        sessionId: "shared-session",
      });
      expect(stored?.state.metadata?.sessionTools).toEqual({
        builtin: [],
        project: ["alpha", "beta"],
      });
    } finally {
      await sdk.close();
    }
  });

  it("does not publish openSession tools before persistence succeeds", async () => {
    const store = new RejectOnceStore();
    const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store });
    const { agent } = createEchoAgent();
    sdk.registerAgent(agent);
    sdk.registerConnection({ id: "echo-local", kind: "echo" });
    const options = {
      id: "opening-session",
      connection: "echo-local",
      tools: { project: [testTool("gamma")] },
    };

    try {
      store.rejectUpdate();
      await expect(sdk.openSession(options)).rejects.toThrow(
        "Injected tool persistence failure.",
      );
      expect(registeredTools(sdk, "opening-session").project).toEqual([]);

      const session = await sdk.openSession(options);
      expect(registeredTools(sdk, "opening-session").project).toEqual([
        "gamma",
      ]);
      await session.close();
    } finally {
      await sdk.close();
    }
  });

  it("retries tool metadata persistence with the latest revision", async () => {
    const store = new ConflictOnceStore();
    const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store });
    const { agent } = createEchoAgent();
    sdk.registerAgent(agent);
    sdk.registerConnection({ id: "echo-local", kind: "echo" });
    const session = await sdk.openSession({
      id: "conflicted-session",
      connection: "echo-local",
    });

    try {
      store.conflictUpdate();
      await session.addTools({ project: [testTool("delta")] });

      const stored = await store.get({
        projectId: "default",
        sessionId: "conflicted-session",
      });
      expect(stored?.state.metadata).toMatchObject({
        concurrentWrite: true,
        sessionTools: {
          builtin: [],
          project: ["delta"],
        },
      });
    } finally {
      await sdk.close();
    }
  });

  it("waits for background addTools before sending the next turn", async () => {
    const store = new RejectOnceStore();
    const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store });
    let toolWasPersisted = false;
    sdk.registerAgent({
      kind: "ordered-send",
      async connect() {
        return {
          async inspect() {
            return {};
          },
          async open() {
            const stored = await store.get({
              projectId: "default",
              sessionId: "ordered-session",
            });
            const sessionTools = stored?.state.metadata?.sessionTools;
            toolWasPersisted =
              Array.isArray(sessionTools?.builtin) &&
              sessionTools.builtin.includes("epsilon");
            return {
              id: "ordered-native",
              effective: {},
              async *run() {
                yield { type: "text-delta" as const, text: "ordered" };
                yield {
                  type: "turn-end" as const,
                  stopReason: "end_turn",
                };
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
    });
    sdk.registerConnection({
      id: "ordered-local",
      kind: "ordered-send",
    });
    const session = await sdk.openSession({
      id: "ordered-session",
      connection: "ordered-local",
    });

    try {
      const registration = session.addTools({
        builtin: [testTool("epsilon")],
      });
      const result = await session.send("next turn");
      await registration;

      expect(toolWasPersisted).toBe(true);
      expect(result.text).toBe("ordered");
    } finally {
      await sdk.close();
    }
  });
});
