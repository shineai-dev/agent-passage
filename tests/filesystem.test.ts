import {
  access,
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

import { afterEach, describe, expect, it } from "vitest";

import type {
  AgentAccess,
  AgentToolInvocation,
} from "../src/adapters/types.js";
import { ToolExecutor, ToolInputError } from "../src/tools/executor.js";
import {
  createFilesystemTools,
  type DirectoryEntry,
  type EditFileOutput,
  type ListDirectoryOutput,
  type ReadFileOutput,
  type SearchContentOutput,
  type SearchFilesOutput,
} from "../src/tools/filesystem.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

function invocation(
  signal?: AbortSignal,
): AgentToolInvocation {
  return signal === undefined
    ? { sessionId: "session-a", requestId: "request-1" }
    : { sessionId: "session-a", requestId: "request-1", signal };
}

async function makeWorkspace(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "passage-files-"));
  temporaryDirectories.push(workspace);
  return workspace;
}

function createExecutor(
  workspace: string,
  accessValue: AgentAccess = "read-write",
): ToolExecutor {
  const tools = createFilesystemTools({
    workspace,
    getAccess: () => accessValue,
  });
  return new ToolExecutor({
    tools,
    getAccess: () => accessValue,
  });
}

describe("filesystem tool surface", () => {
  it("exposes the nine filesystem tools with write access guarded", async () => {
    const workspace = await makeWorkspace();
    const tools = createFilesystemTools({
      workspace,
      getAccess: () => "read-write",
    });

    expect(tools.map(({ name }) => name)).toEqual([
      "read_file",
      "write_file",
      "edit_file",
      "list_directory",
      "search_files",
      "search_content",
      "move_file",
      "delete_file",
      "create_directory",
    ]);
    expect(
      tools
        .filter(({ minimumAccess }) => minimumAccess === "write")
        .map(({ name }) => name),
    ).toEqual([
      "write_file",
      "edit_file",
      "move_file",
      "delete_file",
      "create_directory",
    ]);
  });
});

