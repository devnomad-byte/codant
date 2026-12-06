import type { ModelClient, ModelTargetIdentity } from "../model/client.js";
import { estimateText, ITEM_LIMIT } from "../context/estimate.js";
import type { MemoryUsagePhase } from "../context/memory-usage-schema.js";
import type { MemoryJobControl } from "./scheduler.js";
import { MemoryModelResponseError } from "./model-response-error.js";

/** A successful return has confirmed a stop response with no observed tool calls. */
export type MemoryModelCaller = (
  system: string,
  user: string,
  job?: MemoryJobControl,
  taskId?: string,
  phase?: MemoryUsagePhase,
  target?: ModelTargetIdentity,
) => Promise<string>;

export function createMemoryModelCaller(deps: {
  client: ModelClient;
  alias: string | undefined;
  signalFor(job?: MemoryJobControl): AbortSignal | undefined;
  guard(job?: MemoryJobControl): void;
}): MemoryModelCaller {
  return (system, user, job, taskId, phase = "extract", target) =>
    completeMemoryModel({
      client: deps.client,
      alias: deps.alias,
      system,
      user,
      job,
      taskId,
      phase,
      ...(target === undefined ? {} : { expectedTarget: target }),
      signal: deps.signalFor(job),
      guard: () => deps.guard(job),
    });
}

/** The original pipeline's guarded call; background attribution never opens a user budget. */
export async function completeMemoryModel(input: {
  client: ModelClient;
  alias: string | undefined;
  system: string;
  user: string;
  job: MemoryJobControl | undefined;
  taskId: string | undefined;
  phase: MemoryUsagePhase;
  expectedTarget?: ModelTargetIdentity;
  signal: AbortSignal | undefined;
  guard(): void;
}): Promise<string> {
  const { job, taskId } = input;
  input.guard();
  const context = job?.taskContext ?? (taskId === undefined ? {} : { taskId });
  const accounting = job?.usage?.request(input.phase, {
    ...(job.expectedWatermark === undefined ? {} : { sourceVersion: job.expectedWatermark }),
    ...context,
  });
  const bound = await input.client.bind(
    input.alias,
    undefined,
    { purpose: "memory", ...context },
    accounting,
    input.expectedTarget,
  );
  input.guard();
  if (input.phase === "consolidate") {
    const system = estimateText(input.system),
      user = estimateText(input.user);
    const output =
      bound.maxOutputTokens ??
      (bound.wire === "anthropic-messages"
        ? 8192
        : Math.min(4096, Math.floor(bound.contextWindow / 4)));
    if (
      !Number.isFinite(bound.contextWindow) ||
      !Number.isInteger(output) ||
      output <= 0 ||
      system > ITEM_LIMIT ||
      user > ITEM_LIMIT ||
      system + user + output + 16 > bound.contextWindow
    )
      throw new Error("记忆巩固请求超过模型上下文预算；未发送或登记已处理");
  }
  const result = await input.client.adapterFor(bound).complete(bound, {
    messages: [
      { role: "system", content: input.system },
      { role: "user", content: input.user },
    ],
    tools: [],
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  input.guard();
  if (result.finishReason !== "stop" || result.toolCalls.length > 0)
    throw new MemoryModelResponseError(
      input.phase,
      result.finishReason,
      result.toolCalls.length > 0,
    );
  return result.text;
}
