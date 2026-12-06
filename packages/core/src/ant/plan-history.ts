import { HistorySource } from "./history-source.js";
import { join, resolve } from "node:path";
import { ConfigError } from "../model/types.js";
import { planFactSchema } from "../context/plan-fact-schema.js";
import type { PlanFact } from "../context/plan-fact-schema.js";
import { planFactDigest, planOwnerKey } from "../context/plan-confirmation.js";
import type { PlanConfirmation, PlanOwner } from "../context/plan-confirmation.js";
import type { ModelViewFiles } from "./model-view.js";
import { historySourceInfo, readHistoryBytes } from "./session-history-source.js";
import { PlanHistoryRecord } from "./plan-history-record.js";

export interface PlanHistoryResult {
  readonly bytes: number;
  readonly unavailable?: string;
  /** Internal source fact only; default callers still receive the original unavailable state. */
  readonly originalMissing?: true;
  readonly confirmed?: PlanFact;
  readonly pending?: PlanFact;
  readonly legacy?: {
    readonly recordId?: string;
    readonly toolCallId: string;
    readonly text: string;
    readonly truncated: boolean;
  };
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Original raw audit only. Closing remains owned by the manager's existing ModelViewFiles. */
export async function readPlanHistory(
  dir: string,
  owner: PlanOwner,
  confirmation: PlanConfirmation | undefined,
  files: ModelViewFiles,
  signal?: AbortSignal,
): Promise<PlanHistoryResult> {
  if (
    !owner.id ||
    owner.id === "." ||
    owner.id === ".." ||
    /[\0/\\:]/u.test(owner.id) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(owner.id)
  )
    throw new ConfigError("计划查询原历史身份无效");
  if (confirmation !== undefined && planOwnerKey(confirmation.owner) !== planOwnerKey(owner))
    throw new ConfigError("计划确认不属于原查询owner");
  const path = join(dir, owner.id + ".jsonl");
  signal?.throwIfAborted();
  let file: HistorySource;
  try {
    file = await HistorySource.open(path, files, signal);
  } catch (cause) {
    if (confirmation === undefined && object(cause)?.code === "ENOENT") {
      const result = {
        bytes: 0,
        unavailable: "原计划轨迹尚不可用；没有宿主确认，未猜测为无计划。",
      };
      return object(cause)?.path === resolve(path) ? { ...result, originalMissing: true } : result;
    }
    throw new ConfigError("原计划轨迹读取未确认，原来源保留", { cause });
  }
  let failure: unknown;
  try {
    const source = await historySourceInfo(file, path),
      size = Number(source.size);
    let offset = 0,
      lineBytes = 0,
      filter = new PlanHistoryRecord();
    let decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let calls: readonly { callId: unknown; name: unknown }[] = [];
    let callOwner: Record<string, unknown> | undefined;
    let confirmed: PlanFact | undefined, pending: PlanFact | undefined;
    let confirmedPosition = -1,
      pendingPosition = -1,
      position = 0;
    let legacy: PlanHistoryResult["legacy"];
    const consume = (): void => {
      position += 1;
      filter.push(decoder.decode());
      const parsed = filter.finish(),
        record = object(parsed.record);
      if (parsed.failure !== undefined) {
        if (parsed.hasPlan)
          throw new ConfigError("原计划事实JSON损坏，原历史保留", { cause: parsed.failure });
        return;
      }
      if (record === undefined) return;
      if (parsed.hasPlan && parsed.overflow)
        throw new ConfigError("原计划相关字段超过解析预算，未裁切为成功计划");
      if (record.role === "assistant") {
        callOwner = {
          taskId: record.taskId,
          rootTaskId: record.rootTaskId,
          agentId: record.agentId,
          generation: record.generation,
        };
        calls = Array.isArray(record.toolCalls)
          ? record.toolCalls
              .map(object)
              .filter((call): call is Record<string, unknown> => call !== undefined)
              .map((call) => ({ callId: call.callId, name: call.name }))
          : [];
      }
      if (!Object.hasOwn(record, "planFact")) {
        if (
          record.role === "tool" &&
          record.name === "update_plan" &&
          typeof record.content === "string"
        )
          legacy = {
            ...(typeof record.recordId === "string" ? { recordId: record.recordId } : {}),
            toolCallId: typeof record.toolCallId === "string" ? record.toolCallId : "",
            text: record.content.slice(
              0,
              /[\ud800-\udbff]/u.test(record.content.slice(1023, 1024)) ? 1023 : 1024,
            ),
            truncated: record.content.length > 1024,
          };
        return;
      }
      const fact = planFactSchema.parse(record.planFact);
      const call = calls.some(
        (item) => item.name === "update_plan" && item.callId === fact.sourceRecord.toolCallId,
      );
      if (
        record.role !== "tool" ||
        record.name !== "update_plan" ||
        typeof record.content !== "string" ||
        record.recordId !== fact.sourceRecord.recordId ||
        record.toolCallId !== fact.sourceRecord.toolCallId ||
        record.compacted === true ||
        !call
      )
        throw new ConfigError("计划事实缺同原工具调用及结果记录，原历史保留");
      if (owner.kind === "task") {
        const envelope = object(record.envelope),
          message = object(record.message);
        const envelopeMessage = object(envelope?.message);
        if (
          record.version !== 1 ||
          record.source !== "worker-task-history" ||
          record.taskId !== owner.id ||
          fact.taskId !== owner.id ||
          record.rootTaskId !== fact.rootTaskId ||
          record.agentId !== fact.agentId ||
          record.generation !== fact.generation ||
          callOwner?.taskId !== owner.id ||
          callOwner.rootTaskId !== fact.rootTaskId ||
          callOwner.agentId !== fact.agentId ||
          callOwner.generation !== fact.generation ||
          envelope?.id !== record.recordId ||
          envelope.source !== "tool" ||
          message?.role !== "tool" ||
          message.name !== "update_plan" ||
          message.toolCallId !== record.toolCallId ||
          message.content !== record.content ||
          envelopeMessage?.role !== "tool" ||
          envelopeMessage.name !== "update_plan" ||
          envelopeMessage.toolCallId !== record.toolCallId ||
          envelopeMessage.content !== record.content
        )
          throw new ConfigError("任务计划原轨迹归属不符，未采用另一来源");
      }
      if (
        confirmation !== undefined &&
        fact.sourceRecord.recordId === confirmation.fact.sourceRecord.recordId
      ) {
        if (confirmed !== undefined || planFactDigest(fact) !== confirmation.factSHA256)
          throw new ConfigError("原计划确认与唯一工具结果不符");
        confirmed = fact;
        confirmedPosition = position;
      } else {
        pending = fact;
        pendingPosition = position;
      }
    };
    while (offset < size) {
      signal?.throwIfAborted();
      const chunk = await readHistoryBytes(file, offset, Math.min(8 * 1024, size - offset));
      offset += chunk.length;
      let start = 0;
      while (start < chunk.length) {
        const lf = chunk.indexOf(10, start),
          end = lf === -1 ? chunk.length : lf;
        const segment = chunk.subarray(start, end);
        lineBytes += segment.length;
        if (lineBytes > 64 * 1024 * 1024)
          throw new ConfigError("原计划单行超过64MiB，未截断为成功记录");
        filter.push(decoder.decode(segment, { stream: true }));
        if (lf === -1) break;
        if (lineBytes > 0) consume();
        filter = new PlanHistoryRecord();
        decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        lineBytes = 0;
        start = lf + 1;
      }
    }
    if (lineBytes > 0) consume();
    const current = await historySourceInfo(file, path);
    if (
      current.dev !== source.dev ||
      current.ino !== source.ino ||
      current.size < source.size ||
      (current.size === source.size &&
        (current.mtimeNs !== source.mtimeNs || current.ctimeNs !== source.ctimeNs))
    )
      throw new ConfigError("计划查询原历史来源已变化，请重新查询；业务追加未暂停");
    if (confirmation !== undefined && confirmed === undefined)
      throw new ConfigError("原宿主计划确认没有对应工具结果，原历史保留");
    return {
      bytes: size,
      ...(confirmed === undefined ? {} : { confirmed }),
      ...(pending === undefined || pendingPosition < confirmedPosition ? {} : { pending }),
      ...(legacy === undefined ? {} : { legacy }),
    };
  } catch (cause) {
    failure = cause;
    throw cause;
  } finally {
    try {
      await file.close();
    } catch (close) {
      throw new ConfigError("计划查询原历史关闭未确认，原owner保留", {
        cause:
          failure === undefined
            ? close
            : new AggregateError([failure, close], "计划读取与关闭均失败", { cause: failure }),
      });
    }
  }
}
