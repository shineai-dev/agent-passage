import { createServer } from "node:http";
import { once } from "node:events";
import { it, expect } from "vitest";
import { createAgentPassage, MemorySessionStore, createPiAdapter } from "../src/index.js";
import { startModelServer } from "./fixtures/model-server.js";

const routes = [
  ["openai", "openai-responses", { type: "web_search" }],
  ["xai", "openai-responses", { type: "web_search" }],
  ["anthropic", "anthropic-messages", { type: "web_search_20250305", name: "web_search" }],
  ["mistral", "mistral-conversations", { type: "web_search" }],
  ["google", "google-generative-ai", { googleSearch: {} }],
  ["deepseek", "openai-completions", { type: "deepseek_web_search" }],
  ["deepseek", "openai-responses", { type: "deepseek_web_search" }],
  ["qwen", "openai-responses", { type: "web_search" }],
] as const;

it.each(routes)("declares server search on the actual %s wire alongside SDK tools", async (provider, api, expected) => {
  // A deliberate 400 terminates this probe after capturing the serialized request.
  const server = await startModelServer([]);
  const config = { id: "local", kind: "pi", provider, api, model: "gemini-3-flash-preview",
    webSearch: true, apiKey: "fixture", baseUrl: server.baseUrl };
  const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", connections: [config], store: new MemorySessionStore() });
  try {
    const session = await sdk.openSession({ id: "wire", connection: config.id });
    await expect(session.send("find references", {signal:AbortSignal.timeout(8000)})).rejects.toThrow();
    expect(server.requests.length).toBeGreaterThan(0);
    const body = server.requests[0]!.body;
    expect(body.tools).toContainEqual(expect.objectContaining(expected));
    expect(JSON.stringify(body.tools)).toContain("read_file");
    if (provider === "google") expect(body.toolConfig).toMatchObject({includeServerSideToolInvocations:true});
  } finally {
    await sdk.close();
    await server.close();
  }
});

it("accepts a Responses search event without running a local function", async () => {
  const search = {type:"web_search_call", id:"ws_1", status:"completed", action:{type:"search",query:"news"}};
  const message = {type:"message", id:"msg_1", role:"assistant", status:"completed",
    content:[{type:"output_text",text:"answer", annotations:[]}]};
  const events = [
    {type:"response.created",response:{id:"resp_1"}},
    {type:"response.output_item.added", output_index:0, item:search},
    {type:"response.output_item.done", output_index:0, item:search},
    {type:"response.output_item.added", output_index:1, item:{...message,content:[]}},
    {type:"response.output_text.delta",output_index:1,content_index:0,delta:"answer"},
    {type:"response.output_item.done", output_index:1, item:message},
    {type:"response.completed",response:{status:"completed",output:[search,message],id:"resp_1"}},
  ];
  const server = createServer((req,res) => {
    req.resume();
    res.writeHead(200,{"content-type":"text/event-stream"});
    for (const item of events) res.write("event: "+item.type+"\ndata: "+JSON.stringify(item)+"\n\n");
    res.end();
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address = server.address() as import("node:net").AddressInfo;
  const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store:new MemorySessionStore(), connections:[{
    id:"api",kind:"pi",api:"openai-responses",provider:"openai",webSearch:true,
    model:"test",baseUrl:"http://127.0.0.1:"+address.port+"/v1",apiKey:"fixture",
  }]});
  try {
    const session = await sdk.openSession({id:"query",connection:"api"});
    expect((await session.send("news")).text).toBe("answer");
    expect((await session.debug.inspect()).toolExecutions).toHaveLength(0);
  } finally {
    await sdk.close();
    server.close();
  }
});

it("keeps server search out of local execution and summary requests", async () => {
  const server = await startModelServer([
    {kind:"tool-calls", calls:[{id:"extract",name:"extract_content",arguments:JSON.stringify({html:"<b>sample</b>"})}]},
    {kind:"text",chunks:["answer"]},
    {kind:"text",chunks:["summary"]},
  ]);
  const sdk = createAgentPassage({ autoDetect: false, directory: ".passage-test", store:new MemorySessionStore(), connections:[{
    id:"api",kind:"pi",api:"openai-completions",provider:"dashscope",webSearch:true,
    model:"qwen-test",baseUrl:server.baseUrl,apiKey:"fixture",
  }]});
  try {
    const session = await sdk.openSession({id:"query",connection:"api"});
    expect((await session.send("find")).text).toBe("answer");
    const {messages} = await session.query();
    await session.compactContext({fromMessageId:messages[0]!.id,toMessageId:messages.at(-1)!.id});
    expect(server.requests.map(req=>req.body.enable_search)).toEqual([true,true,undefined]);
    expect(JSON.stringify(server.requests[1]?.body.messages)).toContain("sample");
    expect(server.requests[2]?.body.tools).toBeUndefined();
  } finally {
    await sdk.close();
    await server.close();
  }
});

it("rejects unsupported routes and never guesses from compatible endpoints", async () => {
  const connection = await createPiAdapter().connect({id:"test",kind:"pi",api:"openai-completions",
    provider:"other", model:"test",baseUrl:"http://127.0.0.1",webSearch:true});
  await expect(connection.open({})).rejects.toThrow(/webSearch/);
  await connection.close();
});
