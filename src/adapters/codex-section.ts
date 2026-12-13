import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

type SectionRequest = (method: string, params: Record<string, unknown>) => Promise<unknown>;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Codex section response.");
  }
  return value as Record<string, unknown>;
}

function sectionId(value: unknown): string {
  const section = record(value);
  if (typeof section.id !== "string" || !section.id || typeof section.name !== "string") {
    throw new Error("Invalid Codex section identity.");
  }
  return section.id;
}

async function exists(id: string, request: SectionRequest): Promise<boolean> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const page = record(await request("threadSection/list", cursor === undefined ? {} : { cursor }));
    if (!Array.isArray(page.data)) throw new Error("Invalid Codex section list.");
    if (page.data.map(sectionId).includes(id)) return true;
    if (page.nextCursor == null) return false;
    if (typeof page.nextCursor !== "string" || seen.has(page.nextCursor)) {
      throw new Error("Invalid or repeated Codex section cursor.");
    }
    cursor = page.nextCursor;
    seen.add(cursor);
  } while (true);
}

export async function bindCodexSection(
  directory: string,
  name: string,
  threadId: string,
  request: SectionRequest,
): Promise<void> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(directory, "thread-section.sqlite"));
  let id: string;
  try {
    // A native lock is released on process exit. Never block the event loop
    // waiting for another connection whose RPC may need that same loop.
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (!(error instanceof Error && "errcode" in error && error.errcode === 5)
            || Date.now() >= deadline) throw error;
        await delay(25);
      }
    }
    db.exec("CREATE TABLE IF NOT EXISTS binding (slot INTEGER PRIMARY KEY CHECK(slot = 1), id TEXT NOT NULL)");
    const saved = db.prepare("SELECT id FROM binding WHERE slot = 1").get()?.id;
    if (typeof saved === "string" && await exists(saved, request)) {
      id = saved;
    } else {
      const created = record(await request("threadSection/create", { name }));
      id = sectionId(created.section);
      db.prepare("INSERT OR REPLACE INTO binding VALUES (1, ?)").run(id);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  record(await request("thread/section/move", { threadId, sectionId: id }));
}
