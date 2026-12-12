import { createHash } from "node:crypto";
import { compact, type CompactOptions, type Summarizer } from "./compaction.js";
import { rebaseHistory, type RebaseOptions } from "./rebase.js";
import { SessionStoreNotFoundError, type JsonObject, type SessionKey, type SessionMessage,
  type SessionState, type SessionStore } from "../store/types.js";

export async function loadSession(store: SessionStore, key: SessionKey) {
  const session = await store.get(key);
  if (!session) throw new SessionStoreNotFoundError(key);
  return session;
}

export function requireIdle(state: SessionState) {
  if (state.toolExecutions.some(effect => effect.status === "pending")) {
    throw new Error("Session has an unresolved tool execution.");
  }
  if (state.requests.some(row => (typeof row.owner === "string" && Number(row.expires) > Date.now()) ||
      ["sent","acknowledged","pending"].includes(String(row.status)))) {
    throw new Error("Session has an active or unresolved turn.");
  }
}

export interface HistorySnapshot {
  version: string;
  messages: readonly SessionMessage[];
}
export function snapshots(state: SessionState): readonly HistorySnapshot[] {
  return (state.metadata?.historyArchive ?? []) as unknown as readonly HistorySnapshot[];
}

export function rewrite(state: SessionState, messages: readonly SessionMessage[], historyVersion: string, extra: JsonObject = {}) {
  const old = snapshots(state).map(s => ({version:s.version, messages:s.messages.map(m=>({...m}))}));
  const prior = state.metadata?.retiredNativeIdHashes;
  const hashes = new Set(Array.isArray(prior) ? prior : []);
  for (const binding of state.nativeBindings) {
    if (typeof binding.nativeId === "string") hashes.add(nativeIdHash(binding.id,binding.nativeId));
  }
  return {
    historyVersion,
    messages:{deleteIds:state.messages.map(m=>m.id),upsert:messages.map((m,i)=>({...m,sequence:i+1}))},
    nativeBindings:{deleteIds:state.nativeBindings.map(b=>b.id)},
    metadata:{...state.metadata,...extra,retiredNativeIdHashes:[...hashes],
      historyArchive:[...old,{version:state.historyVersion,messages:state.messages.map(m=>({...m}))}]}
  };
}

export function nativeIdHash(connectionId: string, nativeId: string) {
  return createHash("sha256").update(JSON.stringify([connectionId,nativeId])).digest("hex");
}

export function requireWholeTools(messages: readonly SessionMessage[], ids: ReadonlySet<string>) {
  for (let i=1;i<messages.length;i++) {
    const result = messages[i]!;
    const previous = messages[i-1]!;
    if (result.role === "tool" && ids.has(result.id) !== ids.has(previous.id)) {
      throw new Error("Tool boundary requires messages " + previous.id + " and " + result.id);
    }
  }
}

export function inputsFor(state: SessionState, id: string) {
  const record = state.compressionRecords.find(r=>r.id === id);
  if (!record) throw new Error("Unknown compression " + id);
  const messages = snapshots(state).find(s=>s.version === record.inputHistoryVersion)?.messages ?? [];
  const start = messages.findIndex(m=>m.id === record.fromMessageId);
  const end = messages.findIndex(m=>m.id === record.toMessageId);
  if (start < 0 || end < start) throw new Error("Missing source range for " + id);
  return {record,inputs:messages.slice(start,end+1)};
}

export function createHistoryHandle(store: SessionStore,key: SessionKey,summarize?: Summarizer) {
  return {
    async query() {
      const {state} = await loadSession(store,key);
      return {historyVersion:state.historyVersion,messages:state.messages};
    },
    compactContext: (options: CompactOptions) => compact(store,key,options,summarize),
    rebase: (options: RebaseOptions) => rebaseHistory(store,key,options)
  };
}
