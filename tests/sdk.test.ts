import { describe, expect, it, vi } from "vitest";

import { createAgentPassage, type AgentEvent } from "../src/index.js";
import { MemorySessionStore } from "../src/store/memory.js";
import { createEchoAgent } from "./fixtures/echo-agent.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("AgentPassage SDK", () => {
  it("echoOnce rebuilds unconfirmed native sessions and streams deltas into the result", async () => {
    const executeProjectTool = vi.fn();
    const projectTool = {
      name: "lookup_score",
      description: "Look up a candidate score.",
      execute: executeProjectTool,
    };
    const sdk = createAgentPassage({ autoDetect: false,
      directory: ".passage-test",
      store: new MemorySessionStore(),
      tools: {
        builtin: [projectTool],
      },
    });
    const { agent, state } = createEchoAgent();

    sdk.registerAgent(agent);
    sdk.registerConnection({ id: "echo-local", kind: "echo" });

    const session = await sdk.openSession({
      id: "interview-42",
      connection: "echo-local",
    });

    const firstEvents: AgentEvent[] = [];
    const first = await session.send("First turn", {
      onEvent(event) {
        firstEvents.push(event);
      },
    });

    expect(first.text).toBe("Echo: First turn");
    expect(firstEvents).toEqual([
      { type: "text-delta", text: "Echo: " },
      { type: "text-delta", text: "First turn" },
    ]);

    const toolShapedBody =
      '{"tool_calls":[{"name":"lookup_score","arguments":{"candidateId":"c-7"}}]}';
    const secondEvents: AgentEvent[] = [];
    const second = await session.send(toolShapedBody, {
      onEvent(event) {
        secondEvents.push(event);
      },
    });

    expect(second.text).toBe(`Echo: ${toolShapedBody}`);
    expect(
      secondEvents
        .flatMap((event) => (event.type === "text-delta" ? [event.text] : []))
        .join(""),
    ).toBe(`Echo: ${toolShapedBody}`);
    expect(executeProjectTool).not.toHaveBeenCalled();
    expect(state.connectionCount).toBe(1);
    expect(state.sessionCount).toBe(2);
    expect(state.runCount).toBe(2);
    expect(state.messages).toEqual(["First turn", toolShapedBody]);
    expect(state.openOptions).toEqual([{}, {}]);
    expect(state.openOptions[0]).not.toHaveProperty("tools");

    await session.close();
    await sdk.close();

    expect(state.sessionCloseCount).toBe(2);
    expect(state.connectionCloseCount).toBe(1);
  });

  it("rejects a second adapter with the same kind", async () => {
    const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store: new MemorySessionStore() });
    const first = createEchoAgent();
    const duplicate = createEchoAgent();

    sdk.registerAgent(first.agent);

    expect(() => sdk.registerAgent(duplicate.agent)).toThrow(
      'Agent kind "echo" is already registered.',
    );

    await sdk.close();
  });

  it("never returns a session handle from an open that races with shutdown", async () => {
    const connectGate = deferred();
    const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store: new MemorySessionStore() });
    const { agent, state } = createEchoAgent({
      connectGate: connectGate.promise,
    });

    sdk.registerAgent(agent);
    sdk.registerConnection({ id: "slow-echo", kind: "echo" });

    const opening = sdk.openSession({
      id: "interview-opening",
      connection: "slow-echo",
    });

    await vi.waitFor(() => {
      expect(state.connectionCount).toBe(1);
    });

    const closing = sdk.close();
    const openingResult = expect(opening).rejects.toThrow(
      "AgentPassage is closed.",
    );

    connectGate.resolve();

    await openingResult;
    await closing;

    expect(state.connectionCloseCount).toBe(1);
    expect(state.sessionCount).toBe(0);
  });

  it("forgets a session handle after the handle closes", async () => {
    const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store: new MemorySessionStore() });
    const { agent } = createEchoAgent();

    sdk.registerAgent(agent);
    sdk.registerConnection({ id: "echo-local", kind: "echo" });

    const session = await sdk.openSession({
      id: "interview-closed",
      connection: "echo-local",
    });
    const internalSdk = sdk as unknown as {
      sessions: Set<unknown>;
    };

    await session.send("Hello");
    await session.close();

    expect(internalSdk.sessions.size).toBe(0);

    await sdk.close();
  });

  it("aborts an active send on close and emits no later output", async () => {
    const holdSecondDelta = deferred();
    const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store: new MemorySessionStore() });
    const { agent } = createEchoAgent({
      holdSecondDelta: holdSecondDelta.promise,
    });

    sdk.registerAgent(agent);
    sdk.registerConnection({ id: "echo-local", kind: "echo" });

    const session = await sdk.openSession({
      id: "interview-active",
      connection: "echo-local",
    });
    const events: AgentEvent[] = [];
    const sending = session.send("Late output", {
      onEvent(event) {
        events.push(event);
      },
    });

    await vi.waitFor(() => {
      expect(events).toEqual([{ type: "text-delta", text: "Echo: " }]);
    });

    const closing = session.close();
    holdSecondDelta.resolve();
    const sendResult = expect(sending).rejects.toThrow(
      'Session "interview-active" is closed.',
    );

    await sendResult;
    await closing;

    expect(events).toEqual([{ type: "text-delta", text: "Echo: " }]);
  });

  it("denies native permission requests by default and forwards an allow", async () => {
    const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store: new MemorySessionStore() });
    const { agent, state } = createEchoAgent({
      permissionRequest: {
        requestId: "permission-1",
        toolName: "lookup_score",
      },
    });

    sdk.registerAgent(agent);
    sdk.registerConnection({ id: "echo-local", kind: "echo" });

    const session = await sdk.openSession({
      id: "interview-permission-default",
      connection: "echo-local",
    });

    const result = await session.send("Request permission");
    const seenRequests: string[] = [];
    const allowedResult = await session.send("Allow permission", {
      onPermissionRequest(request) {
        seenRequests.push(request.requestId);
        return "allow";
      },
    });

    expect(result.text).toBe("Echo: Request permission");
    expect(allowedResult.text).toBe("Echo: Allow permission");
    expect(seenRequests).toEqual(["permission-1"]);
    expect(state.permissionDecisions).toEqual(["deny", "allow"]);

    await sdk.close();
  });

  it("denies a permission that resolves after the active send closes", async () => {
    const permissionGate = deferred();
    const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store: new MemorySessionStore() });
    const { agent, state } = createEchoAgent({
      permissionRequest: {
        requestId: "permission-2",
        toolName: "lookup_score",
      },
    });

    sdk.registerAgent(agent);
    sdk.registerConnection({ id: "echo-local", kind: "echo" });

    const session = await sdk.openSession({
      id: "interview-permission-close",
      connection: "echo-local",
    });
    const events: AgentEvent[] = [];
    const sending = session.send("Wait for permission", {
      async onPermissionRequest() {
        await permissionGate.promise;
        return "allow" as const;
      },
      onEvent(event) {
        events.push(event);
      },
    });

    await vi.waitFor(() => {
      expect(state.permissionRequestCount).toBe(1);
    });

    const closing = session.close();
    permissionGate.resolve();
    const sendResult = expect(sending).rejects.toThrow(
      'Session "interview-permission-close" is closed.',
    );

    await sendResult;
    await closing;

    expect(state.permissionDecisions).toEqual(["deny"]);
    expect(events).toEqual([]);
  });
});
