import {
  collaboratorListInputSchema,
  collaborationSendInputSchema,
  collaborationReceiptInputSchema,
} from "../context/collaboration-tool-schema.js";
import type { ToolSpec } from "../model/types.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { ToolResult } from "./tools.js";

export interface CollaborationCaller {
  readonly taskId: string;
  readonly agentId: string;
  readonly generation: number;
  readonly execution: ExecutionLease;
  readonly signal: AbortSignal | undefined;
  readonly workspaceRoot: string;
}

/** The host owns typed evidence/results; core never acquires a task-management capability. */
export interface CollaborationBridge {
  targets(input: { cursor?: string }, caller: CollaborationCaller): Promise<unknown>;
  sendMessage(
    input: { targetTaskId: string; requestId: string; content: string },
    caller: CollaborationCaller,
  ): Promise<unknown>;
  receipt(input: { requestId: string }, caller: CollaborationCaller): Promise<unknown>;
}

export function isCollaborationTool(name: string): boolean {
  return name === "list_collaborators" || name === "send_message" || name === "message_receipt";
}

export function collaborationToolSpecs(): ToolSpec[] {
  return [
    {
      name: "list_collaborators",
      description:
        "列出获准通信的直接父、直接子和同级任务，含完整 taskId、关系和邮箱当前是否还有接收空间。发送结果以实际回执为准。返回游标时可继续查询。",
      parameters: {
        type: "object",
        properties: {
          cursor: {
            type: "string",
            maxLength: 512,
            description: "首页省略或传空字符串。续页使用上页返回的 nextCursor。",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "send_message",
      description:
        "向获准 taskId 排队发送不超过 4KiB 的协作数据，不打断或启动任务、不授予用户权限。requestId 必须为 UUID；重查同次发送须复用相同 ID、目标和正文。受理不等于模型收到，请用 message_receipt 查询。",
      parameters: {
        type: "object",
        properties: {
          targetTaskId: { type: "string" },
          requestId: { type: "string", format: "uuid" },
          content: { type: "string" },
        },
        required: ["targetTaskId", "requestId", "content"],
        additionalProperties: false,
      },
    },
    {
      name: "message_receipt",
      description:
        "查询本任务按原 requestId 发送的消息：持久受理、投递、收存和实际模型请求的可见投影。请求采用不代表模型理解或完成工作。",
      parameters: {
        type: "object",
        properties: { requestId: { type: "string", format: "uuid" } },
        required: ["requestId"],
        additionalProperties: false,
      },
    },
  ];
}

export async function executeCollaborationTool(
  name: string,
  args: string,
  bridge: CollaborationBridge,
  caller: CollaborationCaller,
): Promise<ToolResult> {
  let input: unknown;
  try {
    input = JSON.parse(args) as unknown;
  } catch {
    return { output: "错误：协作工具参数必须为合法 JSON。", isError: true };
  }
  if (name === "list_collaborators") {
    const parsed = collaboratorListInputSchema.safeParse(input);
    if (!parsed.success) return invalid();
    const { cursor } = parsed.data;
    const page = cursor ? { cursor } : {};
    return { output: JSON.stringify(await bridge.targets(page, caller)) };
  }
  if (name === "send_message") {
    const parsed = collaborationSendInputSchema.safeParse(input);
    if (!parsed.success) return invalid();
    return { output: JSON.stringify(await bridge.sendMessage(parsed.data, caller)) };
  }
  const parsed = collaborationReceiptInputSchema.safeParse(input);
  if (name !== "message_receipt" || !parsed.success) return invalid();
  return { output: JSON.stringify(await bridge.receipt(parsed.data, caller)) };
}

function invalid(): ToolResult {
  return {
    output:
      "错误：协作参数无效。只接受工具声明字段；requestId 必须为 UUID，正文须非空且不超过 4KiB。",
    isError: true,
  };
}
