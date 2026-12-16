import { createAgyAdapter } from "./adapters/agy.js";
import { createPiAdapter } from "./api/pi.js";
import { createCodeBuddyAdapter } from "./adapters/codebuddy.js";
import { createDeepSeekHarnessAdapter } from "./adapters/deepseek-harness.js";
import { createCodexAdapter } from "./adapters/codex.js";

import type { AgentAdapter, AgentConnectionConfig } from "./adapters/types.js";

function configured<T>(factory: (options?: T)=>AgentAdapter): AgentAdapter {
  return {...factory(), connect(config: AgentConnectionConfig) {
    return factory((config.adapterOptions ?? config) as T).connect(config);
  }};
}

export function defaultAdapters() {
  return [configured(createAgyAdapter), createPiAdapter(), configured(createCodeBuddyAdapter), configured(createDeepSeekHarnessAdapter), configured(createCodexAdapter)];
}

import type { NativeSessionOptions } from "./adapters/types.js";
import { createFilesystemTools } from "./tools/filesystem.js";
import { createWebTools } from "./tools/web.js";
import { ToolRegistry, type ToolRegistration } from "./tools/registry.js";

export interface StagedRuntimeToolRegistration {
  readonly sessionId: string;
  readonly registration: ToolRegistration;
  readonly names: {
    readonly builtin: readonly string[];
    readonly project: readonly string[];
  };
}

export class RuntimeTools {
  private readonly sessions = new Map<string, ToolRegistration>();
  constructor(private readonly projectId: string, private readonly base: ToolRegistration = {}) {
    this.registry({});
  }

  private registry(options: NativeSessionOptions) {
    const filesystem = createFilesystemTools({
      workspace: options.workspace ?? process.cwd(), getAccess: () => options.access,
    });
    return new ToolRegistry({projectId:this.projectId, ...this.base,
      builtin:[...filesystem,...createWebTools(),...this.base.builtin ?? []]});
  }

  stage(id: string, tools: ToolRegistration): StagedRuntimeToolRegistration {
    const previous = this.sessions.get(id);
    const combined = {builtin:[...previous?.builtin ?? [], ...tools.builtin ?? []],
      project:[...previous?.project ?? [], ...tools.project ?? []]};
    this.registry({}).registerSession(id, combined);
    return {
      sessionId: id,
      registration: combined,
      names: {
        builtin: combined.builtin.map(tool => tool.name).sort(),
        project: combined.project.map(tool => tool.name).sort(),
      },
    };
  }

  commit(staged: StagedRuntimeToolRegistration) {
    this.sessions.set(staged.sessionId, staged.registration);
  }

  add(id: string, tools: ToolRegistration) {
    this.commit(this.stage(id, tools));
  }

  forgetSession(id: string) {
    this.sessions.delete(id);
  }

  sessionToolNames(id: string) {
    const registered = this.sessions.get(id);
    return {builtin:(registered?.builtin ?? []).map(t=>t.name).sort(),
      project:(registered?.project ?? []).map(t=>t.name).sort()};
  }

  resolve(id: string, options: NativeSessionOptions, hostAccess: NativeSessionOptions["access"]) {
    const registry = this.registry(options);
    registry.registerSession(id, this.sessions.get(id) ?? {});
    return registry.resolveCatalogs(id, hostAccess);
  }
}
