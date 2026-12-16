export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export interface SessionKey {
  readonly projectId: string;
  readonly sessionId: string;
}

export type SessionRole = "system" | "user" | "assistant" | "tool";

export interface SessionMessage {
  readonly id: string;
  readonly role: SessionRole;
  readonly text: string;
  readonly sequence: number;
  readonly turn: number;
  readonly createdAt: string;
  readonly requestId?: string;
}

export type SessionRequestRecord = JsonObject & {
  readonly id: string;
};

export type ToolExecutionRecord = JsonObject & {
  readonly id: string;
};

export type NativeBindingRecord = JsonObject & {
  readonly id: string;
};

export type CatalogSnapshotRecord = JsonObject & {
  readonly id: string;
};

export interface CompressionRecord {
  readonly id: string;
  readonly inputHistoryVersion: string;
  readonly outputHistoryVersion: string;
  readonly fromMessageId: string;
  readonly toMessageId: string;
  readonly retainedMessageIds: readonly string[];
  readonly summary: string;
  readonly createdAt: string;
  readonly prompt?: string;
  readonly source?: string;
}

export interface SessionState {
  readonly historyVersion: string;
  readonly messages: readonly SessionMessage[];
  readonly requests: readonly SessionRequestRecord[];
  readonly toolExecutions: readonly ToolExecutionRecord[];
  readonly nativeBindings: readonly NativeBindingRecord[];
  readonly catalogSnapshots: readonly CatalogSnapshotRecord[];
  readonly compressionRecords: readonly CompressionRecord[];
  readonly metadata?: JsonObject;
}

export interface StoredSession {
  readonly key: SessionKey;
  readonly revision: number;
  readonly state: SessionState;
}

export interface SessionInfo {
  readonly key: SessionKey;
  readonly revision: number;
  readonly historyVersion: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CollectionChanges<T extends { readonly id: string }> {
  readonly upsert?: readonly T[];
  readonly deleteIds?: readonly string[];
}

export interface SessionChanges {
  readonly historyVersion?: string;
  readonly messages?: CollectionChanges<SessionMessage>;
  readonly requests?: CollectionChanges<SessionRequestRecord>;
  readonly toolExecutions?: CollectionChanges<ToolExecutionRecord>;
  readonly nativeBindings?: CollectionChanges<NativeBindingRecord>;
  readonly catalogSnapshots?: CollectionChanges<CatalogSnapshotRecord>;
  readonly compressionRecords?: CollectionChanges<CompressionRecord>;
  readonly metadata?: JsonObject;
}

export interface StorageStats {
  sessionCount: number;
  messageCount: number;
  archiveCount: number;
  /** Whole database, including other projects. Excludes WAL and sidecars. */
  databaseBytes?: number;
  reclaimableBytes?: number;
}

export interface SessionStore {
  getStorageStats?(projectId: string): Promise<StorageStats>;
  vacuum?(): Promise<void>;
  create(key: SessionKey, initial: SessionState): Promise<StoredSession>;
  get(key: SessionKey): Promise<StoredSession | undefined>;
  list(projectId: string): AsyncIterable<SessionInfo>;
  update(
    key: SessionKey,
    expectedRevision: number,
    changes: SessionChanges,
  ): Promise<StoredSession>;
  delete(key: SessionKey, expectedRevision: number): Promise<void>;
}

export class SessionStoreConflictError extends Error {
  readonly code = "SESSION_STORE_CONFLICT";

  constructor(
    message = "The session was changed by another writer.",
    readonly expectedRevision?: number,
    readonly actualRevision?: number,
  ) {
    super(message);
    this.name = "SessionStoreConflictError";
  }
}

export class SessionStoreNotFoundError extends Error {
  readonly code = "SESSION_STORE_NOT_FOUND";

  constructor(readonly key: SessionKey) {
    super(
      `Session "${key.sessionId}" was not found in project "${key.projectId}".`,
    );
    this.name = "SessionStoreNotFoundError";
  }
}

export class SessionStoreValidationError extends Error {
  readonly code = "SESSION_STORE_VALIDATION";

  constructor(message: string) {
    super(message);
    this.name = "SessionStoreValidationError";
  }
}

export function isSessionStoreConflict(
  error: unknown,
): error is SessionStoreConflictError {
  return (
    error instanceof SessionStoreConflictError ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "SESSION_STORE_CONFLICT")
  );
}

export function cloneSessionState(state: SessionState): SessionState {
  return JSON.parse(JSON.stringify(state)) as SessionState;
}

