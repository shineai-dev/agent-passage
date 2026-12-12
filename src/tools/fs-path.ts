import {
  lstat,
  realpath,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";

import { ToolInputError } from "./executor.js";

export interface ResolvedPath {
  workspaceRoot: string;
  candidate: string;
  target: string;
}

export async function resolveExistingPath(
  workspace: string,
  inputPath: string,
): Promise<ResolvedPath> {
  const resolved = await resolvePathForWrite(workspace, inputPath);
  try {
    await lstat(resolved.target);
  } catch (error) {
    if (isMissingPathError(error)) {
      throw missingPath(inputPath);
    }
    throw error;
  }
  return resolved;
}

export async function resolvePathForWrite(
  workspace: string,
  inputPath: string,
): Promise<ResolvedPath> {
  assertRelativeInput(inputPath);
  const workspaceRoot = await realpath(workspace);
  const candidate = resolve(workspaceRoot, inputPath);
  assertInside(workspaceRoot, candidate, inputPath);

  const missingSegments: string[] = [];
  let current = candidate;
  while (true) {
    let currentInfo;
    try {
      currentInfo = await lstat(current);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOTDIR") {
        throw new ToolInputError(
          "filesystem",
          `Path "${inputPath}" traverses a non-directory entry.`,
          inputPath,
        );
      }
      if (!isMissingPathError(error)) {
        throw error;
      }

      const parent = dirname(current);
      if (parent === current) {
        throw new ToolInputError(
          "filesystem",
          `No existing parent directory for "${inputPath}".`,
          inputPath,
        );
      }
      missingSegments.unshift(basename(current));
      current = parent;
      continue;
    }

    let resolvedAncestor: string;
    try {
      resolvedAncestor = await realpath(current);
    } catch (error) {
      if (currentInfo.isSymbolicLink() && isMissingPathError(error)) {
        throw new ToolInputError(
          "filesystem",
          `Path "${inputPath}" contains a dangling symbolic link.`,
          inputPath,
        );
      }
      throw error;
    }

    assertInside(workspaceRoot, resolvedAncestor, inputPath);
    const target = resolve(resolvedAncestor, ...missingSegments);
    assertInside(workspaceRoot, target, inputPath);
    return { workspaceRoot, candidate, target };
  }
}

export function displayPath(workspace: string, target: string): string {
  const displayed = relative(workspace, target).split(sep).join("/");
  return displayed === "" ? "." : displayed;
}

export function relationFrom(
  root: string,
  target: string,
): string {
  return relative(root, target).split(sep).join("/");
}

export function assertRelativeInput(inputPath: string): void {
  if (inputPath.trim() === "") {
    throw new ToolInputError(
      "filesystem",
      "Filesystem paths cannot be empty.",
      inputPath,
    );
  }
  if (isAbsolute(inputPath)) {
    throw new ToolInputError(
      "filesystem",
      `Path "${inputPath}" must be relative to the workspace.`,
      inputPath,
    );
  }
}

export function isMissingPathError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function assertInside(
  workspaceRoot: string,
  target: string,
  inputPath: string,
): void {
  const relation = relative(workspaceRoot, target);
  const normalizedRelation =
    process.platform === "win32" ? relation.toLowerCase() : relation;
  const normalizedRoot =
    process.platform === "win32"
      ? workspaceRoot.toLowerCase()
      : workspaceRoot;
  const normalizedTarget =
    process.platform === "win32" ? target.toLowerCase() : target;
  const outside =
    normalizedRelation === ".." ||
    normalizedRelation.startsWith(`..${sep}`) ||
    isAbsolute(relation) ||
    (normalizedTarget !== normalizedRoot &&
      !normalizedTarget.startsWith(`${normalizedRoot}${sep}`));

  if (outside) {
    throw new ToolInputError(
      "filesystem",
      `Path "${inputPath}" resolves outside the workspace.`,
      inputPath,
    );
  }
}

function missingPath(inputPath: string): ToolInputError {
  return new ToolInputError(
    "filesystem",
    `Path "${inputPath}" does not exist.`,
    inputPath,
  );
}
