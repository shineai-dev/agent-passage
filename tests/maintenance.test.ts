import { it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAgentPassage, MemorySessionStore, SqliteSessionStore } from "../src/index.js";

function setup(store = new MemorySessionStore()) {
  const sdk = createAgentPassage({ directory:".passage-test", autoDetect:false, store,
    connections:[{id:"client",kind:"fixture"}] });
  const remove = vi.fn(async (_id:string)=>"deleted" as const);
  sdk.registerAgent({kind:"fixture",async connect(){return {
    async inspect(){return {};}, async close(){}, deleteSession:remove,
    async open(){return {id:"native",effective:{},async close(){},async *run(){
      yield {type:"final-text" as const,text:"reply"};
      yield {type:"turn-end" as const,stopReason:"completed"};
    }};}
  };}});
  return {sdk,remove};
}
const key = {projectId:"default",sessionId:"one"};
const options = {connection:"client",id:"one"};
it("requires closed handles, counts archived snapshots and drops session tool handlers",async()=>{
  const {sdk,remove} = setup();
  try {
    const tools = {project:[{name:"note",execute(){return "ok";}}]};
    const s = await sdk.openSession(options);
    await expect(sdk.deleteSession("one")).rejects.toThrow(/open/i);
    await s.send("hello");
    await s.addTools(tools);
    const {messages} = await s.query();
    await s.compactContext({fromMessageId:messages[0]!.id,toMessageId:messages.at(-1)!.id,summary:"short"});
    await s.close();
    expect(await sdk.getStorageStats()).toMatchObject({sessionCount:1,messageCount:1,archiveCount:1});
    expect(await sdk.deleteSession("one")).toEqual({deleted:true,native:[]});
    expect((await sdk.deleteSession("one")).deleted).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    await expect((await sdk.openSession({...options,tools})).query()).resolves.toMatchObject({messages:[]});
    await expect(sdk.vacuum()).rejects.toThrow(/support/i);
  } finally {await sdk.close();}
});
it("blocks reopening during deletion and never sends destructive RPCs on revision conflicts", async()=>{
  const store=new MemorySessionStore();
  const {sdk,remove}=setup(store);
  try {
    const s=await sdk.openSession(options);
    await s.send("hi");
    await s.close();
    const original=store.delete.bind(store);
    vi.spyOn(store,"delete").mockImplementationOnce(async (key,revision)=>{
      await store.update(key,revision,{metadata:{changed:true}});
      await original(key,revision);
    });
    const deletion=sdk.deleteSession("one",{deleteNative:true});
    await expect(sdk.openSession(options)).rejects.toThrow(/maintenance/);
    await expect(deletion).rejects.toMatchObject({code:"SESSION_STORE_CONFLICT"});
    expect(remove).not.toHaveBeenCalled();
    expect(await store.get(key)).toBeDefined();
  } finally {await sdk.close();}
});
it("checks outstanding effects before deletion and only deletes a verified binding on opt-in",async()=>{
  const store = new MemorySessionStore();
  const {sdk,remove} = setup(store);
  try {
    const s = await sdk.openSession(options);
    await s.send("hi");
    await s.close();
    const row = (await store.get(key))!;
    const pending = await store.update(key,row.revision,{toolExecutions:{upsert:[{id:"write",status:"pending"}]}});
    await expect(sdk.deleteSession("one",{deleteNative:true})).rejects.toThrow(/unresolved/);
    expect(remove).not.toHaveBeenCalled();
    await store.update(key,pending.revision,{toolExecutions:{deleteIds:["write"]}});
    expect(await sdk.deleteSession("one",{deleteNative:true})).toEqual({deleted:true,native:[{connectionId:"client",status:"deleted"}]});
    expect(remove).toHaveBeenCalledWith("native");
  } finally {await sdk.close();}
});
it("reports project totals separately from database space and reclaims free SQLite pages",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"passage-maint-"));
  const store=new SqliteSessionStore(join(dir,"store.sqlite"));
  const {sdk}=setup(store);
  try {
    const s=await sdk.openSession(options);
    await s.close();
    const row=(await store.get(key))!;
    await store.create({...key,projectId:"other"},row.state);
    await store.update(key,row.revision,{metadata:{payload:"x".repeat(1024*1024)}});
    expect((await sdk.getStorageStats()).sessionCount).toBe(1);
    await sdk.deleteSession("one");
    const before=await sdk.getStorageStats();
    expect(before.reclaimableBytes).toBeGreaterThan(0);
    await sdk.vacuum();
    const after=await sdk.getStorageStats();
    expect(after.databaseBytes).toBeLessThan(before.databaseBytes!);
    expect(after.sessionCount).toBe(0);
    expect(await store.get({...key,projectId:"other"})).toBeDefined();
  } finally {await sdk.close();store.close();await rm(dir,{recursive:true,force:true});}
});
