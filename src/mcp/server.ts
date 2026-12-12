import type { PermissionDecision } from "../adapters/types.js";
import { requirePermission } from "../session/permissions.js";

export interface Identity {
  projectId: string;
  sessionId: string;
  requestId: string;
}
export interface Definition {
  name: string;
  inputSchema: Record<string, unknown>;
  [key: string]: unknown;
}
export interface Context extends Identity {
  signal: AbortSignal;
}
type Args = Record<string, unknown>;
export interface TurnCallbacks {
  identity: Identity;
  validate(name: string, args: Args): boolean;
  authorize?(
    name: string,
    args: Args,
    context: Context,
  ): PermissionDecision | Promise<PermissionDecision>;
  execute(name: string, args: Args, context: Context): unknown;
}
export function object(value: unknown): value is Args {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export async function invoke(
  turn: TurnCallbacks,
  tools: Definition[],
  params: Args,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { name, arguments: args = {} } = params;
  if (typeof name !== "string" || !tools.some((t) => t.name === name))
    throw new Error("Unknown tool");
  if (!object(args) || turn.validate(name, args) !== true)
    throw new Error("Invalid tool arguments");
  const context = { ...turn.identity, signal };
  await requirePermission(turn.authorize?.(name, args, context), signal);
  signal.throwIfAborted();
  try {
    const value = await turn.execute(name, args, context);
    return {
      ...(object(value) ? { structuredContent: value } : {}),
      content: [
        {
          type: "text",
          text:
            typeof value === "string" ? value : JSON.stringify(value ?? null),
        },
      ],
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text:
            error instanceof Error ? error.message : "Tool execution failed",
        },
      ],
    };
  }
}
