import type {
  AgentAdapter,
  AgentConnection,
  NativeSession,
  NativeSessionOptions,
  PermissionDecision,
  PermissionRequest,
} from "../../src/adapters/types.js";

export interface EchoAgentState {
  connectionCount: number;
  sessionCount: number;
  runCount: number;
  connectionCloseCount: number;
  sessionCloseCount: number;
  permissionRequestCount: number;
  permissionDecisions: PermissionDecision[];
  messages: string[];
  openOptions: NativeSessionOptions[];
}

export interface EchoAgentFixture {
  agent: AgentAdapter;
  state: EchoAgentState;
}

export interface EchoAgentOptions {
  connectGate?: Promise<void>;
  holdSecondDelta?: Promise<void>;
  permissionRequest?: PermissionRequest;
}

export function createEchoAgent(
  options: EchoAgentOptions = {},
): EchoAgentFixture {
  const state: EchoAgentState = {
    connectionCount: 0,
    sessionCount: 0,
    runCount: 0,
    connectionCloseCount: 0,
    sessionCloseCount: 0,
    permissionRequestCount: 0,
    permissionDecisions: [],
    messages: [],
    openOptions: [],
  };

  let connectionClosed = false;
  const connection: AgentConnection = {
    async inspect() {
      return {};
    },

    async open(openOptions) {
      state.sessionCount += 1;
      state.openOptions.push(openOptions);
      let sessionClosed = false;

      const session: NativeSession = {
        id: `echo-native-${state.sessionCount}`,
        effective: {},

        async *run(input, host, signal) {
          state.runCount += 1;
          state.messages.push(input.message);

          if (signal.aborted) {
            throw signal.reason;
          }

          if (options.permissionRequest) {
            state.permissionRequestCount += 1;
            const decision = await host.requestPermission?.(
              options.permissionRequest,
            );
            state.permissionDecisions.push(decision ?? "deny");
            signal.throwIfAborted();
          }

          yield { type: "text-delta", text: "Echo: " };

          if (options.holdSecondDelta) {
            await options.holdSecondDelta;
            signal.throwIfAborted();
          }

          yield { type: "text-delta", text: input.message };
        },

        async close() {
          if (!sessionClosed) {
            sessionClosed = true;
            state.sessionCloseCount += 1;
          }
        },
      };

      return session;
    },

    async close() {
      if (!connectionClosed) {
        connectionClosed = true;
        state.connectionCloseCount += 1;
      }
    },
  };

  return {
    agent: {
      kind: "echo",

      async connect() {
        state.connectionCount += 1;
        await options.connectGate;
        return connection;
      },
    },
    state,
  };
}