export function normalizeSessionState(state: SessionState): SessionState {
  if (
    typeof state !== "object" ||
    state === null ||
    typeof state.historyVersion !== "string" ||
    state.historyVersion.length === 0
  ) {
    throw new SessionStoreValidationError(
      "Session state requires a non-empty historyVersion.",
    );
  }

  validateCollection("messages", state.messages);
  validateCollection("requests", state.requests);
  validateCollection("toolExecutions", state.toolExecutions);
  validateCollection("nativeBindings", state.nativeBindings);
  validateCollection("catalogSnapshots", state.catalogSnapshots);
  validateCollection("compressionRecords", state.compressionRecords);

  const messageSequences = new Set<number>();
  for (const item of state.messages) {
    if (!Number.isInteger(item.sequence) || item.sequence < 0) {
      throw new SessionStoreValidationError(
        `Message "${item.id}" has an invalid sequence.`,
      );
    }
    if (messageSequences.has(item.sequence)) {
      throw new SessionStoreValidationError(
        `Message sequence ${item.sequence} is duplicated.`,
      );
    }
    messageSequences.add(item.sequence);
  }

  const normalized = cloneSessionState({
    ...state,
    messages: [...state.messages].sort(
      (left, right) => left.sequence - right.sequence,
    ),
  });

  return normalized;
}

export function applySessionChanges(
  state: SessionState,
  changes: SessionChanges,
): SessionState {
  const nextMessages = applyCollection(
    state.messages,
    changes.messages,
    "message",
  );
  const nextState: SessionState = {
    ...state,
    historyVersion: changes.historyVersion ?? state.historyVersion,
    messages: nextMessages,
    requests: applyCollection(
      state.requests,
      changes.requests,
      "request",
    ),
    toolExecutions: applyCollection(
      state.toolExecutions,
      changes.toolExecutions,
      "tool execution",
    ),
    nativeBindings: applyCollection(
      state.nativeBindings,
      changes.nativeBindings,
      "native binding",
    ),
    catalogSnapshots: applyCollection(
      state.catalogSnapshots,
      changes.catalogSnapshots,
      "catalog snapshot",
    ),
    compressionRecords: applyCollection(
      state.compressionRecords,
      changes.compressionRecords,
      "compression record",
    ),
    ...(changes.metadata === undefined ? {} : { metadata: changes.metadata }),
  };

  return normalizeSessionState(nextState);
}

function validateCollection(
  name: string,
  items: readonly { readonly id: string }[],
): void {
  if (!Array.isArray(items)) {
    throw new SessionStoreValidationError(
      `Session state requires a ${name} array.`,
    );
  }

  const ids = new Set<string>();
  for (const item of items) {
    if (
      typeof item !== "object" ||
      item === null ||
      typeof item.id !== "string" ||
      item.id.length === 0
    ) {
      throw new SessionStoreValidationError(
        `Every ${name} requires a non-empty ID.`,
      );
    }
    if (ids.has(item.id)) {
      throw new SessionStoreValidationError(
        `${name} "${item.id}" is duplicated.`,
      );
    }
    ids.add(item.id);
  }
}

function applyCollection<T extends { readonly id: string }>(
  current: readonly T[],
  changes: CollectionChanges<T> | undefined,
  label: string,
): readonly T[] {
  if (!changes) {
    return cloneJson(current);
  }

  const deleteIds = new Set(changes.deleteIds ?? []);
  const result = current
    .filter((item) => !deleteIds.has(item.id))
    .map((item) => cloneJson(item));
  const positions = new Map(
    result.map((item, index) => [item.id, index] as const),
  );
  const upsertIds = new Set<string>();

  for (const item of changes.upsert ?? []) {
    if (typeof item.id !== "string" || item.id.length === 0) {
      throw new SessionStoreValidationError(
        `Every ${label} update requires a non-empty ID.`,
      );
    }
    if (upsertIds.has(item.id)) {
      throw new SessionStoreValidationError(
        `${capitalize(label)} "${item.id}" is duplicated in one update.`,
      );
    }
    upsertIds.add(item.id);

    const position = positions.get(item.id);
    if (position === undefined) {
      positions.set(item.id, result.length);
      result.push(cloneJson(item));
    } else {
      result[position] = cloneJson(item);
    }
  }

  validateCollection(`${label}s`, result);
  return result;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function capitalize(value: string): string {
  return value.length === 0
    ? value
    : `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}
