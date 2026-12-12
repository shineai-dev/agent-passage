import { createHash } from "node:crypto";

import type { AgentTool } from "../adapters/types.js";

export type ToolCatalogKind = "api" | "mcp";
export type ToolSource = "builtin" | "project";
export type ToolAccessRequirement = "read" | "write";

export interface CatalogTool extends AgentTool {
  outputSchema?: unknown;
  annotations?: Readonly<Record<string, unknown>>;
  minimumAccess?: ToolAccessRequirement;
}

export interface ToolCatalogSnapshot {
  projectId: string;
  kind: ToolCatalogKind;
  catalogId: string;
  tools: readonly Readonly<Record<string, unknown>>[];
}

export interface ToolSnapshotDiff {
  added: readonly string[];
  removed: readonly string[];
  changed: readonly string[];
}

export interface ToolSourceEntry {
  source: ToolSource;
  tool: CatalogTool;
}

const INTERNAL_TOOL_KEYS = new Set(["execute", "minimumAccess"]);

export function createToolCatalogSnapshot(
  projectId: string,
  kind: ToolCatalogKind,
  tools: readonly CatalogTool[],
): ToolCatalogSnapshot {
  const definitions = tools
    .map(publicToolDefinition)
    .sort((left, right) => compareNames(String(left.name), String(right.name)));
  const catalogId = createHash("sha256")
    .update(stableStringify({ projectId, kind, tools: definitions }))
    .digest("hex");

  return deepFreeze({
    projectId,
    kind,
    catalogId,
    tools: definitions,
  });
}

export function diffToolSnapshots(
  previous: ToolCatalogSnapshot,
  next: ToolCatalogSnapshot,
): ToolSnapshotDiff {
  const previousByName = definitionsByName(previous.tools);
  const nextByName = definitionsByName(next.tools);
  const names = [...new Set([...previousByName.keys(), ...nextByName.keys()])]
    .sort(compareNames);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];

  for (const name of names) {
    const before = previousByName.get(name);
    const after = nextByName.get(name);
    if (!before) {
      added.push(name);
    } else if (!after) {
      removed.push(name);
    } else if (stableStringify(before) !== stableStringify(after)) {
      changed.push(name);
    }
  }

  return deepFreeze({ added, removed, changed });
}

export function publicToolDefinition(
  tool: CatalogTool,
): Readonly<Record<string, unknown>> {
  if (!tool || typeof tool !== "object") {
    throw new TypeError("Each registered tool must be an object.");
  }
  if (typeof tool.name !== "string" || tool.name.trim() === "") {
    throw new TypeError("Each registered tool must have a non-empty name.");
  }
  if (typeof tool.execute !== "function") {
    throw new TypeError(`Tool "${tool.name}" must provide an execute function.`);
  }

  const definition: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(tool)) {
    if (!INTERNAL_TOOL_KEYS.has(key) && value !== undefined) {
      definition[key] = value;
    }
  }

  const serialized = stableStringify(definition);
  return deepFreeze(JSON.parse(serialized) as Record<string, unknown>);
}

export function stableStringify(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Tool definitions cannot contain non-finite numbers.");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => {
        if (item === undefined) {
          throw new TypeError("Tool definitions cannot contain undefined array items.");
        }
        return stableStringify(item);
      })
      .join(",")}]`;
  }
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Tool definitions must use plain JSON objects.");
    }

    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => compareNames(left, right));
    return `{${entries
      .map(
        ([key, item]) =>
          `${JSON.stringify(key)}:${stableStringify(item)}`,
      )
      .join(",")}}`;
  }

  throw new TypeError(
    `Tool definitions cannot contain values of type ${typeof value}.`,
  );
}

export function duplicateToolNames(
  tools: readonly ToolSourceEntry[],
): ReadonlyMap<string, readonly ToolSource[]> {
  const sourcesByName = new Map<string, ToolSource[]>();
  for (const { source, tool } of tools) {
    const sources = sourcesByName.get(tool.name) ?? [];
    sources.push(source);
    sourcesByName.set(tool.name, sources);
  }

  const duplicates = new Map<string, readonly ToolSource[]>();
  for (const [name, sources] of sourcesByName) {
    if (sources.length > 1) {
      duplicates.set(name, sources);
    }
  }
  return duplicates;
}

export function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function definitionsByName(
  tools: readonly Readonly<Record<string, unknown>>[],
): Map<string, Readonly<Record<string, unknown>>> {
  const result = new Map<string, Readonly<Record<string, unknown>>>();
  for (const tool of tools) {
    const name = tool.name;
    if (typeof name !== "string") {
      throw new TypeError("A catalog tool definition is missing its name.");
    }
    if (result.has(name)) {
      throw new TypeError(`Catalog contains duplicate tool name "${name}".`);
    }
    result.set(name, tool);
  }
  return result;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) {
      deepFreeze(item);
    }
  }
  return value;
}
