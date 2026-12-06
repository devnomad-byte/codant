import type { NeutralMessage } from "../model/types.js";
import { recordUnsentModelCalls } from "./model-step.js";
import type { PendingModelToolBatch } from "./model-step.js";
import type { McpOutputFailure, McpOutputGuard } from "./mcp-output-guard.js";
import type { WorkerTaskObservation, WorkerTaskOptions } from "./worker-types.js";

type Assistant = Extract<NeutralMessage, { role: "assistant" }>;
export type TaskSearchSettlement = Readonly<{ source: Assistant; callId: string }>;
export type TaskUnsentTool = Readonly<{ source: Assistant; callId: string; name: string }>;

// These links are issued by the original task after a real request/response and are never serialized.
const settlements = new WeakMap<WorkerTaskObservation, readonly TaskSearchSettlement[]>();
const unsentTools = new WeakMap<WorkerTaskObservation, TaskUnsentTool>();

export function recordTaskSearchSettlements(
  observation: WorkerTaskObservation,
  links: readonly TaskSearchSettlement[],
): void {
  if (links.length === 0) return;
  settlements.set(observation, Object.freeze(links.map((link) => Object.freeze({ ...link }))));
}

export function taskSearchSettlements(
  observation: WorkerTaskObservation | undefined,
): readonly TaskSearchSettlement[] {
  return observation === undefined ? [] : (settlements.get(observation) ?? []);
}

export function recordTaskUnsentTool(
  observation: WorkerTaskObservation,
  evidence: TaskUnsentTool,
): void {
  unsentTools.set(observation, Object.freeze({ ...evidence }));
}

export function taskUnsentTool(
  observation: WorkerTaskObservation | undefined,
): TaskUnsentTool | undefined {
  return observation === undefined ? undefined : unsentTools.get(observation);
}

export async function recordTaskOutputFailure(
  error: McpOutputFailure,
  batch: PendingModelToolBatch | undefined,
  guard: McpOutputGuard | undefined,
  history: NeutralMessage[],
  options: Pick<WorkerTaskOptions, "observations" | "persistHistory">,
): Promise<void> {
  if (batch !== undefined && guard !== undefined) {
    const before = history.length;
    const paired = recordUnsentModelCalls(batch, history, error.message, (value) =>
      guard.safeIdentity(value),
    );
    for (const item of paired) {
      if (
        batch.calls.filter((call) => call.callId === item.toolCallId && call.name === item.name)
          .length !== 1
      )
        continue;
      const observation: WorkerTaskObservation = {
        kind: "tool-not-dispatched",
        callId: item.toolCallId,
        name: item.name,
      };
      recordTaskUnsentTool(observation, {
        source: batch.source,
        callId: item.toolCallId,
        name: item.name,
      });
      options.observations?.set(item, observation);
    }
    if (history.length > before) {
      try {
        await options.persistHistory?.();
      } catch (cause) {
        throw new AggregateError([error, cause], "未派发工具事实保存未确认", { cause: error });
      }
    }
  }
  const last = history.at(-1);
  const content = `本轮未完成：${error.message}`;
  if (last?.role !== "system" || last.content !== content) {
    history.push({ role: "system", content });
    await options.persistHistory?.();
  }
}
