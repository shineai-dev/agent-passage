import { SqliteSessionStore } from "../src/store/sqlite.js";
import type { SessionStore } from "../src/store/types.js";
import { expect, test, vi } from "vitest";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentPassage } from "../src/sdk.js";
import { MemorySessionStore } from "../src/store/memory.js";
import { createEchoAgent } from "./fixtures/echo-agent.js";

const key = { projectId: "default", sessionId: "s" };
function client(store: SessionStore) {
  const echo = createEchoAgent();
  const sdk = createAgentPassage({ autoDetect: false,
    directory: ".passage-test",
    store,
    connections: ["a", "b"].map((id) => ({ id, kind: "echo" })),
  });
  sdk.registerAgent(echo.agent);
  return {
    sdk,
    state: echo.state,
    open: (connection = "a") => sdk.openSession({ id: "s", connection }),
  };
}
test("retries a known-unsent request and replays completion across instances", async () => {
  const store = new MemorySessionStore();
  const a = client(store),
    b = client(store);
  const session = await a.open();
  const opts = { requestId: "r" };
  await expect(
    session.send("hello", { ...opts, signal: AbortSignal.abort() }),
  ).rejects.toThrow();
  const result = await session.send("hello", opts);
  const other = await b.open();
  expect(await other.send("hello", opts)).toEqual(result);
  expect(b.state.runCount).toBe(0);
  await expect(other.send("changed", opts)).rejects.toThrow(/conflict/i);
  await expect((await b.open("b")).send("hello", opts)).rejects.toThrow(
    /conflict/i,
  );
  await Promise.all([a.sdk.close(), b.sdk.close()]);
});
test("callback rejection preserves partial output and prevents uncertain replay", async () => {
  const store = new MemorySessionStore();
  const a = client(store),
    b = client(store);
  const first = await a.open(),
    second = await b.open();
  await expect(
    first.send("hello", {
      requestId: "r",
      async onEvent() {
        expect((await store.get(key))?.state.requests[0]?.text).toBe("Echo: ");
        await expect(second.send("other")).rejects.toThrow(/progress/);
        throw new Error("observer failed");
      },
    }),
  ).rejects.toThrow("observer failed");
  await expect(second.send("hello", { requestId: "r" })).rejects.toMatchObject({
    code: "TURN_PENDING",
    text: "Echo: ",
  });
  expect(b.state.runCount).toBe(0);
  await Promise.all([a.sdk.close(), b.sdk.close()]);
});
test.each([true, false])(
  "cancelAfterEffect recovers only a host receipt (%s)",
  async (found) => {
    const { TurnJournal } = await import("../src/session/turn.js");
    const { runOperation } = await import("../src/session/operations.js");
    const dir = await mkdtemp(join(tmpdir(), "turn-effect-"));
    const db = join(dir, "session.sqlite");
    let store = new SqliteSessionStore(db);
    let a = client(store);
    try {
      await a.open();
      const journal = new TurnJournal(store, key, "r", "a", "append");
      await journal.claim();
      await journal.markSent();
      const op = { key: "append-once", tool: "append", input: "x" };
      const path = join(dir, "log");
      const update = store.update.bind(store);
      vi.spyOn(store, "update").mockImplementation((key, revision, changes) => {
        if (
          changes.toolExecutions?.upsert?.some(
            (row) => row.status === "completed",
          )
        )
          throw new Error("receipt dropped");
        return update(key, revision, changes);
      });
      const write = async () => {
        await appendFile(path, "x");
        return "saved";
      };
      await expect(runOperation(journal, op, write)).rejects.toThrow(
        "receipt dropped",
      );
      await expect(journal.finish()).rejects.toMatchObject({
        code: "TURN_PENDING",
      });
      await journal.release();
      await a.sdk.close();
      store.close();
      store = new SqliteSessionStore(db);
      a = client(store);
      await expect(
        (await a.open()).send("append", { requestId: "r" }),
      ).rejects.toMatchObject({ code: "TURN_PENDING" });
      const recovery = new TurnJournal(store, key, "r", "a", "append");
      const result = runOperation(recovery, op, write, async () =>
        found && (await readFile(path, "utf8")) === "x" ? "saved" : undefined,
      );
      if (found) expect(await result).toBe("saved");
      else
        await expect(result).rejects.toMatchObject({
          code: "OPERATION_PENDING",
        });
      expect(await readFile(path, "utf8")).toBe("x");
    } finally {
      await a.sdk.close();
      store.close();
      await rm(dir, { recursive: true });
    }
  },
);