describe("read_file", () => {
  it("skips a long prefix and stops at the requested line across stream chunks", async () => {
    const workspace = await makeWorkspace();
    await writeFile(join(workspace, "large.ts"), "x".repeat(600000)+"\r\n中文\r\nend");
    expect(await createExecutor(workspace).execute("read_file",
      {path:"large.ts",startLine:2,endLine:2}, invocation())).toMatchObject({content:"中文", truncated:true});
  });

  it("supports 1-based inclusive line ranges and the legacy offset/limit", async () => {
    const workspace = await makeWorkspace();
    await writeFile(
      join(workspace, "lines.txt"),
      "first\nsecond\nthird\nfourth\n",
      "utf8",
    );
    const executor = createExecutor(workspace);

    const ranged = await executor.execute(
      "read_file",
      { path: "lines.txt", startLine: 2, endLine: 3 },
      invocation(),
    ) as ReadFileOutput;
    expect(ranged).toMatchObject({
      path: "lines.txt",
      content: "second\nthird",
      truncated: true,
    });

    const legacy = await executor.execute(
      "read_file",
      { path: "lines.txt", offset: 1, limit: 2 },
      invocation(),
    ) as ReadFileOutput;
    expect(legacy).toMatchObject({
      path: "lines.txt",
      content: "second\nthird",
      truncated: true,
    });
  });

  it("validates line ranges and does not mix line modes", async () => {
    const workspace = await makeWorkspace();
    await writeFile(join(workspace, "lines.txt"), "one\ntwo\n", "utf8");
    const executor = createExecutor(workspace);

    await expect(
      executor.execute(
        "read_file",
        { path: "lines.txt", startLine: 2, endLine: 1 },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolInputError);
    await expect(
      executor.execute(
        "read_file",
        {
          path: "lines.txt",
          startLine: 1,
          endLine: 2,
          offset: 0,
          limit: 1,
        },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolInputError);
  });

  it("caps returned content bytes and reports truncation", async () => {
    const workspace = await makeWorkspace();
    await writeFile(
      join(workspace, "large.txt"),
      "x".repeat(256 * 1024 + 100),
      "utf8",
    );

    const result = await createExecutor(workspace).execute(
      "read_file",
      { path: "large.txt" },
      invocation(),
    ) as ReadFileOutput;
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(
      256 * 1024,
    );
  });
});

describe("write_file and edit_file", () => {
  it("writes, replaces the first literal occurrence, and replaceAll", async () => {
    const workspace = await makeWorkspace();
    const executor = createExecutor(workspace);

    await executor.execute(
      "write_file",
      { path: "notes.txt", content: "same same\ntail" },
      invocation(),
    );
    const first = await executor.execute(
      "edit_file",
      { path: "notes.txt", oldText: "same", newText: "different" },
      invocation(),
    ) as EditFileOutput;
    expect(first).toMatchObject({
      path: "notes.txt",
      replacements: 1,
      bytesWritten: Buffer.byteLength("different same\ntail"),
    });
    expect(await readFile(join(workspace, "notes.txt"), "utf8")).toBe(
      "different same\ntail",
    );

    await executor.execute(
      "edit_file",
      {
        path: "notes.txt",
        oldText: "same",
        newText: "other",
        replaceAll: true,
      },
      invocation(),
    );
    expect(await readFile(join(workspace, "notes.txt"), "utf8")).toBe(
      "different other\ntail",
    );
  });

  it("rejects missing replacement text and checks write permission twice", async () => {
    const workspace = await makeWorkspace();
    await writeFile(join(workspace, "notes.txt"), "content", "utf8");
    const executor = createExecutor(workspace);

    await expect(
      executor.execute(
        "edit_file",
        { path: "notes.txt", oldText: "missing", newText: "x" },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolInputError);

    let checks = 0;
    const tool = createFilesystemTools({
      workspace,
      getAccess: () =>
        ++checks === 1 ? "read-write" : "read-only",
    }).find(({ name }) => name === "edit_file");
    await expect(
      tool!.execute(
        { path: "notes.txt", oldText: "content", newText: "changed" },
        invocation(),
      ),
    ).rejects.toMatchObject({ name: "ToolAccessDeniedError" });
    expect(checks).toBe(2);
    expect(await readFile(join(workspace, "notes.txt"), "utf8")).toBe(
      "content",
    );
  });
});

describe("directory and file discovery", () => {
  it("lists one directory with deterministic order and output limits", async () => {
    const workspace = await makeWorkspace();
    await mkdir(join(workspace, "tree", "nested"), { recursive: true });
    await writeFile(join(workspace, "tree", "b.txt"), "b", "utf8");
    await writeFile(join(workspace, "tree", "a.txt"), "a", "utf8");
    const executor = createExecutor(workspace);

    const result = await executor.execute(
      "list_directory",
      { path: "tree", limit: 2 },
      invocation(),
    ) as ListDirectoryOutput;
    expect(result).toEqual({
      path: "tree",
      entries: [
        { name: "a.txt", path: "tree/a.txt", type: "file" },
        { name: "b.txt", path: "tree/b.txt", type: "file" },
      ] satisfies DirectoryEntry[],
      truncated: true,
    });
  });

  it("searches relative globs and retains legacy literal-content queries", async () => {
    const workspace = await makeWorkspace();
    await mkdir(join(workspace, "src", "deep"), { recursive: true });
    await writeFile(join(workspace, "src", "a.ts"), "const a = 1;\n", "utf8");
    await writeFile(
      join(workspace, "src", "deep", "b.ts"),
      "second line\n",
      "utf8",
    );
    await writeFile(join(workspace, "src", "deep", "c.md"), "a.b\n", "utf8");
    const executor = createExecutor(workspace);

    const files = await executor.execute(
      "search_files",
      { pattern: "**/*.ts", path: "src", limit: 10 },
      invocation(),
    );
    expect(files).toEqual({
      files: ["src/a.ts", "src/deep/b.ts"],
      truncated: false,
    });

    const legacy = await executor.execute(
      "search_files",
      { query: "a.b", path: "src" },
      invocation(),
    ) as SearchFilesOutput;
    expect(legacy).toEqual({
      matches: [
        { path: "src/deep/c.md", line: 1, text: "a.b" },
      ],
      truncated: false,
    });
  });

  it("searches content with RE2 regex, glob, case and limit controls", async () => {
    const workspace = await makeWorkspace();
    await mkdir(join(workspace, "docs", "nested"), { recursive: true });
    await writeFile(
      join(workspace, "docs", "a.md"),
      "ERROR 12\nError 34\n",
      "utf8",
    );
    await writeFile(
      join(workspace, "docs", "nested", "b.md"),
      "error 56\n",
      "utf8",
    );
    await writeFile(join(workspace, "docs", "ignored.ts"), "ERROR 78\n", "utf8");
    const executor = createExecutor(workspace);

    const result = await executor.execute(
      "search_content",
      {
        pattern: "error\\s+\\d+",
        glob: "**/*.md",
        path: "docs",
        ignoreCase: true,
        limit: 2,
      },
      invocation(),
    ) as SearchContentOutput;
    expect(result).toEqual({
      matches: [
        { path: "docs/a.md", line: 1, text: "ERROR 12" },
        { path: "docs/a.md", line: 2, text: "Error 34" },
      ],
      truncated: true,
    });

    await expect(
      executor.execute(
        "search_content",
        { pattern: "(?=ERROR)" },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolInputError);
  });
});

describe("mutating tools", () => {
  it("preserves edits to different regions across SDK sessions sharing a file", async () => {
    const workspace = await makeWorkspace();
    const words = Array.from({length:8}, (_,i) => "word" + i);
    await writeFile(join(workspace,"shared.txt"), words.join(" "));
    await Promise.all(words.map(oldText => createExecutor(workspace).execute("edit_file",
      {path:"shared.txt",oldText,newText:oldText.toUpperCase()}, invocation())));
    expect(await readFile(join(workspace,"shared.txt"),"utf8")).toBe(words.join(" ").toUpperCase());
  });

  it("never overwrites when two moves race for a common destination", async () => {
    const workspace = await makeWorkspace();
    const names = ["first","second"];
    await Promise.all(names.map(name=>writeFile(join(workspace,name),name)));
    const results = await Promise.allSettled(names.map(source=>createExecutor(workspace).execute(
      "move_file", {source,destination:"winner"}, invocation())));
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    const loser = names[results.findIndex(r=>r.status==="rejected")]!;
    expect(await readFile(join(workspace,loser),"utf8")).toBe(loser);
    expect(await readFile(join(workspace,"winner"),"utf8")).not.toBe(loser);
  });

  it("never renames a directory through move_file", async () => {
    const workspace = await makeWorkspace();
    await mkdir(join(workspace, "src"));
    await expect(createExecutor(workspace).execute("move_file",
      { source:"src", destination:"other" }, invocation())).rejects.toBeInstanceOf(ToolInputError);
  });

  it("matches CRLF line endings and does not invent an empty last line", async () => {
    const workspace = await makeWorkspace();
    await writeFile(join(workspace, "file.txt"), "one\r\ntwo\r\n");
    const tools = createExecutor(workspace);
    expect(await tools.execute("search_content", { pattern:"^two$|^$" }, invocation()))
      .toMatchObject({matches:[{path:"file.txt",line:2,text:"two"}]});
    expect(await tools.execute("read_file", {path:"file.txt", startLine:2, endLine:2}, invocation()))
      .toMatchObject({content:"two"});
  });

  it("creates directories, moves without overwriting, and deletes only files", async () => {
    const workspace = await makeWorkspace();
    await mkdir(join(workspace, "source"));
    await writeFile(join(workspace, "source", "file.txt"), "content", "utf8");
    await writeFile(join(workspace, "existing.txt"), "existing", "utf8");
    const executor = createExecutor(workspace);

    await executor.execute(
      "create_directory",
      { path: "destination/nested" },
      invocation(),
    );
    await executor.execute(
      "move_file",
      {
        source: "source/file.txt",
        destination: "destination/file.txt",
      },
      invocation(),
    );
    expect(await readFile(join(workspace, "destination", "file.txt"), "utf8"))
      .toBe("content");
    await expect(lstat(join(workspace, "source", "file.txt"))).rejects
      .toMatchObject({ code: "ENOENT" });

    await writeFile(
      join(workspace, "destination", "taken.txt"),
      "taken",
      "utf8",
    );
    await expect(
      executor.execute(
        "move_file",
        {
          source: "existing.txt",
          destination: "destination/taken.txt",
        },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolInputError);
    expect(await readFile(join(workspace, "existing.txt"), "utf8")).toBe(
      "existing",
    );
    expect(
      await readFile(join(workspace, "destination", "taken.txt"), "utf8"),
    ).toBe("taken");

    await expect(
      executor.execute(
        "delete_file",
        { path: "destination" },
        invocation(),
      ),
    ).rejects.toBeInstanceOf(ToolInputError);
    await executor.execute(
      "delete_file",
      { path: "destination/file.txt" },
      invocation(),
    );
    await expect(lstat(join(workspace, "destination", "file.txt"))).rejects
      .toMatchObject({ code: "ENOENT" });
  });
});

describe("workspace boundaries and cancellation", () => {
  it("blocks traversal, escaping symlinks, and dangling symlink writes", async () => {
    const workspace = await makeWorkspace();
    const outside = await makeWorkspace();
    await writeFile(join(outside, "secret.txt"), "outside", "utf8");
    await writeFile(join(workspace, "local.txt"), "local", "utf8");
    await symlink(
      outside,
      join(workspace, "outside-link"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const danglingTarget = join(outside, "missing", "target");
    await symlink(
      danglingTarget,
      join(workspace, "dangling-link"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const executor = createExecutor(workspace);
    for (const request of [
      ["read_file", { path: "../secret.txt" }],
      ["read_file", { path: "outside-link/secret.txt" }],
      ["write_file", { path: "outside-link/escaped.txt", content: "no" }],
      [
        "edit_file",
        {
          path: "outside-link/secret.txt",
          oldText: "outside",
          newText: "changed",
        },
      ],
      [
        "move_file",
        {
          source: "outside-link/secret.txt",
          destination: "moved-secret.txt",
        },
      ],
      [
        "move_file",
        {
          source: "local.txt",
          destination: "outside-link/moved.txt",
        },
      ],
      ["delete_file", { path: "outside-link/secret.txt" }],
      ["create_directory", { path: "dangling-link/new-directory" }],
    ] as const) {
      await expect(
        executor.execute(request[0], request[1], invocation()),
      ).rejects.toBeInstanceOf(ToolInputError);
    }
    await expect(access(join(outside, "escaped.txt"))).rejects
      .toMatchObject({ code: "ENOENT" });
    await expect(access(danglingTarget)).rejects
      .toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside");
  });

  it("honors cancellation before filesystem effects", async () => {
    const workspace = await makeWorkspace();
    const controller = new AbortController();
    controller.abort();

    await expect(
      createExecutor(workspace).execute(
        "write_file",
        { path: "cancelled.txt", content: "no" },
        invocation(controller.signal),
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(access(join(workspace, "cancelled.txt"))).rejects
      .toMatchObject({ code: "ENOENT" });
  });
});
