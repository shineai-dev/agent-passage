import { expect, it, vi } from "vitest";
import { prepareBinding } from "../src/session/bindings.js";
import type { BindingInput } from "../src/session/bindings.js";
import type { NativeBindingRecord, SessionMessage } from "../src/store/types.js";

type History = readonly SessionMessage[];
const msg = (id: string, role: SessionMessage["role"], text = id): SessionMessage =>
  ({ id, role, text, sequence: Number(id.slice(1)), turn: 1, createdAt: "" });
const history = [msg("m0","user"), msg("m1","assistant"), msg("m2","user"),
  msg("m3","assistant"), msg("m4","user"), msg("m5","tool",'{"write":"completed"}'), msg("m6","assistant")].map((message,index) =>
  ({...message,requestId:index < 2 ? "r0" : index < 4 ? "r2" : "r4"}));
function setup() {
  let serial = 0;
  const close = vi.fn(async () => {});
  const make = (id: string) => ({ id, effective: { workspace: "/w", access: "read-only" as const },
    close, async *run() { throw Error("prepare must never run a prompt"); } });
  const connection = { inspect: async () => ({ restore: true }), close,
    open: vi.fn(async () => make("native-" + ++serial)), restore: vi.fn(async (id: string) => make(id)) };
  const input = (items: History, previous?: NativeBindingRecord): BindingInput => ({
    key: {projectId:"p",sessionId:"s"}, connectionId:"A", identity:"account", connection,
    options:{workspace:"/w",access:"read-only"}, historyVersion:"v1", history:items,
    requestId:"r"+items.length, message:history[items.length]?.text ?? "next",
    ...(previous && {previous}), authorize:async () => {}, checkDelivery:async () => {}
  });
  return {input, connection, close};
}
it.each(["B","Pi"])("switchAndRecover via %s", async (other) => {
  const {input} = setup();
  const first = await prepareBinding(input([]));
  first.markSent();
  const r1 = first.confirm(history.slice(0,2), {nativeId:first.native.id,requestId:"r0"});
  const second = await prepareBinding({...input(history.slice(0,2),r1),active:first.native, activeReceipt:r1});
  expect(second.turn.history).toEqual([]);
  second.markSent();
  const r2 = second.confirm(history.slice(0,4), {nativeId:second.native.id,requestId:"r2"});
  if (other === "B") {
    const b = await prepareBinding({...input(history.slice(0,4)), connectionId:"B"});
    expect(b.turn.history).toEqual(history.slice(0,4));
  }
  const fourth = await prepareBinding({...input(history,r2),active:second.native,activeReceipt:r2});
  expect(fourth.turn.history).toEqual(history.slice(4));
  expect(fourth.binding.confirmed).toBe(4);
  expect(fourth.markSent()).toMatchObject({confirmed:4,sent:8,pendingRequestId:"r7"});
});
it.each(["crash","external","invalid","unverified","version","identity","workspace","access"])("rebuilds after %s",async reason => {
  const {input,connection,close} = setup();
  const first = await prepareBinding(input([]));
  const sent = first.markSent();
  const prior = first.confirm(history.slice(0,2),{nativeId:first.native.id,requestId:"r0"});
  if (reason === "invalid") connection.restore.mockRejectedValueOnce(Error("gone"));
  const target = input(history, reason === "crash" ? sent : prior);
  const result = await prepareBinding({...target,
    ...(reason === "version" && {historyVersion:"v2"}),
    ...(reason === "identity" && {identity:"other"}),
    ...(reason === "workspace" && {previous:{...prior,workspace:"/old"}}),
    ...(reason === "access" && {previous:{...prior,access:"read-write"}}),
    ...(reason === "external" && {readCompleteHistory:async () => [msg("m0","user","edited")]})});
  expect(result.native.id).not.toBe(first.native.id);
  expect(result.turn.history).toEqual(history);
  if (reason === "external" || reason === "unverified") expect(close).toHaveBeenCalled();
});
it("rejects unauthorized material, unavailable model and insufficient budget before delivery",async () => {
  const {input,connection,close} = setup();
  await expect(prepareBinding({...input(history),authorize:async()=>{throw Error("denied")}})).rejects.toThrow("denied");
  expect(connection.open).not.toHaveBeenCalled();
  await expect(prepareBinding({...input(history),options:{model:"missing"}})).rejects.toThrow(/model/);
  await expect(prepareBinding({...input(history),checkDelivery:async()=>{throw Error("required 9, available 8")}})).rejects.toThrow("available 8");
  expect(close).toHaveBeenCalledTimes(2);
});
it("prefers complete native evidence over a live receipt when the tail changed externally", async () => {
  const {input} = setup();
  const a = await prepareBinding(input([]));
  a.markSent();
  const receipt = a.confirm(history.slice(0,2),{nativeId:a.native.id,requestId:"r0"});
  const target = {...input(history,receipt),active:a.native,activeReceipt:receipt};
  const rebuilt = await prepareBinding({...target,readCompleteHistory:async()=>[...history,msg("m7","user","external")]});
  expect(rebuilt.binding.reason).toBe("unverified-tail");
  expect(rebuilt.turn.history).toEqual(history);
});
it("keeps a live receipt when transcript evidence is unavailable", async () => {
  const {input} = setup();
  const a = await prepareBinding(input([]));
  a.markSent();
  const receipt = a.confirm(history.slice(0,2),{nativeId:a.native.id,requestId:"r0"});
  const target = {...input(history,receipt),active:a.native,activeReceipt:receipt,
    readCompleteHistory:async()=>undefined};
  const reused = await prepareBinding(target);
  expect(reused.binding.reason).toBe("active-receipt");
  expect(reused.native.id).toBe(a.native.id);
  expect(reused.turn.history).toEqual(history.slice(2));
});
it("uses a verified complete restored prefix and rejects a receipt for another request", async () => {
  const {input} = setup();
  const a = await prepareBinding(input([]));
  a.markSent();
  const prior = a.confirm(history.slice(0,2),{nativeId:a.native.id,requestId:"r0"});
  const restored = await prepareBinding({...input(history,prior),readCompleteHistory:async()=>history.slice(0,2)});
  expect(restored.binding.reason).toBe("verified-transcript");
  expect(restored.turn.history).toEqual(history.slice(2));
  restored.markSent();
  expect(()=>restored.confirm(history,{nativeId:a.native.id,requestId:"late"})).toThrow(/receipt/);
});
it.each(["missing","foreign","unattributed","extra"])("rejects %s completion tail", async reason => {
  const {input} = setup();
  const prepared = await prepareBinding(input([]));
  prepared.markSent();
  const question = {...history[0]!,requestId:"r0"};
  const answer = {...history[1]!,requestId:"r0"};
  const tail = reason === "missing" ? [] : reason === "extra" ? [answer,answer] :
    [reason === "foreign" ? {...answer,requestId:"other"} : msg("m1","assistant")];
  expect(()=>prepared.confirm([question,...tail],{nativeId:prepared.native.id,requestId:"r0"})).toThrow(/receipt/);
});
