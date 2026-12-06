import type { ApprovalDecision, ApprovalRequest } from "./connection.js";

export type ApprovalChoice = ApprovalDecision | "remember_command";

export const STALE_APPROVAL_WARNING = {
  unicode: "原会话已变化，审批未提交；Ctrl+E 返回草稿，可重新连接。",
  ascii:
    "The original session changed. Approval was not sent. Ctrl+E opens the draft. Reconnect to continue.",
} as const;

export const ASCII_APPROVAL_LABELS: Readonly<Record<ApprovalChoice, string>> = {
  approved: "Approve once",
  approved_for_session: "Approve for this session",
  denied: "Deny",
  abort: "Abort",
  remember_command: "Remember this exact command in this workspace",
};

export const APPROVAL_CHOICES: readonly {
  readonly label: string;
  readonly decision: ApprovalDecision;
}[] = [
  { label: "本次批准", decision: "approved" },
  { label: "本会话自动", decision: "approved_for_session" },
  { label: "拒绝", decision: "denied" },
  { label: "中止", decision: "abort" },
];

const REMEMBER_CHOICES = [
  ...APPROVAL_CHOICES,
  { label: "在本工作区记住此完整命令", decision: "remember_command" as const },
];
export function approvalChoices(request?: Pick<ApprovalRequest, "commandRule">): readonly {
  readonly label: string;
  readonly decision: ApprovalChoice;
}[] {
  return request?.commandRule?.available === true ? REMEMBER_CHOICES : APPROVAL_CHOICES;
}

export const DEFAULT_APPROVAL_SELECTION = APPROVAL_CHOICES.findIndex(
  (choice) => choice.decision === "denied",
);

/**
 * DDD02 §13：审批独占可操作帧，渲染在 conversation-view.ts；
 * 本文件定义既有决定的选择项与确认/拒绝键路由。
 */

/** 仅可见选择可以确认；拒绝入口始终可用，不保留字母盲批。 */
export function handleApprovalKey(
  key: string,
  onRespond: (decision: ApprovalDecision) => void,
  selection?: number,
  visible?: boolean,
): boolean;
export function handleApprovalKey(
  key: string,
  onRespond: (decision: ApprovalChoice) => void,
  selection: number,
  visible: boolean,
  choices: ReturnType<typeof approvalChoices>,
): boolean;
export function handleApprovalKey(
  key: string,
  onRespond: ((decision: ApprovalDecision) => void) | ((decision: ApprovalChoice) => void),
  selection = DEFAULT_APPROVAL_SELECTION,
  visible = false,
  choices = approvalChoices(),
): boolean {
  switch (key) {
    case "escape":
      onRespond("denied");
      return true;
    case "return": {
      const choice = choices[selection];
      if (visible && choice !== undefined) {
        if (choice.decision === "remember_command") {
          // Only the explicit fifth-argument overload accepts this local-only choice.
          (onRespond as (decision: ApprovalChoice) => void)(choice.decision);
        } else onRespond(choice.decision);
      }
      return true;
    }
    default:
      return false;
  }
}
