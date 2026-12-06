import {
  taskPlanParamsSchema,
  taskPlanResponseSchema,
  type TaskPlanParams,
  type TaskPlanResponse,
} from "./task-plan-protocol.js";
import {
  sessionPlanParamsSchema,
  sessionPlanResponseSchema,
  type SessionPlanParams,
  type SessionPlanResponse,
} from "./session-plan-protocol.js";
import {
  taskObserveParamsSchema,
  taskObserveResponseSchema,
  taskUnobserveResponseSchema,
  type TaskObserveParams,
  type TaskObserveResponse,
} from "./task-observe-protocol.js";

export interface PlanClientConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
  readonly supportsTaskPlan: boolean;
  readonly supportsSessionPlan: boolean;
  readonly supportsTaskObservation: boolean;
}
export interface PlanClient {
  readonly supportsTaskPlan: boolean;
  readonly supportsSessionPlan: boolean;
  readonly supportsTaskObservation: boolean;
  task(params: TaskPlanParams): Promise<TaskPlanResponse>;
  session(params: SessionPlanParams): Promise<SessionPlanResponse>;
  observe(params: TaskObserveParams): Promise<TaskObserveResponse>;
  unobserve(
    params: TaskObserveParams,
  ): Promise<ReturnType<typeof taskUnobserveResponseSchema.parse>>;
}
type PlanResult = TaskPlanResponse | SessionPlanResponse;
interface IssuedPlanCursor {
  readonly method: "task/plan" | "session/plan";
  readonly owner: string;
  readonly throughSeq: number;
  readonly fingerprint: string;
  readonly factSHA256: string;
}

/** A read/observer belongs to one negotiated connection; its cursor is never silently recaptured. */
export function createPlanClient(connection: PlanClientConnection): PlanClient {
  const cursors = new Map<string, IssuedPlanCursor>();
  const current = (): void => {
    if (!connection.isCurrent()) throw new Error("计划查询连接已变化，请保留原来源并重新读取。");
  };
  const read = async (
    method: string,
    input: Record<string, unknown>,
    supported: boolean,
  ): Promise<unknown> => {
    if (!supported) throw new Error("该计划能力需要新版daemon，请升级并重新连接。");
    current();
    const raw = await connection.call(method, input, 30_000);
    current();
    if (new TextEncoder().encode(JSON.stringify(raw)).byteLength > 32 * 1024)
      throw new Error("计划查询页超过32KiB，本页未显示。");
    return raw;
  };
  const page = async (
    method: "task/plan" | "session/plan",
    input: TaskPlanParams | SessionPlanParams,
    supported: boolean,
    parse: (value: unknown) => PlanResult,
  ): Promise<PlanResult> => {
    const owner = "taskId" in input ? input.taskId : input.sessionId;
    const previous = input.cursor === undefined ? undefined : cursors.get(input.cursor);
    if (
      input.cursor !== undefined &&
      (previous === undefined || previous.method !== method || previous.owner !== owner)
    )
      throw new Error("计划游标不属于当前连接与来源，请重新读取第一页。");
    const result = parse(await read(method, input, supported));
    if (result.status === "unsupported") return result;
    const resultOwner = "sessionId" in result ? result.sessionId : result.taskId;
    if (resultOwner !== owner) throw new Error("计划回执来源不符，本页未显示。");
    if (result.status === "found") {
      for (const identity of [result.confirmed?.identity, result.pending?.identity]) {
        if (identity === undefined) continue;
        if (
          ("taskId" in result &&
            result.taskId !== undefined &&
            identity.taskId !== result.taskId) ||
          ("rootTaskId" in result &&
            result.rootTaskId !== undefined &&
            identity.rootTaskId !== result.rootTaskId)
        )
          throw new Error("计划事实不属于回执的原任务与根，本页未显示。");
      }
    }
    if (
      previous !== undefined &&
      (result.throughSeq !== previous.throughSeq ||
        result.fingerprint !== previous.fingerprint ||
        result.status !== "found" ||
        result.confirmed?.factSHA256 !== previous.factSHA256)
    )
      throw new Error("计划分页的原水位或事实已变化，本页未显示。");
    if (result.status === "found" && result.confirmed?.nextCursor !== undefined) {
      const next = result.confirmed.nextCursor;
      const known = cursors.get(next);
      if (
        next === input.cursor ||
        (known !== undefined &&
          (known.method !== method ||
            known.owner !== owner ||
            known.throughSeq !== result.throughSeq ||
            known.fingerprint !== result.fingerprint ||
            known.factSHA256 !== result.confirmed.factSHA256))
      )
        throw new Error("计划分页游标来源不符，本页未显示。");
      if (cursors.size >= 128) {
        const oldest = cursors.keys().next().value;
        if (oldest !== undefined) cursors.delete(oldest);
      }
      cursors.set(next, {
        method,
        owner,
        throughSeq: result.throughSeq,
        fingerprint: result.fingerprint,
        factSHA256: result.confirmed.factSHA256,
      });
    }
    return result;
  };
  return {
    get supportsTaskPlan() {
      return connection.supportsTaskPlan && connection.isCurrent();
    },
    get supportsSessionPlan() {
      return connection.supportsSessionPlan && connection.isCurrent();
    },
    get supportsTaskObservation() {
      return connection.supportsTaskObservation && connection.isCurrent();
    },
    async task(params) {
      const input = taskPlanParamsSchema.parse(params);
      return taskPlanResponseSchema.parse(
        await page("task/plan", input, connection.supportsTaskPlan, taskPlanResponseSchema.parse),
      );
    },
    async session(params) {
      const input = sessionPlanParamsSchema.parse(params);
      return sessionPlanResponseSchema.parse(
        await page(
          "session/plan",
          input,
          connection.supportsSessionPlan,
          sessionPlanResponseSchema.parse,
        ),
      );
    },
    async observe(params) {
      const input = taskObserveParamsSchema.parse(params);
      const result = taskObserveResponseSchema.parse(
        await read("task/observe", input, connection.supportsTaskObservation),
      );
      if (result.taskId !== input.taskId) throw new Error("任务观察回执来源不符。");
      return result;
    },
    async unobserve(params) {
      const input = taskObserveParamsSchema.parse(params);
      const result = taskUnobserveResponseSchema.parse(
        await read("task/unobserve", input, connection.supportsTaskObservation),
      );
      if (result.taskId !== input.taskId) throw new Error("任务观察释放回执来源不符。");
      return result;
    },
  };
}
