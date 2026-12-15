import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createAgentPassage,
  MemorySessionStore,
  SessionStoreConflictError,
  SessionStoreValidationError,
  SqliteSessionStore,
  type AgentConnection,
  type AgentPassage,
  type CompressionRecord,
  type NativeTurn,
  type SessionKey,
  type SessionMessage,
  type SessionState,
  type SessionStore,
} from "../src/index.js";

interface StoreHarness {
  readonly store: SessionStore;
  close(): Promise<void>;
}

interface StoreFactory {
  readonly name: string;
  create(): Promise<StoreHarness>;
}

const storeFactories: readonly StoreFactory[] = [
  {
    name: "memory",
    async create() {
      return {
        store: new MemorySessionStore(),
        async close() {},
      };
    },
  },
  {
    name: "sqlite",
    async create() {
      const directory = await mkdtemp(join(tmpdir(), "agent-passage-store-"));
      const store = new SqliteSessionStore(join(directory, "sessions.sqlite"));
      return {
        store,
        async close() {
          store.close();
          await rm(directory, { recursive: true, force: true });
        },
      };
    },
  },
];

function initialState(): SessionState {
  return {
    historyVersion: "history-1",
    messages: [],
    requests: [],
    toolExecutions: [],
    nativeBindings: [],
    catalogSnapshots: [],
    compressionRecords: [],
  };
}

function message(
  id: string,
  sequence: number,
  text: string,
): SessionMessage {
  return {
    id,
    role: sequence % 2 === 1 ? "user" : "assistant",
    text,
    sequence,
    turn: Math.ceil(sequence / 2),
    createdAt: `2026-12-03T00:00:0${sequence}.000Z`,
  };
}

function compression(id: string): CompressionRecord {
  return {
    id,
    inputHistoryVersion: "history-1",
    outputHistoryVersion: "history-1",
    fromMessageId: "message-1",
    toMessageId: "message-2",
    retainedMessageIds: [],
    summary: "Earlier turns were summarized.",
    createdAt: "2026-12-03T00:01:00.000Z",
  };
}

const projectAKey: SessionKey = {
  projectId: "project-a",
  sessionId: "shared-session",
};

const projectBKey: SessionKey = {
  projectId: "project-b",
  sessionId: "shared-session",
};

class SharedMemoryStore extends MemorySessionStore {
  closeCount = 0;

  close(): void {
    this.closeCount += 1;
  }
}

describe.each(storeFactories)("$name storeContract", ({ create }) => {
  it("isolates the same session ID across projects", async () => {
    const harness = await create();

    try {
      await harness.store.create(projectAKey, initialState());
      await harness.store.create(projectBKey, initialState());
      await harness.store.update(projectAKey, 1, {
        messages: { upsert: [message("message-1", 1, "project A")] },
      });

      const projectA = await harness.store.get(projectAKey);
      const projectB = await harness.store.get(projectBKey);
      const projectAIds = [];
      const projectBIds = [];

      for await (const item of harness.store.list("project-a")) {
        projectAIds.push(item.key.sessionId);
      }
      for await (const item of harness.store.list("project-b")) {
        projectBIds.push(item.key.sessionId);
      }

      expect(projectA?.state.messages.map((item) => item.text)).toEqual([
        "project A",
      ]);
      expect(projectB?.state.messages).toEqual([]);
      expect(projectAIds).toEqual(["shared-session"]);
      expect(projectBIds).toEqual(["shared-session"]);
    } finally {
      await harness.close();
    }
  });

  it("allows only one writer at the same revision", async () => {
    const harness = await create();

    try {
      await harness.store.create(projectAKey, initialState());

      const results = await Promise.allSettled([
        harness.store.update(projectAKey, 1, {
          messages: { upsert: [message("message-1", 1, "first writer")] },
        }),
        harness.store.update(projectAKey, 1, {
          messages: { upsert: [message("message-2", 1, "second writer")] },
        }),
      ]);

      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
        1,
      );
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(
        1,
      );
      expect(
        results.find(
          (result) =>
            result.status === "rejected" &&
            result.reason instanceof SessionStoreConflictError,
        ),
      ).toBeDefined();
      expect((await harness.store.get(projectAKey))?.revision).toBe(2);
      expect((await harness.store.get(projectAKey))?.state.messages).toHaveLength(
        1,
      );
    } finally {
      await harness.close();
    }
  });

  it("rolls back the entire batch when a compression write is invalid", async () => {
    const harness = await create();

    try {
      await harness.store.create(projectAKey, {
        ...initialState(),
        compressionRecords: [compression("compression-1")],
      });

      await expect(
        harness.store.update(projectAKey, 1, {
          messages: { upsert: [message("message-1", 1, "must not persist")] },
          compressionRecords: {
            upsert: [
              compression("compression-1"),
              {
                ...compression("compression-1"),
                summary: "This duplicate makes the batch invalid.",
              },
            ],
          },
        }),
      ).rejects.toBeInstanceOf(SessionStoreValidationError);

      const stored = await harness.store.get(projectAKey);
      expect(stored?.revision).toBe(1);
      expect(stored?.state.messages).toEqual([]);
      expect(stored?.state.compressionRecords).toEqual([
        compression("compression-1"),
      ]);
    } finally {
      await harness.close();
    }
  });

  it("requires the current revision to delete a session", async () => {
    const harness = await create();

    try {
      await harness.store.create(projectAKey, initialState());

      await expect(harness.store.delete(projectAKey, 2)).rejects.toBeInstanceOf(
        SessionStoreConflictError,
      );
      await harness.store.delete(projectAKey, 1);

      expect(await harness.store.get(projectAKey)).toBeUndefined();
    } finally {
      await harness.close();
    }
  });
});

