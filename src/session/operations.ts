import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { JsonValue, SessionKey } from "../store/types.js";
import type { TurnJournal } from "./turn.js";

export interface Operation {
  key: string;
  tool: string;
  input: JsonValue;
}

export class OperationPendingError extends Error {
  readonly code = "OPERATION_PENDING";
  constructor(readonly operationKey: string) {
    super("Operation requires host confirmation.");
  }
}

// The trusted executor chooses the key and supplies the lookup. Transport call IDs
// may identify Pi calls within a turn. Only host lookup can resolve an uncertain effect.
export async function runOperation(
  journal: TurnJournal,
  operation: Operation,
  execute: () => Promise<JsonValue>,
  lookup?: () => Promise<JsonValue | undefined>,
  signal?: AbortSignal,
  readOnly = false,
): Promise<JsonValue> {
  const id = JSON.stringify([operation.tool, operation.key]);
  const token = randomUUID();
  signal?.throwIfAborted();
  const reservation = await journal.transact((session) => {
    const existing = session.state.toolExecutions.find((row) => row.id === id);
    if (existing) {
      if (!isDeepStrictEqual(existing.input, operation.input))
        throw new Error("Operation key conflict.");
      return { value: existing };
    }
    const request = journal.owned(session);
    if (!["sent", "acknowledged"].includes(String(request.status)))
      throw new Error("Inactive operation.");
    signal?.throwIfAborted();
    if (readOnly) return { value: undefined };
    return {
      value: undefined,
      changes: {
        toolExecutions: {
          upsert: [
            {
              ...operation,
              token,
              id,
              requestId: journal.requestId,
              status: "pending",
            },
          ],
        },
      },
    };
  });
  if (reservation?.status === "completed")
    return reservation.result as JsonValue;
  signal?.throwIfAborted();
  const result = reservation ? await lookup?.() : await execute();
  if (result === undefined) throw new OperationPendingError(operation.key);
  return journal.transact((session) => {
    const row = session.state.toolExecutions.find((r) => r.id === id);
    if (readOnly && !reservation && !row) {
      journal.owned(session);
      return {value: result, changes: {toolExecutions: {upsert: [{
        ...operation, id, token, requestId: journal.requestId, status: "completed", result,
      }]}}};
    }
    if (
      !row ||
      row.token !== (reservation?.token ?? token) ||
      !isDeepStrictEqual(row.input, operation.input)
    )
      throw new Error("Operation reservation lost.");
    if (row.status === "completed") return { value: row.result as JsonValue };
    return {
      value: result,
      changes: {
        toolExecutions: { upsert: [{ ...row, status: "completed", result }] },
      },
    };
  });
}

// Host-only recovery after a crash. A missing receipt leaves the reservation fenced.
export async function reconcilePendingOperations(
  journal: TurnJournal,
  lookup: (tool: string, key: string, identity: SessionKey & { requestId: string }) => Promise<JsonValue | undefined>,
): Promise<void> {
  const pending = await journal.transact(({ state }) => ({
    value: state.toolExecutions.filter(row => row.status === "pending"),
  }));
  for (const operation of pending) {
    const { tool, key, requestId } = operation;
    if (typeof tool !== "string" || typeof key !== "string" || typeof requestId !== "string")
      throw new Error("Invalid stored operation identity.");
    const result = await lookup(tool, key, { ...journal.key, requestId });
    await journal.transact(({ state }) => {
      const current = state.toolExecutions.find(row => row.id === operation.id);
      if (!current || current.token !== operation.token || current.requestId !== requestId)
        throw new Error("Operation reservation lost.");
      if (current.status === "completed") return { value: undefined };
      if (!isDeepStrictEqual(current, operation)) throw new Error("Operation reservation changed.");
      if (result === undefined) throw new OperationPendingError(key);
      return { value: undefined, changes: {
        toolExecutions: { upsert: [{ ...current, status: "completed", result }] },
      } };
    });
  }
}
