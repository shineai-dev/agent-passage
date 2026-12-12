import { randomUUID } from "node:crypto";
import type { SessionKey, SessionMessage, SessionStore } from "../store/types.js";
import { loadSession, requireIdle, requireWholeTools, rewrite } from "./history.js";

export interface CompactOptions {
  fromMessageId: string;
  toMessageId: string;
  keepMessages?: readonly string[];
  summary?: string;
  summaryPrompt?: string;
  expectedHistoryVersion?: string;
}
export type Summarizer = (input: {messages: readonly SessionMessage[]; prompt: string; tools: readonly []}) => Promise<string>;

export async function compact(store: SessionStore,key: SessionKey,options: CompactOptions,summarize?: Summarizer) {
  const {state,revision} = await loadSession(store,key);
  requireIdle(state);
  if (options.expectedHistoryVersion !== undefined && options.expectedHistoryVersion !== state.historyVersion)
    throw new Error("History version conflict.");
  const {messages} = state;
  const start = messages.findIndex(m=>m.id === options.fromMessageId);
  const end = messages.findIndex(m=>m.id === options.toMessageId);
  if (start < 0 || end < start) throw new Error("Invalid effective message range.");
  const inputs = messages.slice(start,end+1);
  requireWholeTools(messages,new Set(inputs.map(m=>m.id)));
  const keep = new Set(options.keepMessages ?? []);
  const retained = inputs.filter(m=>keep.has(m.id));
  if (retained.length !== keep.size) throw new Error("Retained message outside range.");
  requireWholeTools(inputs,keep);
  let summary = options.summary;
  if (summary === undefined) {
    if (!summarize) throw new Error("An independent summarizer is required.");
    summary = await summarize({messages:structuredClone(inputs),prompt:options.summaryPrompt ?? "",tools:[]});
  }
  if (typeof summary !== "string" || !summary.trim()) throw new Error("Empty summary.");
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const historyVersion = randomUUID();
  const record = {id,inputHistoryVersion:state.historyVersion,outputHistoryVersion:historyVersion,
    fromMessageId:inputs[0]!.id,toMessageId:inputs.at(-1)!.id,retainedMessageIds:retained.map(m=>m.id),
    summary,createdAt,source:options.summary === undefined ? "generated" : "supplied",
    ...(options.summaryPrompt === undefined ? {} : {prompt:options.summaryPrompt})};
  const replacement: SessionMessage = {id,role:"assistant",text:summary,createdAt,
    turn:inputs[0]!.turn,sequence:inputs[0]!.sequence};
  await store.update(key,revision,{...rewrite(state,[...messages.slice(0,start),replacement,...retained,
    ...messages.slice(end+1)],historyVersion),compressionRecords:{upsert:[record]}});
  return {historyVersion,compressionId:id};
}
