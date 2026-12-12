import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  link,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createReadStream, type Dirent } from "node:fs";
import {
  isAbsolute,
  matchesGlob,
} from "node:path";

import { RE2JS } from "re2js";

import type {
  AgentAccess,
  AgentToolInvocation,
} from "../adapters/types.js";
import type { CatalogTool } from "./catalog.js";
import {
  assertToolAccess,
  ToolAccessDeniedError,
  ToolInputError,
} from "./executor.js";
import {
  displayPath,
  isMissingPathError,
  relationFrom,
  resolveExistingPath,
  resolvePathForWrite,
} from "./fs-path.js";

export interface FilesystemToolOptions {
  workspace: string;
  getAccess(): AgentAccess | undefined | Promise<AgentAccess | undefined>;
}

export interface ReadFileInput {
  path: string;
  startLine?: number;
  endLine?: number;
  offset?: number;
  limit?: number;
}

export interface ReadFileOutput {
  path: string;
  content: string;
  truncated: boolean;
}

export interface WriteFileInput {
  path: string;
  content: string;
}

export interface WriteFileOutput {
  path: string;
  bytesWritten: number;
}

export interface EditFileInput {
  path: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export interface EditFileOutput {
  path: string;
  replacements: number;
  bytesWritten: number;
}

export interface ListDirectoryInput {
  path?: string;
  limit?: number;
}

export type DirectoryEntryType =
  | "directory"
  | "file"
  | "symlink"
  | "other";

export interface DirectoryEntry {
  name: string;
  path: string;
  type: DirectoryEntryType;
}

export interface ListDirectoryOutput {
  path: string;
  entries: readonly DirectoryEntry[];
  truncated: boolean;
}

export interface SearchFilesInput {
  pattern?: string;
  query?: string;
  path?: string;
  limit?: number;
}

export interface SearchFilePathsOutput {
  files: readonly string[];
  truncated: boolean;
}

export interface SearchFileMatch {
  path: string;
  line: number;
  text: string;
}

export interface SearchFilesOutput {
  matches: readonly SearchFileMatch[];
  truncated: boolean;
}

export interface SearchContentInput {
  pattern: string;
  glob?: string;
  path?: string;
  ignoreCase?: boolean;
  limit?: number;
}

export type SearchContentOutput = SearchFilesOutput;

export interface MoveFileInput {
  source: string;
  destination: string;
}

export interface MoveFileOutput {
  source: string;
  destination: string;
}

export interface DeleteFileInput {
  path: string;
}

export interface DeleteFileOutput {
  path: string;
}

export interface CreateDirectoryInput {
  path: string;
}

export interface CreateDirectoryOutput {
  path: string;
  created: boolean;
}

const MAX_READ_BYTES = 256 * 1024;
const MAX_MATCH_TEXT_BYTES = 4 * 1024;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_FILES = 5_000;
const DEFAULT_SEARCH_LIMIT = 200;
const MAX_SEARCH_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1_000;

export function createFilesystemTools(
  options: FilesystemToolOptions,
): readonly CatalogTool[] {
  const workspace = resolveWorkspace(options.workspace);

  const readTool: CatalogTool = {
    name: "read_file",
    description:
      "Read a UTF-8 text file inside the session workspace. startLine and endLine are 1-based and inclusive.",
    minimumAccess: "read",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1 },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
    },
    async execute(input, invocation) {
      await requireAccess(
        readTool,
        options.getAccess,
        invocation,
        "read-only",
      );
      const request = input as ReadFileInput;
      assertReadModes(request);
      const resolved = await resolveExistingPath(workspace, request.path);
      const targetStat = await stat(resolved.target);
      if (!targetStat.isFile()) {
        throw new ToolInputError(
          readTool.name,
          `Path "${request.path}" is not a file.`,
          request.path,
        );
      }

      return {
        path: displayPath(resolved.workspaceRoot, resolved.target),
        ...await readRange(resolved.target, request, invocation.signal),
      } satisfies ReadFileOutput;
    },
  };

  const writeTool: CatalogTool = {
    name: "write_file",
    description: "Write a UTF-8 text file inside the session workspace.",
    minimumAccess: "write",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        content: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
    },
    async execute(input, invocation) {
      await requireAccess(
        writeTool,
        options.getAccess,
        invocation,
        "read-write",
      );
      const request = input as WriteFileInput;
      const resolved = await resolvePathForWrite(workspace, request.path);
      await requireAccess(
        writeTool,
        options.getAccess,
        invocation,
        "read-write",
      );
      await assertWritableFileTarget(writeTool.name, request.path, resolved.target);
      await writeText(resolved.target, request.content, invocation.signal);
      return {
        path: displayPath(resolved.workspaceRoot, resolved.target),
        bytesWritten: Buffer.byteLength(request.content, "utf8"),
      } satisfies WriteFileOutput;
    },
  };

  const editTool: CatalogTool = {
    name: "edit_file",
    description:
      "Replace literal text in a UTF-8 file inside the session workspace.",
    minimumAccess: "write",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        oldText: { type: "string", minLength: 1 },
        newText: { type: "string" },
        replaceAll: { type: "boolean" },
      },
      required: ["path", "oldText", "newText"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
    },
    async execute(input, invocation) {
      await requireAccess(
        editTool,
        options.getAccess,
        invocation,
        "read-write",
      );
      const request = input as EditFileInput;
      const resolved = await resolveExistingPath(workspace, request.path);
      await requireAccess(
        editTool,
        options.getAccess,
        invocation,
        "read-write",
      );
      const targetStat = await stat(resolved.target);
      if (!targetStat.isFile()) {
        throw new ToolInputError(
          editTool.name,
          `Path "${request.path}" is not a file.`,
          request.path,
        );
      }

      const content = await readText(resolved.target, invocation.signal);
      const replacement = replaceLiteral(
        content,
        request.oldText,
        request.newText,
        request.replaceAll === true,
      );
      if (replacement === undefined) {
        throw new ToolInputError(
          editTool.name,
          `Text to replace was not found in "${request.path}".`,
          request.path,
        );
      }
      invocation.signal?.throwIfAborted();
      await writeText(resolved.target, replacement.content, invocation.signal);
      return {
        path: displayPath(resolved.workspaceRoot, resolved.target),
        replacements: replacement.count,
        bytesWritten: Buffer.byteLength(replacement.content, "utf8"),
      } satisfies EditFileOutput;
    },
  };

  const listTool: CatalogTool = {
    name: "list_directory",
    description: "List the immediate entries of a workspace directory.",
    minimumAccess: "read",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIST_LIMIT,
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
    },
    async execute(input, invocation) {
      await requireAccess(
        listTool,
        options.getAccess,
        invocation,
        "read-only",
      );
      const request = input as ListDirectoryInput;
      const requestedPath = request.path ?? ".";
      const resolved = await resolveExistingPath(workspace, requestedPath);
      const targetStat = await stat(resolved.target);
      if (!targetStat.isDirectory()) {
        throw new ToolInputError(
          listTool.name,
          `Path "${requestedPath}" is not a directory.`,
          requestedPath,
        );
      }

      const limit = request.limit ?? DEFAULT_LIST_LIMIT;
      const entries = await readdir(resolved.target, { withFileTypes: true });
      entries.sort((left, right) =>
        left.name.localeCompare(right.name, "en"),
      );
      invocation.signal?.throwIfAborted();
      const selected = entries.slice(0, limit).map((entry) => ({
        name: entry.name,
        path: joinDisplayPath(
          displayPath(resolved.workspaceRoot, resolved.target),
          entry.name,
        ),
        type: directoryEntryType(entry),
      }));
      return {
        path: displayPath(resolved.workspaceRoot, resolved.target),
        entries: selected,
        truncated: entries.length > limit,
      } satisfies ListDirectoryOutput;
    },
  };

  const searchFilesTool: CatalogTool = {
    name: "search_files",
    description:
      "Find files by a glob relative to the search path. The legacy query input searches literal file content.",
    minimumAccess: "read",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1 },
        query: { type: "string", minLength: 1 },
        path: { type: "string", minLength: 1 },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
        },
      },
      anyOf: [
        {
          type: "object",
          properties: {
            pattern: { type: "string", minLength: 1 },
          },
          required: ["pattern"],
        },
        {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1 },
          },
          required: ["query"],
        },
      ],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
    },
    async execute(input, invocation) {
      await requireAccess(
        searchFilesTool,
        options.getAccess,
        invocation,
        "read-only",
      );
      const request = input as SearchFilesInput;
      if ((request.pattern === undefined) === (request.query === undefined)) {
        throw new ToolInputError(
          searchFilesTool.name,
          'Exactly one of "pattern" or "query" is required.',
        );
      }
      const requestedPath = request.path ?? ".";
      const resolved = await resolveExistingPath(workspace, requestedPath);
      const rootStat = await stat(resolved.target);
      if (!rootStat.isDirectory()) {
        throw new ToolInputError(
          searchFilesTool.name,
          `Path "${requestedPath}" is not a directory.`,
          requestedPath,
        );
      }

      const limit = request.limit ?? DEFAULT_SEARCH_LIMIT;
      if (request.pattern !== undefined) {
        return searchFilePaths(
          resolved.workspaceRoot,
          resolved.target,
          request.pattern,
          limit,
          invocation,
        );
      }
      return searchLines(
        resolved.workspaceRoot,
        resolved.target,
        line => line.includes(request.query!),
        undefined,
        limit,
        invocation,
      );
    },
  };

  const searchContentTool: CatalogTool = {
    name: "search_content",
    description:
      "Search UTF-8 file content with a linear-time RE2 regular expression.",
    minimumAccess: "read",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1 },
        glob: { type: "string", minLength: 1 },
        path: { type: "string", minLength: 1 },
        ignoreCase: { type: "boolean" },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
    },
    async execute(input, invocation) {
      await requireAccess(
        searchContentTool,
        options.getAccess,
        invocation,
        "read-only",
      );
      const request = input as SearchContentInput;
      const requestedPath = request.path ?? ".";
      const resolved = await resolveExistingPath(workspace, requestedPath);
      const rootStat = await stat(resolved.target);
      if (!rootStat.isDirectory()) {
        throw new ToolInputError(
          searchContentTool.name,
          `Path "${requestedPath}" is not a directory.`,
          requestedPath,
        );
      }

      let expression: RE2JS;
      try {
        expression = RE2JS.compile(
          request.pattern,
          request.ignoreCase === true ? RE2JS.CASE_INSENSITIVE : 0,
        );
      } catch {
        throw new ToolInputError(
          searchContentTool.name,
          `Invalid RE2 pattern "${request.pattern}".`,
        );
      }
      assertGlobPattern(searchContentTool.name, request.glob);
      const matches = await searchLines(
        resolved.workspaceRoot,
        resolved.target,
        line => expression.test(line),
        request.glob,
        request.limit ?? DEFAULT_SEARCH_LIMIT,
        invocation,
      );
      return matches satisfies SearchContentOutput;
    },
  };

  const moveTool: CatalogTool = {
    name: "move_file",
    description:
      "Move one regular file inside the session workspace without overwriting the destination.",
    minimumAccess: "write",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", minLength: 1 },
        destination: { type: "string", minLength: 1 },
      },
      required: ["source", "destination"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
    },
    async execute(input, invocation) {
      await requireAccess(
        moveTool,
        options.getAccess,
        invocation,
        "read-write",
      );
      const request = input as MoveFileInput;
      const source = await resolveExistingPath(workspace, request.source);
      if (!(await lstat(source.candidate)).isFile()) {
        throw new ToolInputError(moveTool.name, "Only regular files can be moved.", request.source);
      }
      const destination = await resolvePathForWrite(
        workspace,
        request.destination,
      );
      await requireAccess(
        moveTool,
        options.getAccess,
        invocation,
        "read-write",
      );
      if (await pathExists(destination.target)) {
        throw new ToolInputError(
          moveTool.name,
          `Destination "${request.destination}" already exists.`,
          request.destination,
        );
      }
      invocation.signal?.throwIfAborted();
      // link fails atomically if another writer creates the destination after our check.
      await link(source.target, destination.target);
      await unlink(source.target);
      return {
        source: displayPath(source.workspaceRoot, source.target),
        destination: displayPath(
          destination.workspaceRoot,
          destination.target,
        ),
      } satisfies MoveFileOutput;
    },
  };

  const deleteTool: CatalogTool = {
    name: "delete_file",
    description: "Delete one regular file inside the session workspace.",
    minimumAccess: "write",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
    },
    async execute(input, invocation) {
      await requireAccess(
        deleteTool,
        options.getAccess,
        invocation,
        "read-write",
      );
      const request = input as DeleteFileInput;
      const resolved = await resolveExistingPath(workspace, request.path);
      await requireAccess(
        deleteTool,
        options.getAccess,
        invocation,
        "read-write",
      );
      const targetInfo = await lstat(resolved.candidate);
      if (!targetInfo.isFile()) {
        throw new ToolInputError(
          deleteTool.name,
          `Path "${request.path}" is not a regular file.`,
          request.path,
        );
      }
      invocation.signal?.throwIfAborted();
      await unlink(resolved.target);
      return {
        path: displayPath(resolved.workspaceRoot, resolved.target),
      } satisfies DeleteFileOutput;
    },
  };

  const createDirectoryTool: CatalogTool = {
    name: "create_directory",
    description:
      "Create a directory and missing parents inside the session workspace.",
    minimumAccess: "write",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
    },
    async execute(input, invocation) {
      await requireAccess(
        createDirectoryTool,
        options.getAccess,
        invocation,
        "read-write",
      );
      const request = input as CreateDirectoryInput;
      const resolved = await resolvePathForWrite(workspace, request.path);
      await requireAccess(
        createDirectoryTool,
        options.getAccess,
        invocation,
        "read-write",
      );

      let created = false;
      try {
        const targetInfo = await lstat(resolved.target);
        if (!targetInfo.isDirectory()) {
          throw new ToolInputError(
            createDirectoryTool.name,
            `Path "${request.path}" already exists and is not a directory.`,
            request.path,
          );
        }
      } catch (error) {
        if (!isMissingPathError(error)) {
          throw error;
        }
        invocation.signal?.throwIfAborted();
        await mkdir(resolved.target, { recursive: true });
        created = true;
      }
      return {
        path: displayPath(resolved.workspaceRoot, resolved.target),
        created,
      } satisfies CreateDirectoryOutput;
    },
  };

  return [
    readTool,
    serializeWrite(workspace, writeTool),
    serializeWrite(workspace, editTool),
    listTool,
    searchFilesTool,
    searchContentTool,
    serializeWrite(workspace, moveTool),
    serializeWrite(workspace, deleteTool),
    serializeWrite(workspace, createDirectoryTool),
  ];
}

