/**
 * update_plan 计划工具（DDD30 A 组）：任务步骤清单——模型维护、用户可见。
 * codex plan_tool.rs 同构：{explanation?, plan:[{step, status}]}；
 * 全量替换语义（非增量）；有界解析，多进行中实际收敛到首个。
 */

export type PlanStepStatus = "pending" | "in_progress" | "completed";

export interface PlanItem {
  readonly step: string;
  readonly status: PlanStepStatus;
}

export interface PlanState {
  readonly items: readonly PlanItem[];
  readonly explanation?: string;
}

const STATUSES: readonly PlanStepStatus[] = ["pending", "in_progress", "completed"];
const PLAN_ITEMS = 64;
const PLAN_STEP_BYTES = 512;
const PLAN_EXPLANATION_BYTES = 4 * 1024;
const PLAN_ARGUMENT_BYTES = 20 * 1024;

function exceedsBytes(value: string, limit: number): boolean {
  return value.length > limit || new TextEncoder().encode(value).byteLength > limit;
}

export interface PlanParseResult {
  readonly ok: boolean;
  readonly state?: PlanState;
  readonly error?: string;
}

/** Invalid or oversized input never produces a replacement state. */
export function parsePlanArgs(args: string): PlanParseResult {
  if (exceedsBytes(args, PLAN_ARGUMENT_BYTES)) {
    return {
      ok: false,
      error: "update_plan JSON 参数最多20KiB；请缩短清单与说明。",
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(args) as unknown;
  } catch {
    return {
      ok: false,
      error: "update_plan 需要 JSON 参数（explanation 可选 + plan 数组）",
    };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "update_plan 需要 {explanation?, plan} 对象" };
  }
  const parsed = value as Record<string, unknown>;
  if (Object.keys(parsed).some((key) => key !== "explanation" && key !== "plan")) {
    return { ok: false, error: "update_plan 仅接受 explanation 与 plan 字段" };
  }
  if (!Array.isArray(parsed.plan) || parsed.plan.length === 0) {
    return {
      ok: false,
      error: "update_plan 需要 plan 数组（至少一项；全量重写整个清单）",
    };
  }
  if (parsed.plan.length > PLAN_ITEMS) {
    return { ok: false, error: "plan 最多64项；请合并相关步骤。" };
  }
  if (
    parsed.explanation !== undefined &&
    (typeof parsed.explanation !== "string" ||
      exceedsBytes(parsed.explanation, PLAN_EXPLANATION_BYTES))
  ) {
    return { ok: false, error: "explanation 需为最多4KiB的文本" };
  }
  const items: PlanItem[] = [];
  let firstInProgress = true;
  let extraInProgress = false;
  for (const raw of parsed.plan) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { ok: false, error: "plan 每项需为 {step, status} 对象" };
    }
    const item = raw as Record<string, unknown>;
    if (Object.keys(item).some((key) => key !== "step" && key !== "status")) {
      return { ok: false, error: "plan 每项仅接受 step 与 status 字段" };
    }
    if (typeof item.step !== "string" || item.step.trim().length === 0) {
      return { ok: false, error: "plan 每项 step 需为非空文本" };
    }
    if (exceedsBytes(item.step, PLAN_STEP_BYTES)) {
      return { ok: false, error: "plan 每项 step 最多512 UTF-8字节" };
    }
    if (typeof item.status !== "string" || !STATUSES.includes(item.status as PlanStepStatus)) {
      return { ok: false, error: `status 需为 ${STATUSES.join(" | ")} 之一` };
    }
    let status = item.status as PlanStepStatus;
    if (status === "in_progress") {
      if (firstInProgress) firstInProgress = false;
      else {
        extraInProgress = true;
        status = "pending";
      }
    }
    items.push(Object.freeze({ step: item.step.trim(), status }));
  }
  let explanation =
    typeof parsed.explanation === "string" && parsed.explanation.trim().length > 0
      ? parsed.explanation.trim()
      : undefined;
  if (extraInProgress) {
    explanation =
      explanation === undefined
        ? "多个进行中已收敛为第一个"
        : `${explanation}（注：多个进行中已收敛为第一个）`;
  }
  if (explanation !== undefined && exceedsBytes(explanation, PLAN_EXPLANATION_BYTES)) {
    return { ok: false, error: "归一化后的说明超过4KiB；请缩短 explanation。" };
  }
  return {
    ok: true,
    state: Object.freeze({
      items: Object.freeze(items),
      ...(explanation === undefined ? {} : { explanation }),
    }),
  };
}

const MARK: Record<PlanStepStatus, string> = {
  pending: "☐",
  in_progress: "◐",
  completed: "☑",
};

/** 渲染（工具结果入 history 供模型自查；TUI 清单块同符号）。 */
export function renderPlan(state: PlanState): string {
  const head = state.explanation !== undefined ? `${state.explanation}\n` : "";
  return head + state.items.map((i) => `${MARK[i.status]} ${i.step}`).join("\n");
}

/** 工具描述（何时用/何时不用——业界实测通病靠文案反向约束）。 */
export const UPDATE_PLAN_SPEC = {
  name: "update_plan",
  description:
    "更新任务计划。提供可选说明与步骤列表（每项=步骤文本+状态：pending|in_progress|completed），" +
    "全量重写整个清单（非增量）。同一时刻最多一个步骤 in_progress。\n" +
    "何时用：任务有 3 个及以上明确步骤、或需跨多文件推进时——收到指令后先建全量清单，完成一项立即更新一项。\n" +
    "何时不用：单文件小改、简单问答、纯阅读任务——不要为琐碎任务建计划（浪费上下文）。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      explanation: {
        type: "string",
        maxLength: PLAN_EXPLANATION_BYTES,
        description: "本次计划变更的简短说明（可选，最多4KiB UTF-8）",
      },
      plan: {
        type: "array",
        minItems: 1,
        maxItems: PLAN_ITEMS,
        description: "步骤列表（全量，最多64项；完整JSON参数最多20KiB UTF-8）",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            step: {
              type: "string",
              minLength: 1,
              maxLength: PLAN_STEP_BYTES,
              description: "非空步骤文本（最多512 UTF-8字节）",
            },
            status: {
              type: "string",
              description: "pending | in_progress | completed",
            },
          },
          required: ["step", "status"],
        },
      },
    },
    required: ["plan"],
  },
} as const;
