import { randomUUID } from "node:crypto";
import type { AgentEvent } from "../adapters/types.js";
import type { SendResult } from "../sdk.js";
import {
  isSessionStoreConflict,
  type SessionStore,
  type SessionKey,
  type StoredSession,
  type JsonValue,
  type SessionChanges,
  type SessionRequestRecord,
} from "../store/types.js";

export interface Decision<T> {
  value: T;
  changes?: SessionChanges;
}
const leaseMs = 60_000;

function live(record: SessionRequestRecord) {
  return (
    typeof record.owner === "string" && Number(record.expires) > Date.now()
  );
}

export function assembleText(previous: string, event: AgentEvent): string {
  if (event.type === "final-text") return event.text;
  if (event.type === "text-delta") return previous + event.text;
  return previous;
}

export class TurnPendingError extends Error {
  readonly code = "TURN_PENDING";
  constructor(
    readonly requestId: string,
    readonly text: string,
  ) {
    super("Previous dispatch requires confirmation.");
  }
}

export class TurnJournal {
  private readonly owner = randomUUID();
  constructor(
    private readonly store: SessionStore,
    readonly key: SessionKey,
    readonly requestId: string,
    readonly connection: string,
    readonly input: string,
  ) {}

  // Re-evaluate predicates after every competing commit. Callbacks must be pure.
  async transact<T>(
    decide: (session: StoredSession) => Decision<T>,
  ): Promise<T> {
    for (;;) {
      const session = await this.store.get(this.key);
      if (!session) throw new Error("Stored session no longer exists.");
      const decision = decide(session);
      if (!decision.changes) return decision.value;
      try {
        await this.store.update(this.key, session.revision, decision.changes);
        return decision.value;
      } catch (error) {
        if (!isSessionStoreConflict(error)) throw error;
      }
    }
  }

  claim(): Promise<SendResult | undefined> {
    return this.transact<SendResult | undefined>(({ state }) => {
      const row = state.requests.find((r) => r.id === this.requestId);
      if (
        row &&
        (row.connection !== this.connection || row.input !== this.input)
      )
        throw new Error("Request ID conflict with connection or input.");
      if (row?.status === "completed")
        return {
          value: {
            requestId: row.id,
            text: String(row.text),
            events: row.events as unknown as AgentEvent[],
          },
        };
      if (state.requests.some(live))
        throw new Error("Session already has a turn in progress.");
      const pending = state.toolExecutions.find(op => op.status === "pending");
      if (pending) {
        const original = state.requests.find(request => request.id === pending.requestId);
        throw new TurnPendingError(String(pending.requestId), String(original?.text ?? ""));
      }
      if (row && row.status !== "unsent")
        throw new TurnPendingError(row.id, String(row.text));
      if (!row && state.messages.some((m) => m.requestId === this.requestId))
        throw new Error("Request ID conflict with legacy history.");
      return {
        value: undefined,
        changes: {
          requests: {
            upsert: [
              {
                id: this.requestId,
                owner: this.owner,
                expires: Date.now() + leaseMs,
                connection: this.connection,
                input: this.input,
                status: "unsent",
                text: "",
                events: [],
              },
            ],
          },
        },
      };
    });
  }

  /** Host explicitly retires an uncertain native dispatch after reconciling its writes. */
  confirmAbandoned() {
    return this.transact(({ state }) => {
      const row = state.requests.find(request => request.id === this.requestId);
      if (!row || row.input !== this.input || row.connection !== this.connection)
        throw new Error("Request identity mismatch.");
      if (row.status === "abandoned") return { value: undefined };
      if (live(row) || !["sent", "acknowledged", "pending"].includes(String(row.status)))
        throw new Error("Request cannot be abandoned.");
      if (state.toolExecutions.some(op => op.requestId === row.id && op.status === "pending"))
        throw new TurnPendingError(row.id, String(row.text));
      return { value: undefined, changes: {
        requests: { upsert: [{ ...row, owner: null, expires: 0, status: "abandoned" }] },
      } };
    });
  }

  owned(session: StoredSession) {
    const row = session.state.requests.find((r) => r.id === this.requestId);
    if (!row || row.owner !== this.owner || !live(row))
      throw new Error("Turn claim expired.");
    return row;
  }

  private change(
    build: (
      row: SessionRequestRecord,
      session: StoredSession,
    ) => SessionChanges,
  ) {
    return this.transact((session) => ({
      value: undefined,
      changes: build(this.owned(session), session),
    }));
  }

  renew() {
    return this.change((row) => ({
      requests: { upsert: [{ ...row, expires: Date.now() + leaseMs }] },
    }));
  }
  markSent() {
    return this.change((row) => ({
      requests: { upsert: [{ ...row, status: "sent" }] },
    }));
  }

  observe(event: AgentEvent) {
    return this.change((row) => ({
      requests: {
        upsert: [
          {
            ...row,
            status: "acknowledged",
            text: assembleText(String(row.text), event),
            events: [
              ...(Array.isArray(row.events) ? row.events : []),
              JSON.parse(JSON.stringify(event)) as JsonValue,
            ],
          },
        ],
      },
    }));
  }

  finish() {
    return this.change((row, { state }) => {
      if (
        state.toolExecutions.some(
          (op) => op.requestId === this.requestId && op.status === "pending",
        )
      )
        throw new TurnPendingError(row.id, String(row.text));
      const last = state.messages.at(-1);
      const sequence = (last?.sequence ?? 0) + 1;
      const base = {
        turn: (last?.turn ?? 0) + 1,
        requestId: this.requestId,
        createdAt: new Date().toISOString(),
      };
      return {
        requests: {
          upsert: [{ ...row, status: "completed", owner: null, expires: 0 }],
        },
        messages: {
          upsert: [
            {
              ...base,
              id: randomUUID(),
              role: "user",
              sequence,
              text: this.input,
            },
            {
              ...base,
              id: randomUUID(),
              role: "assistant",
              sequence: sequence + 1,
              text: String(row.text),
            },
          ],
        },
      };
    });
  }

  release(knownUnsent = false) {
    return this.transact(({ state }) => {
      const row = state.requests.find((r) => r.id === this.requestId);
      if (!row || row.owner !== this.owner) return { value: undefined };
      return {
        value: undefined,
        changes: {
          requests: {
            upsert: [
              {
                ...row,
                owner: null,
                expires: 0,
                status:
                  knownUnsent || row.status === "unsent" ? "unsent" : "pending",
              },
            ],
          },
        },
      };
    });
  }
}