// Tool registries are rebuilt each turn. Coordinate the full read/modify/write
// operation across registries in this process, including workspace aliases.
const pendingWrites = new Map<string, Promise<void>>();
function serializeWrite(workspace: string, tool: CatalogTool): CatalogTool {
  return { ...tool, async execute(input, invocation) {
    invocation.signal?.throwIfAborted();
    const root = await realpath(workspace);
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    const previous = pendingWrites.get(key) ?? Promise.resolve();
    const result = previous.then(() => tool.execute(input, invocation));
    const done = result.then(() => {}, () => {});
    pendingWrites.set(key, done);
    try {
      return await result;
    } finally {
      if (pendingWrites.get(key) === done) pendingWrites.delete(key);
    }
  }};
}

function resolveWorkspace(workspace: string): string {
  if (workspace.trim() === "") {
    throw new TypeError("Filesystem workspace cannot be empty.");
  }
  return workspace;
}

async function requireAccess(
  tool: CatalogTool,
  getAccess: FilesystemToolOptions["getAccess"],
  invocation: AgentToolInvocation,
  requirement: "read-only" | "read-write",
): Promise<void> {
  invocation.signal?.throwIfAborted();
  const access = await getAccess();
  assertToolAccess(tool, access);
  if (requirement === "read-write" && access !== "read-write") {
    throw new ToolAccessDeniedError(
      tool.name,
      `Tool "${tool.name}" requires read-write access.`,
    );
  }
  invocation.signal?.throwIfAborted();
}

