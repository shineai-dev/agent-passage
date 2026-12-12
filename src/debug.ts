import type { NativeCompactionEvent, NativeTranscript } from "./adapters/types.js";
import { inputsFor, loadSession, nativeIdHash, snapshots } from "./session/history.js";
import type { NativeBindingRecord, SessionKey, SessionState, SessionStore } from "./store/types.js";
import { isSessionStoreConflict } from "./store/types.js";

export type NativeHistoryReader = (binding: NativeBindingRecord) => Promise<NativeTranscript>;

export function createDebugHandle(store: SessionStore,key: SessionKey,readNative?: NativeHistoryReader) {
  function isRetained(state: SessionState, binding: NativeBindingRecord) {
    const hashes = state.metadata?.retiredNativeIdHashes;
    return binding.projectId === key.projectId && binding.sessionId === key.sessionId &&
      typeof binding.nativeId === "string" &&
      (binding.historyVersion === undefined || binding.historyVersion === state.historyVersion) &&
      !(Array.isArray(hashes) && hashes.includes(nativeIdHash(binding.id, binding.nativeId)));
  }
  function retained(state: SessionState, id: string) {
    const binding = state.nativeBindings.find(b => b.id === id && isRetained(state, b));
    if (!binding) throw new Error("Unknown retained binding.");
    return binding;
  }
  return {
    async listSessions() {
      const sessions = [];
      for await (const info of store.list(key.projectId)) sessions.push(info);
      return sessions;
    },
    async inspect() {
      const {state} = await loadSession(store,key);
      return {source:"sdk",historyVersion:state.historyVersion,messages:state.messages,versions:snapshots(state),
        requests:state.requests,toolExecutions:state.toolExecutions,catalogSnapshots:state.catalogSnapshots,
        compressionRecords:state.compressionRecords,bindings:state.nativeBindings.filter(b => isRetained(state, b)).map(b=>({...b,
          nativeCompaction:Array.isArray(b.observations) && b.observations.length ? "observed" : "unobserved"}))};
    },
    async compression(id: string) {
      const {state} = await loadSession(store,key);
      const {record,inputs} = inputsFor(state,id);
      const parents = new Set(state.compressionRecords.map(r=>r.id));
      return {record,inputs,parentCompressionIds:inputs.filter(m=>parents.has(m.id)).map(m=>m.id)};
    },
    async lineage(messageId: string) {
      const {state} = await loadSession(store,key);
      const related = new Set([messageId]);
      return state.compressionRecords.filter(record=>{
        if (related.has(record.id) || inputsFor(state,record.id).inputs.some(m=>related.has(m.id))) {
          related.add(record.id);
          return true;
        }
        return false;
      });
    },
    async readHistory(bindingId: string) {
      const {state} = await loadSession(store,key);
      const binding = retained(state,bindingId);
      if (!readNative) throw new Error("Native history read unavailable.");
      const transcript = await readNative(binding);
      const current = retained((await loadSession(store,key)).state,bindingId);
      if (current.nativeId !== binding.nativeId) throw new Error("Binding changed during replay.");
      return {source:"native",historyVersion:binding.historyVersion ?? state.historyVersion,transcript};
    },
    async observeNativeCompaction(bindingId: string,nativeId: string,event: NativeCompactionEvent) {
      for (;;) {
        const {state,revision} = await loadSession(store,key);
        const binding = retained(state,bindingId);
        if (binding.nativeId !== nativeId || event.type !== "native-compaction") throw new Error("Unattributed native event.");
        const observations = Array.isArray(binding.observations) ? binding.observations : [];
        try {
          await store.update(key,revision,{nativeBindings:{upsert:[{...binding,observations:[...observations,
            {...event,source:"sdk",createdAt:new Date().toISOString()}]}]}});
          return;
        } catch (error) {
          if (!isSessionStoreConflict(error)) throw error;
        }
      }
    }
  };
}
