import { expect, it, vi } from "vitest";
import { MemorySessionStore } from "../src/store/memory.js";
import { TurnJournal } from "../src/session/turn.js";
import { createHistoryHandle } from "../src/session/history.js";
import { createDebugHandle } from "../src/debug.js";

const key = {projectId:"p", sessionId:"s"};
async function fixture(tool = false) {
  const store = new MemorySessionStore();
  const messages = Array.from({length:20}, (_,i) => ({
    id:String(i+1), text:"m"+(i+1), sequence:i+1, turn:Math.ceil((i+1)/2),
    role:tool && i===6 ? "tool" as const : i%2 ? "assistant" as const : "user" as const, createdAt:"now"
  }));
  await store.create(key,{historyVersion:"v1",messages,requests:[],toolExecutions:[{id:"write",status:"completed"}],
    nativeBindings:[{id:"a",nativeId:"native",projectId:"p",sessionId:"s"}],compressionRecords:[],catalogSnapshots:[]});
  return {store,messages,handle:createHistoryHandle(store,key)};
}
const range = {fromMessageId:"6",toMessageId:"12",keepMessages:["9"]};
it("compactThenRebase preserves effective inputs, lineage and completed effects",async()=>{
  const {store,messages,handle} = await fixture();
  const debug = createDebugHandle(store,key);
  const first = await handle.compactContext({...range,summary:"first"});
  const second = await handle.compactContext({fromMessageId:first.compressionId,toMessageId:"9",summary:"second"});
  expect((await handle.query()).messages.map(m=>m.text)).toEqual([...messages.slice(0,5).map(m=>m.text),"second",...messages.slice(12).map(m=>m.text)]);
  expect((await debug.compression(first.compressionId)).inputs.map(m=>m.id)).toEqual(messages.slice(5,12).map(m=>m.id));
  expect((await debug.lineage("9")).map(r=>r.id)).toEqual([first.compressionId,second.compressionId]);
  const op = {afterMessageId:"8",expectedHistoryVersion:second.historyVersion,operationId:"edit"};
  const result = await handle.rebase(op);
  expect(await handle.rebase(op)).toEqual(result);
  expect((await handle.query()).messages.map(m=>m.text)).toEqual(messages.slice(0,8).map(m=>m.text));
  expect((await store.get(key))!.state.toolExecutions).toEqual([{id:"write",status:"completed"}]);
  await expect(debug.readHistory("a")).rejects.toThrow();
});
it("rejects split tool pairs and leaves failed summaries uncommitted", async()=>{
  const {store,handle} = await fixture(true);
  const before = await store.get(key);
  await expect(handle.compactContext({fromMessageId:"7",toMessageId:"8",summary:"s"})).rejects.toThrow(/6/);
  const summarize = vi.fn(async()=>{throw Error("offline")});
  const h = createHistoryHandle(store,key,summarize);
  await expect(h.compactContext({...range,summaryPrompt:"focus"})).rejects.toThrow("offline");
  expect(summarize.mock.calls[0]?.[0]).toMatchObject({prompt:"focus",tools:[]});
  expect(await store.get(key)).toEqual(before);
  await h.compactContext({...range,summary:"ok"});
  expect(summarize).toHaveBeenCalledTimes(1);
});
it("fences slow summarization and strict edits against a live turn claim", async()=>{
  const {store,handle} = await fixture();
  const journal = new TurnJournal(store,key,"r","a","new");
  const h = createHistoryHandle(store,key,async()=>{ await journal.claim(); return "stale" });
  await expect(h.compactContext(range)).rejects.toThrow();
  await expect(handle.rebase({afterMessageId:"1",expectedHistoryVersion:"v1",operationId:"x"})).rejects.toThrow();
  expect((await handle.query()).historyVersion).toBe("v1");
});
it("attributes native observations and isolates transcript reads",async()=>{
  const {store} = await fixture();
  const read = vi.fn(async()=>({events:[]}));
  const debug = createDebugHandle(store,key,read);
  await debug.observeNativeCompaction("a","native",{type:"native-compaction",summary:"internal"});
  const before = await store.get(key);
  expect(before!.state.historyVersion).toBe("v1");
  expect(before!.state.nativeBindings[0]?.observations).toHaveLength(1);
  await debug.readHistory("a");
  expect(await store.get(key)).toEqual(before);
  await expect(debug.observeNativeCompaction("a","old",{type:"native-compaction"})).rejects.toThrow();
});

