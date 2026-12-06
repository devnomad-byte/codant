import type { TaskToolCapture } from "./tool-step.js";
import { toolReadObserverFailure } from "./tool-step.js";
import type { ToolReadOwner } from "./tool-read.js";
import type { ToolResult } from "./tools.js";

/** Actual acquired output and original read-close ownership precede fallible post hooks. */
export class WorkerToolObservations {
  constructor(private readonly deps: { readResources: ToolReadOwner; readScope: object }) {}

  read(result: ToolResult, compactRead = false): ToolResult {
    if (!compactRead && result.readFailure?.kind === "unconfirmed")
      this.deps.readResources.capture(this.deps.readScope, result.readFailure, result.output);
    return result;
  }

  async capture(result: ToolResult, capture: TaskToolCapture): Promise<void> {
    let failure: unknown;
    try {
      this.read(result);
    } catch (error) {
      failure = error;
    }
    try {
      capture.capture(result);
      await capture.persist();
    } catch (storage) {
      throw failure === undefined ? storage : toolReadObserverFailure(failure, storage);
    }
    if (failure !== undefined) throw failure;
  }
}
