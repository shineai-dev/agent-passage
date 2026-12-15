import { mkdir } from "node:fs/promises";
import type { AgentAdapter, AgentCapabilities, AgentConnection, AgentConnectionConfig, NativeSession, NativeSessionOptions } from "./adapters/types.js";

export interface ModelInfo {
  id: string;
  name: string;
  description?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  capabilities?: { reasoning?: boolean; vision?: boolean; tools?: boolean };
}
export interface ModelCatalog {
  status: "available" | "session-required" | "unsupported" | "error";
  models: readonly ModelInfo[];
  source?: "session" | "client" | "catalog" | "configured" | "cache";
  defaultModelId?: string;
  currentModelId?: string;
}
export interface ModelListResult extends ModelCatalog { connectionId: string }
export interface ListModelsOptions { allowSessionCreation?: boolean; refresh?: boolean }
export interface AgentDetectContext {
  config: AgentConnectionConfig;
  signal: AbortSignal;
}
export interface DetectionReport {
  available: boolean;
  installed?: boolean;
  version?: string;
  protocolVersion?: number | string;
  authentication?: "unknown" | "required" | "authenticated";
  reason?: "not-installed" | "auth-required" | "timeout" | "unavailable" | "error";
  capabilities?: AgentCapabilities;
}
export interface AgentDetection extends DetectionReport {
  kind: string;
  displayName: string;
  protocol: string;
  connectionId: string;
  status: "connected" | "configured" | "auth-required" | "unavailable" | "timeout" | "error";
  authentication: NonNullable<DetectionReport["authentication"]>;
  capabilities: AgentCapabilities;
  detectedAt: number;
}
export interface AgentIdentity {kind:string; connectionId:string}
export interface DiscoveryEvents {
  "agent:detecting": AgentIdentity;
  "agent:detected": AgentDetection;
  "agent:changed": AgentDetection;
}
export interface AgentPlugin extends AgentAdapter {
  detect(context: AgentDetectContext): Promise<DetectionReport>;
}

