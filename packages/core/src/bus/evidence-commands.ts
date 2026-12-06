import { z } from "zod";

import type { Clock } from "./clock.js";
import type { LeaseCommands } from "./lease-commands.js";
import type { BusCommands } from "./command-draft.js";
import { BusError } from "./signals.js";
import type { TaskStore } from "./task-store.js";
import type { JournalEntry } from "./task-store-read.js";
import {
  assertIssuedPlanConfirmation,
  isPlanConfirmationText,
  planOwnerKey,
  readPlanConfirmation,
} from "../context/plan-confirmation.js";
import type { PlanConfirmation, PlanOwner } from "../context/plan-confirmation.js";
import {
  assertIssuedCollaborationEvidence,
  collaborationAcceptedSchema,
  collaborationReceiptSchema,
  isCollaborationEvidenceText,
  issueCollaborationEvidence,
} from "../context/collaboration-evidence.js";
import type {
  CollaborationAccepted,
  CollaborationEvidence,
  CollaborationReceipt,
} from "../context/collaboration-evidence.js";

const cursorSchema = z.strictObject({
  taskId: z.string().min(1),
  throughSeq: z.int().min(0),
  journalSeq: z.int().min(1),
  factIndex: z.int().min(0),
});
export type EvidenceCursor = z.infer<typeof cursorSchema>;
export interface EvidenceEntry {
  /** Original journal command; missing on legacy external projections is not host authority. */
  command?: string;
  seq: number;
  factIndex: number;
  recordedAt: number;
  version: 0 | 1;
  source: "appendEvidence" | "legacySnapshot";
  complete: boolean;
  observedGeneration?: number;
  text: string;
}
export interface EvidencePage {
  data: EvidenceEntry[];
  nextCursor?: EvidenceCursor;
}

const marker = "\n[Evidence preview truncated; full records retained]\n";
function edge(text: string, length: number, end: boolean): string {
  let index = end ? Math.max(0, text.length - length) : Math.min(length, text.length);
  const unit = text.charCodeAt(end ? index : index - 1);
  if (end ? unit >= 0xdc00 && unit <= 0xdfff : unit >= 0xd800 && unit <= 0xdbff)
    index += end ? 1 : -1;
  return end ? text.slice(index) : text.slice(0, index);
}
function preview(previous: string | undefined, text: string): string {
  const joined = previous === undefined ? text : `${previous}\n${text}`;
  if (joined.length <= 8_000) return joined;
  const available = 8_000 - marker.length;
  if (text.length <= available) return marker + edge(joined, available, true);
  const head = Math.floor(available / 2);
  return edge(text, head, false) + marker + edge(text, available - head, true);
}

export class EvidenceCommands {
  #memory = new Map<string, { entry: EvidenceEntry; cost: number; command: string }[]>();
  #bytes = 0;
  #seq = 0;
  constructor(
    private readonly commands: BusCommands,
    private readonly clock: Clock,
    private readonly leases: LeaseCommands,
    private readonly store?: TaskStore,
  ) {}

  append(taskId: string, text: string): void {
    if (isPlanConfirmationText(text) || isCollaborationEvidenceText(text))
      throw new BusError(
        "invalidTaskState",
        "Host confirmation cannot be appended as ordinary evidence",
      );
    this.#append(taskId, text);
  }

  appendCollaboration(evidence: CollaborationEvidence): void {
    assertIssuedCollaborationEvidence(evidence);
    this.#append(evidence.taskId, evidence.text, undefined, "task.collaborationEvidence");
  }

