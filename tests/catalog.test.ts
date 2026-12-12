import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AgentAccess,
  AgentTool,
  AgentToolInvocation,
} from "../src/adapters/types.js";
import {
  diffToolSnapshots,
  type ToolCatalogSnapshot,
} from "../src/tools/catalog.js";
import {
  ToolAccessDeniedError,
  ToolExecutor,
  ToolInputError,
} from "../src/tools/executor.js";
import { createFilesystemTools } from "../src/tools/filesystem.js";
import {
  ToolNameConflictError,
  ToolRegistry,
} from "../src/tools/registry.js";

interface MemoryCatalogStore {
  put(snapshot: ToolCatalogSnapshot): Promise<void>;
  get(
    projectId: string,
    kind: ToolCatalogSnapshot["kind"],
    catalogId: string,
  ): Promise<ToolCatalogSnapshot | undefined>;
}

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

function tool(name: string, execute = vi.fn()): AgentTool {
  return {
    name,
    description: `${name} tool`,
    inputSchema: {
      type: "object",
      properties: {},
    },
    execute,
  };
}

function invocation(sessionId = "session-a"): AgentToolInvocation {
  return {
    sessionId,
    requestId: "request-1",
  };
}

function createMemoryCatalogStore(): MemoryCatalogStore {
  const snapshots = new Map<string, ToolCatalogSnapshot>();
  return {
    async put(snapshot) {
      snapshots.set(
        JSON.stringify([
          snapshot.projectId,
          snapshot.kind,
          snapshot.catalogId,
        ]),
        structuredClone(snapshot),
      );
    },
    async get(projectId, kind, catalogId) {
      const snapshot = snapshots.get(
        JSON.stringify([projectId, kind, catalogId]),
      );
      return snapshot ? structuredClone(snapshot) : undefined;
    },
  };
}

async function makeWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agent-passage-tools-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("tool catalogs", () => {
  it("diffAfterUpgrade isolates session additions and exposes only intended tools per catalog", async () => {
    const a = tool("A");
    const b = tool("B");
    const c = tool("C");
    const d = tool("D");
    const store = createMemoryCatalogStore();
    const registry = new ToolRegistry({ projectId: "project-1" });

    registry.register({ builtin: [a], project: [b] });
    registry.registerSession("session-a", {
      builtin: [c],
      project: [d],
    });

    const sessionA = registry.catalogs("session-a", "read-write");
    const sessionB = registry.catalogs("session-b", "read-write");

    expect(sessionA.api.tools.map(({ name }) => name)).toEqual([
      "A",
      "B",
      "C",
      "D",
    ]);
    expect(sessionA.mcp.tools.map(({ name }) => name)).toEqual(["B", "D"]);
    expect(sessionB.api.tools.map(({ name }) => name)).toEqual(["A", "B"]);
    expect(sessionB.mcp.tools.map(({ name }) => name)).toEqual(["B"]);

    await store.put(sessionA.api);
    const restored = await store.get(
      "project-1",
      "api",
      sessionA.api.catalogId,
    );
    expect(restored).toEqual(sessionA.api);

    const upgradedRegistry = new ToolRegistry({ projectId: "project-1" });
    upgradedRegistry.register({
      builtin: [a, tool("E")],
      project: [b, tool("F")],
    });
    upgradedRegistry.registerSession("session-a", {
      builtin: [c],
      project: [d],
    });
    const upgraded = upgradedRegistry.catalogs(
      "session-a",
      "read-write",
    );
    await store.put(upgraded.api);

    const persisted = await store.get(
      "project-1",
      "api",
      upgraded.api.catalogId,
    );
    expect(persisted).toEqual(upgraded.api);
    expect(diffToolSnapshots(restored!, persisted!)).toEqual({
      added: ["E", "F"],
      removed: [],
      changed: [],
    });
  });

  it("rejects duplicate names transactionally and ignores catalog order and handler identity", () => {
    const firstHandler = vi.fn();
    const secondHandler = vi.fn();
    const registry = new ToolRegistry({ projectId: "project-1" });

    registry.register({
      builtin: [tool("A", firstHandler)],
      project: [tool("B")],
    });
    const baseBefore = registry.catalogs("session-a", "read-write").api;
    registry.registerSession("session-a", {
      builtin: [tool("C")],
      project: [tool("D")],
    });
    const before = registry.catalogs("session-a", "read-write").api;

    expect(() =>
      registry.registerSession("session-a", {
        builtin: [tool("new-valid")],
        project: [tool("D")],
      }),
    ).toThrowError(ToolNameConflictError);

    expect(registry.catalogs("session-a", "read-write").api.tools).toEqual(
      before.tools,
    );
    expect(before.tools.find(({ name }) => name === "A")).not.toHaveProperty(
      "execute",
    );

    const reordered = new ToolRegistry({ projectId: "project-1" });
    const reorderedA = tool("A", secondHandler);
    reorderedA.inputSchema = {
      properties: {},
      type: "object",
    };
    reordered.register({
      project: [tool("B")],
    });
    reordered.register({
      builtin: [reorderedA],
    });
    expect(reordered.catalogs("session-a", "read-write").api.catalogId).toBe(
      baseBefore.catalogId,
    );
  });

  it("reports definition changes by name and filters write tools for read-only access", () => {
    const registry = new ToolRegistry({ projectId: "project-1" });
    const read = tool("read_file");
    const write = {
      ...tool("write_file"),
      minimumAccess: "write" as const,
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
      },
    };

    registry.register({ builtin: [read], project: [write] });
    const readOnly = registry.catalogs("session-a", "read-only");

    expect(readOnly.api.tools.map(({ name }) => name)).toEqual(["read_file"]);
    expect(readOnly.mcp.tools).toEqual([]);

    const before = createSnapshotForTest("read_file", "old");
    const after = createSnapshotForTest("read_file", "new");
    expect(diffToolSnapshots(before, after)).toEqual({
      added: [],
      removed: [],
      changed: ["read_file"],
    });
  });
});

