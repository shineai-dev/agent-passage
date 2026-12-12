import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Definition } from "./server.js";

export class DirectorySync {
  private events = new EventEmitter();
  private offset = 0;
  private cursor = "";
  private generation = 0;
  private connection = 0;
  private listedSequence = -1;
  private listed: string | undefined;
  private notified: string | undefined;
  private definitions: Definition[] = [];
  private target = "";
  private size: number;

  constructor(id: string, tools: Definition[], pageSize: number) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1)
      throw new Error("Invalid page size");
    this.size = pageSize;
    this.publish(id, tools);
  }
  get tools() {
    return this.definitions;
  }
  get state() {
    return {
      targetCatalogId: this.target,
      listedSequence: this.listedSequence,
      sequence: this.generation,
      connection: this.connection,
      notifiedCatalogId: this.notified,
      lastListedCatalogId: this.listed,
    };
  }
  reconnect() {
    this.connection++;
    this.listedSequence = -1;
    this.listed = this.notified = undefined;
    this.cursor = "";
  }
  publish(id: string, tools: Definition[]) {
    if (!id) throw new Error("Missing catalog ID");
    this.definitions = structuredClone(tools);
    this.target = id;
    this.generation++;
    this.cursor = "";
  }
  receipt(kind: "listed" | "notified") {
    const { connection, sequence } = this.state;
    return () => {
      if (connection !== this.connection || sequence !== this.generation)
        return;
      if (kind === "listed") {
        this.listed = this.target;
        this.listedSequence = sequence;
      } else this.notified = this.target;
      this.events.emit("change");
    };
  }
  page(cursor: unknown) {
    if (cursor !== undefined && (!this.cursor || cursor !== this.cursor))
      throw new Error("Expired list cursor");
    const start = cursor === undefined ? 0 : this.offset;
    const tools = this.tools.slice(start, start + this.size);
    this.offset = start + tools.length;
    this.cursor = this.offset < this.tools.length ? randomUUID() : "";
    return this.cursor
      ? { result: { tools, nextCursor: this.cursor } }
      : { result: { tools }, delivered: this.receipt("listed") };
  }
  async waitListed(timeoutMs: number) {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
      throw new Error("Invalid discovery timeout");
    if (this.listedSequence === this.generation) return;
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        if (this.listedSequence !== this.generation) return;
        clearTimeout(timer);
        this.events.off("change", done);
        resolve();
      };
      const timer = setTimeout(() => {
        this.events.off("change", done);
        reject(
          new Error(
            "Directory discovery timed out: " +
              this.target +
              " (" +
              this.tools.map((t) => t.name).join(", ") +
              ")",
          ),
        );
      }, timeoutMs);
      this.events.on("change", done);
    });
  }
}