  /** Store the receipt and every mirror together without changing old task timestamps. */
  archiveRecoveredCollaboration(input: CollaborationAccepted, outcome: CollaborationReceipt): void {
    if (this.store === undefined)
      throw new BusError("invalidTaskState", "恢复通知需要原持久任务库");
    const accepted = collaborationAcceptedSchema.parse(input);
    const receipt = collaborationReceiptSchema.parse(outcome);
    const taskId = accepted.senderTaskId;
    this.commands.execute("task.collaborationEvidence", (draft) => {
      const row = draft.read("task", taskId);
      const task = row?.kind === "task" ? row.value : undefined;
      if (
        task?.parentTaskId === undefined ||
        task.status !== "failed" ||
        task.nextGeneration !== 0 ||
        task.lease !== undefined ||
        task.execution !== undefined
      )
        throw new BusError("invalidTaskState", "原未领取子任务的失败状态已变化");
      if (
        accepted.category !== "terminal" ||
        accepted.key !== `terminal:${taskId}:0:failed` ||
        accepted.rootTaskId !== task.rootTaskId ||
        accepted.senderGeneration !== 0 ||
        accepted.targetTaskId !== task.parentTaskId ||
        accepted.targetGeneration !== undefined ||
        accepted.message.from !== "/queen" ||
        accepted.message.to !== `/task/${task.parentTaskId}` ||
        accepted.message.deliveryMode !== "queue" ||
        receipt.rootTaskId !== task.rootTaskId ||
        receipt.messageId !== accepted.message.id ||
        receipt.state !== "recipient-unavailable"
      )
        throw new BusError("invalidTaskState", "恢复通知及回执与原父子任务不符");
      draft.sample(this.clock.now());
      for (const participant of new Set([task.rootTaskId, task.id, task.parentTaskId])) {
        const owner = draft.read("task", participant);
        if (owner?.kind !== "task" || owner.value.rootTaskId !== task.rootTaskId)
          throw new BusError("invalidTaskState", "恢复通知的原任务树已变化");
        const original = {
          kind: "task.evidence",
          version: 1,
          taskId: participant,
          source: "appendEvidence",
          observedGeneration: owner.value.nextGeneration,
        } as const;
        draft.add(
          { ...original, text: issueCollaborationEvidence(participant, accepted).text },
          { ...original, text: issueCollaborationEvidence(participant, receipt).text },
        );
      }
    });
  }

  confirmPlan(confirmation: PlanConfirmation): void {
    assertIssuedPlanConfirmation(confirmation);
    this.#append(confirmation.fact.taskId, JSON.stringify(confirmation), confirmation);
  }

  confirmedPlanRevision(owner: PlanOwner): number {
    this.commands.assertReady();
    return this.commands.guardStorage(() => {
      const key = planOwnerKey(owner);
      let revision = 0;
      const read = (taskId: string, text: string): void => {
        const confirmation = readPlanConfirmation(text);
        if (confirmation === undefined)
          throw new Error("Original host plan confirmation is missing");
        if (confirmation.fact.taskId !== taskId)
          throw new Error("Original plan task identity changed");
        if (planOwnerKey(confirmation.owner) === key)
          revision = Math.max(revision, confirmation.fact.revision);
      };
      const store = this.store;
      if (store === undefined) {
        for (const [taskId, entries] of this.#memory)
          for (const { entry, command } of entries)
            if (command === "task.confirmPlan") read(taskId, entry.text);
      } else {
        const throughSeq = store.watermarks.lastJournalSeq;
        for (let next = 1; next <= throughSeq;) {
          const count = Math.min(128, throughSeq - next + 1);
          const entries = store.readJournal(next, count);
          if (
            entries.length !== count ||
            entries.some((entry, index) => entry.journalSeq !== next + index)
          )
            throw new Error("Original plan journal prefix is incomplete");
          for (const entry of entries) {
            if (entry.command !== "task.confirmPlan") continue;
            const witnesses = entry.facts.filter((fact) => fact.kind === "task.evidence");
            const witness = witnesses[0];
            if (
              witnesses.length !== 1 ||
              witness?.kind !== "task.evidence" ||
              witness.version !== 1 ||
              witness.source !== "appendEvidence"
            )
              throw new Error("Original host plan confirmation witness is missing or duplicated");
            read(witness.taskId, witness.text);
          }
          next += count;
        }
      }
      return revision;
    });
  }

  #append(
    taskId: string,
    text: string,
    confirmation?: PlanConfirmation,
    descriptiveCommand = "task.appendEvidence",
  ): void {
    const command = confirmation === undefined ? descriptiveCommand : "task.confirmPlan";
    let staged: { entry: EvidenceEntry; cost: number; command: string } | undefined;
    this.commands.execute(command, (draft) => {
      const row = draft.read("task", taskId);
      if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
      if (confirmation !== undefined) {
        if (row.value.status !== "claimed" && row.value.status !== "running")
          throw new BusError("invalidTaskState", "Original plan has no active execution");
        this.leases.requireLease(
          draft,
          row.value,
          confirmation.fact.agentId,
          confirmation.fact.generation,
        );
        this.leases.requireExecutionAllowed(draft, row.value);
      }
      if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > 512 * 1024)
        throw new BusError("invalidTaskState", "Evidence exceeds the 512KiB UTF-8 limit");
      const fact = {
        kind: "task.evidence" as const,
        version: 1 as const,
        taskId,
        source: "appendEvidence" as const,
        observedGeneration: row.value.nextGeneration,
        text,
      };
      const cost = Buffer.byteLength(JSON.stringify(fact), "utf8") + 256;
      if (
        !this.store &&
        (cost > 16 * 1024 * 1024 - this.#bytes || !Number.isSafeInteger(this.#seq + 1))
      )
        throw new BusError("invalidTaskState", "In-memory evidence budget exhausted");
      const updatedAt = draft.sample(this.clock.now());
      draft.add(fact, {
        kind: "task.patch",
        id: taskId,
        set: {
          acceptanceEvidence: preview(row.value.acceptanceEvidence, text),
          updatedAt,
        },
      });
      staged = {
        command,
        cost,
        entry: {
          command,
          seq: this.#seq + 1,
          factIndex: 0,
          recordedAt: updatedAt,
          version: 1,
          source: "appendEvidence",
          complete: true,
          observedGeneration: fact.observedGeneration,
          text,
        },
      };
    });
    if (!this.store && staged) {
      const entries = this.#memory.get(taskId) ?? [];
      entries.push(staged);
      this.#memory.set(taskId, entries);
      this.#bytes += staged.cost;
      this.#seq = staged.entry.seq;
    }
  }