function assertReadModes(request: ReadFileInput): void {
  const hasLineRange =
    request.startLine !== undefined || request.endLine !== undefined;
  const hasLegacyRange =
    request.offset !== undefined || request.limit !== undefined;
  if (hasLineRange && hasLegacyRange) {
    throw new ToolInputError(
      "read_file",
      "startLine/endLine cannot be combined with offset/limit.",
      request.path,
    );
  }
  if (
    request.startLine !== undefined &&
    request.endLine !== undefined &&
    request.endLine < request.startLine
  ) {
    throw new ToolInputError(
      "read_file",
      "endLine must be greater than or equal to startLine.",
      request.path,
    );
  }
}

// Skip unwanted bytes without buffering the entire file or a very long line.
async function readRange(target: string, request: ReadFileInput, signal?: AbortSignal) {
  const first = request.startLine ?? (request.offset ?? 0) + 1;
  const last = request.endLine ?? first + (request.limit ?? Infinity) - 1;
  const buffers: Buffer[] = [];
  let line = 1;
  let remaining = MAX_READ_BYTES;
  let truncated = first > 1;
  const stream = createReadStream(target, signal ? {signal} : {});
  for await (const chunk of stream) {
    const bytes = chunk as Buffer;
    let start = 0;
    while (line < first && start < bytes.length) {
      const pos = bytes.indexOf(10, start);
      if (pos < 0) { start = bytes.length; break; }
      start = pos + 1;
      line++;
    }
    if (start === bytes.length) continue;
    let end = Math.min(bytes.length, start + remaining);
    if (Number.isFinite(last)) {
      for (let pos = bytes.indexOf(10, start); pos >= 0 && pos < end; pos = bytes.indexOf(10, pos + 1)) {
        if (line++ === last) { end = pos; break; }
      }
    }
    buffers.push(bytes.subarray(start, end));
    remaining -= end - start;
    if (end < bytes.length) { truncated = true; break; }
  }
  const decoder = new TextDecoder("utf-8", {ignoreBOM:true});
  let content = decoder.decode(Buffer.concat(buffers), {stream:remaining === 0});
  if (request.startLine !== undefined || request.endLine !== undefined) {
    content = content.replace(/\r(?=\n|$)/g, "");
  }
  return {content, truncated};
}

