import { z } from "zod";
import {
  collaborationAcceptedSchema as acceptedSchema,
  collaborationReceiptSchema as receiptSchema,
  issueCollaborationEvidence,
} from "@codant/core/bus";
import type { EvidenceCursor, PheromoneBus } from "@codant/core/bus";

const id = z.string().min(1).max(256);
export const terminalSourceSchema = z.strictObject({
  kind: z.literal("terminal-source"),
  taskId: id,
  generation: z.int().nonnegative(),
  replyPreview: z.string().max(1200),
  toolResults: z.int().nonnegative(),
  historyPath: z.string().optional(),
});
const factSchema = z.discriminatedUnion("kind", [acceptedSchema, receiptSchema]);
export type AcceptedMessage = z.infer<typeof acceptedSchema>;
type Receipt = z.infer<typeof receiptSchema>;
export type MessageRecord = {
  accepted: AcceptedMessage;
  delivery?: Receipt;
  recorded?: Receipt;
  submitted?: Receipt;
};

/** The original root evidence owns dedupe, quotas and receipts; RAM is only an index. */
export class ScoutMessageEvidence {
  readonly #roots = new Map<string, Map<string, MessageRecord>>();
  readonly #messages = new Map<string, MessageRecord>();
  readonly #queued = new Map<string, MessageRecord>();
  constructor(private readonly bus: PheromoneBus) {}

  records(rootTaskId: string): ReadonlyMap<string, MessageRecord> {
    const existing = this.#roots.get(rootTaskId);
    if (existing !== undefined) {
      this.#roots.delete(rootTaskId);
      this.#roots.set(rootTaskId, existing);
      return existing;
    }
    const records = new Map<string, MessageRecord>();
    const messages = new Map<string, MessageRecord>();
    for (const fact of this.#facts(rootTaskId)) {
      if (fact.kind === "accepted") {
        if (fact.category !== "message") continue;
        if (records.has(fact.key) || messages.has(fact.message.id) || records.size >= 512)
          throw new Error("原协作消息身份重复或超出根受理限额");
        const record = { accepted: fact };
        records.set(fact.key, record);
        messages.set(fact.message.id, record);
      } else {
        const record = messages.get(fact.messageId);
        if (record !== undefined) this.#apply(record, fact);
      }
    }
    // Only the bounded user-message quota is cached. Terminal histories may grow indefinitely on disk.
    while (this.#roots.size >= 8) {
      const oldest = this.#roots.entries().next().value;
      if (oldest === undefined) break;
      this.#roots.delete(oldest[0]);
      for (const record of oldest[1].values()) this.#messages.delete(record.accepted.message.id);
    }
    this.#roots.set(rootTaskId, records);
    for (const [messageId, record] of messages) this.#messages.set(messageId, record);
    return records;
  }

  *#facts(rootTaskId: string): Iterable<z.infer<typeof factSchema>> {
    let cursor: EvidenceCursor | undefined;
    do {
      const page = this.bus.evidence(rootTaskId, cursor, 100);
      for (const entry of page.data) {
        if (entry.command !== "task.collaborationEvidence" || !entry.complete) continue;
        const wrapper = JSON.parse(entry.text) as Record<string, unknown>;
        if (
          wrapper["source"] !== "host-collaboration" ||
          wrapper["version"] !== 1 ||
          wrapper["taskId"] !== rootTaskId
        )
          throw new Error("原协作证据宿主来源不符");
        const source = terminalSourceSchema.safeParse(wrapper["fact"]);
        if (source.success) continue;
        const fact = factSchema.parse(wrapper["fact"]);
        if (fact.rootTaskId !== rootTaskId) throw new Error("原协作证据根任务不符");
        yield fact;
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
  }

  byMessage(id: string): MessageRecord | undefined {
    return this.#queued.get(id) ?? this.#messages.get(id);
  }

  pin(record: MessageRecord): void {
    this.#queued.set(record.accepted.message.id, record);
  }

  unpin(id: string): void {
    this.#queued.delete(id);
  }

  find(rootTaskId: string, key: string): MessageRecord | undefined {
    return this.#scan(rootTaskId, (accepted) => accepted.key === key);
  }

  findMessage(rootTaskId: string, id: string): MessageRecord | undefined {
    const known = this.byMessage(id);
    if (known?.accepted.rootTaskId === rootTaskId) return known;
    return this.#scan(rootTaskId, (accepted) => accepted.message.id === id);
  }

  #scan(
    rootTaskId: string,
    matches: (accepted: AcceptedMessage) => boolean,
  ): MessageRecord | undefined {
    let record: MessageRecord | undefined;
    for (const fact of this.#facts(rootTaskId)) {
      if (fact.kind === "accepted" && matches(fact)) {
        if (record !== undefined) throw new Error("原协作消息身份重复");
        record = { accepted: fact };
      } else if (fact.kind === "receipt" && record?.accepted.message.id === fact.messageId) {
        this.#apply(record, fact);
      }
    }
    return record;
  }

