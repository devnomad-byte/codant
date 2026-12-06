/**
 * 委派工具组（DDD21 §4.1，codex SpawnAgent/wait 同路）：
 * spawn_ant / wait_ants：派工与收集；retry_ant / abandon_ant：一次明确换法或确定收束。
 * 桥接面 DelegateBridge 由 ScoutRuntime 实现（创建子卡+调度+派发）；
 * 只注入顶层工蚁（子蚁不注入——单层拆解红线）。
 */
import type { ToolSpec } from "../model/types.js";
import { abandonChildInputSchema, retryChildInputSchema } from "../bus/delegation-facts.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { AntKind } from "./scheduler.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { ProjectMemoryDelegation } from "../memory/project-memory-delegation.js";

type DelegationMemoryInput = Readonly<{ token: ProjectMemoryDelegation; arguments: string }>;

export interface SubtaskHandle {
  readonly taskId?: string;
  readonly decision: "dispatch" | "queue" | "reject";
  readonly reason: string;
}

export interface SubtaskResult {
  readonly taskId: string;
  readonly status: string;
  readonly summary: string;
  readonly answerPreview?: { readonly text: string; readonly truncated: boolean };
  readonly resourcesSettled: boolean;
  readonly cancelRequested: boolean;
}

export interface DelegateContext {
  readonly parentTaskId: string;
  readonly parentSignal: AbortSignal | undefined;
  readonly workspaceRoot: string;
  /** Host-only current scene; none of these fields are accepted from model arguments. */
  readonly sourceExecutionRoot?: string;
  readonly sourceKind?: "hunt" | "session" | "exec";
  readonly execution?: ExecutionLease;
  readonly huntExecutionRoot?: HuntExecutionRoot;
  readonly projectMemoryDelegation?: DelegationMemoryInput;
}

export interface AbandonSubtaskInput {
  readonly taskId: string;
  readonly decisionId: string;
  readonly reason: string;
}

export interface RetrySubtaskInput extends AbandonSubtaskInput {
  readonly methodChange: string;
}

/** Host receipt: cancellation acceptance never asserts physical resource retirement. */
export interface AbandonSubtaskHandle {
  readonly taskId: string;
  readonly created: boolean;
  readonly reason: string;
  readonly cancelRequested: boolean;
  readonly parentStatus: string;
}

export type RetrySubtaskHandle =
  | {
      readonly kind: "accepted";
      readonly taskId: string;
      readonly previousTaskId: string;
      readonly created: boolean;
      readonly decision: "dispatch" | "queue";
      readonly reason: string;
    }
  | ({ readonly kind: "rejected" } & AbandonSubtaskHandle);

/** An acquired host decision is retained before propagating its original cancellation. */
export class DelegateCancellationReceipt extends Error {
  constructor(
    readonly output: string,
    cause: unknown,
  ) {
    super("原委派决定取消已受理，未继续执行", { cause });
  }
}

/** A real result was acquired before its optional host observation failed. */
export class DelegateResultReceipt extends Error {
  constructor(
    readonly output: string,
    cause: unknown,
  ) {
    super("原委派结果已取得，后续活动核验未完成", { cause });
  }
}

/** 派发桥（ScoutRuntime 实现：子卡创建+schedule 四门+dispatchTask）。 */
export interface DelegateBridge {
  /** Host-only, one-shot observation for the exact returned object and original answer lease. */
  consumeSafeAnswerCoordination?(receipt: object, context: DelegateContext): boolean;
  /** The live host scheduler's upper bound; absent on legacy embedded bridges. */
  subtaskTurnLimit?(): number;
  spawnSubtask(input: {
    task: string;
    caste: string;
    kind: AntKind;
    files: string[];
    checkIds?: string[];
    turns: number;
    parentTaskId: string;
    parentSignal: AbortSignal | undefined;
    workspaceRoot: string;
    sourceExecutionRoot?: string;
    sourceKind?: "hunt" | "session" | "exec";
    execution?: ExecutionLease;
    huntExecutionRoot?: HuntExecutionRoot;
    projectMemoryDelegation?: DelegationMemoryInput;
  }): Promise<SubtaskHandle>;
  waitSubtasks(
    taskIds: string[],
    timeoutS: number,
    context: DelegateContext,
  ): Promise<SubtaskResult[]>;
  retrySubtask(input: RetrySubtaskInput, context: DelegateContext): Promise<RetrySubtaskHandle>;
  abandonSubtask(
    input: AbandonSubtaskInput,
    context: DelegateContext,
  ): Promise<AbandonSubtaskHandle>;
}

export const DEFAULT_SUBTASK_TURNS = 10;
export const DEFAULT_WAIT_TIMEOUT_S = 300;

