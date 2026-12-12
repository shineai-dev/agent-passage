import type { PermissionDecision } from "../adapters/types.js";

export async function requirePermission(
  decision: PermissionDecision | Promise<PermissionDecision> | undefined,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    if ((await Promise.race([decision, cancelled])) !== "allow")
      throw new Error("Permission denied");
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