it("rejects native IDs, foreign bindings and retired IDs before adapter access",async()=>{
  const {store,handle} = await fixture();
  const read = vi.fn(async()=>({events:[]}));
  const debug = createDebugHandle(store,key,read);
  const binding = (await store.get(key))!.state.nativeBindings[0]!;
  const initial = (await store.get(key))!;
  await store.update(key,initial.revision,{nativeBindings:{upsert:[
    {...binding,id:"foreign-project",projectId:"other"},
    {...binding,id:"foreign-session",sessionId:"other"}]}});
  for (const id of ["native","arbitrary","foreign-project","foreign-session"]) {
    await expect(debug.readHistory(id)).rejects.toThrow();
  }
  await handle.compactContext({...range,summary:"summary"});
  await expect(debug.readHistory("a")).rejects.toThrow();
  const latest = (await store.get(key))!;
  await store.update(key,latest.revision,{nativeBindings:{upsert:[binding]}});
  await expect(debug.readHistory("a")).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(0);
});

it("fences both edits while a tool effect is unresolved without a live request", async () => {
  const {store,handle} = await fixture();
  const before = (await store.get(key))!;
  await store.update(key,before.revision,{toolExecutions:{upsert:[{id:"effect",status:"pending"}]}});
  const pending = await store.get(key);
  await expect(handle.compactContext({...range,summary:"s"})).rejects.toThrow(/unresolved/i);
  await expect(handle.rebase({afterMessageId:"1",expectedHistoryVersion:"v1",operationId:"edit"})).rejects.toThrow(/unresolved/i);
  expect(await store.get(key)).toEqual(pending);
});

it("returns one committed result to concurrent retries of the same rebase", async () => {
  const {handle,store} = await fixture();
  const edit = {afterMessageId:"8",expectedHistoryVersion:"v1",operationId:"same"};
  const [first,retry] = await Promise.all([handle.rebase(edit),handle.rebase(edit)]);
  expect(retry).toEqual(first);
  expect((await createDebugHandle(store,key).inspect()).versions).toHaveLength(1);
});

it("omits obsolete bindings from inspection and rejects them before native replay", async () => {
  const {store} = await fixture();
  const before = (await store.get(key))!;
  await store.update(key,before.revision,{nativeBindings:{upsert:[{...before.state.nativeBindings[0]!,historyVersion:"obsolete"}]}});
  const read = vi.fn(async()=>({events:[]}));
  const debug = createDebugHandle(store,key,read);
  expect((await debug.inspect()).bindings).toEqual([]);
  await expect(debug.readHistory("a")).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it("exposes middle-range keep, nested provenance and strict edits through a public session", async () => {
  const {createAgentPassage} = await import("../src/index.js");
  const {store,messages} = await fixture();
  const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store,projectId:key.projectId,connections:[{id:"a",kind:"fixture"}]});
  sdk.registerAgent({kind:"fixture",async connect() { return {
    async inspect() { return {}; }, async open() { throw Error("unexpected native open"); }, async close() {}
  }; }});
  try {
    const session = await sdk.openSession({id:key.sessionId,connection:"a"});
    const first = await session.compactContext({...range,summary:"first"});
    const ids = (await session.query()).messages.map(message=>message.id);
    expect(ids).toEqual([...messages.slice(0,5).map(m=>m.id),first.compressionId,"9",...messages.slice(12).map(m=>m.id)]);
    const second = await session.compactContext({fromMessageId:first.compressionId,toMessageId:"13",summary:"second"});
    expect(await session.debug.compression(second.compressionId)).toMatchObject({
      parentCompressionIds:[first.compressionId],inputs:[{id:first.compressionId},{id:"9"},{id:"13"}]
    });
    await session.rebase({afterMessageId:"9",expectedHistoryVersion:second.historyVersion,operationId:"keep-anchor"});
    expect((await session.query()).messages).toEqual(messages.slice(0,9));
    expect((await session.debug.inspect()).bindings).toEqual([]);
  } finally {
    await sdk.close();
  }
});

it("discards native replay if compaction retires its binding during the read", async () => {
  const {store,handle} = await fixture();
  const debug = createDebugHandle(store,key,async () => {
    await handle.compactContext({...range,summary:"new version"});
    return {events:[]};
  });
  await expect(debug.readHistory("a")).rejects.toThrow(/binding/i);
  const {state} = (await store.get(key))!;
  expect(state.requests).toEqual([]);
  expect(state.toolExecutions).toEqual([{id:"write",status:"completed"}]);
});
