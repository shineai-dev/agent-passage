import { createHash, randomUUID } from "node:crypto";
import type {
  AgentCapabilities, AgentConnection, NativeSession, NativeSessionOptions, NativeTurn,
} from "../adapters/types.js";
import type { NativeBindingRecord, SessionKey, SessionMessage } from "../store/types.js";

type History = readonly SessionMessage[];

export interface BindingInput {
  key: SessionKey;
  connectionId: string;
  /** Non-secret fingerprint covering configuration, authenticated principal and authorization scope. */
  identity: string;
  connection: AgentConnection;
  options: NativeSessionOptions;
  historyVersion: string;
  /** Effective history strictly before this request, including retained tool results as data. */
  history: History;
  message: string;
  requestId: string;
  previous?: NativeBindingRecord;
  /** Ownership transfers to prepareBinding. Caller owns the returned handle on success. */
  active?: NativeSession;
  /** Supply only for the same exclusively controlled, continuously live handle. */
  activeReceipt?: NativeBindingRecord;
  /** Return the entire observed native transcript mapped to local messages, including any extra tail.
   * Return "contradicted" for observed conflicts and undefined for unavailable evidence. */
  readCompleteHistory?(native: NativeSession): Promise<History | "contradicted" | undefined>;
  /** Fail closed on unapproved handoff, unresolved side effects or an unsafe retry. */
  authorize(input: BindingInput): Promise<void>;
  /** Check negotiated tools, inputs and total window (including already resident context). */
  checkDelivery(input: BindingInput, native: NativeSession, turn: NativeTurn, capabilities: AgentCapabilities): Promise<void>;
}

function digest(history: History): string {
  const hash = createHash("sha256");
  for (const m of history) hash.update(JSON.stringify([m.id, m.role, m.text]) + "\n");
  return hash.digest("hex");
}

export async function prepareBinding(input: BindingInput) {
  const { key, connectionId, identity, connection, options, previous, historyVersion, requestId } = input;
  const history = structuredClone(input.history);
  const context = {
    projectId: key.projectId, sessionId: key.sessionId, id: connectionId, identity, historyVersion,
    workspace: options.workspace ?? null, access: options.access ?? null, model: options.model ?? null,
  };
  let native = input.active;
  async function release() {
    const owned = native;
    native = undefined;
    await owned?.close();
  }

  try {
    await input.authorize(input);
    const capabilities = await connection.inspect();
    let reason = "new-binding";
    let confirmed = 0;
    let verified = false;
    const mismatch = previous && Object.entries(context).find(([k,v]) => previous[k] !== v);
    if (previous && !mismatch && typeof previous.nativeId === "string") {
      if (native && native.id !== previous.nativeId) await release();
      const live = native !== undefined;
      if (!native && capabilities.restore && connection.restore) {
        try {
          native = await connection.restore(previous.nativeId, options);
        } catch {
          reason = "restore-failed";
        }
      }
      if (native?.id === previous.nativeId) {
        reason = "unverified-tail";
        const count = previous.confirmed;
        if (previous.pendingRequestId === null && previous.sent === count &&
            typeof count === "number" && Number.isSafeInteger(count) && count >= 0 &&
            count <= history.length && previous.prefixDigest === digest(history.slice(0, count))) {
          const receipt = input.activeReceipt;
          const activeReceipt = live && typeof previous.receiptId === "string" &&
            receipt?.receiptId === previous.receiptId &&
            receipt.nativeId === native.id && receipt.pendingRequestId === null;
          let transcriptUnavailable = false;
          if (input.readCompleteHistory) {
            // Unavailable or unmappable native history gives no authority to append.
            const observed = await input.readCompleteHistory(native).catch(() => undefined);
            if (observed === undefined) {
              transcriptUnavailable = true;
            } else if (observed !== "contradicted") {
              verified = observed.length <= history.length &&
                digest(observed) === digest(history.slice(0, observed.length));
              if (verified) {
                confirmed = observed.length;
                reason = "verified-transcript";
              }
            }
          } else {
            transcriptUnavailable = true;
          }
          if (transcriptUnavailable && activeReceipt &&
              (!input.readCompleteHistory || count < history.length)) {
            verified = true;
            reason = "active-receipt";
          }
          if (reason === "active-receipt") confirmed = count;
        } else if (previous.pendingRequestId != null) {
          reason = "uncertain-delivery";
        }
      } else if (reason !== "restore-failed") reason = "native-unavailable";
    } else if (mismatch) reason = mismatch[0] + "-changed";

    if (!verified) {
      await release();
      native = await connection.open(options);
      if (native.id === previous?.nativeId) throw Error("Fresh native binding reused the uncertain native ID");
    }
    if (!native) throw Error("Missing native session");
    for (const field of ["workspace", "access", "model"] as const) {
      if (options[field] !== undefined && native.effective[field] !== options[field]) {
        throw Error("Native capability mismatch for " + field + ": requested " + options[field]);
      }
    }
    const turn: NativeTurn = { message: input.message, requestId, history: history.slice(confirmed) };
    await input.checkDelivery(input, native, turn, capabilities);
    const nativeId = native.id;
    const binding = { ...context, nativeId, reason, confirmed, sent: confirmed,
      prefixDigest: digest(history.slice(0, confirmed)), pendingRequestId: null };
    let sent = false;
    return {
      native, turn, binding,
      /** Write-ahead fence under the runtime's revision/turn lease, before native.run. */
      markSent() {
        sent = true;
        return { ...binding, sent: history.length + 1, pendingRequestId: requestId };
      },
      /** Commit atomically with terminal request/messages, only on attributable completed delivery. */
      confirm(completedHistory: History, receipt: {nativeId: string; requestId: string}) {
        const question = completedHistory[history.length];
        const tail = completedHistory.slice(history.length + 1);
        // BindingJournal inserts assistant call / tool result pairs before the final answer.
        const validTail = tail.length % 2 === 1 && tail.every((message, index) =>
          message.requestId === requestId && message.turn === question?.turn &&
          message.role === (index % 2 === 0 ? "assistant" : "tool"));
        if (!validTail || !sent || receipt.nativeId !== nativeId || receipt.requestId !== requestId ||
            digest(completedHistory.slice(0, history.length)) !== digest(history) ||
            question?.role !== "user" || question.text !== turn.message ||
            question.requestId !== requestId) {
          throw Error("Completion receipt does not match the prepared native turn");
        }
        return {...binding, confirmed: completedHistory.length, sent: completedHistory.length,
          prefixDigest: digest(completedHistory), receiptId: randomUUID(), confirmedRequestId: requestId};
      },
    };
  } catch (error) {
    await release();
    throw error;
  }
}

