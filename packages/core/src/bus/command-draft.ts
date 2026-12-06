import { parseAuditEnvelope } from "./audit-event.js";
import type { BusEvent, BusEvents } from "./events.js";
import { parseFactBatch, parseProjectionRow, projectFacts } from "./journal.js";
import type { InternalFact, ProjectionLookup, ProjectionRow } from "./journal.js";
import { BusError } from "./signals.js";
import type { Signal } from "./signals.js";
import { signalsFromStore, taskTreeFromStore } from "./task-store-query.js";
import type { TaskCard } from "./task.js";
import type { AppendInput, CommitReceipt, TaskStore } from "./task-store.js";
import type { AgentRecord } from "./views.js";
import { DelegationReceipts } from "./delegation-receipts.js";
import type { DelegationMemoryReceipt } from "./delegation-receipts.js";
import { validateDelegationCommandFacts } from "./delegation-facts.js";

interface LiveProjections {
  tasks: Map<string, TaskCard>;
  signals: Map<string, Signal[]>;
  signalIndex: Map<string, { taskId: string; signal: Signal }>;
  children: Map<string, string[]>;
  agents: Map<string, AgentRecord>;
  terminatedAt: Map<string, number>;
}

/** One command owns its facts and affected overlay; no live record is changed while staging. */
export class CommandDraft {
  #facts: InternalFact[] = [];
  #events: Omit<BusEvent, "seq">[] = [];
  #overlay = new Map<string, ProjectionRow>();
  #recordedAt = -1;

  constructor(
    readonly command: string,
    private readonly baseline: ProjectionLookup,
  ) {}

  sample(now: number): number {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid command timestamp");
    this.#recordedAt = Math.max(this.#recordedAt, now);
    return now;
  }

  read(kind: ProjectionRow["kind"], id: string): ProjectionRow | undefined {
    const value = this.#overlay.get(JSON.stringify([kind, id])) ?? this.baseline(kind, id);
    return value === undefined ? undefined : parseProjectionRow(value);
  }

  add(...facts: InternalFact[]): void {
    const parsed = parseFactBatch({ schemaVersion: 1, facts }).facts;
    const rows = projectFacts(
      parsed,
      (kind, id) => this.read(kind, id),
      this.#recordedAt,
      this.command,
    );
    this.#facts.push(...parsed);
    for (const row of rows) this.#overlay.set(JSON.stringify([row.kind, row.value.id]), row);
  }

  emit(envelope: Omit<BusEvent, "seq">): void {
    const event = parseAuditEnvelope(envelope);
    this.sample(event.emittedAt);
    this.#events.push(event);
  }