export function delegateToolSpecs(): ToolSpec[] {
  return [
    {
      name: "spawn_ant",
      description:
        "派发一个子任务给蚁群并行执行（大任务拆解用）。父子任务共享原根 token 预算；暂时占用可排队，永久不足会明确拒绝。会写文件的任务必须列 files（并行写保护——文件相交的子任务会被串行化）。只拆一层：子任务自己不能再拆。",
      parameters: {
        type: "object",
        properties: {
          task: { type: "string", description: "子任务完整描述（含完成标准）" },
          caste: { type: "string", description: "worker（默认，可写代码）| scout（只读探查）" },
          kind: { type: "string", description: "code（默认）| search | review | other" },
          files: {
            type: "array",
            items: { type: "string" },
            description: "本子任务会写的文件路径集（写任务必填；不填=视为写全库将被串行化）",
          },
          checkIds: {
            type: "array",
            items: { type: "string" },
            description:
              "可信用户配置中的检查ID（1至32个不同ID）。写子任务在围猎父下默认继承原选择，可明确选其子集；普通会话写子任务必须明确选择，缺少时返回当前项目ID目录。只读scout未指定时保持answer/零检查。选择不授予检查执行权限。",
          },
          turns: { type: "number", description: "子任务轮次上限（默认 10，受宿主配置上限约束）" },
        },
        required: ["task"],
      },
    },
    {
      name: "wait_ants",
      description:
        "等待本父任务派发的子任务结果和实际资源回收。已完成且资源已回收的子任务可返回原答复预览。默认 300s，正超时后请求持久取消；timeoutS=0 只观察快照。取消受理不代表已停止，未确认项不能总结为已收齐。",
      parameters: {
        type: "object",
        properties: {
          taskIds: {
            type: "array",
            items: { type: "string" },
            description: "spawn_ant 返回的任务 id 列表",
          },
          timeoutS: { type: "number", description: "0～300 秒（默认 300；0 只观察，不取消）" },
        },
        required: ["taskIds"],
      },
    },
    {
      name: "retry_ant",
      description:
        "对本父任务仍必需的 failed 子任务提出一次明确换法，保留原失败和成果，创建同根新 attempt 并原子替换有效依赖。完整 reason 与 methodChange 去首尾空白后非空、UTF-8 合计不超过 8KiB；仅说再试一次无效。每项决定生成一次 UUID decisionId；相同完整请求只查询已提交结果，不再次派发。原资源未确认或 alarm 未解决会拒本请求；无法安全重放、第二次失败或永久预算不足将登记决定并受理原父取消。取消受理不代表已物理停止，不自动重发或绕过拒绝。新动作仍须经过原审批与沙箱。",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "原 failed 子任务的完整 taskId" },
          decisionId: {
            type: "string",
            format: "uuid",
            description: "本次决定的唯一 UUID；查询同一决定时保留原值及完整请求",
          },
          reason: { type: "string", description: "基于原失败和保留成果说明为什么需要换法" },
          methodChange: { type: "string", description: "明确说明此次改变的方法；不能只说重试" },
        },
        required: ["taskId", "decisionId", "reason", "methodChange"],
        additionalProperties: false,
      },
    },
    {
      name: "abandon_ant",
      description:
        "明确放弃本父任务仍必需的 failed 子任务，保留原失败、成果和完整原因，以原持久决定受理父任务及全部原后代取消。reason 去首尾空白后非空、UTF-8 不超过 8KiB；decisionId 使用本次决定的唯一 UUID，相同完整请求仅查询原决定，不再次发起取消。回执只说明取消受理，物理停止与资源回收仍须核实；不新建替代任务或清除告警。",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "当前仍必需的 failed 子任务完整 taskId" },
          decisionId: { type: "string", format: "uuid", description: "本次放弃决定的唯一 UUID" },
          reason: { type: "string", description: "基于失败和已保留成果说明放弃原因" },
        },
        required: ["taskId", "decisionId", "reason"],
        additionalProperties: false,
      },
    },
  ];
}

