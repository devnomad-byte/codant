import type { TaskExecutor } from "./connection-types.js";
import {
  HUNT_PROTOCOL_VERSION,
  huntSubmitParamsSchema,
  huntSubmitCeilingParamsSchema,
} from "./hunt-protocol.js";
import { DAILY_PROTOCOL_VERSION, taskSubmitParamsSchema } from "./protocol.js";
import { hasPermissionCeiling } from "./permission-ceiling-protocol.js";
import type { HuntSubmitCeilingParams } from "./hunt-protocol.js";

/** Submit through the original approval/drain owner, selecting the exact negotiated contract. */
export class TaskSubmissionRequests {
  constructor(
    private readonly deps: {
      readonly protocolVersion: string;
      readonly permissionCeilingEnabled?: boolean;
      readonly taskExecutor: TaskExecutor | undefined;
      run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
      send(value: unknown): boolean;
      onAccepted?(receipt: { taskId: string; rootTaskId: string }): void;
      fail(id: string, code: number, message: string): void;
      failOperation(id: string, error: unknown): void;
    },
  ) {}

  get huntPlanSupported(): boolean {
    return typeof this.deps.taskExecutor?.submitHunt === "function";
  }

  get permissionCeilingSupported(): boolean {
    return (
      this.deps.protocolVersion === DAILY_PROTOCOL_VERSION &&
      this.huntPlanSupported &&
      this.deps.taskExecutor?.supportsPermissionCeiling === true
    );
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (method !== "task/submit") return false;
    const executor = this.deps.taskExecutor;
    const capped = hasPermissionCeiling(params);
    if (
      capped &&
      (!this.deps.permissionCeilingEnabled ||
        !this.permissionCeilingSupported ||
        (params as { readonly permissionCeiling?: unknown }).permissionCeiling === undefined)
    ) {
      this.deps.fail(id, -32602, "原连接未协商完整显式执行上限，围猎尚未提交。");
      return true;
    }
    if ([HUNT_PROTOCOL_VERSION, DAILY_PROTOCOL_VERSION].includes(this.deps.protocolVersion)) {
      const parsed = (capped ? huntSubmitCeilingParamsSchema : huntSubmitParamsSchema).safeParse(
        params,
      );
      if (!parsed.success)
        this.deps.fail(
          id,
          -32602,
          "Invalid hunt params; use real:true and a valid complete hunt selection",
        );
      else if (executor?.submitHunt === undefined)
        this.deps.fail(id, -32012, "围猎计划执行未装配；请升级daemon，任务未受理");
      else {
        const input: HuntSubmitCeilingParams = parsed.data;
        const { permissionCeiling, ...original } = input;
        const originalInput = huntSubmitParamsSchema.parse(original);
        const submitHunt = executor.submitHunt.bind(executor);
        this.deps.run(
          async () => {
            const receipt = await (permissionCeiling === undefined
              ? submitHunt(originalInput)
              : submitHunt(originalInput, permissionCeiling));
            try {
              this.deps.onAccepted?.(receipt);
            } catch {
              /* Observation cannot replace acceptance. */
            }
            this.deps.send({ jsonrpc: "2.0", id, result: receipt });
          },
          (error) => this.deps.failOperation(id, error),
        );
      }
      return true;
    }
    const input = taskSubmitParamsSchema.safeParse(params);
    if (!input.success) this.deps.fail(id, -32602, "Invalid params");
    else if (input.data.real !== true || input.data.mockScenario !== undefined)
      this.deps.fail(
        id,
        -32602,
        "Simulated task submission is retired; use real:true without mockScenario",
      );
    else if (executor === undefined)
      this.deps.fail(
        id,
        -32012,
        "Task execution unavailable: durable storage, execution fences, verification, dispatch, online approval and daemon lifecycle must be wired before enabling the executor",
      );
    else {
      const params = {
        title: input.data.title,
        ...(input.data.acceptance === undefined ? {} : { acceptance: input.data.acceptance }),
        ...(input.data.cwd === undefined ? {} : { cwd: input.data.cwd }),
      };
      this.deps.run(
        async () => {
          const receipt = await executor.submit(params);
          try {
            this.deps.onAccepted?.(receipt);
          } catch {
            /* Observation cannot replace acceptance. */
          }
          this.deps.send({ jsonrpc: "2.0", id, result: receipt });
        },
        (error) => this.deps.failOperation(id, error),
      );
    }
    return true;
  }
}