it("reopens SQLite with the same file and reads persisted messages", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-passage-reopen-"));
  const filename = join(directory, "sessions.sqlite");
  let firstStore: SqliteSessionStore | undefined;
  let reopenedStore: SqliteSessionStore | undefined;

  try {
    firstStore = new SqliteSessionStore(filename);
    await firstStore.create(projectAKey, initialState());
    await firstStore.update(projectAKey, 1, {
      messages: {
        upsert: [
          message("message-1", 1, "persist this"),
          message("message-2", 2, "and this"),
        ],
      },
    });
    firstStore.close();
    firstStore = undefined;

    reopenedStore = new SqliteSessionStore(filename);
    const stored = await reopenedStore.get(projectAKey);

    expect(stored?.revision).toBe(2);
    expect(stored?.state.messages.map((item) => item.text)).toEqual([
      "persist this",
      "and this",
    ]);
  } finally {
    firstStore?.close();
    reopenedStore?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("opens agent-passage.sqlite in the initialization working directory by default", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-passage-default-"));
  const previousWorkingDirectory = process.cwd();
  let sdk: AgentPassage | undefined;

  try {
    process.chdir(directory);
    sdk = createAgentPassage({ autoDetect: false, directory });
    await sdk.close();
    sdk = undefined;

    expect((await stat(join(directory, "agent-passage.sqlite"))).isFile()).toBe(
      true,
    );
  } finally {
    process.chdir(previousWorkingDirectory);
    await sdk?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("does not close an injected shared store", async () => {
  const store = new SharedMemoryStore();
  const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store });

  await sdk.close();

  expect(store.closeCount).toBe(0);
});

it("persists public SDK history across SQLite close and reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-passage-sdk-store-"));
  const filename = join(directory, "interviews.sqlite");
  const turns: NativeTurn[] = [];

  const connection: AgentConnection = {
    async inspect() {
      return {};
    },
    async open() {
      return {
        id: "native-session-" + turns.length,
        effective: {},
        async *run(input) {
          turns.push(structuredClone(input));
          yield { type: "text-delta", text: `Reply: ${input.message}` };
        },
        async close() {},
      };
    },
    async close() {},
  };
  const agent = {
    kind: "history-test",
    async connect() {
      return connection;
    },
  };

  const createSdk = () =>
    createAgentPassage({ autoDetect: false,
      directory: ".passage-test",
      projectId: "project-history",
      store: filename,
    })
      .registerAgent(agent)
      .registerConnection({ id: "history-local", kind: "history-test" });

  let firstSdk = createSdk();
  let reopenedSdk: AgentPassage | undefined;

  try {
    const firstSession = await firstSdk.openSession({
      id: "persisted-session",
      connection: "history-local",
    });
    await firstSession.send("first question");
    await firstSdk.close();

    const firstInspectionStore = new SqliteSessionStore(filename);
    let historyVersion: string;
    let firstRevision: number;
    try {
      const stored = await firstInspectionStore.get({
        projectId: "project-history",
        sessionId: "persisted-session",
      });
      firstRevision = stored?.revision ?? 0;
      expect(firstRevision).toBeGreaterThan(1);
      historyVersion = stored?.state.historyVersion ?? "";
    } finally {
      firstInspectionStore.close();
    }

    reopenedSdk = createSdk();
    const activeReopenedSdk = reopenedSdk;
    const reopenedSession = await activeReopenedSdk.openSession({
      id: "persisted-session",
      connection: "history-local",
    });
    await reopenedSession.send("second question");
    await activeReopenedSdk.close();

    expect(turns).toHaveLength(2);
    expect(turns[0]?.history).toBeUndefined();
    expect(turns[1]?.history).toMatchObject([
      { role: "user", text: "first question" },
      { role: "assistant", text: "Reply: first question" },
    ]);

    const inspectionStore = new SqliteSessionStore(filename);
    try {
      const stored = await inspectionStore.get({
        projectId: "project-history",
        sessionId: "persisted-session",
      });
      expect(stored?.state.historyVersion).toBe(historyVersion);
      expect(stored?.revision).toBeGreaterThan(firstRevision);
      expect(stored?.state.messages.map((item) => item.text)).toEqual([
        "first question",
        "Reply: first question",
        "second question",
        "Reply: second question",
      ]);
    } finally {
      inspectionStore.close();
    }
  } finally {
    await firstSdk.close();
    await reopenedSdk?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
