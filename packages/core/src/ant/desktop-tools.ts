import { z } from "zod";
import { desktopActionRequirement, desktopActionSchema } from "../desktop/action-schema.js";
import type { DesktopTurnTools } from "../desktop/turn.js";
import { assertDesktopToolReceipt } from "../desktop/tool-receipt.js";
import type { ToolSpec } from "../model/types.js";
import type { TaskToolCapture } from "./tool-step.js";
import type { ToolResult } from "./tools.js";

export function isDesktopTool(name: string): boolean {
  return name === "computer_status" || name === "computer_action";
}
/** Diagnostic/hook projection; full typed text and clipboard/tree bodies stay in tool history. */
export function desktopDiagnosticInput(name: string, raw: string): string {
  if (name === "computer_status") return "{}";
  try {
    const action = desktopActionSchema.parse(parse(raw));
    return JSON.stringify({ kind: action.kind, targetId: action.targetId });
  } catch {
    return JSON.stringify({ rejected: "invalidDesktopAction" });
  }
}
export function desktopDiagnosticResult(result: ToolResult): string {
  const receipt = result.desktopReceipt;
  if (receipt === undefined) return JSON.stringify({ isError: result.isError === true });
  assertDesktopToolReceipt(receipt);
  const { target, ...audit } = receipt.audit;
  return JSON.stringify({
    ...audit,
    target: { id: target.id, kind: target.kind, revision: target.revision },
  });
}
export function desktopToolSpecs(): ToolSpec[] {
  return [
    {
      name: "computer_status",
      description: "查询当前用户实际授予本主任务的宿主能力、原目标和期限；不会创建或扩大授权。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "computer_action",
      description:
        "对 computer_status 中的原目标执行明确获准的宿主动作。window/application 仅定向控件操作；全局键鼠仅 desktopInput 授权，剪贴板另需专权。accepted/queued/apiReturned 不表示应用业务已完成；unknown 不得自动重放。截图按原工具图片附件交付。",
      parameters: z.toJSONSchema(desktopActionSchema) as ToolSpec["parameters"],
    },
  ];
}
function parse(raw: string): unknown {
  if (Buffer.byteLength(raw, "utf8") > 16 * 1024) throw new Error("宿主工具参数超过16KiB。");
  return JSON.parse(raw) as unknown;
}
export function preflightDesktopTool(
  name: string,
  raw: string,
  tools: DesktopTurnTools | undefined,
): string | undefined {
  try {
    if (!tools) throw new Error("本轮没有原主任务宿主授权；普通权限模式不能授予宿主访问。");
    const value = parse(raw);
    if (name === "computer_status") {
      z.strictObject({}).parse(value);
      return undefined;
    }
    const action = desktopActionSchema.parse(value);
    const status = tools.status();
    const requirement = desktopActionRequirement(action);
    const target = status.targets.find((target) => target.id === action.targetId);
    if (
      status.state !== "active" ||
      target === undefined ||
      !requirement.kinds.includes(target.kind) ||
      !status.permissions.some(
        (permission) =>
          permission.targetId === target.id && permission.capability === requirement.capability,
      )
    )
      throw new Error("原宿主授权不包含此动作与目标，或已停止。");
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "宿主工具参数或原授权无效。";
  }
}
export async function executeDesktopTool(
  name: string,
  raw: string,
  tools: DesktopTurnTools | undefined,
  capture: TaskToolCapture | undefined,
  signal: AbortSignal | undefined,
): Promise<ToolResult> {
  const reason = preflightDesktopTool(name, raw, tools);
  if (reason !== undefined || tools === undefined)
    return { output: reason ?? "宿主工具未接入。", isError: true };
  if (name === "computer_status") return { output: JSON.stringify(tools.status()) };
  const action = desktopActionSchema.parse(parse(raw));
  if (capture?.invocation === undefined)
    return { output: "宿主动作缺少原工具调用与结果保存者，未执行。", isError: true };
  const receipt = await tools.execute(action, capture.invocation, signal);
  assertDesktopToolReceipt(receipt);
  const reply = receipt.reply;
  const payload = reply?.outcome === "accepted" ? reply.payload : undefined;
  return {
    desktopReceipt: receipt,
    isError: receipt.audit.outcome !== "accepted" || !receipt.audit.resourcesSettled,
    output: JSON.stringify({
      ...receipt.audit,
      ...(reply === undefined || reply.outcome === "accepted" ? {} : { result: reply }),
      ...(payload === undefined
        ? {}
        : {
            result:
              payload.kind === "image"
                ? {
                    kind: "image",
                    mime: payload.mime,
                    width: payload.width,
                    height: payload.height,
                  }
                : payload,
          }),
    }),
  };
}