async function searchFilePaths(
  workspaceRoot: string,
  root: string,
  pattern: string,
  limit: number,
  invocation: AgentToolInvocation,
): Promise<SearchFilePathsOutput> {
  assertGlobPattern("search_files", pattern);
  const files: string[] = [];
  let outputTruncated = false;
  const walk = await walkFiles(root, invocation, async (target) => {
    const relativePath = relationFrom(root, target);
    let matches = false;
    try {
      matches = matchesGlob(relativePath, pattern);
    } catch {
      throw new ToolInputError(
        "search_files",
        `Invalid glob pattern "${pattern}".`,
        pattern,
      );
    }
    if (!matches) {
      return "continue";
    }
    if (files.length >= limit) {
      outputTruncated = true;
      return "stop";
    }
    files.push(displayPath(workspaceRoot, target));
    return "continue";
  });
  files.sort(compareStrings);
  return {
    files,
    truncated: outputTruncated || walk.limited,
  };
}

async function searchLines(
  workspaceRoot: string,
  root: string,
  matchesLine: (line: string) => boolean,
  glob: string | undefined,
  limit: number,
  invocation: AgentToolInvocation,
): Promise<SearchContentOutput> {
  const matches: SearchFileMatch[] = [];
  let outputTruncated = false;
  const walk = await walkFiles(root, invocation, async (target) => {
    if (
      glob !== undefined &&
      !pathMatchesGlob("search_content", relationFrom(root, target), glob)
    ) {
      return "continue";
    }
    const targetStat = await stat(target);
    if (targetStat.size > MAX_SEARCH_FILE_BYTES) {
      return "continue";
    }
    const content = await readText(target, invocation.signal);
    if (content.includes("\0")) {
      return "continue";
    }
    const lines = content.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    for (const [index, line] of lines.entries()) {
      if ((index & 127) === 0) {
        invocation.signal?.throwIfAborted();
      }
      if (!matchesLine(line)) {
        continue;
      }
      if (matches.length >= limit) {
        outputTruncated = true;
        return "stop";
      }
      matches.push({
        path: displayPath(workspaceRoot, target),
        line: index + 1,
        text: truncateMatchText(line),
      });
    }
    return "continue";
  });
  sortMatches(matches);
  return {
    matches,
    truncated: outputTruncated || walk.limited,
  };
}

