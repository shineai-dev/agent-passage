import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AcpProcessCommand } from "./process.js";
import type { AgentConnectionConfig, NativeSessionPlan, NativeSessionPreferences } from "./types.js";

export function nativeRoot(directory: string): string {
  if (typeof directory !== "string" || !directory.trim() || directory.includes("\0") ||
      (directory.startsWith("~") && !/^~[\\/]/.test(directory))) {
    throw Error("AgentPassage directory is required. Use a path such as ~/.interview-demo.");
  }
  return directory.startsWith("~") ? resolve(homedir(), "." + directory.slice(1)) : resolve(directory);
}

export function sessionPlan(root: string, config: AgentConnectionConfig,
  preferences: NativeSessionPreferences, customStrategy?: "isolated" | "grouped"): NativeSessionPlan {
  const { kind } = config;
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(kind) || kind.endsWith(".")) {
    throw Error("Invalid agent kind for native session directory.");
  }
  const strategy = kind === "codex" ? "grouped" :
    ["codebuddy", "deepseek-harness", "agy"].includes(kind) ? "isolated" : customStrategy;
  const requested = config.nativeSessionMode ?? preferences.mode ?? "auto";
  const mode = requested === "auto" ? strategy ?? "shared" : requested;
  if (mode !== "shared" && mode !== strategy) {
    throw Error(`Agent "${kind}" does not support native session mode "${mode}".`);
  }
  const groupName = preferences.groupName?.trim() ?? "AgentPassage";
  if (!groupName) throw Error("Native session groupName is required.");
  return Object.freeze({ mode, directory: join(root,kind), groupName });
}

// The patch is owned by the SDK. Replace it atomically so concurrent launches
// never observe a partial YAML document. Do not modify the installed profile.
async function dshPatch(directory: string): Promise<string> {
  const file = join(directory, "sessions.patch.yml");
  const temp = join(directory, randomUUID() + ".tmp");
  const root = join(directory, "sessions");
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temp, "- id: session-persistence-jsonl\n  config:\n    root: " +
      JSON.stringify(root) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, {force:true});
  }
  return file;
}

export async function scopeCommand(kind: string, command: AcpProcessCommand,
  plan?: NativeSessionPlan): Promise<AcpProcessCommand> {
  if (plan?.mode !== "isolated") return command;
  const { directory } = plan;
  switch (kind) {
    case "codebuddy":
      return {...command, env:{...command.env, CODEBUDDY_CONFIG_DIR:directory}};
    case "agy":
      if (command.args.some(arg => /^--?(app[-_]data[-_]dir|gemini[-_]dir)(=|$)/.test(arg))) {
        throw Error("Conflicting agy directory argument in isolated mode.");
      }
      return {...command, args:[...command.args, "--gemini-dir", directory, "--app-data-dir", "data"]};
    case "deepseek-harness":
      return {...command, args:[...command.args, "--patch", await dshPatch(directory)]};
    default:
      throw Error(`No built-in isolation strategy for "${kind}".`);
  }
}
