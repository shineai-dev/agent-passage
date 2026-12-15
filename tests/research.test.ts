import {mkdtemp, mkdir, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect, it} from "vitest";
import {createAgentPassage, MemorySessionStore} from "../src/index.js";
import {startModelServer} from "./fixtures/model-server.js";

const readTools = ["extract_content", "fetch_url", "list_directory", "read_file", "search_content", "search_files"];
const writeTools = ["create_directory", "delete_file", "edit_file", "move_file", "write_file"];

it("researches code through Pi with line numbers and isolates writable tools", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "passage-code-"));
  const server = await startModelServer([
    {kind:"tool-calls", calls:[
      {id:"files",name:"search_files",arguments:JSON.stringify({pattern:"src/**/*.ts"})},
      {id:"grep",name:"search_content",arguments:JSON.stringify({glob:"**/*.ts",pattern:"^export\\s+function"})},
      {id:"read",name:"read_file",arguments:JSON.stringify({path:"src/foo.ts",startLine:2,endLine:3})},
    ]},
    {kind:"text",chunks:["src/foo.ts:2"]},
    {kind:"text",chunks:["ready"]},
  ]);
  const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store:new MemorySessionStore(),connections:[{
    id:"api",kind:"pi",api:"openai-completions",provider:"deepseek",model:"test",
    baseUrl:server.baseUrl,apiKey:"fixture",
  }]});
  try {
    await mkdir(join(workspace,"src"));
    await writeFile(join(workspace,"src/foo.ts"),"// omitted\nexport function foo() {\n  return 42;\n}\n");
    const read = await sdk.openSession({connection:"api",id:"read",workspace});
    expect((await read.send("Find foo")).text).toBe("src/foo.ts:2");
    const write = await sdk.openSession({connection:"api",id:"write",workspace,access:"read-write"});
    await write.send("ready?");
    const names = (index:number) => (server.requests[index]!.body.tools as {function:{name:string}}[])
      .map(t=>t.function.name).sort();
    expect(names(0)).toEqual(readTools);
    expect(names(2)).toEqual([...readTools,...writeTools].sort());
    const messages = server.requests[1]!.body.messages as {role:string;content:string}[];
    const outputs = messages.filter(m=>m.role==="tool").map(m=>JSON.parse(m.content));
    expect(outputs[0].files).toEqual(["src/foo.ts"]);
    expect(outputs[1].matches).toEqual([{path:"src/foo.ts",line:2,text:"export function foo() {"}]);
    expect(outputs[2].content).toBe("export function foo() {\n  return 42;");
  } finally {
    await sdk.close();
    await server.close();
    await rm(workspace,{recursive:true,force:true});
  }
});