function failure(error: unknown): DetectionReport {
  const message = error instanceof Error ? error.message : "";
  const missing = (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ||
    /unable to locate an installed|ENOENT|executable not found/i.test(message);
  if (missing) return {available:false,installed:false,reason:"not-installed"};
  if (/authentication required|login required|not authenticated/i.test(message))
    return {available:false,authentication:"required",reason:"auth-required"};
  return {available:false,reason:/timeout|timed out/i.test(message) ? "timeout" : "error"};
}

// Do not forward the open-ended diagnostics, auth methods or command options from inspect().
function publicCapabilities(raw: AgentCapabilities = {}): AgentCapabilities {
  const caps: AgentCapabilities = {};
  for (const key of ["restore","readHistory","listSessions","listModels","sessionModels","cancellation","nativeTools","historyReplay","toolListChanged"]) {
    if (typeof raw[key] === "boolean") caps[key] = raw[key];
  }
  if (raw.modelSelection) caps.modelSelection = raw.modelSelection;
  if (raw.mcp) caps.mcp = raw.mcp;
  const access = raw.supportedAccess ?? raw.accessModes;
  if (Array.isArray(access)) caps.supportedAccess = access.filter(v=>v==="read-only" || v==="read-write");
  return caps;
}

async function withConnection<T>(adapter: AgentAdapter, config: AgentConnectionConfig, signal: AbortSignal,
  action: (connection: AgentConnection) => Promise<T>): Promise<T> {
  if (config.nativeSessions) await mkdir(config.nativeSessions.directory, { recursive:true, mode:0o700 });
  signal.throwIfAborted();
  const connection = await adapter.connect(config);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= Promise.resolve().then(() => connection.close());
  const abort = () => { void close().catch(()=>{}); };
  signal.addEventListener("abort",abort,{once:true});
  try {
    signal.throwIfAborted();
    return await action(connection);
  } finally {
    signal.removeEventListener("abort",abort);
    await close();
  }
}

export function inspectAdapter(adapter: AgentAdapter, {config,signal}: AgentDetectContext): Promise<DetectionReport> {
  return withConnection(adapter, config, signal, async connection => {
    const caps = await connection.inspect();
    const info = caps.agentInfo as {version?:unknown} | undefined;
    const version = caps.agentVersion ?? info?.version ?? caps.version;
    const protocolVersion = caps.protocolVersion;
    return {
      available:true, ...(adapter.type !== "api" && {installed:true}),
      ...(typeof version==="string" && {version}),
      ...((typeof protocolVersion==="number" || typeof protocolVersion==="string") && {protocolVersion}),
      capabilities:{...publicCapabilities(caps),
        ...(connection.listModels ? {listModels:true} : {}),
        ...(adapter.protocol==="acp" && {sessionModels:true}),
      },
    };
  });
}

export class Discovery {
  private readonly cache = new Map<string,AgentDetection>();
  private readonly catalogs = new Map<string,ModelCatalog>();
  private readonly running = new Map<string,Promise<AgentDetection>>();
  private readonly generations = new Map<string,number>();
  private readonly listeners = new Map<string,Set<(value:never)=>void>>();
  private readonly controllers = new Set<AbortController>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly waiting: Array<()=>void> = [];
  private busy = 0;
  private closed = false;

  constructor(private readonly timeout: number) {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647) throw Error("Invalid detectionTimeoutMs");
  }

  on<K extends keyof DiscoveryEvents>(event: K, listener: (value: DiscoveryEvents[K])=>void) {
    const set = this.listeners.get(event) ?? new Set();
    this.listeners.set(event,set);
    set.add(listener);
    return () => { set.delete(listener); };
  }
  private emit<K extends keyof DiscoveryEvents>(event: K, value: DiscoveryEvents[K]) {
    for (const listener of this.listeners.get(event) ?? []) {
      try { void Promise.resolve(listener(structuredClone(value) as never)).catch(()=>{}); }
      catch { /* An observer must not affect other probes. */ }
    }
  }
  getAgents() { return structuredClone([...this.cache.values()]); }
  invalidate(id: string) {
    this.generations.set(id,(this.generations.get(id) ?? 0)+1);
    this.cache.delete(id);
    for (const key of this.catalogs.keys()) if (JSON.parse(key)[0] === id) this.catalogs.delete(key);
  }

  private async bounded<T>(work: (signal:AbortSignal)=>Promise<T>): Promise<T> {
    if (this.closed) throw Error("AgentPassage is closed.");
    if (this.busy >= 4) await new Promise<void>(resolve=>this.waiting.push(resolve));
    else this.busy++;
    if (this.closed) throw Error("AgentPassage is closed.");
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(()=>controller.abort(Error("Detection timeout")),this.timeout);
    try {
      const aborted = new Promise<never>((_,reject)=>controller.signal.addEventListener("abort",
        ()=>reject(controller.signal.reason),{once:true}));
      const task = work(controller.signal);
      this.pending.add(task);
      const done = () => this.pending.delete(task);
      void task.then(done,done);
      return await Promise.race([task,aborted]);
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
      const next = this.waiting.shift();
      if (next) next();
      else this.busy--;
    }
  }

  inspect(adapter: AgentAdapter, id: string, prepare: ()=>AgentConnectionConfig): Promise<AgentDetection> {
    const generation = this.generations.get(id);
    const key = JSON.stringify([id,adapter.kind,generation]);
    const existing = this.running.get(key);
    if (existing) return existing;
    const task = Promise.resolve().then(async () => {
      const identity = {kind:adapter.kind,connectionId:id};
      this.emit("agent:detecting",identity);
      let report: DetectionReport;
      try {
        const config = prepare();
        report = await this.bounded(signal => adapter.detect
          ? adapter.detect({config,signal}) : inspectAdapter(adapter,{config,signal}));
        if (typeof report?.available !== "boolean") throw Error("Invalid detection report");
      } catch (error) { report = failure(error); }
      const status = report.available ? (adapter.type==="api" ? "configured" : "connected")
        : report.reason === "not-installed" ? "unavailable" : report.reason ?? "unavailable";
      const result: AgentDetection = {
        ...identity,displayName:adapter.displayName ?? adapter.kind,protocol:adapter.protocol ?? "custom",
        available:report.available, status, authentication:report.authentication ?? "unknown",
        capabilities:publicCapabilities(report.capabilities),
        ...(report.reason && {reason:report.reason}),
        ...(report.version && {version:report.version}),
        ...(report.protocolVersion !== undefined && {protocolVersion:report.protocolVersion}),
        ...(report.installed !== undefined && {installed:report.installed}),
        detectedAt:Date.now(),
      };
      if (!this.closed && this.generations.get(id) === generation && adapter.type!=="api" && id===adapter.kind) {
        const previous = this.cache.get(id);
        this.cache.set(id,structuredClone(result));
        if (previous && JSON.stringify({...previous,detectedAt:0})!==JSON.stringify({...result,detectedAt:0}))
          this.emit("agent:changed",result);
      }
      this.emit("agent:detected",result);
      return result;
    }).finally(()=>this.running.delete(key));
    this.running.set(key,task);
    return task;
  }

  async models(adapter: AgentAdapter, config: AgentConnectionConfig, options: ListModelsOptions,
    native?: NativeSession, settings?: NativeSessionOptions): Promise<ModelListResult> {
    const connectionId = config.id;
    const generation = this.generations.get(connectionId);
    const workspace = settings?.workspace ?? config.workspace;
    const key = JSON.stringify([connectionId,workspace ?? null]);
    const cached = this.catalogs.get(key);
    const query = async (signal: AbortSignal): Promise<ModelCatalog> => {
      if (native?.listModels) return native.listModels();
      if (cached && !options.refresh) return {...cached,source:"cache"};
      const access = settings?.access ?? config.access;
      const probeConfig = {...config, mcpServers:[],tools:{builtin:[],project:[]},
        ...(config.adapterOptions && typeof config.adapterOptions==="object" ?
          {adapterOptions:{...config.adapterOptions,mcpServers:[],tools:{builtin:[],project:[]}}} : {})};
      return withConnection(adapter,probeConfig,signal,async conn=>{
        if (conn.listModels) return conn.listModels();
        if (adapter.protocol!=="acp" && !adapter.sessionModels) return {status:"unsupported",models:[]};
        if (!options.allowSessionCreation) return {status:"session-required",models:[]};
        const session = await conn.open({...(typeof workspace==="string" && {workspace}),
          ...((access==="read-only" || access==="read-write") && {access}),mcpServers:[],tools:{builtin:[],project:[]}});
        try { return await session.listModels?.() ?? {status:"unsupported",models:[]}; }
        finally { await session.close(); }
      });
    };
    try {
      const catalog = await this.bounded(query);
      if (catalog.status==="available" && !this.closed && generation===this.generations.get(connectionId)) {
        const {currentModelId:_, ...shared} = catalog;
        this.catalogs.set(key,structuredClone(shared));
      }
      return {connectionId,...structuredClone(catalog)};
    } catch { return {connectionId,status:"error",models:[]}; }
  }

  async close() {
    this.closed = true;
    this.listeners.clear();
    for (const resolve of this.waiting.splice(0)) resolve();
    for (const controller of this.controllers) controller.abort(Error("AgentPassage is closed."));
    this.cache.clear();
    this.catalogs.clear();
    // Give transports time to reap child processes. A custom plugin may ignore abort.
    if (this.pending.size) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([Promise.allSettled(this.pending),
          new Promise<void>(resolve=>{timer=setTimeout(resolve,Math.min(2000,this.timeout));})]);
      } finally { clearTimeout(timer); }
    }
  }
}