type WalkDecision = "continue" | "stop";

async function walkFiles(
  root: string,
  invocation: AgentToolInvocation,
  visit: (target: string) => Promise<WalkDecision>,
): Promise<{ limited: boolean }> {
  const pending = [root];
  let scannedFiles = 0;
  while (pending.length > 0) {
    invocation.signal?.throwIfAborted();
    const directory = pending.pop()!;
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) =>
      left.name.localeCompare(right.name, "en"),
    );

    for (const entry of entries) {
      invocation.signal?.throwIfAborted();
      if (entry.isSymbolicLink()) {
        continue;
      }
      const target = joinDisplayPath(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(target);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }

      scannedFiles += 1;
      if (scannedFiles > MAX_SEARCH_FILES) {
        return { limited: true };
      }
      if (await visit(target) === "stop") {
        return { limited: false };
      }
    }
  }
  return { limited: false };
}

function assertGlobPattern(
  toolName: string,
  pattern: string | undefined,
): void {
  if (pattern === undefined) {
    return;
  }
  if (pattern.trim() === "" || isAbsolute(pattern)) {
    throw new ToolInputError(
      toolName,
      `Glob pattern "${pattern}" must be a non-empty relative pattern.`,
      pattern,
    );
  }
  try {
    matchesGlob("__passage_glob_probe__", pattern);
  } catch {
    throw new ToolInputError(
      toolName,
      `Invalid glob pattern "${pattern}".`,
      pattern,
    );
  }
}

