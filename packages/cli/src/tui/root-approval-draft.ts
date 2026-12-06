import { useRef, useState, type RefObject } from "react";
import type { useWindowSize } from "ink";
import { approvalChoices, DEFAULT_APPROVAL_SELECTION } from "./approval.js";
import { resumeFrameKey, type ApprovalResumeFrame } from "./root-screen.js";
import type { Composer } from "./composer.js";
import type { DaemonHook } from "./daemon-types.js";
import type { ImageDraft } from "./image-draft.js";
import type { useQueueMode } from "./queue-mode.js";
import type { useQueueOriginals } from "./queue-originals.js";
import type { ScreenModel } from "./screen-model-types.js";

interface RootApprovalDraftOptions {
  daemonHook: Pick<DaemonHook, "approval" | "inputQueue" | "ownApprovalSettled">;
  modelRef: RefObject<ScreenModel | undefined>;
  composerRef: RefObject<Composer>;
  draftGenerationRef: RefObject<number>;
  imageDraft: ImageDraft;
  size: Pick<ReturnType<typeof useWindowSize>, "columns" | "rows">;
  queueMode: ReturnType<typeof useQueueMode>;
  queueOriginals: ReturnType<typeof useQueueOriginals>;
  getRestoredRef: RefObject<ReturnType<typeof useQueueOriginals>["getRestored"]>;
}

/** Owns the local approval draft, cursor, and acknowledgement of focus changes. */
export function useRootApprovalDraft({
  daemonHook,
  modelRef,
  composerRef,
  draftGenerationRef,
  imageDraft,
  size,
  queueMode,
  queueOriginals,
  getRestoredRef,
}: RootApprovalDraftOptions) {
  const resumeFrameRef = useRef<ApprovalResumeFrame | undefined>(undefined);
  const resumeConsumedRef = useRef<
    { id: string; continueEditing: boolean; sealed?: boolean } | undefined
  >(undefined);
  const approvalDraftRef = useRef(false);
  const [approvalDraft, setApprovalDraft] = useState(false);
  const [approvalFocusGuard, setApprovalFocusGuard] = useState<string | undefined>();
  const [approvalCursor, setApprovalCursor] = useState<
    { id: string; selection: number; scroll: number } | undefined
  >(undefined);

  const approvalId = daemonHook.approval?.approvalId;
  const focusSettlementConfirmed =
    approvalId === undefined &&
    approvalFocusGuard !== undefined &&
    daemonHook.ownApprovalSettled(approvalFocusGuard);
  const approvalFocusStale =
    !approvalDraft &&
    approvalFocusGuard !== undefined &&
    approvalFocusGuard !== approvalId &&
    !focusSettlementConfirmed;
  const resumedRestored = getRestoredRef.current();
  const resumedDelivery =
    resumedRestored?.composer === composerRef.current
      ? resumedRestored.delivery
      : queueMode.delivery;
  const consumeApprovalResume = (continueEditing: boolean): boolean => {
    const id = approvalFocusGuard;
    const frame = resumeFrameRef.current;
    if (id === undefined || !daemonHook.ownApprovalSettled(id)) return false;
    if (resumeConsumedRef.current?.id === id) {
      if (!resumeConsumedRef.current.continueEditing) return false;
      resumeConsumedRef.current.continueEditing = continueEditing;
      return true;
    }
    if (
      frame?.id !== id ||
      frame.key !== resumeFrameKey(modelRef.current) ||
      frame.setupInput !== modelRef.current?.setupInput ||
      frame.mentionOwner !== modelRef.current?.mentionPanel?.owner ||
      frame.composer !== composerRef.current ||
      frame.revision !== draftGenerationRef.current ||
      frame.imageGeneration !== imageDraft.generation ||
      frame.restored !== getRestoredRef.current() ||
      frame.delivery !== resumedDelivery ||
      frame.capability !== daemonHook.inputQueue.capability ||
      frame.columns !== size.columns ||
      frame.rows !== size.rows
    )
      return false;
    resumeConsumedRef.current = { id, continueEditing };
    resumeFrameRef.current = undefined;
    setApprovalFocusGuard((current) =>
      current === id &&
      daemonHook.ownApprovalSettled(id) &&
      !(resumeConsumedRef.current?.id === id && resumeConsumedRef.current.sealed === true)
        ? undefined
        : current,
    );
    return true;
  };
  const changeApprovalDraft = (value: boolean): void => {
    approvalDraftRef.current = value;
    modelRef.current = undefined;
    resumeFrameRef.current = undefined;
    resumeConsumedRef.current = undefined;
    queueOriginals.closeFileMenu();
    queueOriginals.closeModeMenu();
    setApprovalFocusGuard(value ? undefined : approvalId);
    if (!value && approvalId !== undefined)
      setApprovalCursor({ id: approvalId, selection: DEFAULT_APPROVAL_SELECTION, scroll: 0 });
    setApprovalDraft(value);
  };
  const approvalSelection =
    approvalCursor !== undefined &&
    approvalCursor.id === approvalId &&
    approvalChoices(daemonHook.approval)[approvalCursor.selection] !== undefined
      ? (approvalCursor?.selection ?? DEFAULT_APPROVAL_SELECTION)
      : DEFAULT_APPROVAL_SELECTION;
  const approvalScroll = approvalCursor?.id === approvalId ? (approvalCursor?.scroll ?? 0) : 0;

  const approvalDraftInput = {
    ref: approvalDraftRef,
    stale: approvalFocusStale,
    set: changeApprovalDraft,
    ...(focusSettlementConfirmed
      ? {
          resumeCurrent: () =>
            approvalFocusGuard !== undefined && daemonHook.ownApprovalSettled(approvalFocusGuard),
          consumeResume: consumeApprovalResume,
          sealResume: () => {
            const id = approvalFocusGuard;
            if (id !== undefined && daemonHook.ownApprovalSettled(id)) {
              resumeConsumedRef.current = { id, continueEditing: false, sealed: true };
              setApprovalFocusGuard((current) =>
                daemonHook.ownApprovalSettled(id) ? id : current,
              );
            }
          },
          resetResume: () => {
            resumeConsumedRef.current = undefined;
            resumeFrameRef.current = undefined;
          },
        }
      : {}),
  };
  return {
    approvalId,
    approvalDraft,
    approvalDraftRef,
    approvalFocusStale,
    focusSettlementConfirmed,
    approvalFocusGuard,
    resumedRestored,
    resumedDelivery,
    consumeApprovalResume,
    resumeFrameRef,
    approvalSelection,
    approvalScroll,
    setApprovalCursor,
    approvalDraftInput,
  };
}
