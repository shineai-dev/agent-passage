import {
  applySessionChanges,
  cloneSessionState,
  normalizeSessionState,
  SessionStoreConflictError,
  SessionStoreNotFoundError,
  type SessionChanges,
  type SessionInfo,
  type SessionKey,
  type SessionState,
  type SessionStore,
  type StoredSession,
} from "./types.js";

interface MemoryRecord extends StoredSession {
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, MemoryRecord>();

  async create(
    key: SessionKey,
    initial: SessionState,
  ): Promise<StoredSession> {
    const state = normalizeSessionState(initial);
    const storageKey = storageKeyFor(key);
    if (this.sessions.has(storageKey)) {
      throw new SessionStoreConflictError(
        `Session "${key.sessionId}" already exists in project "${key.projectId}".`,
      );
    }

    const timestamp = new Date().toISOString();
    const record: MemoryRecord = {
      key: cloneKey(key),
      revision: 1,
      state,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.sessions.set(storageKey, record);
    return storedSession(record);
  }

  async get(key: SessionKey): Promise<StoredSession | undefined> {
    const record = this.sessions.get(storageKeyFor(key));
    return record ? storedSession(record) : undefined;
  }

  async *list(projectId: string): AsyncIterable<SessionInfo> {
    const records = [...this.sessions.values()]
      .filter((record) => record.key.projectId === projectId)
      .sort(
        (left, right) =>
          right.updatedAt.localeCompare(left.updatedAt) ||
          left.key.sessionId.localeCompare(right.key.sessionId),
      );

    for (const record of records) {
      yield sessionInfo(record);
    }
  }

  async update(
    key: SessionKey,
    expectedRevision: number,
    changes: SessionChanges,
  ): Promise<StoredSession> {
    const storageKey = storageKeyFor(key);
    const current = this.sessions.get(storageKey);
    if (!current) {
      throw new SessionStoreNotFoundError(key);
    }
    if (current.revision !== expectedRevision) {
      throw new SessionStoreConflictError(
        `Expected revision ${expectedRevision}, found ${current.revision}.`,
        expectedRevision,
        current.revision,
      );
    }

    const nextState = applySessionChanges(current.state, changes);
    const next: MemoryRecord = {
      key: cloneKey(key),
      revision: current.revision + 1,
      state: cloneSessionState(nextState),
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    };
    this.sessions.set(storageKey, next);
    return storedSession(next);
  }

  async delete(key: SessionKey, expectedRevision: number): Promise<void> {
    const storageKey = storageKeyFor(key);
    const current = this.sessions.get(storageKey);
    if (!current) {
      throw new SessionStoreNotFoundError(key);
    }
    if (current.revision !== expectedRevision) {
      throw new SessionStoreConflictError(
        `Expected revision ${expectedRevision}, found ${current.revision}.`,
        expectedRevision,
        current.revision,
      );
    }

    this.sessions.delete(storageKey);
  }
}

function storageKeyFor(key: SessionKey): string {
  return JSON.stringify([key.projectId, key.sessionId]);
}

function cloneKey(key: SessionKey): SessionKey {
  return {
    projectId: key.projectId,
    sessionId: key.sessionId,
  };
}

function storedSession(record: MemoryRecord): StoredSession {
  return {
    key: cloneKey(record.key),
    revision: record.revision,
    state: cloneSessionState(record.state),
  };
}

function sessionInfo(record: MemoryRecord): SessionInfo {
  return {
    key: cloneKey(record.key),
    revision: record.revision,
    historyVersion: record.state.historyVersion,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}