test("active cancel releases a blocked observer and ignores late output", async () => {
  const store = new MemorySessionStore(),
    a = client(store);
  const session = await a.open();
  let entered!: () => void, resume!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const events: string[] = [];
  const sending = session.send("hello", {
    requestId: "blocked",
    async onEvent(event) {
      if (event.type === "text-delta") events.push(event.text);
      entered();
      await gate;
    },
  });
  await ready;
  session.cancel();
  try {
    await expect(
      Promise.race([
        sending,
        new Promise((resolve) => setTimeout(resolve, 100)),
      ]),
    ).rejects.toThrow();
  } finally {
    resume();
    await sending.catch(() => {});
    await a.sdk.close();
  }
  expect(events).toEqual(["Echo: "]);
});

test.each([true, false])(
  "final-text assembles once, streamed=%s",
  async (streamed) => {
    const { TurnJournal } = await import("../src/session/turn.js");
    const store = new MemorySessionStore(),
      a = client(store);
    await a.open();
    const turn = new TurnJournal(store, key, "r", "a", "hello");
    await turn.claim();
    await turn.markSent();
    if (streamed) await turn.observe({ type: "text-delta", text: "response" });
    await turn.observe({ type: "final-text", text: "response" });
    await turn.observe({ type: "turn-end", stopReason: "end_turn" });
    await turn.finish();
    const result = await (await a.open()).send("hello", { requestId: "r" });
    expect(result.text).toBe("response");
    expect(result.events.at(-1)?.type).toBe("turn-end");
    await a.sdk.close();
  },
);

test.each([true, false])(
  "crashed owner expires and fences stale writes, dispatched=%s",
  async (dispatched) => {
    const { TurnJournal } = await import("../src/session/turn.js");
    const store = new MemorySessionStore(),
      a = client(store);
    await a.open();
    const first = new TurnJournal(store, key, "r", "a", "hello");
    const next = new TurnJournal(store, key, "r", "a", "hello");
    await first.claim();
    if (dispatched) await first.markSent();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      if (dispatched)
        await expect(next.claim()).rejects.toMatchObject({
          code: "TURN_PENDING",
        });
      else await next.claim();
      await expect(
        first.observe({ type: "text-delta", text: "late" }),
      ).rejects.toThrow(/expired/);
    } finally {
      clock.mockRestore();
      await a.sdk.close();
    }
  },
);
test("expired request fences new IDs until a trusted lookup resolves the write", async () => {
  const { TurnJournal } = await import("../src/session/turn.js");
  const operations = await import("../src/session/operations.js");
  const store = new MemorySessionStore();
  const a = client(store);
  await a.open();
  const first = new TurnJournal(store, key, "old", "a", "write");
  const next = new TurnJournal(store, key, "new", "a", "continue");
  await first.claim();
  await first.markSent();
  const write = vi.fn(async () => { throw Error("lost receipt"); });
  await expect(operations.runOperation(first, {tool:"append",key:"once",input:"x"}, write)).rejects.toThrow("lost receipt");
  const clock = vi.spyOn(Date,"now").mockReturnValue(Date.now()+61_000);
  try {
    await expect(next.claim()).rejects.toMatchObject({code:"TURN_PENDING",requestId:"old"});
    await expect(first.confirmAbandoned()).rejects.toMatchObject({code:"TURN_PENDING"});
    await expect(operations.reconcilePendingOperations(next, async () => undefined)).rejects.toMatchObject({code:"OPERATION_PENDING"});
    await expect(next.claim()).rejects.toMatchObject({code:"TURN_PENDING"});
    await operations.reconcilePendingOperations(next, async (name, operationKey, identity) => {
      expect([name, operationKey, identity]).toEqual(["append","once",{...key,requestId:"old"}]);
      return "saved";
    });
    await first.confirmAbandoned();
    await expect(first.claim()).rejects.toMatchObject({code:"TURN_PENDING"});
    expect((await (await a.open()).send("continue",{requestId:"new"})).text).toContain("continue");
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
    await a.sdk.close();
  }
});
