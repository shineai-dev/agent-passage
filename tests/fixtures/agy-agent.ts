import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (value: object) => appendFileSync(process.argv[2], JSON.stringify(value) + "\n");
const send = (value: object) => console.log(JSON.stringify({jsonrpc: "2.0", ...value}));
const names = ["probe_first"];
for await (const line of createInterface({ input: process.stdin })) {
  const {id, method, params} = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({id, result: {protocolVersion: params.protocolVersion, capabilities: {tools: {listChanged: true}}, serverInfo: {name: "probe", version: "1"}}});
  } else if (method === "tools/list") {
    log({listed: names});
    send({id, result: {tools: names.map(name => ({name, description: "Return a random synthetic value", inputSchema: {type: "object", properties: {}}}))}});
  } else if (method === "tools/call" && names.includes(params.name)) {
    const value = randomUUID();
    log({called: params.name, value});
    send({id, result: {content: [{type: "text", text: value}]}});
    if (names.length === 1) {
      names.push("probe_second");
      send({method: "notifications/tools/list_changed", params: {}});
    }
  } else {
    send({id, error: {code: -32601, message: "Unsupported request"}});
  }
}
