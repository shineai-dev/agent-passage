import { access, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import {
  createAcpAdapter,
  type AcpAdapterConfig,
  type AcpProcessCommand,
} from "./acp.js";

export interface CommandResolutionOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

export interface CodeBuddyAdapterOptions
  extends Omit<AcpAdapterConfig, "command" | "kind"> {
  readonly command?: AcpAdapterConfig["command"];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

export const CODEBUDDY_KIND = "codebuddy" as const;

export function createCodeBuddyAdapter(
  options: CodeBuddyAdapterOptions = {},
): ReturnType<typeof createAcpAdapter> {
  const { command, env, platform, ...adapterOptions } = options;
  return createAcpAdapter({
    permissionToolName(call) {
      const meta = call._meta;
      const input = call.rawInput;
      if (typeof meta === "object" && meta && "codebuddy.ai/toolName" in meta &&
          meta["codebuddy.ai/toolName"] === "DeferExecuteTool" &&
          typeof input === "object" && input && "toolName" in input &&
          typeof input.toolName === "string" && input.toolName.startsWith("mcp__")) {
        return input.toolName;
      }
      return undefined;
    },
    ...adapterOptions,
    kind: CODEBUDDY_KIND,
    command:
      command ??
      (() =>
        resolveCodeBuddyCommand({
          ...(env === undefined ? {} : { env }),
          ...(platform === undefined ? {} : { platform }),
        })),
  });
}

export async function resolveCodeBuddyCommand(
  options: CommandResolutionOptions = {},
): Promise<AcpProcessCommand> {
  const environment = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  if (platform === "win32") {
    for (const command of ["codebuddy.exe", "cbc.exe"]) {
      const executable = await findOnPath(command, environment, platform);
      if (executable) {
        return { args: ["--acp"], executable };
      }
    }
    for (const command of ["codebuddy.cmd", "cbc.cmd"]) {
      const launcher = await findOnPath(command, environment, platform);
      if (launcher) {
        return resolveNpmCommandShim(launcher, environment, platform);
      }
    }
  } else {
    for (const command of ["codebuddy", "cbc"]) {
      const executable = await findOnPath(command, environment, platform);
      if (executable) {
        return { args: ["--acp"], executable };
      }
    }
  }

  throw new Error("Unable to locate an installed CodeBuddy Code CLI.");
}

async function resolveNpmCommandShim(
  launcher: string,
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Promise<AcpProcessCommand> {
  const launcherText = await readFile(launcher, "utf8");
  const launcherDirectory = dirname(launcher);
  const references = Array.from(
    launcherText.matchAll(/%~?dp0%?[\\/]?([^"\r\n]+)/gi),
    (match) => match[1]?.trim(),
  )
    .filter((value): value is string => Boolean(value))
    .map((value) => resolve(launcherDirectory, value));

  const declaredNode = references.find(
    (candidate) => basename(candidate).toLowerCase() === "node.exe",
  );
  const executable =
    declaredNode && (await fileExists(declaredNode))
      ? declaredNode
      : await findOnPath("node.exe", environment, platform);
  const script =
    references.find(
      (candidate) =>
        !candidate.toLowerCase().endsWith(".exe") &&
        /(?:^|[\\/])(?:codebuddy|cbc)$/i.test(candidate),
    ) ??
    resolve(
      launcherDirectory,
      "node_modules",
      "@tencent-ai",
      "codebuddy-code",
      "bin",
      "codebuddy",
    );

  if (
    !executable ||
    !(await fileExists(executable)) ||
    !(await fileExists(script))
  ) {
    throw new Error(
      "The CodeBuddy Code Windows launcher does not point to a usable Node.js entry.",
    );
  }
  return {
    args: [script, "--acp"],
    executable,
  };
}

async function findOnPath(
  filename: string,
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const pathValue = environmentValue(environment, "PATH");
  const separator = platform === "win32" ? ";" : ":";
  for (const directory of (pathValue ?? "").split(separator)) {
    if (!directory) {
      continue;
    }
    const candidate = join(directory.replace(/^"|"$/g, ""), filename);
    if (await fileExists(candidate)) {
      return resolve(candidate);
    }
  }
  return undefined;
}

function environmentValue(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  return (
    environment[name] ??
    environment[name.toUpperCase()] ??
    environment[name.toLowerCase()]
  );
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
