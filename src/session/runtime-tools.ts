import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import type { AgentAccess, NativeSessionOptions, TurnHost } from "../adapters/types.js";
import { openMcpHost } from "../mcp/host.js";
import { object, type Definition, type TurnCallbacks } from "../mcp/server.js";
import type { RuntimeTools } from "../runtime.js";
import type { JsonValue, SessionKey } from "../store/types.js";
import { createToolCatalogSnapshot, stableStringify } from "../tools/catalog.js";
import { assertToolAccess, ToolExecutor, validateJsonSchema } from "../tools/executor.js";
import { runOperation } from "./operations.js";
import type { TurnJournal } from "./turn.js";

export type AccessPolicy = (key: SessionKey & {connectionId:string; workspace?:string},
  requested: AgentAccess | undefined) => AgentAccess | undefined | Promise<AgentAccess | undefined>;

export interface OperationPolicy {
  /** Choose a stable business key for effects that can be retried across MCP connections.
   * MCP request IDs are connection-local. The default groups identical effectful
   * calls within one turn; include a business operation identifier in the input
   * when distinct writes may otherwise look identical.
   */
  key(name: string, input: JsonValue, identity: SessionKey & {requestId:string}): string;
  lookup?(name: string, key: string, identity: SessionKey & {requestId:string}): Promise<JsonValue | undefined>;
}

export class SessionTools {
  private bridge: Awaited<ReturnType<typeof openMcpHost>> | undefined;
  constructor(private readonly registry: RuntimeTools, private readonly key: SessionKey,
    private readonly kind: string, private readonly options: NativeSessionOptions, private readonly policy?: OperationPolicy,
    private readonly accessPolicy?: AccessPolicy, private readonly connectionId = kind) {}

  private async access() {
    const requested = this.options.access ?? "read-only";
    if (!this.accessPolicy) return requested;
    const allowed = await this.accessPolicy({...this.key,connectionId:this.connectionId,
      ...(this.options.workspace && {workspace:this.options.workspace})},requested);
    if (allowed === undefined) return undefined;
    return requested==="read-only" || allowed==="read-only" ? "read-only" : "read-write";
  }

  async prepare(journal: TurnJournal, host: TurnHost, signal: AbortSignal) {
    const direct = this.kind === "pi";
    const access = await this.access();
    const options = {...this.options};
    if (options.access) {
      if (!access) throw Error("Session access denied");
      options.access = access;
    }
    const catalog = this.registry.resolve(this.key.sessionId,{...options,...(access && {access})},access)[direct ? "api" : "mcp"];
    const { tools } = catalog;
    const snapshot = createToolCatalogSnapshot(this.key.projectId,direct ? "api" : "mcp",
      tools.map(tool=>({...tool,inputSchema:tool.inputSchema ?? {type:"object"}})));
    const identity = {...this.key, requestId:journal.requestId};
    const executor = new ToolExecutor({tools,getAccess:()=>this.access()});
    const validate = (name: string, args: unknown) => {
      const tool = tools.find(t=>t.name===name);
      if (!tool) throw Error("Unknown tool " + name);
      assertToolAccess(tool,access);
      validateJsonSchema(name,tool.inputSchema,args);
      return true;
    };
    const execute = async (name:string,args:unknown, transportSignal:AbortSignal, callId?:string) => {
      const combined = AbortSignal.any([signal,transportSignal]);
      combined.throwIfAborted();
      validate(name,args);
      const tool = tools.find(t=>t.name===name)!;
      assertToolAccess(tool,await this.access());
      const input = JSON.parse(JSON.stringify(args)) as JsonValue;
      const readOnly = tool.minimumAccess !== "write" &&
        (tool.minimumAccess === "read" || tool.annotations?.readOnlyHint === true);
      const defaultIdentity = callId !== undefined ? [journal.requestId,"pi-call",callId]
        : [journal.requestId,readOnly ? randomUUID() : input];
      const key = this.policy?.key(name,input,identity) ??
        createHash("sha256").update(stableStringify(defaultIdentity)).digest("hex");
      return runOperation(journal,{key,tool:name,input},async () => {
        const value = await executor.execute(name,input,{...identity,signal:combined});
        return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
      },this.policy?.lookup && (()=>this.policy!.lookup!(name,key,identity)),combined,readOnly);
    };
    const definitions = snapshot.tools.map(t=>({...t,name:String(t.name),
      inputSchema:object(t.inputSchema) ? t.inputSchema : {type:"object"}})) satisfies Definition[];
    const callbacks:TurnCallbacks = {identity,validate,authorize:()=>"allow",
      execute:(name,args,context)=>execute(name,args,context.signal)};
    let requiresRebind = false;
    const install = async () => {
      await this.close();
      const source = import.meta.url.endsWith(".ts");
      this.bridge = await openMcpHost({...callbacks,
        ...(source && {entry:fileURLToPath(new URL("../mcp/stdio.ts",import.meta.url))}),
        catalogId:snapshot.catalogId,tools:definitions});
      const launch = this.bridge.launch;
      options.mcpServers = [...this.options.mcpServers ?? [],{type:"stdio",name:"agent-passage",
        command:launch.command,args:launch.args,env:this.kind==="codex" ? launch.env :
          Object.entries(launch.env).map(([name,value])=>({name,value}))}];
    };
    if (this.kind === "codex") {
      options.tools = {project:definitions};
      options.managedBinding = true;
    }
    if (direct) {
      host.directTools = {definitions,execute:(id,name,args,s)=>execute(name,args,s,id)};
    } else if (definitions.length || this.bridge) {
      if (this.bridge && this.bridge.debug().targetCatalogId !== snapshot.catalogId) {
        if (this.kind==="codex") requiresRebind = true;
        this.bridge.publish(snapshot.catalogId,definitions);
        try { await this.bridge.waitListed(500); }
        catch { await this.close(); }
      }
      if (!this.bridge) {
        await install();
        requiresRebind = true;
      }
    }
    return {options,requiresRebind,snapshot,
      beforeFreshOpen: async ()=>{
        if (this.bridge && (!requiresRebind || this.bridge.debug().connection > 0)) await install();
      },
      listed: async () => {
        // A client may start its other stdio servers before listing this bridge.
        if (this.bridge) await this.bridge.waitListed(10_000);
      },
      begin:()=>this.bridge?.beginTurn(callbacks),
      finish:()=>this.bridge?.finishSuccessfulTurn(journal.requestId),
      debug:()=>this.bridge?.debug()};
  }
  async close() {
    const bridge = this.bridge;
    this.bridge = undefined;
    await bridge?.close();
  }
}
