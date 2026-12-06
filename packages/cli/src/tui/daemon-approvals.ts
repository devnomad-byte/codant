import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import type { ApprovalClosedNotification } from "@codant/api/approval-notice-protocol";

import { TuiRpcError, type ApprovalRequest, type TuiDaemonClient } from "./connection.js";
import { STALE_APPROVAL_WARNING, type ApprovalChoice } from "./approval.js";
import type { DaemonHook, TuiDaemonEvent } from "./daemon-types.js";

interface ApprovalSettlement {
  readonly approvalId: string;
  readonly client: TuiDaemonClient;
  readonly epoch: symbol;
  readonly appearance: number;
  readonly session: { readonly isCurrent: () => boolean };
}

export function useDaemonApprovals(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>,
  sessionOwner: () => { readonly isCurrent: () => boolean },
): Pick<DaemonHook, "approval" | "ownApprovalSettled" | "respondApproval" | "rules"> & {
  receiveApproval: (request: ApprovalRequest) => void;
  closeApproval: (notice: ApprovalClosedNotification) => void;
  resetApprovals: () => void;
} {
  const [approval, setApproval] = useState<ApprovalRequest | undefined>(undefined);
  const approvalRef = useRef<ApprovalRequest | undefined>(undefined);
  const approvalSessionRef = useRef<{ readonly isCurrent: () => boolean } | undefined>(undefined);
  const responseTokenRef = useRef<symbol | undefined>(undefined);
  const epochRef = useRef(Symbol("approval"));
  const appearanceRef = useRef(0);
  const pendingRef = useRef<
    | {
        approvalId: string;
        decision: ApprovalChoice;
        client: TuiDaemonClient;
        epoch: symbol;
        appearance: number;
        token: symbol;
        session: { readonly isCurrent: () => boolean };
      }
    | undefined
  >(undefined);
  const settledRef = useRef<ApprovalSettlement | undefined>(undefined);
  const [, setSettled] = useState<ApprovalSettlement | undefined>(undefined);
  const recordSettlement = useCallback((value: ApprovalSettlement | undefined): void => {
    settledRef.current = value;
    setSettled(value);
  }, []);
  const rules = useMemo<DaemonHook["rules"]>(() => {
    const current = (): TuiDaemonClient => {
      const client = clientRef.current;
      if (!client?.connected) throw new Error("daemon 未连接，规则请求未发送。");
      return client;
    };
    return {
      list: (params) => current().rules.list(params),
      revoke: (params) => current().rules.revoke(params),
    };
  }, [clientRef]);
  const receiveApproval = useCallback(
    (request: ApprovalRequest): void => {
      if (approvalRef.current?.approvalId === request.approvalId) {
        const localWarning = approvalRef.current.localWarning;
        const updated = localWarning === undefined ? request : { ...request, localWarning };
        approvalRef.current = updated;
        setApproval(updated);
        return;
      }
      if (pendingRef.current?.approvalId !== request.approvalId) {
        responseTokenRef.current = undefined;
        pendingRef.current = undefined;
      }
      appearanceRef.current += 1;
      recordSettlement(undefined);
      approvalRef.current = request;
      approvalSessionRef.current = sessionOwner();
      setApproval(request);
    },
    [recordSettlement, sessionOwner],
  );
  const closeApproval = useCallback(
    (notice: ApprovalClosedNotification): void => {
      const current = approvalRef.current;
      if (current?.approvalId !== notice.approvalId) return;
      const pending = pendingRef.current;
      if (
        notice.status === "settled" &&
        pending?.approvalId === notice.approvalId &&
        (pending.decision === notice.decision ||
          (pending.decision === "remember_command" && notice.decision === "approved")) &&
        pending.client === clientRef.current &&
        pending.epoch === epochRef.current &&
        pending.appearance === appearanceRef.current &&
        pending.session.isCurrent() &&
        pending.token === responseTokenRef.current
      )
        recordSettlement(pending);
      pendingRef.current = undefined;
      responseTokenRef.current = undefined;
      approvalRef.current = undefined;
      approvalSessionRef.current = undefined;
      setApproval(undefined);
      onEventRef.current({
        kind: "system",
        text:
          notice.status === "settled"
            ? `[审批] ${current.tool} ${current.path} → ${notice.decision}（审批已结束，不代表工具完成）`
            : `[审批] ${current.tool} ${current.path} 已不可处理；原审批结果未确认。`,
        asciiText:
          notice.status === "settled"
            ? `[Approval] ${current.tool} ${current.path} -> ${notice.decision} (approval closed; tool completion is separate).`
            : `[Approval] ${current.tool} ${current.path} is no longer available; the original decision is unconfirmed.`,
      });
    },
    [clientRef, onEventRef, recordSettlement],
  );
  const resetApprovals = useCallback((): void => {
    responseTokenRef.current = undefined;
    pendingRef.current = undefined;
    recordSettlement(undefined);
    epochRef.current = Symbol("approval");
    approvalRef.current = undefined;
    approvalSessionRef.current = undefined;
    setApproval(undefined);
  }, [recordSettlement]);

  const renderedClient = clientRef.current;
  const renderedEpoch = epochRef.current;
  const respondApproval = useCallback<DaemonHook["respondApproval"]>(
    (decision): void => {
      const session = approvalSessionRef.current;
      if (
        approval !== undefined &&
        approvalRef.current === approval &&
        session !== undefined &&
        !session.isCurrent()
      ) {
        const unavailable = {
          ...approval,
          localWarning: STALE_APPROVAL_WARNING.unicode,
        };
        approvalRef.current = unavailable;
        setApproval(unavailable);
        return;
      }
      if (
        approval === undefined ||
        approvalRef.current !== approval ||
        session === undefined ||
        !session.isCurrent() ||
        renderedClient === undefined ||
        renderedClient !== clientRef.current ||
        !renderedClient.connected ||
        renderedEpoch !== epochRef.current ||
        responseTokenRef.current !== undefined
      )
        return;
      const token = Symbol("approval-response");
      responseTokenRef.current = token;
      const owner = {
        approvalId: approval.approvalId,
        decision,
        client: renderedClient,
        epoch: renderedEpoch,
        appearance: appearanceRef.current,
        token,
        session,
      };
      pendingRef.current = owner;
      const sameOwner = (): boolean =>
        clientRef.current === renderedClient &&
        renderedClient.connected &&
        epochRef.current === renderedEpoch &&
        owner.session.isCurrent();
      const isCurrent = (): boolean => responseTokenRef.current === token && sameOwner();
      const clearPresented = (): void => {
        // The client may already have presented the next queued request.
        if (
          approvalRef.current?.approvalId === approval.approvalId &&
          owner.appearance === appearanceRef.current
        ) {
          approvalRef.current = undefined;
          approvalSessionRef.current = undefined;
          setApproval(undefined);
        }
      };
      const response = async (): Promise<void> => {
        if (decision === "remember_command") {
          const notice = approval.commandRule;
          if (notice?.available !== true) throw new Error("本次审批没有可记住的原命令候选。");
          const result = await renderedClient.rules.remember({
            approvalId: approval.approvalId,
            candidateId: notice.candidateId,
          });
          if (!sameOwner()) return;
          const confirmed =
            isCurrent() &&
            approvalRef.current?.approvalId === approval.approvalId &&
            owner.appearance === appearanceRef.current;
          if (isCurrent()) clearPresented();
          if (result.approval === "approved" && confirmed) recordSettlement(owner);
          const current =
            result.approval === "approved"
              ? "本次已批准（尚不代表命令已执行或完成）"
              : result.approval === "notApproved"
                ? "本次未批准"
                : "本次批准结果未知，请勿重发";
          onEventRef.current({
            kind: "system",
            text: `[命令规则] 已保存 ${result.rule.ruleId}，修订 ${result.rule.revision}；${current}。/rules 可查阅和撤销。`,
            asciiText:
              `[Command rule] Saved ${result.rule.ruleId}, revision ${result.rule.revision}. ` +
              (result.approval === "approved"
                ? "Approval confirmed; tool completion is separate."
                : result.approval === "notApproved"
                  ? "Approval was not granted."
                  : "Approval is unconfirmed. Do not resubmit.") +
              " View or revoke with /rules.",
          });
          return;
        }
        await renderedClient.approvalRespond(approval.approvalId, decision);
        if (!isCurrent()) return;
        if (
          approvalRef.current?.approvalId === approval.approvalId &&
          owner.appearance === appearanceRef.current
        )
          recordSettlement(owner);
        clearPresented();
        onEventRef.current({
          kind: "system",
          text: `[审批] ${approval.tool} ${approval.path} → ${decision}`,
          asciiText: `[Approval] ${approval.tool} ${approval.path} -> ${decision}`,
        });
      };
      void response()
        .catch((error: unknown) => {
          const current = isCurrent();
          if (!current && !(decision === "remember_command" && sameOwner())) return;
          const unavailable = error instanceof TuiRpcError && error.code === -32012;
          if (current && unavailable) clearPresented();
          onEventRef.current({
            kind: "system",
            text: `${decision === "remember_command" ? "规则保存或本次批准结果未确认；请先 /rules 查阅，不要重发批准" : unavailable ? "审批已不可用，未确认该决定" : "审批提交失败，请重新选择"}：${error instanceof Error ? error.message : "未知错误"}`,
            asciiText: `${decision === "remember_command" ? "Rule saving or approval is unconfirmed. Check /rules first; do not resubmit approval" : unavailable ? "Approval is no longer available; the decision is unconfirmed" : "Could not submit the approval decision. Choose again"}: ${error instanceof Error ? error.message : "Unknown error"}`,
          });
        })
        .finally(() => {
          if (responseTokenRef.current === token) {
            responseTokenRef.current = undefined;
            if (pendingRef.current?.token === token) pendingRef.current = undefined;
          }
        });
    },
    [approval, renderedClient, renderedEpoch, recordSettlement],
  );

  const ownApprovalSettled = useCallback(
    (approvalId: string): boolean => {
      const settled = settledRef.current;
      return (
        settled !== undefined &&
        approvalRef.current === undefined &&
        settled.approvalId === approvalId &&
        settled.client === clientRef.current &&
        settled.client.connected &&
        settled.epoch === epochRef.current &&
        settled.appearance === appearanceRef.current &&
        settled.session.isCurrent()
      );
    },
    [clientRef],
  );
  return {
    approval,
    ownApprovalSettled,
    respondApproval,
    receiveApproval,
    closeApproval,
    resetApprovals,
    rules,
  };
}
