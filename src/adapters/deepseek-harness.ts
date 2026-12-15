import { access, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
  createAcpAdapter,
  type AcpAdapterConfig,
  type AcpProcessCommand,
} from "./acp.js";
import type { CommandResolutionOptions } from "./codebuddy.js";

export interface DeepSeekHarnessAdapterOptions
  extends Omit<AcpAdapterConfig, "command" | "kind"> {
  readonly command?: AcpAdapterConfig["command"];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

export const DEEPSEEK_HARNESS_KIND = "deepseek-harness" as const;

export function createDeepSeekHarnessAdapter(
  options: DeepSeekHarnessAdapterOptions = {},
): ReturnType<typeof createAcpAdapter> {
  const { command, env, platform, ...adapterOptions } = options;
  return createAcpAdapter({
    ...adapterOptions,
    command:
      command ??
      (() =>
        resolveDeepSeekHarnessCommand({
          ...(env === undefined ? {} : { env }),
          ...(platform === undefined ? {} : { platform }),
        })),
    kind: DEEPSEEK_HARNESS_KIND,
  });
}

export async function resolveDeepSeekHarnessCommand(
  options: CommandResolutionOptions = {},
): Promise<AcpProcessCommand> {
  const environment = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    const executable = await findOnPath("dsh", environment, platform);
    if (executable) {
      return { args: ["acp"], executable };
    }
    throw new Error("Unable to locate an installed DeepSeek Harness.");
  }

  const localAppData = environmentValue(environment, "LOCALAPPDATA");
  if (!localAppData) {
    throw new Error(
      "Unable to locate the DeepSeek Harness installation directory.",
    );
  }

  const knownLauncher = join(
    localAppData,
    "Programs",
    "DeepSeek Harness",
    "resources",
    "runtime",
    "cli",
    "bin",
    "dsh.cmd",
  );
  const launcher =
    (await findOnPath("dsh.cmd", environment, platform)) ?? knownLauncher;
  if (!(await fileExists(launcher))) {
    throw new Error("Unable to locate an installed DeepSeek Harness.");
  }

  const binDirectory = dirname(launcher);
  const launcherText = await readFile(launcher, "utf8");
  const applicationRoot = resolve(binDirectory, "..", "..", "..", "..");
  const executable = join(applicationRoot, "DeepSeek Harness.exe");
  const archive = resolve(binDirectory, "..", "..", "..", "app.asar");
  const cliEntry = resolve(
    binDirectory,
    "..",
    "..",
    "..",
    "app.asar",
    "dsh",
    "node_modules",
    "@deepseek-ai",
    "dsh-desktop-host",
    "lib",
    "cli.js",
  );
  if (
    !launcherText.includes("ELECTRON_RUN_AS_NODE=1") ||
    !(await fileExists(executable)) ||
    !(await fileExists(archive))
  ) {
    throw new Error(
      "The DeepSeek Harness desktop-host ACP launcher is incomplete.",
    );
  }

  return {
    args: ["--expose-internals", cliEntry, "acp"],
    env: { ELECTRON_RUN_AS_NODE: "1" },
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
