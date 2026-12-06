import type { WorkerToolExecution } from "./worker-tool-execution.js";
import type { ToolResult } from "./tools.js";
import { toolReadObserverFailure } from "./tool-step.js";

/** Both original Worker loops preserve acquired results before observers/current-lease checks. */
export async function invokeWorkerTool(
  tools: WorkerToolExecution,
  name: string,
  args: string,
  context: Parameters<WorkerToolExecution["executeWithHooksResult"]>[2],
  assertCurrent: () => void,
  activity: ((detail: string) => void) | undefined,
): Promise<ToolResult> {
  activity?.(`${name} 运行中`);
  let outcome: ToolResult;
  try {
    assertCurrent();
    outcome = await tools.executeWithHooksResult(name, args, context);
    if (context.taskCapture !== undefined) {
      context.taskCapture.capture(outcome);
      await context.taskCapture.persist();
    }
    assertCurrent();
  } catch (error) {
    try {
      activity?.(`${name} 完成`);
    } catch (observer) {
      throw toolReadObserverFailure(error, observer);
    }
    throw error;
  }
  activity?.(`${name} 完成`);
  return outcome;
}
