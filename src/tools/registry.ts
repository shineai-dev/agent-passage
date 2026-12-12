import type { AgentAccess } from "../adapters/types.js";
import {
  type CatalogTool,
  compareNames,
  createToolCatalogSnapshot,
  duplicateToolNames,
  publicToolDefinition,
  type ToolAccessRequirement,
  type ToolCatalogKind,
  type ToolCatalogSnapshot,
  type ToolSource,
  type ToolSourceEntry,
} from "./catalog.js";

export interface ToolRegistration {
  builtin?: readonly CatalogTool[];
  project?: readonly CatalogTool[];
}

export interface ToolRegistryOptions extends ToolRegistration {
  projectId: string;
}

export interface ToolCatalogPair {
  api: ToolCatalogSnapshot;
  mcp: ToolCatalogSnapshot;
}

export interface ResolvedToolCatalog {
  snapshot: ToolCatalogSnapshot;
  tools: readonly CatalogTool[];
}

export interface ResolvedToolCatalogPair {
  api: ResolvedToolCatalog;
  mcp: ResolvedToolCatalog;
}

interface ToolCollections {
  builtin: readonly CatalogTool[];
  project: readonly CatalogTool[];
}

export class ToolNameConflictError extends Error {
  readonly conflicts: ReadonlyMap<string, readonly ToolSource[]>;

  constructor(conflicts: ReadonlyMap<string, readonly ToolSource[]>) {
    const detail = [...conflicts]
      .sort(([left], [right]) => compareNames(left, right))
      .map(([name, sources]) => `${name} (${sources.join(", ")})`)
      .join("; ");
    super(`Tool name conflict: ${detail}.`);
    this.name = "ToolNameConflictError";
    this.conflicts = new Map(conflicts);
  }
}

export class ToolRegistry {
  readonly projectId: string;

  private base: ToolCollections = emptyCollections();
  private readonly sessions = new Map<string, ToolCollections>();

  constructor(options: ToolRegistryOptions) {
    this.projectId = options.projectId;
    this.register(options);
  }

  register(tools: ToolRegistration): this {
    const next = mergeCollections(this.base, tools);
    validateDefinitions(next);
    assertNoConflicts(apiEntries(next));
    this.base = next;
    return this;
  }

  registerSession(sessionId: string, tools: ToolRegistration): this {
    const next = mergeCollections(
      this.sessions.get(sessionId) ?? emptyCollections(),
      tools,
    );
    const combined = mergeCollections(this.base, next);
    validateDefinitions(combined);
    assertNoConflicts(apiEntries(combined));
    this.sessions.set(sessionId, next);
    return this;
  }

  catalogs(
    sessionId: string,
    access: AgentAccess | undefined,
  ): ToolCatalogPair {
    const resolved = this.resolveCatalogs(sessionId, access);
    return {
      api: resolved.api.snapshot,
      mcp: resolved.mcp.snapshot,
    };
  }

  resolveCatalogs(
    sessionId: string,
    access: AgentAccess | undefined,
  ): ResolvedToolCatalogPair {
    const combined = mergeCollections(
      this.base,
      this.sessions.get(sessionId) ?? emptyCollections(),
    );
    assertNoConflicts(apiEntries(combined));

    return {
      api: resolveCatalog(
        this.projectId,
        "api",
        apiEntries(combined),
        access,
      ),
      mcp: resolveCatalog(
        this.projectId,
        "mcp",
        projectEntries(combined),
        access,
      ),
    };
  }
}

function resolveCatalog(
  projectId: string,
  kind: ToolCatalogKind,
  entries: readonly ToolSourceEntry[],
  access: AgentAccess | undefined,
): ResolvedToolCatalog {
  const tools = entries
    .filter(({ tool }) => visibleForAccess(tool, access))
    .map(({ tool }) => tool)
    .sort((left, right) => compareNames(left.name, right.name));
  return {
    snapshot: createToolCatalogSnapshot(projectId, kind, tools),
    tools,
  };
}

function visibleForAccess(
  tool: CatalogTool,
  access: AgentAccess | undefined,
): boolean {
  if (access !== "read-only" && access !== "read-write") {
    return false;
  }

  const requirement: ToolAccessRequirement =
    tool.minimumAccess === "write" ? "write" : "read";
  return requirement === "read" || access === "read-write";
}

function apiEntries(collections: ToolCollections): readonly ToolSourceEntry[] {
  return [...builtinEntries(collections), ...projectEntries(collections)];
}

function builtinEntries(
  collections: ToolCollections,
): readonly ToolSourceEntry[] {
  return collections.builtin.map((tool) => ({ source: "builtin", tool }));
}

function projectEntries(
  collections: ToolCollections,
): readonly ToolSourceEntry[] {
  return collections.project.map((tool) => ({ source: "project", tool }));
}

function assertNoConflicts(entries: readonly ToolSourceEntry[]): void {
  const conflicts = duplicateToolNames(entries);
  if (conflicts.size > 0) {
    throw new ToolNameConflictError(conflicts);
  }
}

function validateDefinitions(collections: ToolCollections): void {
  for (const tool of [...collections.builtin, ...collections.project]) {
    publicToolDefinition(tool);
  }
}

function mergeCollections(
  current: ToolCollections,
  next: ToolRegistration,
): ToolCollections {
  return {
    builtin: [...current.builtin, ...(next.builtin ?? [])],
    project: [...current.project, ...(next.project ?? [])],
  };
}

function emptyCollections(): ToolCollections {
  return { builtin: [], project: [] };
}
