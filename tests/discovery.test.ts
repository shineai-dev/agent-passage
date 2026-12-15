import { describe, it, expect, vi, afterEach } from "vitest";
import { createAgentPassage, MemorySessionStore, type AgentPassage, type AgentPlugin } from "../src/index.js";
import * as runtime from "../src/runtime.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const instances: AgentPassage[] = [];
function setup(options = {}) {
  vi.spyOn(runtime, "defaultAdapters").mockReturnValue([]);
  const sdk = createAgentPassage({ directory: ".passage-test", store: new MemorySessionStore(), ...options });
  instances.push(sdk);
  return sdk;
}
afterEach(async () => {
  await Promise.all(instances.splice(0).map(s => s.close()));
  vi.restoreAllMocks();
});
function plugin(kind = "test"): AgentPlugin {
  return { kind, protocol:"fixture", async detect() { return {available:true}; },
    async connect() {return { async inspect(){return {};}, async close(){},
      async open(){throw Error("must not open");} };} };
}
describe("agent discovery", () => {
  it("isolates unsupported directory policies before launching an adapter", async () => {
    const sdk = setup({autoDetect:false, nativeSessions:{mode:"isolated"}});
    const detect = vi.fn(async()=>({available:true}));
    sdk.registerAgent({...plugin("unsupported"),detect});
    sdk.registerAgent({...plugin("valid"),nativeSessionStrategy:"isolated"});
    const agents = await sdk.inspectConnection();
    expect(agents.map(a=>a.status)).toEqual(["error","connected"]);
    expect(detect).not.toHaveBeenCalled();
  });
  it("aborts active detection on shutdown and waits for cleanup without late events", async () => {
    const sdk = setup();
    let ready!: () => void;
    const started = new Promise<void>(resolve=>{ready=resolve;});
    const detected = vi.fn();
    sdk.on("agent:detected",detected);
    let cleaned = false;
    sdk.registerAgent({...plugin("closing"),async detect({signal}) {
      ready();
      await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));
      await new Promise(resolve=>setTimeout(resolve,10));
      cleaned = true;
      return {available:false};
    }});
    await started;
    await sdk.close();
    expect(cleaned).toBe(true);
    expect(detected).not.toHaveBeenCalled();
  });
  it("keeps different connections and their model lists separate, including empty and failed queries", async () => {
    const sdk = setup({autoDetect:false,connections:["alpha","beta","empty","broken"].map(id=>({id,kind:"local"}))});
    sdk.registerAgent({...plugin("local"),async connect(config){return {
      async inspect(){return {};},async open(){throw Error();},async close(){},
      async listModels(){
        if(config.id==="broken") throw Error("SECRET");
        return {status:"available" as const,source:"client" as const,
          models:config.id==="empty"?[]:[{id:config.id,name:config.id}]};
      }
    };}});
    expect((await sdk.listModels("alpha")).models[0]?.id).toBe("alpha");
    expect((await sdk.listModels("beta")).models[0]?.id).toBe("beta");
    expect((await sdk.listModels("alpha")).source).toBe("cache");
    expect((await sdk.listModels("alpha",{refresh:true})).source).toBe("client");
    expect(await sdk.listModels("empty")).toMatchObject({status:"available",models:[]});
    expect(await sdk.listModels("broken")).toEqual({connectionId:"broken",status:"error",models:[]});
  });
  it("checks all four built-ins using only protocol handshakes, reuses live ACP options, and keeps Pi separate", async () => {
    const dir = await mkdtemp(join(tmpdir(),"discovery-"));
    const log = join(dir,"acp.jsonl");
    const command = {executable:process.execPath,args:["--experimental-strip-types",
      resolve("tests/fixtures/acp-agent.ts"),"--log="+log]};
    const sdk = createAgentPassage({directory:dir,store:new MemorySessionStore(),connections:[
      ...["codebuddy","deepseek-harness","agy"].map(kind=>({id:kind,kind,adapterOptions:{command}})),
      {id:"codex",kind:"codex",adapterOptions:{command:process.execPath,
        args:["--experimental-strip-types",resolve("tests/fixtures/codex-app-server.ts")]}},
      {id:"remote",kind:"pi",provider:"example",model:"custom",api:"openai-completions",baseUrl:"https://example.invalid"},
    ]});
    try {
      const agents = await sdk.inspectConnection();
      expect(agents.map(a=>a.kind).sort()).toEqual(["agy","codebuddy","codex","deepseek-harness"]);
      expect(agents.map(a=>a.status)).toEqual(Array(4).fill("connected"));
      expect(sdk.getAgents()).toHaveLength(4);
      expect(agents.find(a=>a.kind==="codex")).toMatchObject({displayName:"Codex"});
      for (const agent of agents) expect(agent).not.toHaveProperty("name");
      expect((await sdk.inspectConnection("remote")).status).toBe("configured");
      expect((await sdk.listModels("remote")).models[0]?.id).toBe("custom");
      expect((await sdk.listModels("codex")).models[0]?.id).toBe("fixture-model");
      expect((await sdk.listModels("codebuddy")).status).toBe("session-required");
      const before = await readFile(log,"utf8");
      expect(before.match(/"type":"initialize"/g)).toHaveLength(3);
      expect(before).not.toContain("session/new");
      const session = await sdk.openSession({connection:"codebuddy",id:"s"});
      await session.send("hello");
      expect((await sdk.listModels("codebuddy")).models).toContainEqual({id:"dynamic-alpha",name:"Dynamic Alpha"});
      expect((await session.listModels()).currentModelId).toBe("fixture-native-default");
      expect((await readFile(log,"utf8")).match(/"type":"session\/new"/g)).toHaveLength(1);
    } finally {
      await sdk.close();
      await rm(dir,{recursive:true,force:true});
    }
  },15000);
  it("detects at registration, coalesces startup and manual requests, and reports changes", async () => {
    const sdk = setup();
    const events: string[] = [];
    const off = sdk.on("agent:detected", a => events.push(a.kind));
    sdk.on("agent:changed", a => events.push("changed:" + a.kind));
    let version = "1";
    const detect = vi.fn(async () => ({available:true,version}));
    sdk.registerAgent({...plugin(),detect});
    await vi.waitFor(() => expect(sdk.getAgents()).toHaveLength(1));
    expect(detect).toHaveBeenCalledTimes(1);
    off();
    version = "2";
    const [all,one] = await Promise.all([sdk.inspectConnection(), sdk.inspectConnection("test")]);
    expect(all).toEqual([one]);
    expect(one).not.toHaveProperty("name");
    expect(one.version).toBe("2");
    expect(detect).toHaveBeenCalledTimes(2);
    expect(events).toEqual(["test","changed:test"]);
    expect(() => sdk.registerAgent(plugin())).toThrow(/registered/);
    const session = await sdk.openSession({id:"s",connection:"test"});
    expect(session.connection).toBe("test");
  });
  it("isolates failures, timeouts, listener errors, and skips APIs in local scans", async () => {
    const sdk = setup({autoDetect:false,detectionTimeoutMs:50});
    sdk.on("agent:detected", () => {throw Error("listener");});
    let stopped = false;
    sdk.registerAgent(plugin());
    sdk.registerAgent({...plugin("api"),type:"api"});
    sdk.registerAgent({...plugin("missing"),async detect(){throw Error("Unable to locate an installed agent: SECRET");}});
    sdk.registerAgent({...plugin("slow"),detect:({signal})=>new Promise(() => {
      signal.addEventListener("abort",()=>{stopped=true;});
    })});
    expect(sdk.getAgents()).toEqual([]);
    const results = await sdk.inspectConnection();
    expect(results.map(a=>a.status)).toEqual(["connected","unavailable","timeout"]);
    expect(JSON.stringify(results)).not.toContain("SECRET");
    expect(stopped).toBe(true);
  });
  it("passes explicit config, accepts legacy adapters and closes inspection resources", async () => {
    const sdk = setup({autoDetect:false,connections:[{id:"custom",kind:"old",model:"chosen"}]});
    const close = vi.fn(async()=>{});
    sdk.registerAgent({kind:"old",async connect(config){
      expect(config.model).toBe("chosen");
      return {close, async inspect(){return {restore:true,diagnostics:{secret:"TOKEN"}};},async open(){throw Error();}};
    }});
    const info = await sdk.inspectConnection("custom");
    expect(info.capabilities.restore).toBe(true);
    expect(JSON.stringify(info)).not.toContain("TOKEN");
    expect(close).toHaveBeenCalledOnce();
    await expect(sdk.inspectConnection("absent")).rejects.toThrow(/registered/);
  });
  it("requires consent for session-only catalogs and never runs a turn", async () => {
    const sdk = setup({autoDetect:false});
    const close = vi.fn(async()=>{});
    const open = vi.fn(async()=>({id:"temp",effective:{},close,async *run(){throw Error();},
      async listModels(){return {status:"available" as const,source:"session" as const,models:[{id:"m",name:"Model"}]};}}));
    sdk.registerAgent({...plugin(),protocol:"acp",async connect(){return {open,async inspect(){return {};},async close(){}};}});
    const session = await sdk.openSession({id:"s",connection:"test"});
    expect((await session.listModels()).status).toBe("session-required");
    expect(open).not.toHaveBeenCalled();
    expect((await sdk.listModels("test",{allowSessionCreation:true})).models[0]?.id).toBe("m");
    expect((await sdk.listModels("test")).source).toBe("cache");
    expect(open).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
