import { TurnJournal, type Decision } from "./turn.js";
import type { CatalogSnapshotRecord, NativeBindingRecord, SessionMessage, StoredSession } from "../store/types.js";

type Confirmation = (messages: readonly SessionMessage[]) => NativeBindingRecord | undefined;

/** Attach binding evidence to the journal's existing atomic state transitions. */
export class BindingJournal extends TurnJournal {
  private dispatch?: {binding: NativeBindingRecord; snapshot: CatalogSnapshotRecord};
  private confirm?: Confirmation;

  markDispatch(binding: NativeBindingRecord, snapshot: CatalogSnapshotRecord) {
    this.dispatch = {binding,snapshot};
    return super.markSent();
  }

  completeWith(confirm: Confirmation) {
    this.confirm = confirm;
    return super.finish();
  }

  override transact<T>(decide: (session: StoredSession)=>Decision<T>): Promise<T> {
    return super.transact(session=>{
      const decision = decide(session);
      const changes = decision.changes;
      const requests = changes?.requests?.upsert;
      const row = requests?.find(r=>r.id===this.requestId);
      if (!changes || !row) return decision;
      if (row.status==="sent" && this.dispatch && session.state.requests.some(r=>r.id===row.id && r.status==="unsent")) {
        const {binding,snapshot} = this.dispatch;
        return {...decision,changes:{...changes,
          requests:{upsert:[{...row,catalogId:snapshot.id}]},
          nativeBindings:{upsert:[binding]},catalogSnapshots:{upsert:[snapshot]}}};
      }
      if (row.status==="completed" && this.confirm && changes.messages?.upsert) {
        const [user,answer] = changes.messages.upsert;
        if (!user || !answer) throw Error("Completed turn requires user and assistant messages");
        const evidence: SessionMessage[] = [];
        for (const operation of session.state.toolExecutions) {
          if (operation.requestId!==this.requestId || operation.status!=="completed") continue;
          const fields = {turn:user.turn,createdAt:user.createdAt,requestId:this.requestId};
          evidence.push({...fields,id:user.id+"/call/"+evidence.length,role:"assistant",
            text:JSON.stringify({tool:operation.tool,input:operation.input}),sequence:user.sequence+1+evidence.length});
          evidence.push({...fields,id:user.id+"/result/"+evidence.length,role:"tool",
            text:JSON.stringify(operation.result),sequence:user.sequence+1+evidence.length});
        }
        const messages = [user,...evidence,{...answer,sequence:answer.sequence+evidence.length}];
        const binding = this.confirm([...session.state.messages,...messages]);
        return {...decision,changes:{...changes,messages:{upsert:messages},
          ...(binding && {nativeBindings:{upsert:[binding]}})}};
      }
      return decision;
    });
  }
}