  accept(input: AcceptedMessage): MessageRecord {
    const accepted = acceptedSchema.parse(input);
    if (accepted.category === "message") this.records(accepted.rootTaskId);
    const records = this.#roots.get(accepted.rootTaskId);
    if (records?.has(accepted.key)) throw new Error("协作消息已受理，不能再次投递");
    const record = { accepted };
    this.#append(accepted, accepted, () => {
      if (accepted.category === "message") {
        records?.set(accepted.key, record);
        this.#messages.set(accepted.message.id, record);
      }
    });
    return record;
  }

  archiveRecoveredNotice(input: AcceptedMessage): void {
    const accepted = acceptedSchema.parse(input);
    const receipt = receiptSchema.parse({
      kind: "receipt",
      rootTaskId: accepted.rootTaskId,
      messageId: accepted.message.id,
      state: "recipient-unavailable",
      at: accepted.message.sentAt,
      note: "直接父任务的原接收现场未恢复。通知仅保留在原任务证据，未投递或唤醒父任务。",
    });
    this.bus.archiveRecoveredCollaboration(accepted, receipt);
  }

  receipt(
    record: MessageRecord,
    input: Omit<Receipt, "kind" | "rootTaskId" | "messageId" | "at">,
  ): void {
    const fact = receiptSchema.parse({
      ...input,
      kind: "receipt",
      rootTaskId: record.accepted.rootTaskId,
      messageId: record.accepted.message.id,
      at: Date.now(),
    });
    this.#append(record.accepted, fact, () => {
      for (const cached of new Set([
        record,
        this.#messages.get(fact.messageId),
        this.#queued.get(fact.messageId),
      ]))
        if (cached !== undefined) this.#apply(cached, fact);
    });
  }

  #append(
    accepted: AcceptedMessage,
    fact: z.infer<typeof factSchema>,
    confirmed: () => void,
  ): void {
    // Root first is authoritative. A failed mirror never permits a replay of delivery.
    this.bus.appendCollaborationEvidence(issueCollaborationEvidence(accepted.rootTaskId, fact));
    confirmed();
    for (const taskId of new Set([accepted.senderTaskId, accepted.targetTaskId])) {
      if (taskId === accepted.rootTaskId) continue;
      this.bus.appendCollaborationEvidence(issueCollaborationEvidence(taskId, fact));
    }
  }

  #apply(record: MessageRecord, fact: Receipt): void {
    if (fact.state === "recorded") record.recorded = fact;
    else if (fact.state === "model-request") record.submitted = fact;
    else record.delivery = fact;
  }

  view(record: MessageRecord): Record<string, unknown> {
    const source = record.accepted;
    return {
      messageId: source.message.id,
      targetTaskId: source.targetTaskId,
      state:
        record.submitted?.state ?? record.recorded?.state ?? record.delivery?.state ?? "accepted",
      delivery: record.delivery?.state ?? "unknown",
      recorded: record.recorded !== undefined,
      ...(record.submitted === undefined
        ? {}
        : {
            projection: {
              visibleBytes: record.submitted.visibleBytes,
              totalBytes: record.submitted.totalBytes,
              truncated: record.submitted.truncated,
            },
          }),
      note:
        record.submitted?.note ??
        record.recorded?.note ??
        record.delivery?.note ??
        "原受理已保留；入队尚未确认，不会自动重发。",
      evidence: `codant task evidence ${source.rootTaskId}`,
      mirrors: {
        senderTaskId: source.senderTaskId,
        targetTaskId: source.targetTaskId,
        note: "双方镜像写入失败时仍以根任务原证据为准；不会为补镜像重发消息。",
      },
    };
  }
}
