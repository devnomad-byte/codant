import { randomUUID } from "node:crypto";
import { isAbsolute, posix } from "node:path";
import { z } from "zod";
import {
  taskChangeContentSchema,
  taskChangeDeliverySchema,
  taskChangeIdentitySchema,
  taskChangeProvenanceSchema,
  taskChangeRowSchema,
} from "../context/task-change-schema.js";
import type {
  TaskChangeDelivery,
  TaskChangeIdentity,
  TaskChangeProvenance,
  TaskChangeRow,
  TaskChangeListInput,
  TaskChangeListResult,
  TaskChangeReadInput,
  TaskChangeReadResult,
} from "../context/task-change-schema.js";
import { ModelViewFiles } from "./model-view.js";
import { TaskChangeFiles, missingChangeFile } from "./task-change-files.js";
import type { ChangeContent, ChangePrefix } from "./task-change-files.js";
import { saveTaskChangeDiff } from "./task-change-diff.js";
import { TaskChangeQuery } from "./task-change-query.js";
import type { TaskWriteReview } from "./task-change-query.js";

export interface PrepareTaskChange {
  identity: TaskChangeIdentity;
  source: "writes" | "candidate";
  path: string;
  operation: TaskChangeRow["operation"];
  before: ChangeContent | null;
  after: ChangeContent | null;
  provenance?: TaskChangeProvenance;
}
export interface PreparedTaskChange {
  readonly entryId: string;
}
export const taskChangeEntrySchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("entry"),
  row: taskChangeRowSchema,
  diff: taskChangeContentSchema.nullable(),
  stepBefore: taskChangeContentSchema.nullable(),
});
export type TaskChangeEntry = z.infer<typeof taskChangeEntrySchema>;
export const taskChangeConfirmedSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("confirmed"),
  entryId: z.uuid(),
  at: z.int().nonnegative(),
});
interface Issued {
  entry: TaskChangeEntry;
  confirmed?: Promise<void>;
}

