import { randomUUID } from "node:crypto";
import { isSessionStoreConflict } from "../store/types.js";
import type { JsonObject, SessionKey, SessionMessage, SessionState, SessionStore } from "../store/types.js";
import { inputsFor, loadSession, requireIdle, requireWholeTools, rewrite } from "./history.js";

export interface RebaseOptions {
  afterMessageId: string;
  expectedHistoryVersion: string;
  operationId: string;
}

// Descend only into a summary that crosses the anchor. Its explicit keep messages
// may appear again after the summary; the source range preserves their original order.
function prefixAt(state: SessionState, messages: readonly SessionMessage[], anchor: string,
  summaries: ReadonlySet<string>): SessionMessage[] | undefined {
  const prefix: SessionMessage[] = [];
  for (const message of messages) {
    if (message.id === anchor) {
      prefix.push(message);
      requireWholeTools(messages,new Set(prefix.map(m=>m.id)));
      return prefix;
    }
    if (summaries.has(message.id)) {
      const nested = prefixAt(state,inputsFor(state,message.id).inputs,anchor,summaries);
      if (nested) return [...prefix,...nested];
    }
    prefix.push(message);
  }
}

export async function rebaseHistory(store: SessionStore,key: SessionKey,options: RebaseOptions) {
  const {state,revision} = await loadSession(store,key);
  if (!options.operationId.trim()) throw new Error("Missing rebase operation ID.");
  const prior = priorRebase(state, options);
  if (prior) return prior;
  requireIdle(state);
  if (state.historyVersion !== options.expectedHistoryVersion) throw new Error("History version conflict.");
  const prefix = prefixAt(state,state.messages,options.afterMessageId,new Set(state.compressionRecords.map(r=>r.id)));
  if (!prefix) throw new Error("Unknown anchor in current lineage. Available boundaries: " +
    state.messages.filter((_,i)=>state.messages[i+1]?.role !== "tool").map(m=>m.id).join(", "));
  const historyVersion = randomUUID();
  try {
    await store.update(key,revision,rewrite(state,prefix,historyVersion,
      {rebaseOperations:[...operationsFor(state),{...options,historyVersion}]}));
  } catch (error) {
    if (isSessionStoreConflict(error)) {
      const committed = priorRebase((await loadSession(store,key)).state, options);
      if (committed) return committed;
    }
    throw error;
  }
  return {historyVersion};
}

function operationsFor(state: SessionState) {
  return (state.metadata?.rebaseOperations ?? []) as readonly JsonObject[];
}

function priorRebase(state: SessionState, options: RebaseOptions) {
  const prior = operationsFor(state).find(op=>op.operationId === options.operationId);
  if (prior) {
    if (prior.afterMessageId !== options.afterMessageId || prior.expectedHistoryVersion !== options.expectedHistoryVersion)
      throw new Error("Rebase operation ID conflict.");
    return {historyVersion:String(prior.historyVersion)};
  }
}
