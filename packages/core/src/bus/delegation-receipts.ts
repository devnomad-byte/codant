import type { AppendInput, TaskStore } from "./task-store.js";
import type { JournalEntry } from "./task-store-read.js";
import { BusError } from "./signals.js";

export interface DelegationMemoryReceipt {
  readonly entry: JournalEntry;
  readonly cost: number;
  readonly known: ReadonlySet<string>;
}

/** Only this command leaf's successful receipts, not a second in-memory Bus journal. */
export class DelegationReceipts {
  readonly #entries: JournalEntry[] = [];
  #known = new Set<string>();
  #bytes = 0;
  #seq = 0;
  constructor(private readonly store?: TaskStore) {}

  get source(): "journal" | "committed-memory" {
    return this.store ? "journal" : "committed-memory";
  }
  get throughSeq(): number {
    return this.store?.watermarks.lastJournalSeq ?? this.#seq;
  }

  prepare(input: AppendInput): DelegationMemoryReceipt | undefined {
    if (this.store) return;
    const known = new Set(this.#known);
    for (const fact of input.facts) {
      if (
        fact.kind === "task.create" &&
        (fact.task.parentTaskId === undefined ||
          fact.task.originalDelegation !== undefined ||
          (fact.task.parentTaskId === fact.task.rootTaskId && known.has(fact.task.rootTaskId)))
      ) {
        known.add(fact.task.id);
      }
    }
    const facts = input.facts.filter(
      (fact) =>
        fact.kind === "task.delegationRetired" ||
        fact.kind === "task.childDecision" ||
        (fact.kind === "task.create" && known.has(fact.task.id)) ||
        (fact.kind === "task.patch" && known.has(fact.id)),
    );
    if (facts.length === 0) return;
    const entry: JournalEntry = {
      schemaVersion: 1,
      journalSeq: this.#seq + 1,
      command: input.command,
      recordedAt: input.recordedAt,
      facts: structuredClone(facts),
    };
    const cost = Buffer.byteLength(JSON.stringify(entry), "utf8") + 256;
    if (
      !Number.isSafeInteger(entry.journalSeq) ||
      this.#entries.length >= 16384 ||
      cost > 16 * 1024 * 1024 - this.#bytes
    )
      throw new BusError("invalidTaskState", "委派成功提交收据容量已满，不能签发或补猜退休证明");
    return { entry, cost, known };
  }

  /** Installed before notifications, strictly after the original command's successful commit. */
  install(receipt: DelegationMemoryReceipt | undefined): void {
    if (!receipt) return;
    if (this.store || receipt.entry.journalSeq !== this.#seq + 1)
      throw new Error("Delegation receipt commit order changed");
    this.#entries.push(receipt.entry);
    this.#known = new Set(receipt.known);
    this.#bytes += receipt.cost;
    this.#seq = receipt.entry.journalSeq;
  }

  *entries(throughSeq: number): Iterable<JournalEntry> {
    if (!Number.isSafeInteger(throughSeq) || throughSeq < 0 || throughSeq > this.throughSeq)
      throw new Error("Invalid delegation source watermark");
    if (!this.store) {
      for (const entry of this.#entries)
        if (entry.journalSeq <= throughSeq) yield structuredClone(entry);
      return;
    }
    for (let next = 1; next <= throughSeq;) {
      const page = this.store.readJournal(next, Math.min(128, throughSeq - next + 1));
      if (page.length === 0) throw new Error("Missing original delegation journal page");
      for (const entry of page) {
        if (entry.journalSeq !== next) throw new Error("Delegation journal source is incomplete");
        yield entry;
        if (next === throughSeq) return;
        next += 1;
      }
    }
  }
}