/** Append-only task catalog and immutable payloads; publication never changes old raw data. */
export class TaskChangeStore {
  readonly files: ModelViewFiles;
  readonly io: TaskChangeFiles;
  readonly #issued = new WeakMap<PreparedTaskChange, Issued>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #queues = new Map<string, Promise<void>>();
  readonly #failed = new Map<string, unknown>();
  readonly #query: TaskChangeQuery;
  #stopped = false;
  constructor(directory: string, files = new ModelViewFiles()) {
    this.files = files;
    this.io = new TaskChangeFiles(directory, files);
    this.#query = new TaskChangeQuery(this.io);
  }
  get hasActiveWork(): boolean {
    return this.#pending.size > 0 || this.files.hasUnconfirmedClose;
  }
  stop(): void {
    this.#stopped = true;
  }
  async drain(): Promise<void> {
    this.stop();
    const failures: unknown[] = [];
    while (this.#pending.size > 0) {
      const results = await Promise.allSettled([...this.#pending]);
      failures.push(...results.flatMap((r) => (r.status === "rejected" ? [r.reason] : [])));
    }
    failures.push(...(await this.files.drain()));
    if (failures.length > 0) throw new AggregateError(failures, "成果原操作/关闭未确认");
  }
  #own<T>(run: () => Promise<T>, settlement = false): Promise<T> {
    if (this.#stopped && !settlement) return Promise.reject(new Error("成果owner已停止接纳"));
    const original = Promise.resolve().then(run);
    this.#pending.add(original);
    void original.then(
      () => this.#pending.delete(original),
      () => this.#pending.delete(original),
    );
    return original;
  }
  #append(taskId: string, value: unknown): Promise<void> {
    const previous = this.#queues.get(taskId) ?? Promise.resolve();
    const operation = previous.then(async () => {
      if (this.#failed.has(taskId)) throw this.#failed.get(taskId);
      try {
        await this.io.append(taskId, value);
      } catch (error) {
        this.#failed.set(taskId, error);
        throw error;
      }
    });
    this.#queues.set(taskId, operation);
    void operation.then(
      () => {
        if (this.#queues.get(taskId) === operation) this.#queues.delete(taskId);
      },
      () => {},
    );
    return operation;
  }
  async #previous(input: PrepareTaskChange): Promise<TaskChangeEntry | undefined> {
    let prefix: ChangePrefix;
    try {
      prefix = await this.io.prefix(input.identity.taskId);
    } catch (error) {
      if (missingChangeFile(error)) return;
      throw error;
    }
    let entry: TaskChangeEntry | undefined,
      confirmed = false;
    for await (const record of this.io.journal(input.identity.taskId, prefix)) {
      const current = taskChangeEntrySchema.safeParse(record.value);
      if (current.success) {
        const row = current.data.row;
        if (
          row.source === input.source &&
          row.path === input.path &&
          row.identity.generation === input.identity.generation &&
          row.identity.turnId === input.identity.turnId
        ) {
          entry = current.data;
          confirmed = false;
        }
      } else {
        const fact = taskChangeConfirmedSchema.parse(record.value);
        if (fact.entryId === entry?.row.entryId) confirmed = true;
      }
    }
    return entry === undefined
      ? undefined
      : { ...entry, row: { ...entry.row, state: confirmed ? "confirmed" : "prepared" } };
  }
  prepare(input: PrepareTaskChange, guard: () => void): Promise<PreparedTaskChange> {
    return this.#own(async () => {
      guard();
      const identity = taskChangeIdentitySchema.parse(input.identity);
      if (
        !isAbsolute(identity.workspaceRoot) ||
        input.path.includes("\\") ||
        isAbsolute(input.path) ||
        input.path === "." ||
        input.path === ".." ||
        input.path.startsWith("../") ||
        posix.normalize(input.path) !== input.path ||
        input.path.includes("\0")
      )
        throw new Error("成果路径必须是宿主相对路径");
      const entryId = randomUUID(),
        previous = input.source === "writes" ? await this.#previous(input) : undefined;
      const stepBefore =
        input.before === null
          ? null
          : await this.io.write(identity.taskId, `${entryId}.before`, input.before, guard);
      const after =
        input.after === null
          ? null
          : await this.io.write(identity.taskId, `${entryId}.after`, input.after, guard);
      const continuous =
        previous?.row.state === "confirmed" && previous.row.after?.sha256 === stepBefore?.sha256;
      const before = continuous ? previous.row.before : stepBefore;
      const { diff, stats } = await saveTaskChangeDiff(
        this.io,
        identity.taskId,
        entryId,
        input.path,
        before,
        after,
        guard,
      );
      const row = taskChangeRowSchema.parse({
        entryId,
        identity,
        source: input.source,
        path: input.path,
        operation: input.operation,
        createdAt: Date.now(),
        state: "prepared",
        before,
        after,
        stats,
        ...(input.provenance === undefined
          ? {}
          : { provenance: taskChangeProvenanceSchema.parse(input.provenance) }),
        ...(previous === undefined ? {} : { previousEntryId: previous.row.entryId }),
        continuity:
          previous === undefined ? "first" : continuous ? "continuous" : "external-change",
      });
      const entry: TaskChangeEntry = { version: 1, kind: "entry", row, diff, stepBefore };
      guard();
      await this.#append(identity.taskId, entry);
      guard();
      const issued = Object.freeze({ entryId });
      this.#issued.set(issued, { entry });
      return issued;
    });
  }
  confirm(prepared: PreparedTaskChange): Promise<void> {
    const own = this.#issued.get(prepared);
    if (own === undefined) return Promise.reject(new Error("成果确认缺原issuer"));
    return (own.confirmed ??= this.#own(
      () =>
        this.#append(own.entry.row.identity.taskId, {
          version: 1,
          kind: "confirmed",
          entryId: prepared.entryId,
          at: Date.now(),
        }),
      true,
    ));
  }
  recordDelivery(prepared: PreparedTaskChange, delivery: TaskChangeDelivery): Promise<void> {
    return this.#own(async () => {
      const own = this.#issued.get(prepared);
      if (own === undefined) throw new Error("交付缺原候选审查issuer");
      const fact = taskChangeDeliverySchema.parse(delivery);
      if (own.entry.row.source !== "candidate" || own.confirmed === undefined)
        throw new Error("交付缺已确认候选审查来源");
      await own.confirmed;
      const row: TaskChangeRow = {
        ...own.entry.row,
        entryId: randomUUID(),
        source: "delivered",
        createdAt: Date.now(),
        state:
          fact.status === "confirmed" && fact.resourcesClosed
            ? "confirmed"
            : fact.status === "unknown"
              ? "unknown"
              : "prepared",
        delivery: fact,
      };
      await this.#append(row.identity.taskId, { ...own.entry, row });
    }, true);
  }
  list(input: TaskChangeListInput, signal?: AbortSignal): Promise<TaskChangeListResult> {
    return this.#own(() => this.#query.list(input, signal));
  }
  writeReview(...args: Parameters<TaskChangeQuery["writeReview"]>): Promise<TaskWriteReview> {
    return this.#own(() => this.#query.writeReview(...args));
  }
  read(input: TaskChangeReadInput, signal?: AbortSignal): Promise<TaskChangeReadResult> {
    return this.#own(() => this.#query.read(input, signal));
  }
}
export type { ChangeContent } from "./task-change-files.js";