describe("tool input schema validation", () => {
  it("resolves local definitions without coercing referenced values", async () => {
    const execute = vi.fn(async () => "ok");
    const projectTool = {
      ...tool("project_lookup", execute),
      inputSchema: {
        type: "object",
        properties: {
          owner: { $ref: "#/definitions/owner" },
        },
        required: ["owner"],
        additionalProperties: false,
        definitions: {
          owner: {
            type: "object",
            properties: {
              name: { type: "string" },
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
      },
    };
    const executor = new ToolExecutor({
      tools: [projectTool],
      getAccess: () => "read-write",
    });

    await expect(
      executor.execute(
        "project_lookup",
        { owner: { name: 7 } },
        invocation(),
      ),
    ).rejects.toMatchObject({
      name: "ToolInputError",
      message: "Input at $.owner.name must be string.",
      inputPath: "$.owner.name",
    });
    expect(execute).not.toHaveBeenCalled();

    await expect(
      executor.execute(
        "project_lookup",
        { owner: { name: "Ada" } },
        invocation(),
      ),
    ).resolves.toBe("ok");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("validates patternProperties values", async () => {
    const execute = vi.fn(async () => "ok");
    const projectTool = {
      ...tool("project_lookup", execute),
      inputSchema: {
        type: "object",
        properties: {
          labels: {
            type: "object",
            patternProperties: {
              "^[a-z]+$": { type: "string", minLength: 1 },
            },
            additionalProperties: false,
          },
        },
        required: ["labels"],
        additionalProperties: false,
      },
    };
    const executor = new ToolExecutor({
      tools: [projectTool],
      getAccess: () => "read-write",
    });

    await expect(
      executor.execute(
        "project_lookup",
        { labels: { topic: "schema" } },
        invocation(),
      ),
    ).resolves.toBe("ok");
    await expect(
      executor.execute(
        "project_lookup",
        { labels: { topic: "" } },
        invocation(),
      ),
    ).rejects.toMatchObject({
      name: "ToolInputError",
      message: "Input at $.labels.topic is shorter than 1 characters.",
      inputPath: "$.labels.topic",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rejects external references without loading them", async () => {
    const execute = vi.fn(async () => "ok");
    const executor = new ToolExecutor({
      tools: [
        {
          ...tool("external_lookup", execute),
          inputSchema: { $ref: "https://example.invalid/tool-schema.json" },
        },
      ],
      getAccess: () => "read-write",
    });

    await expect(
      executor.execute("external_lookup", {}, invocation()),
    ).rejects.toMatchObject({
      name: "ToolInputError",
      message: "Invalid input schema at $.",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects unsupported dialects deterministically before execution", async () => {
    const execute = vi.fn(async () => "ok");
    const projectTool = {
      ...tool("dialect_lookup", execute),
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
      },
    };
    const executor = new ToolExecutor({
      tools: [projectTool],
      getAccess: () => "read-write",
    });

    await expect(
      executor.execute("dialect_lookup", {}, invocation()),
    ).rejects.toMatchObject({
      name: "ToolInputError",
      message:
        'Tool "dialect_lookup" uses unsupported JSON Schema dialect "https://json-schema.org/draft/2020-12/schema".',
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects asynchronous schemas before execution", async () => {
    const execute = vi.fn(async () => "ok");
    const executor = new ToolExecutor({
      tools: [
        {
          ...tool("async_lookup", execute),
          inputSchema: {
            $async: true,
            type: "object",
          },
        },
      ],
      getAccess: () => "read-write",
    });

    await expect(
      executor.execute("async_lookup", {}, invocation()),
    ).rejects.toMatchObject({
      name: "ToolInputError",
      message: "Invalid input schema at $.",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "required",
      schema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      input: {},
      message: 'Input is missing required property "id" at $.',
      inputPath: "$.id",
    },
    {
      name: "additional properties",
      schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      input: { extra: true },
      message: 'Input property "extra" is not allowed at $.',
      inputPath: "$.extra",
    },
    {
      name: "type",
      schema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      input: { id: 7 },
      message: "Input at $.id must be string.",
      inputPath: "$.id",
    },
    {
      name: "string length",
      schema: {
        type: "object",
        properties: { id: { type: "string", minLength: 1 } },
        required: ["id"],
      },
      input: { id: "" },
      message: "Input at $.id is shorter than 1 characters.",
      inputPath: "$.id",
    },
    {
      name: "pattern",
      schema: {
        type: "object",
        properties: { slug: { type: "string", pattern: "^[a-z]+$" } },
        required: ["slug"],
      },
      input: { slug: "Nope" },
      message: "Input at $.slug does not match the required pattern.",
      inputPath: "$.slug",
    },
    {
      name: "minimum",
      schema: {
        type: "object",
        properties: { count: { type: "integer", minimum: 1 } },
        required: ["count"],
      },
      input: { count: 0 },
      message: "Input at $.count is less than 1.",
      inputPath: "$.count",
    },
    {
      name: "any of",
      schema: {
        anyOf: [{ type: "string" }, { type: "number" }],
      },
      input: true,
      message: "Input at $ does not match any allowed shape.",
      inputPath: "$",
    },
    {
      name: "exactly one of",
      schema: {
        oneOf: [{ type: "string" }, { type: "boolean" }],
      },
      input: 7,
      message: "Input at $ must match exactly one allowed shape.",
      inputPath: "$",
    },
    {
      name: "not",
      schema: {
        not: { type: "string" },
      },
      input: "disallowed",
      message: "Input at $ is disallowed.",
      inputPath: "$",
    },
    {
      name: "array length",
      schema: {
        type: "object",
        properties: { tags: { type: "array", minItems: 1 } },
        required: ["tags"],
      },
      input: { tags: [] },
      message: "Input at $.tags needs at least 1 items.",
      inputPath: "$.tags",
    },
    {
      name: "additional properties schema",
      schema: {
        type: "object",
        additionalProperties: { type: "integer" },
      },
      input: { rank: "high" },
      message: "Input at $.rank must be integer.",
      inputPath: "$.rank",
    },
  ])(
    "preserves the documented $name error",
    async ({ schema, input, message, inputPath }) => {
      const execute = vi.fn(async () => "ok");
      const executor = new ToolExecutor({
        tools: [{ ...tool("project_lookup", execute), inputSchema: schema }],
        getAccess: () => "read-write",
      });

      await expect(
        executor.execute("project_lookup", input, invocation()),
      ).rejects.toMatchObject({
        name: "ToolInputError",
        message,
        inputPath,
      });
      expect(execute).not.toHaveBeenCalled();
    },
  );
});

describe("filesystem tools", () => {
  it("reads, searches and writes only inside the resolved workspace", async () => {
    const workspace = await makeWorkspace();
    const nested = join(workspace, "notes");
    await mkdir(nested);
    await writeFile(join(nested, "alpha.txt"), "Alpha first\nsecond line\n");

    let access: AgentAccess = "read-write";
    const filesystem = createFilesystemTools({
      workspace,
      getAccess: () => access,
    });
    const executor = new ToolExecutor({
      tools: filesystem,
      getAccess: () => access,
    });

    const readResult = await executor.execute(
      "read_file",
      { path: "notes/alpha.txt" },
      invocation(),
    );
    expect(readResult).toMatchObject({
      path: "notes/alpha.txt",
      content: "Alpha first\nsecond line\n",
      truncated: false,
    });

    const searchResult = await executor.execute(
      "search_files",
      { query: "second", path: "notes" },
      invocation(),
    );
    expect(searchResult).toMatchObject({
      matches: [
        {
          path: "notes/alpha.txt",
          line: 2,
          text: "second line",
        },
      ],
      truncated: false,
    });

    await executor.execute(
      "write_file",
      { path: "notes/new.txt", content: "created" },
      invocation(),
    );
    expect(await readFile(join(nested, "new.txt"), "utf8")).toBe("created");

    access = "read-only";
    await expect(
      executor.execute(
        "write_file",
        { path: "notes/new.txt", content: "changed" },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolAccessDeniedError);
    const writeTool = filesystem.find(({ name }) => name === "write_file");
    await expect(
      writeTool!.execute(
        { path: "notes/new.txt", content: "bypassed" },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolAccessDeniedError);
    expect(await readFile(join(nested, "new.txt"), "utf8")).toBe("created");
  });

  it("rechecks asynchronous write permission after path resolution", async () => {
    const workspace = await makeWorkspace();
    let permissionChecks = 0;
    const getAccess = async (): Promise<AgentAccess> => {
      permissionChecks += 1;
      return permissionChecks === 1 ? "read-write" : "read-only";
    };
    const writeTool = createFilesystemTools({ workspace, getAccess }).find(
      ({ name }) => name === "write_file",
    );

    await expect(
      writeTool!.execute(
        { path: "revoked.txt", content: "not written" },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolAccessDeniedError);
    expect(permissionChecks).toBe(2);
    await expect(lstat(join(workspace, "revoked.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("blocks traversal and directory links that escape the workspace", async () => {
    const workspace = await makeWorkspace();
    const outside = await makeWorkspace();
    await writeFile(join(outside, "secret.txt"), "outside");
    await symlink(
      outside,
      join(workspace, "linked-outside"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const getAccess = (): AgentAccess => "read-write";
    const executor = new ToolExecutor({
      tools: createFilesystemTools({ workspace, getAccess }),
      getAccess,
    });

    await expect(
      executor.execute(
        "read_file",
        { path: "../secret.txt" },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolInputError);
    await expect(
      executor.execute(
        "read_file",
        { path: "linked-outside/secret.txt" },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolInputError);
    await expect(
      executor.execute(
        "write_file",
        { path: "linked-outside/escaped.txt", content: "nope" },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolInputError);
    await expect(lstat(join(outside, "escaped.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("validates input and checks authorization at execution time", async () => {
    const workspace = await makeWorkspace();
    const execute = vi.fn(async () => "ok");
    const projectTool = {
      ...tool("project_lookup", execute),
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1 },
        },
        required: ["id"],
        additionalProperties: false,
      },
    };
    let access: AgentAccess | undefined = "read-write";
    const executor = new ToolExecutor({
      tools: [projectTool],
      getAccess: () => access,
    });

    await expect(
      executor.execute("project_lookup", {}, invocation()),
    ).rejects.toBeInstanceOf(ToolInputError);
    expect(execute).not.toHaveBeenCalled();

    await expect(
      executor.execute("project_lookup", { id: "candidate-7" }, invocation()),
    ).resolves.toBe("ok");
    expect(execute).toHaveBeenCalledWith(
      { id: "candidate-7" },
      invocation(),
    );

    access = undefined;
    await expect(
      executor.execute("project_lookup", { id: "candidate-7" }, invocation()),
    ).rejects.toBeInstanceOf(ToolAccessDeniedError);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

function createSnapshotForTest(
  name: string,
  description: string,
): ToolCatalogSnapshot {
  const registry = new ToolRegistry({ projectId: "project-1" });
  registry.register({ builtin: [tool(name)] });
  const snapshot = registry.catalogs("session-a", "read-only").api;
  return {
    ...snapshot,
    catalogId: `${name}-${description}`,
    tools: snapshot.tools.map((publicTool) => ({
      ...publicTool,
      description,
    })),
  };
}
