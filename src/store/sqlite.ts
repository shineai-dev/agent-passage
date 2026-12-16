import { DatabaseSync } from "node:sqlite";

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
  type StorageStats,
} from "./types.js";

interface SessionRow {
  readonly project_id: string;
  readonly session_id: string;
  readonly revision: number;
  readonly state_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export class SqliteSessionStore implements SessionStore {
  private readonly database: DatabaseSync;
  private closed = false;

  constructor(filename: string) {
    this.database = new DatabaseSync(filename);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS agent_passage_sessions (
        project_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, session_id)
      );

      CREATE INDEX IF NOT EXISTS agent_passage_sessions_project_updated
        ON agent_passage_sessions (project_id, updated_at DESC, session_id);
    `);
  }

  async create(
    key: SessionKey,
    initial: SessionState,
  ): Promise<StoredSession> {
    this.assertOpen();
    const state = normalizeSessionState(initial);
    const timestamp = new Date().toISOString();
    const result = this.database
      .prepare(`
        INSERT INTO agent_passage_sessions (
          project_id,
          session_id,
          revision,
          state_json,
          created_at,
          updated_at
        )
        VALUES (?, ?, 1, ?, ?, ?)
        ON CONFLICT (project_id, session_id) DO NOTHING
      `)
      .run(
        key.projectId,
        key.sessionId,
        JSON.stringify(state),
        timestamp,
        timestamp,
      );

    if (result.changes === 0) {
      throw new SessionStoreConflictError(
        `Session "${key.sessionId}" already exists in project "${key.projectId}".`,
      );
    }

    return {
      key: cloneKey(key),
      revision: 1,
      state,
    };
  }

  async get(key: SessionKey): Promise<StoredSession | undefined> {
    this.assertOpen();
    const row = this.readRow(key);
    return row ? storedSession(row) : undefined;
  }

  async *list(projectId: string): AsyncIterable<SessionInfo> {
    this.assertOpen();
    const rows = this.database
      .prepare(`
        SELECT
          project_id,
          session_id,
          revision,
          state_json,
          created_at,
          updated_at
        FROM agent_passage_sessions
        WHERE project_id = ?
        ORDER BY updated_at DESC, session_id ASC
      `)
      .all(projectId) as unknown as SessionRow[];

    for (const row of rows) {
      const state = parseState(row.state_json);
      yield {
        key: {
          projectId: row.project_id,
          sessionId: row.session_id,
        },
        revision: row.revision,
        historyVersion: state.historyVersion,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    }
  }

  async update(
    key: SessionKey,
    expectedRevision: number,
    changes: SessionChanges,
  ): Promise<StoredSession> {
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");

    try {
      const current = this.readRow(key);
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

      const nextState = applySessionChanges(
        parseState(current.state_json),
        changes,
      );
      const nextRevision = current.revision + 1;
      const updatedAt = new Date().toISOString();
      const result = this.database
        .prepare(`
          UPDATE agent_passage_sessions
          SET revision = ?, state_json = ?, updated_at = ?
          WHERE project_id = ? AND session_id = ? AND revision = ?
        `)
        .run(
          nextRevision,
          JSON.stringify(nextState),
          updatedAt,
          key.projectId,
          key.sessionId,
          expectedRevision,
        );

      if (result.changes !== 1) {
        throw new SessionStoreConflictError(
          "The session changed while the update was being committed.",
          expectedRevision,
        );
      }

      this.database.exec("COMMIT");
      return {
        key: cloneKey(key),
        revision: nextRevision,
        state: nextState,
      };
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the operation error when SQLite already ended the transaction.
      }
      throw error;
    }
  }

  async delete(key: SessionKey, expectedRevision: number): Promise<void> {
    this.assertOpen();
    const current = this.readRow(key);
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

    const result = this.database
      .prepare(`
        DELETE FROM agent_passage_sessions
        WHERE project_id = ? AND session_id = ? AND revision = ?
      `)
      .run(key.projectId, key.sessionId, expectedRevision);

    if (result.changes !== 1) {
      throw new SessionStoreConflictError(
        "The session changed while it was being deleted.",
        expectedRevision,
      );
    }
  }

  async getStorageStats(projectId: string): Promise<StorageStats> {
    this.assertOpen();
    const row = this.database.prepare(`
      SELECT count(*) AS sessions,
        coalesce(sum(json_array_length(state_json, '$.messages')), 0) AS messages,
        coalesce(sum(json_array_length(state_json, '$.metadata.historyArchive')), 0) AS archives,
        (SELECT page_count FROM pragma_page_count) AS pages,
        (SELECT page_size FROM pragma_page_size) AS size,
        (SELECT freelist_count FROM pragma_freelist_count) AS free
      FROM agent_passage_sessions WHERE project_id = ?
    `).get(projectId)!;
    return {
      sessionCount: Number(row.sessions), messageCount: Number(row.messages),
      archiveCount: Number(row.archives), databaseBytes: Number(row.pages) * Number(row.size),
      reclaimableBytes: Number(row.free) * Number(row.size),
    };
  }

  async vacuum(): Promise<void> {
    this.assertOpen();
    this.database.exec("VACUUM");
    const checkpoint = this.database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (checkpoint?.busy) throw Error("VACUUM completed but WAL checkpoint is busy.");
  }

  close(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.database.close();
  }

  private readRow(key: SessionKey): SessionRow | undefined {
    return this.database
      .prepare(`
        SELECT
          project_id,
          session_id,
          revision,
          state_json,
          created_at,
          updated_at
        FROM agent_passage_sessions
        WHERE project_id = ? AND session_id = ?
      `)
      .get(key.projectId, key.sessionId) as unknown as SessionRow | undefined;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("SqliteSessionStore is closed.");
    }
  }
}

function storedSession(row: SessionRow): StoredSession {
  return {
    key: {
      projectId: row.project_id,
      sessionId: row.session_id,
    },
    revision: row.revision,
    state: cloneSessionState(parseState(row.state_json)),
  };
}

function parseState(value: string): SessionState {
  return normalizeSessionState(JSON.parse(value) as SessionState);
}

function cloneKey(key: SessionKey): SessionKey {
  return {
    projectId: key.projectId,
    sessionId: key.sessionId,
  };
}