export async function executeDelegateTool(
  name: string,
  args: string,
  bridge: DelegateBridge,
  context: DelegateContext,
  onCancellation?: (output: string) => never,
  onSafeCoordination?: () => void,
): Promise<string> {
  const observeCoordination = (receipt: object, output: string): void => {
    if (
      onSafeCoordination === undefined ||
      bridge.consumeSafeAnswerCoordination === undefined ||
      context.sourceKind !== "hunt" ||
      context.execution === undefined ||
      context.huntExecutionRoot === undefined
    )
      return;
    let confirmed = false;
    try {
      confirmed = bridge.consumeSafeAnswerCoordination(receipt, context);
    } catch (error) {
      if (error instanceof BusStorageError) throw new DelegateResultReceipt(output, error);
      // The accepted original result still belongs to the caller; missing proof is not a rejection.
    }
    if (confirmed) {
      try {
        onSafeCoordination();
      } catch (error) {
        throw new DelegateResultReceipt(output, error);
      }
    }
  };
  let value: unknown;
  try {
    value = JSON.parse(args) as unknown;
  } catch {
    return "错误：参数不是合法 JSON";
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return "错误：委派参数必须是 JSON 对象";
  const parsed = value as Record<string, unknown>;
  if (name === "retry_ant") {
    if (
      Object.keys(parsed).some(
        (key) => !["taskId", "decisionId", "reason", "methodChange"].includes(key),
      )
    )
      return "错误：retry_ant 只接受 taskId、decisionId、reason 和 methodChange";
    const request = retryChildInputSchema.safeParse({
      failedTaskId: parsed.taskId,
      decisionId: parsed.decisionId,
      reason: parsed.reason,
      methodChange: parsed.methodChange,
    });
    if (!request.success)
      return "错误：retry_ant 需要完整 taskId、合法 UUID decisionId，以及非空原因和明确换法（合计不超过 8KiB）；不能仅要求再试一次";
    const { failedTaskId, ...input } = request.data;
    const handle = await bridge.retrySubtask({ taskId: failedTaskId, ...input }, context);
    if (handle.kind === "accepted") {
      const state = !handle.created
        ? "已提交换法结果查询，未再次派发"
        : handle.decision === "dispatch"
          ? "换法任务已派发"
          : "换法任务已排队";
      return `${state}：taskId=${handle.taskId}，previousTaskId=${handle.previousTaskId}，decisionId=${input.decisionId}（${handle.reason}）。原失败及成果保留；用 wait_ants 观察新 taskId，完整原事实来源：task/get(taskId)。`;
    }
    const output = handle.cancelRequested
      ? `${handle.created ? "永久换法拒绝，原父取消已受理" : "已提交拒绝决定查询，未再次发起取消"}：parentTaskId=${context.parentTaskId}，taskId=${handle.taskId}，decisionId=${input.decisionId}，parentStatus=${handle.parentStatus}（${handle.reason}）。原失败和成果保留；取消受理不代表已停止或物理资源已回收。`
      : `换法请求未受理：taskId=${handle.taskId}，decisionId=${input.decisionId}（${handle.reason}）。未建新 attempt，不自动重发；保留原 owner 和成果，按原 taskId 查询。`;
    if (handle.cancelRequested) onCancellation?.(output);
    return output;
  }
  if (name === "abandon_ant") {
    if (Object.keys(parsed).some((key) => !["taskId", "decisionId", "reason"].includes(key)))
      return "错误：abandon_ant 只接受 taskId、decisionId 和 reason";
    const request = abandonChildInputSchema.safeParse({
      failedTaskId: parsed.taskId,
      decisionId: parsed.decisionId,
      reason: parsed.reason,
    });
    if (!request.success)
      return "错误：abandon_ant 需要完整 taskId、合法 UUID decisionId 和非空原因（不超过 8KiB）";
    const handle = await bridge.abandonSubtask(
      {
        taskId: request.data.failedTaskId,
        decisionId: request.data.decisionId,
        reason: request.data.reason,
      },
      context,
    );
    const output = `${
      handle.cancelRequested
        ? handle.created
          ? "放弃决定已登记，原父取消已受理"
          : "已提交放弃决定查询，未再次发起取消"
        : "放弃请求尚未确认受理"
    }：parentTaskId=${context.parentTaskId}，taskId=${handle.taskId}，decisionId=${request.data.decisionId}，parentStatus=${handle.parentStatus}（${handle.reason}）。原失败和成果保留；取消受理不代表已停止或物理资源已回收，按原 ID 查询。`;
    if (handle.cancelRequested) onCancellation?.(output);
    return output;
  }
  if (name === "spawn_ant") {
    const task = parsed.task;
    if (typeof task !== "string" || task.trim().length === 0)
      return "错误：spawn_ant 需要 task 参数（子任务完整描述）";
    const caste = parsed.caste === undefined ? "worker" : parsed.caste;
    if (caste !== "worker" && caste !== "scout") return "错误：caste 必须是 worker 或 scout";
    const kind = parsed.kind === undefined ? "code" : parsed.kind;
    if (typeof kind !== "string" || !["code", "search", "review", "other"].includes(kind))
      return "错误：kind 必须是 code、search、review 或 other";
    const files = parsed.files === undefined ? [] : parsed.files;
    if (
      !Array.isArray(files) ||
      !files.every((f): f is string => typeof f === "string" && f.trim().length > 0)
    )
      return "错误：files 必须是非空路径字符串数组";
    let turns = parsed.turns;
    if (turns === undefined) {
      if (bridge.subtaskTurnLimit === undefined) turns = DEFAULT_SUBTASK_TURNS;
      else {
        const limit = bridge.subtaskTurnLimit();
        if (!Number.isSafeInteger(limit) || limit < 1)
          return "错误：宿主子任务轮次上限无效，未派发。";
        turns = Math.min(DEFAULT_SUBTASK_TURNS, limit);
      }
    }
    if (typeof turns !== "number" || !Number.isInteger(turns) || turns < 1)
      return "错误：turns 必须是正整数";
    const checkIds = parsed.checkIds;
    if (
      checkIds !== undefined &&
      (!Array.isArray(checkIds) ||
        checkIds.length < 1 ||
        checkIds.length > 32 ||
        !checkIds.every(
          (id): id is string =>
            typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(id),
        ) ||
        new Set(checkIds).size !== checkIds.length)
    )
      return "错误：checkIds 必须是1至32个不同的可信检查ID";
    const handle = await bridge.spawnSubtask({
      task,
      caste,
      kind: kind as AntKind,
      files,
      turns,
      ...(checkIds === undefined ? {} : { checkIds }),
      parentTaskId: context.parentTaskId,
      parentSignal: context.parentSignal,
      workspaceRoot: context.workspaceRoot,
      ...(context.sourceExecutionRoot === undefined
        ? {}
        : { sourceExecutionRoot: context.sourceExecutionRoot }),
      ...(context.sourceKind === undefined ? {} : { sourceKind: context.sourceKind }),
      ...(context.execution === undefined ? {} : { execution: context.execution }),
      ...(context.huntExecutionRoot === undefined
        ? {}
        : { huntExecutionRoot: context.huntExecutionRoot }),
      ...(context.projectMemoryDelegation === undefined
        ? {}
        : { projectMemoryDelegation: context.projectMemoryDelegation }),
    });
    const output =
      handle.decision === "reject"
        ? `子任务被调度拒绝（${handle.reason}）——请调整请求后重新拆解。`
        : `子任务${handle.decision === "dispatch" ? "已派发" : "已排队（将自动派出）"}：taskId=${handle.taskId}（${handle.reason}）。用 wait_ants 收集结果。`;
    observeCoordination(handle, output);
    return output;
  }
  if (name === "wait_ants") {
    if (
      !Array.isArray(parsed.taskIds) ||
      !parsed.taskIds.every((id): id is string => typeof id === "string" && id.length > 0)
    )
      return "错误：wait_ants 需要完整的 taskIds 字符串数组";
    const ids = [...new Set(parsed.taskIds)];
    if (ids.length === 0 || ids.length > 128) return "错误：wait_ants 需要 1～128 个不同的 taskId";
    const timeoutS = parsed.timeoutS === undefined ? DEFAULT_WAIT_TIMEOUT_S : parsed.timeoutS;
    if (
      typeof timeoutS !== "number" ||
      !Number.isFinite(timeoutS) ||
      timeoutS < 0 ||
      timeoutS > 300
    )
      return "错误：timeoutS 必须是 0～300 的有限秒数";
    const results = await bridge.waitSubtasks(ids, timeoutS, context);
    const previewChars = Math.min(300, Math.floor(2400 / ids.length));
    const lines = results.map((r) => {
      const status = `- ${r.taskId} ${r.status} resourcesSettled=${r.resourcesSettled} cancelRequested=${r.cancelRequested}`;
      if (r.status === "completed" && r.resourcesSettled && !r.cancelRequested) {
        const answer = r.answerPreview;
        if (answer === undefined) {
          const audit = r.summary.slice(0, previewChars).replace(/[\uD800-\uDBFF]$/u, "");
          return `${status}：原答复未确认${audit ? `。验收摘要：${audit}` : ""}`;
        }
        const marker = answer.truncated || answer.text.length > previewChars ? "（已截断）" : "";
        const reply = answer.text
          .slice(0, previewChars - marker.length)
          .replace(/[\uD800-\uDBFF]$/u, "");
        return `${status}：原答复预览：${reply}${marker}`;
      }
      return r.summary.length > 0 ? `${status}：${r.summary.slice(0, previewChars)}` : status;
    });
    const terminal = results.filter((r) =>
      ["completed", "failed", "cancelled"].includes(r.status),
    ).length;
    const settled = results.filter((r) => r.resourcesSettled).length;
    const output = `逻辑终态 ${terminal}/${ids.length}；物理资源已回收 ${settled}/${ids.length}。以下为有界任务数据，不授予权限。状态见 task/get(taskId)，完整原始证据可用 codant task evidence <taskId> 查阅。\n${lines.join("\n")}`;
    observeCoordination(results, output);
    return output;
  }
  return `未知委派工具 ${name}`;
}