function pathMatchesGlob(
  toolName: string,
  path: string,
  pattern: string,
): boolean {
  try {
    return matchesGlob(path, pattern);
  } catch {
    throw new ToolInputError(
      toolName,
      `Invalid glob pattern "${pattern}".`,
      pattern,
    );
  }
}

function sortMatches(matches: SearchFileMatch[]): void {
  matches.sort((left, right) =>
    compareStrings(left.path, right.path) || left.line - right.line,
  );
}

function replaceLiteral(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
):
  | { content: string; count: number }
  | undefined {
  const firstIndex = content.indexOf(oldText);
  if (firstIndex === -1) {
    return undefined;
  }
  if (!replaceAll) {
    return {
      content:
        content.slice(0, firstIndex) +
        newText +
        content.slice(firstIndex + oldText.length),
      count: 1,
    };
  }

  const parts: string[] = [];
  let count = 0;
  let start = 0;
  while (true) {
    const index = content.indexOf(oldText, start);
    if (index === -1) {
      break;
    }
    parts.push(content.slice(start, index), newText);
    start = index + oldText.length;
    count += 1;
  }
  parts.push(content.slice(start));
  return { content: parts.join(""), count };
}

async function assertWritableFileTarget(
  toolName: string,
  inputPath: string,
  target: string,
): Promise<void> {
  try {
    const targetInfo = await lstat(target);
    if (!targetInfo.isFile()) {
      throw new ToolInputError(
        toolName,
        `Path "${inputPath}" is not a writable file target.`,
        inputPath,
      );
    }
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) {
      return false;
    }
    throw error;
  }
}

function directoryEntryType(
  entry: Dirent,
): DirectoryEntryType {
  if (entry.isDirectory()) {
    return "directory";
  }
  if (entry.isFile()) {
    return "file";
  }
  if (entry.isSymbolicLink()) {
    return "symlink";
  }
  return "other";
}

function joinDisplayPath(parent: string, child: string): string {
  return parent === "." ? child : `${parent}/${child}`;
}

function truncateMatchText(text: string): string {
  return truncateUtf8(text, MAX_MATCH_TEXT_BYTES);
}

function truncateUtf8(text: string, maximumBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maximumBytes) {
    return text;
  }
  const bytes = Buffer.from(text, "utf8").subarray(0, maximumBytes);
  return new TextDecoder("utf-8").decode(bytes);
}

function compareStrings(left: string, right: string): number {
  return left.localeCompare(right, "en");
}

async function readText(
  target: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  return readFile(
    target,
    signal === undefined
      ? { encoding: "utf8" }
      : { encoding: "utf8", signal },
  );
}

async function writeText(
  target: string,
  content: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  await writeFile(
    target,
    content,
    signal === undefined
      ? { encoding: "utf8" }
      : { encoding: "utf8", signal },
  );
}
