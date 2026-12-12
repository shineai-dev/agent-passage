import type { RuntimeTools, StagedRuntimeToolRegistration } from "../runtime.js";
import {
  isSessionStoreConflict,
  type JsonObject,
  type SessionKey,
  type SessionStore,
} from "../store/types.js";
import type { ToolRegistration } from "../tools/registry.js";

interface PendingRegistration {
  readonly token: symbol;
  readonly tools: ToolRegistration;
}

export class ToolRegistrationCoordinator {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, PendingRegistration[]>();

  constructor(
    private readonly tools: RuntimeTools,
    private readonly store: SessionStore,
  ) {}

  register(key: SessionKey, tools: ToolRegistration): Promise<void> {
    const scope = JSON.stringify([key.projectId, key.sessionId]);
    const token = Symbol("tool-registration");
    const pending = [
      ...(this.pending.get(scope) ?? []),
      { token, tools },
    ];
    this.tools.stage(
      key.sessionId,
      mergeRegistrations(pending.map(entry => entry.tools)),
    );
    this.pending.set(scope, pending);

    return this.enqueue(scope, async () => {
      try {
        const staged = this.tools.stage(key.sessionId, tools);
        await this.persist(key, staged);
        this.tools.commit(staged);
      } finally {
        this.removePending(scope, token);
      }
    });
  }

  private removePending(scope: string, token: symbol): void {
    const pending = this.pending
      .get(scope)
      ?.filter(entry => entry.token !== token);
    if (!pending?.length) {
      this.pending.delete(scope);
    } else {
      this.pending.set(scope, pending);
    }
  }

  private enqueue(scope: string, work: () => Promise<void>): Promise<void> {
    const previous = this.tails.get(scope) ?? Promise.resolve();
    const current = previous.then(work, work);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(scope, tail);
    void tail.then(() => {
      if (this.tails.get(scope) === tail) {
        this.tails.delete(scope);
      }
    });
    return current;
  }

  private async persist(
    key: SessionKey,
    staged: StagedRuntimeToolRegistration,
  ): Promise<void> {
    for (;;) {
      const session = await this.store.get(key);
      if (!session) {
        throw new Error(`Missing stored session "${key.sessionId}".`);
      }
      const prior = session.state.metadata?.sessionTools as
        | JsonObject
        | undefined;
      const sessionTools = {
        builtin: [...staged.names.builtin],
        project: [...staged.names.project],
      };
      for (const scope of ["builtin", "project"] as const) {
        const old = prior?.[scope];
        if (Array.isArray(old)) {
          sessionTools[scope] = [
            ...new Set([...old.map(String), ...staged.names[scope]]),
          ].sort();
        }
      }

      try {
        await this.store.update(key, session.revision, {
          metadata: {
            ...session.state.metadata,
            sessionTools,
          },
        });
        return;
      } catch (error) {
        if (!isSessionStoreConflict(error)) {
          throw error;
        }
      }
    }
  }
}

function mergeRegistrations(
  registrations: readonly ToolRegistration[],
): ToolRegistration {
  return {
    builtin: registrations.flatMap(tools => tools.builtin ?? []),
    project: registrations.flatMap(tools => tools.project ?? []),
  };
}