  forget(taskId: string): void {
    if (this.store) return;
    for (const item of this.#memory.get(taskId) ?? []) this.#bytes -= item.cost;
    this.#memory.delete(taskId);
  }

  read(taskId: string, cursor?: EvidenceCursor, limit = 20): EvidencePage {
    this.commands.assertReady();
    const parsed = cursor === undefined ? undefined : cursorSchema.safeParse(cursor);
    if (
      typeof taskId !== "string" ||
      taskId.length === 0 ||
      (!this.store && parsed?.success && parsed.data.factIndex !== 0) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (parsed !== undefined && (!parsed.success || parsed.data.taskId !== taskId))
    )
      throw new BusError("invalidTaskState", "Invalid evidence page arguments");
    return this.commands.guardStorage(() => {
      const row = this.store
        ? this.store.getProjection("task", taskId)
        : this.commands.read("task", taskId);
      if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
      const watermark = this.store?.watermarks.lastJournalSeq ?? this.#seq;
      const start = parsed?.success
        ? parsed.data
        : { taskId, throughSeq: watermark, journalSeq: 1, factIndex: 0 };
      if (
        start.throughSeq > watermark ||
        (cursor !== undefined && start.journalSeq > start.throughSeq)
      )
        throw new BusError("invalidTaskState", "Invalid evidence cursor watermark");
      const data: EvidenceEntry[] = [];
      const entries = this.store
        ? this.#stored(taskId, start)
        : (this.#memory.get(taskId) ?? [])
            .map((item) => item.entry)
            .filter((entry) => entry.seq >= start.journalSeq && entry.seq <= start.throughSeq);
      for (const entry of entries) {
        if (data.length === limit)
          return {
            data,
            nextCursor: {
              taskId,
              throughSeq: start.throughSeq,
              journalSeq: entry.seq,
              factIndex: entry.factIndex,
            },
          };
        data.push({ ...entry });
      }
      return { data };
    });
  }

  *#stored(taskId: string, start: EvidenceCursor): Iterable<EvidenceEntry> {
    const store = this.store;
    if (!store) return;
    for (let seq = start.journalSeq; seq <= start.throughSeq; seq++) {
      const entry = store.readJournal(seq, 1)[0];
      if (!entry) throw new Error("Missing evidence journal batch");
      const index = seq === start.journalSeq ? start.factIndex : 0;
      if (index > entry.facts.length)
        throw new BusError("invalidTaskState", "Invalid evidence fact index");
      yield* this.#batch(taskId, entry, index);
      if (seq === start.throughSeq) return;
    }
  }

  *#batch(taskId: string, entry: JournalEntry, from: number): Iterable<EvidenceEntry> {
    const modern = entry.facts.some(
      (fact) => fact.kind === "task.evidence" && fact.taskId === taskId,
    );
    for (const [factIndex, fact] of entry.facts.entries()) {
      if (factIndex < from) continue;
      const base = {
        seq: entry.journalSeq,
        factIndex,
        recordedAt: entry.recordedAt,
        command: entry.command,
      };
      if (fact.kind === "task.evidence" && fact.taskId === taskId)
        yield {
          ...base,
          version: 1,
          source: fact.source,
          complete: true,
          observedGeneration: fact.observedGeneration,
          text: fact.text,
        };
      else if (
        !modern &&
        entry.command === "task.appendEvidence" &&
        fact.kind === "task.patch" &&
        fact.id === taskId &&
        fact.set.acceptanceEvidence !== undefined
      )
        yield {
          ...base,
          version: 0,
          source: "legacySnapshot",
          complete: false,
          text: fact.set.acceptanceEvidence,
        };
    }
  }
}