  finalize(): { input: AppendInput; projections: ProjectionRow[] } {
    if (this.command.length === 0) throw new Error("Empty command name");
    const facts = parseFactBatch({ schemaVersion: 1, facts: this.#facts }).facts;
    validateDelegationCommandFacts(
      facts,
      (id) => {
        const task = this.baseline("task", id);
        return task?.kind === "task" ? task.value : undefined;
      },
      this.command,
    );
    const events = this.#events.map(parseAuditEnvelope);
    // Recompute terminal timestamps from committed state with the final sampled time.
    const projections = projectFacts(facts, this.baseline, this.#recordedAt, this.command);
    return {
      input: { command: this.command, recordedAt: this.#recordedAt, facts, events },
      projections,
    };
  }
}

/** A poisoned bus must be rebuilt; retain the original failure for diagnosis. */
export class BusStorageError extends Error {
  constructor(cause: unknown) {
    super(
      `任务状态不可用；请检查原因并保留已有数据，处理后重启 Codant${cause instanceof Error ? `：${cause.message}` : ""}`,
      { cause },
    );
    this.name = "BusStorageError";
  }
}

/** Persist the whole command before installing its receipt and publishing notifications. */
export class BusCommands {
  #failure: BusStorageError | undefined;
  readonly delegationReceipts: DelegationReceipts;

  constructor(
    private readonly live: LiveProjections,
    private readonly events: BusEvents,
    private readonly store?: TaskStore,
  ) {
    this.delegationReceipts = new DelegationReceipts(store);
  }

  assertReady(): void {
    if (this.#failure) throw this.#failure;
    if (this.store && !this.store.isOpen) this.#freeze(new Error("Task store is closed"));
  }

  #freeze(cause: unknown): never {
    this.#failure ??= new BusStorageError(cause);
    throw this.#failure;
  }

  guardStorage<T>(operation: () => T): T {
    this.assertReady();
    try {
      return operation();
    } catch (error) {
      if (error instanceof BusError) throw error;
      this.#freeze(error);
    }
  }

  hasActiveWork(excludeTaskIds?: ReadonlySet<string>): boolean {
    this.assertReady();
    for (const task of this.live.tasks.values()) {
      if (excludeTaskIds?.has(task.id)) continue;
      if (task.status === "claimed" || task.status === "running") return true;
    }
    return false;
  }

  draft(command: string): CommandDraft {
    this.assertReady();
    return new CommandDraft(command, (kind, id) => this.read(kind, id));
  }

  /** Include cold terminal actions; TTL and working-set eviction cannot release resources. */
  *taskCards(): Iterable<TaskCard> {
    this.assertReady();
    const store = this.store;
    if (store) {
      let cursor = 0;
      for (;;) {
        const page = this.guardStorage(() => store.scanProjections("task", cursor, 128));
        for (const item of page) {
          cursor = item.rowid;
          if (item.projection.kind === "task") yield item.projection.value;
        }
        if (page.length < 128) return;
      }
    } else {
      for (const id of this.live.tasks.keys()) {
        const row = this.read("task", id);
        if (row?.kind === "task") yield row.value;
      }
    }
  }

  read(kind: ProjectionRow["kind"], id: string): ProjectionRow | undefined {
    return this.guardStorage(() => {
      if (typeof id !== "string" || id.length === 0) return undefined;
      let row: ProjectionRow | undefined;
      if (kind === "task") {
        const value = this.live.tasks.get(id);
        const terminalRecordedAt = this.live.terminatedAt.get(id);
        row = value && {
          kind,
          value,
          ...(terminalRecordedAt === undefined ? {} : { terminalRecordedAt }),
        };
      } else if (kind === "signal") {
        const value = this.live.signalIndex.get(id)?.signal;
        row = value && { kind, value };
      } else {
        const value = this.live.agents.get(id);
        row = value && { kind, value };
      }
      return row === undefined ? this.store?.getProjection(kind, id) : parseProjectionRow(row);
    });
  }

  /** The command's current transaction is authoritative even when a live card is cached. */
  authoritative(kind: ProjectionRow["kind"], id: string): ProjectionRow | undefined {
    return this.store
      ? this.guardStorage(() => this.store?.getProjection(kind, id))
      : this.read(kind, id);
  }

  /** Durable signal membership, including peer writes and cold terminal observations. */
  signals(taskId: string): Signal[] {
    return this.guardStorage(() =>
      this.store
        ? (signalsFromStore(this.store, new Set([taskId])).get(taskId) ?? [])
        : (this.live.signals.get(taskId) ?? []),
    );
  }

  /** Validate the root tree, then select only descendants of this task, not its siblings. */
  descendantIds(taskId: string): string[] {
    return this.guardStorage(() => {
      let children = this.live.children;
      if (this.store) {
        children = new Map<string, string[]>();
        for (const task of taskTreeFromStore(this.store, taskId)) {
          if (task.parentTaskId === undefined) continue;
          const siblings = children.get(task.parentTaskId) ?? [];
          siblings.push(task.id);
          children.set(task.parentTaskId, siblings);
        }
      }
      const found = [...(children.get(taskId) ?? [])];
      for (const id of found) found.push(...(children.get(id) ?? []));
      return found;
    });
  }

  commit(draft: CommandDraft): void {
    this.assertReady();
    const { input, projections } = draft.finalize();
    if (input.facts.length === 0 && input.events.length === 0) return;
    const cachedTasks = this.#cacheTargets(input, projections);
    const delegationReceipt = this.delegationReceipts.prepare(input);
    let receipt: CommitReceipt | undefined;
    try {
      receipt = this.store?.append(input);
    } catch (error) {
      this.#freeze(error);
    }
    this.#install(input, projections, cachedTasks, receipt, delegationReceipt);
  }

  /** Prepare against authoritative projections only after acquiring the write transaction. */
  execute(command: string, stage: (draft: CommandDraft) => undefined): void {
    this.assertReady();
    let prepared: ReturnType<CommandDraft["finalize"]> | undefined;
    let cachedTasks: Set<string> | undefined;
    let delegationReceipt: DelegationMemoryReceipt | undefined;
    let rejected = false;
    let rejection: unknown;
    const prepare = (): AppendInput => {
      try {
        const draft = new CommandDraft(command, (kind, id) => {
          if (typeof id !== "string" || id.length === 0) return undefined;
          return this.authoritative(kind, id);
        });
        const result: unknown = stage(draft);
        if (result !== undefined) {
          if (result instanceof Promise) void result.catch(() => undefined);
          throw new TypeError("Command preparation must be synchronous and return undefined");
        }
        prepared = draft.finalize();
        cachedTasks = this.#cacheTargets(prepared.input, prepared.projections);
        delegationReceipt = this.delegationReceipts.prepare(prepared.input);
        return prepared.input;
      } catch (error) {
        rejected = true;
        rejection = error;
        throw error;
      }
    };
    let receipt: CommitReceipt | undefined;
    try {
      if (this.store) receipt = this.store.append(prepare);
      else prepare();
    } catch (error) {
      // Only the original producer rejection proves TaskStore confirmed rollback.
      if (rejected && error === rejection) throw error;
      this.#freeze(error);
    }
    if (!prepared || !cachedTasks) this.#freeze(new Error("Missing prepared command"));
    this.#install(prepared.input, prepared.projections, cachedTasks, receipt, delegationReceipt);
  }

  #cacheTargets(input: AppendInput, projections: ProjectionRow[]): Set<string> {
    const cachedTasks = new Set<string>();
    for (const row of projections) {
      const id =
        row.kind === "task" ? row.value.id : row.kind === "signal" ? row.value.taskId : undefined;
      if (id !== undefined && this.live.tasks.has(id)) cachedTasks.add(id);
    }
    for (const fact of input.facts) if (fact.kind === "task.create") cachedTasks.add(fact.task.id);
    return cachedTasks;
  }

  #install(
    input: AppendInput,
    projections: ProjectionRow[],
    cachedTasks: ReadonlySet<string>,
    receipt?: CommitReceipt,
    delegationReceipt?: DelegationMemoryReceipt,
  ): void {
    if (input.facts.length === 0 && input.events.length === 0) return;
    try {
      if (this.store && !receipt) throw new Error("Missing command commit receipt");
      for (const row of receipt?.projections ?? projections) {
        if (row.kind === "task" && !cachedTasks.has(row.value.id)) continue;
        if (row.kind === "signal" && !cachedTasks.has(row.value.taskId)) continue;
        switch (row.kind) {
          case "task": {
            const task = row.value;
            const previous = this.live.tasks.get(task.id);
            if (!previous && task.parentTaskId !== undefined) {
              const children = this.live.children.get(task.parentTaskId) ?? [];
              children.push(task.id);
              this.live.children.set(task.parentTaskId, children);
            }
            // Legacy commands still hold this reference across event callbacks during migration.
            if (previous) {
              Object.assign(previous, task);
              if (task.lease === undefined) delete previous.lease;
              if (task.acceptanceEvidence === undefined) delete previous.acceptanceEvidence;
              if (task.acceptanceGeneration === undefined) delete previous.acceptanceGeneration;
              if (task.failure === undefined) delete previous.failure;
            } else this.live.tasks.set(task.id, task);
            if (!this.live.signals.has(task.id)) this.live.signals.set(task.id, []);
            if (row.terminalRecordedAt !== undefined)
              this.live.terminatedAt.set(task.id, row.terminalRecordedAt);
            else this.live.terminatedAt.delete(task.id);
            break;
          }
          case "signal": {
            const signal = row.value;
            const signals = this.live.signals.get(signal.taskId) ?? [];
            const previous = this.live.signalIndex.get(signal.id);
            if (previous) signals[signals.indexOf(previous.signal)] = signal;
            else signals.push(signal);
            this.live.signals.set(signal.taskId, signals);
            this.live.signalIndex.set(signal.id, { taskId: signal.taskId, signal });
            break;
          }
          case "agent":
            this.live.agents.set(row.value.id, row.value);
            break;
        }
      }
      this.delegationReceipts.install(delegationReceipt);
      if (receipt) this.events.publishCommitted(receipt.events);
      else this.events.emitBatch(input.events);
    } catch (error) {
      this.#freeze(error);
    }
  }
}
