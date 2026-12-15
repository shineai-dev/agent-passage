import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentPassage, MemorySessionStore } from "../src/index.js";
import { scopeCommand } from "../src/adapters/native-storage.js";

const roots: string[] = [];
function temp() {
  const root = mkdtempSync(join(tmpdir(), "agent passage-"));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, {recursive:true, force:true}); });

it("requires an explicit directory and expands home without using the workspace", async () => {
  for (const directory of [undefined, " ", "~user/foo"]) {
    expect(() => createAgentPassage({ autoDetect: false,directory:directory!,store:new MemorySessionStore()})).toThrow(/directory/);
  }
  const sdk = createAgentPassage({ autoDetect: false,directory:"~/.interview-demo",store:new MemorySessionStore()});
  for (const kind of ["codex","codebuddy","deepseek-harness","agy","pi"]) {
    sdk.registerConnection({id:kind,kind,workspace:temp()});
    expect(sdk.getNativeSessionPlan(kind)).toEqual({
      mode:kind==="codex"?"grouped":kind==="pi"?"shared":"isolated",
      groupName:"AgentPassage",directory:join(homedir(),".interview-demo",kind),
    });
  }
  await sdk.close();
});

it("propagates a scoped directory to custom agents, rejecting unsafe names and unsupported policies", async () => {
  const directory=temp();
  const sdk=createAgentPassage({ autoDetect: false,directory,store:new MemorySessionStore()});
  sdk.registerAgent({kind:"custom",nativeSessionStrategy:"isolated",async connect(config){
    expect(config.nativeSessions?.directory).toBe(join(directory,"custom"));
    expect(existsSync(join(directory,"custom"))).toBe(true);
    throw Error("connected");
  }});
  sdk.registerConnection({id:"example",kind:"custom"});
  await expect(sdk.openSession({id:"1",connection:"example"})).rejects.toThrow("connected");
  sdk.registerConnection({id:"bad",kind:"codex",nativeSessionMode:"isolated"});
  expect(()=>sdk.getNativeSessionPlan("bad")).toThrow(/isolated/);
  sdk.registerConnection({id:"legacy",kind:"codex",nativeSessionMode:"shared"});
  expect(sdk.getNativeSessionPlan("legacy").mode).toBe("shared");
  sdk.registerConnection({id:"unsafe",kind:"../outside"});
  expect(()=>sdk.getNativeSessionPlan("unsafe")).toThrow();
  await sdk.close();
});

it("preserves launcher arguments and scopes only the necessary ACP settings",async()=>{
  const directory=temp();
  const plan={mode:"isolated" as const,directory,groupName:"AgentPassage"};
  const cmd={executable:"test",args:["acp"],env:{EXISTING:"1"}};
  const cb=await scopeCommand("codebuddy",cmd,plan);
  expect(cb.env).toEqual({EXISTING:"1",CODEBUDDY_CONFIG_DIR:directory});
  const agy=await scopeCommand("agy",cmd,plan);
  expect(agy.args).toEqual(["acp","--gemini-dir",directory,"--app-data-dir","data"]);
  await expect(scopeCommand("agy",{...cmd,args:["acp","--app_data_dir=old"]},plan)).rejects.toThrow();
  const dsh=await scopeCommand("deepseek-harness",cmd,plan);
  expect(dsh.env).toEqual(cmd.env);
  expect(dsh.args.slice(0,2)).toEqual(["acp","--patch"]);
  expect(readFileSync(dsh.args[2]!,"utf8")).toContain(JSON.stringify(join(directory,"sessions")));
  expect(await scopeCommand("deepseek-harness",cmd,plan)).toEqual(dsh);
  expect(cmd.args).toEqual(["acp"]);
});

it.each(["codebuddy", "deepseek-harness", "agy"])("applies %s storage to real ACP child processes without changing cwd", async kind => {
  const directory = temp();
  const workspace = temp();
  const log = join(directory, "agent.jsonl");
  const original = process.env.CODEBUDDY_CONFIG_DIR;
  const command = {
    executable: process.execPath,
    args: ["--experimental-strip-types", join(import.meta.dirname,"fixtures","acp-agent.ts"), "--record-storage", "--log="+log],
  };
  const sdk = createAgentPassage({ autoDetect: false,
    directory, store: new MemorySessionStore(),
    connections: [{id:"local", kind, adapterOptions:{command}}],
  });
  try {
    const session = await sdk.openSession({id:"one",connection:"local",workspace});
    await session.send("hello");
    const events = readFileSync(log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
    const storage = events.filter(row=>row.type==="storage");
    expect(storage.length).toBeGreaterThan(0);
    for (const row of storage) {
      if (kind==="codebuddy") expect(row.directory).toBe(join(directory,kind));
      if (kind==="agy") expect(row.args).toContain(join(directory,kind));
      if (kind==="deepseek-harness") expect(row.args).toContain(join(directory,kind,"sessions.patch.yml"));
    }
    expect(events.find(row=>row.type==="session/new")?.cwd).toBe(workspace);
    expect(process.env.CODEBUDDY_CONFIG_DIR).toBe(original);
  } finally {
    await sdk.close();
  }
});
