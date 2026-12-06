import { useEffect, type RefObject } from "react";
import type { useApp, useCursor, useWindowSize } from "ink";
import { fitScreenModel } from "./view.js";
import type { ScreenModel, ScreenProps } from "./screen-model-types.js";
import { resolveAccent } from "./palette.js";
import { queueModeName, type useQueueMode } from "./queue-mode.js";
import { restoredLabel } from "./restored-mode.js";
import type { useQueueOriginals, RestoredQueueDraft } from "./queue-originals.js";
import type { QueuePanel } from "./queue-panel.js";
import type { Composer } from "./composer.js";
import type { CopyController } from "./copy-controller.js";
import type { DaemonHook } from "./daemon-types.js";
import type { HistoryBrowser } from "./history-browser.js";
import type { ImageDraft } from "./image-draft.js";
import type { useMcpPanel } from "./mcp-panel.js";
import type { MemoryBrowser, MemoryForgetFrame } from "./memory-browser.js";
import type { useModelPanel } from "./model-panel.js";
import type { useModelSetupPanel } from "./model-setup-panel.js";
import type { TuiOptions } from "./session.js";
import type { useSkillPanel } from "./skill-panel.js";
import type { useSwarmPanel } from "./swarm-panel.js";
import type { WorkspaceDiffBrowser } from "./workspace-diff-browser.js";

export interface ApprovalResumeFrame {
  id: string;
  key: string;
  setupInput: object | undefined;
  mentionOwner: object | undefined;
  composer: Composer;
  revision: number;
  imageGeneration: number;
  delivery: ReturnType<typeof useQueueMode>["delivery"];
  restored: RestoredQueueDraft | undefined;
  capability: boolean | undefined;
  columns: number;
  rows: number;
}

export function resumeFrameKey(model: ScreenModel | undefined): string | undefined {
  if (model?.resumeFrameVisible !== true) return undefined;
  if (model.normalInputVisible === true)
    return model.resumeInputKey === undefined ? undefined : `input:${model.resumeInputKey}`;
  try {
    return `overlay:${JSON.stringify(model)}`;
  } catch {
    return undefined;
  }
}

export function sameMemoryForgetFrame(
  left: MemoryForgetFrame | undefined,
  right: MemoryForgetFrame | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.token === right.token &&
    left.layoutKey === right.layoutKey &&
    left.start === right.start &&
    left.end === right.end &&
    left.total === right.total &&
    left.canDelete === right.canDelete
  );
}

interface RootScreenOptions {
  copy: CopyController;
  daemonHook: Pick<
    DaemonHook,
    "computer" | "state" | "inputQueue" | "approval" | "swarm" | "ownApprovalSettled"
  >;
  layout: ScreenProps["layout"];
  options: Pick<TuiOptions, "ascii">;
  brandFrame: number;
  cwd: () => string;
  version: string;
  probe: ScreenProps["probe"];
  focusSettlementConfirmed: boolean;
  approvalSelection: number;
  approvalScroll: number;
  messages: ScreenProps["messages"];
  messageAnchor: ScreenProps["messageAnchor"];
  draftLines: ScreenProps["draftLines"];
  pendingImages: ImageDraft["images"];
  cursorVisual: ScreenProps["cursorVisual"];
  pasteMode: boolean;
  mentionPanel: ScreenProps["mentionPanel"];
  workspaceDiff: WorkspaceDiffBrowser;
  queuePanel: QueuePanel;
  queueOriginals: ReturnType<typeof useQueueOriginals>;
  queueMode: ReturnType<typeof useQueueMode>;
  composerRef: RefObject<Composer>;
  helpOpen: boolean;
  helpScroll: number;
  statusOpen: boolean;
  contextOpen: boolean;
  contextData: ScreenProps["contextData"];
  compactCount: ScreenProps["compactCount"];
  memoryOpen: boolean;
  memory: MemoryBrowser;
  skillPanel: ReturnType<typeof useSkillPanel>;
  mcpPanel: ReturnType<typeof useMcpPanel>;
  modelPanel: ReturnType<typeof useModelPanel>;
  setupPanel: ReturnType<typeof useModelSetupPanel>;
  sessionsOpen: boolean;
  history: HistoryBrowser;
  swarmPanel: ReturnType<typeof useSwarmPanel>;
  approvalDraft: boolean;
  approvalFocusStale: boolean;
  approvalId: string | undefined;
  width: number;
  exitConfirm: boolean;
  exitConfirmation: ScreenProps["exitConfirmation"];
  exitWarning: ScreenProps["exitWarning"];
  screenReader: boolean;
  onFatal: (error: unknown) => void;
  modelRef: RefObject<ScreenModel | undefined>;
  memoryForgetFrameRef: RefObject<MemoryForgetFrame | undefined>;
  terminalSizeMatches: () => boolean;
  waitUntilRenderFlush: ReturnType<typeof useApp>["waitUntilRenderFlush"];
  size: Pick<ReturnType<typeof useWindowSize>, "columns" | "rows">;
  draftGenerationRef: RefObject<number>;
  imageDraft: ImageDraft;
  resumeFrameRef: RefObject<ApprovalResumeFrame | undefined>;
  approvalFocusGuard: string | undefined;
  getRestoredRef: RefObject<ReturnType<typeof useQueueOriginals>["getRestored"]>;
  resumedRestored: RestoredQueueDraft | undefined;
  resumedDelivery: ReturnType<typeof useQueueMode>["delivery"];
  setCursorPosition: ReturnType<typeof useCursor>["setCursorPosition"];
}

/** Projects the current screen and acknowledges the frames Ink has flushed. */
export function useRootScreen({
  copy,
  daemonHook,
  layout,
  options,
  brandFrame,
  cwd,
  version,
  probe,
  focusSettlementConfirmed,
  approvalSelection,
  approvalScroll,
  messages,
  messageAnchor,
  draftLines,
  pendingImages,
  cursorVisual,
  pasteMode,
  mentionPanel,
  workspaceDiff,
  queuePanel,
  queueOriginals,
  queueMode,
  composerRef,
  helpOpen,
  helpScroll,
  statusOpen,
  contextOpen,
  contextData,
  compactCount,
  memoryOpen,
  memory,
  skillPanel,
  mcpPanel,
  modelPanel,
  setupPanel,
  sessionsOpen,
  history,
  swarmPanel,
  approvalDraft,
  approvalFocusStale,
  approvalId,
  width,
  exitConfirm,
  exitConfirmation,
  exitWarning,
  screenReader,
  onFatal,
  modelRef,
  memoryForgetFrameRef,
  terminalSizeMatches,
  waitUntilRenderFlush,
  size,
  draftGenerationRef,
  imageDraft,
  resumeFrameRef,
  approvalFocusGuard,
  getRestoredRef,
  resumedRestored,
  resumedDelivery,
  setCursorPosition,
}: RootScreenOptions): {
  model: ScreenModel;
  accent: string | undefined;
} {
  const accent = resolveAccent();
  let model: ScreenModel;
  try {
    const restoredDraft =
      queueOriginals.restored?.composer === composerRef.current
        ? queueOriginals.restored
        : undefined;
    const draftDelivery = restoredDraft?.delivery ?? queueMode.delivery;
    const ascii = options.ascii;
    const separator = ascii ? " | " : " · ";
    const approvalDraftMode = queueModeName(draftDelivery.mode, ascii);
    const restoredSendLabel =
      ascii && restoredDraft
        ? restoredLabel(
            restoredDraft,
            daemonHook.inputQueue.state,
            queueOriginals.modeMenuOpen,
            true,
          )
        : queueOriginals.label;
    const screenProps: ScreenProps = {
      copy: copy.state,
      computer: daemonHook.computer.state,
      layout,
      ascii: options.ascii,
      accent,
      brandFrame,
      cwd: cwd(),
      version,
      probe,
      daemon: {
        ...daemonHook.state,
        ...(daemonHook.inputQueue.permissions !== undefined
          ? { permissions: daemonHook.inputQueue.permissions }
          : {}),
      },
      approval: daemonHook.approval,
      resumeGuarded: focusSettlementConfirmed,
      approvalSelection,
      approvalScroll,
      messages,
      messageScroll: 0,
      ...(messageAnchor !== undefined ? { messageAnchor } : {}),
      draftLines,
      pendingImages,
      cursorVisual,
      pasteMode,
      mentionPanel,
      workspaceDiff: workspaceDiff.state,
      inputQueue: queuePanel.visibleState,
      sendMode:
        daemonHook.inputQueue.capability === undefined
          ? ascii
            ? "Queue state unconfirmed"
            : "队列状态未确认"
          : daemonHook.inputQueue.capability === false
            ? ascii
              ? "Shared queue unavailable | local pending only"
              : "当前连接未提供完整共享队列能力"
            : queueOriginals.restored?.composer === composerRef.current
              ? (restoredSendLabel ?? (ascii ? "Restored draft" : "恢复原稿"))
              : queueMode.label,
      helpOpen,
      helpScroll,
      statusOpen,
      contextOpen,
      contextData,
      compactCount,
      memoryOpen,
      memory: memory.state,
      skillOpen: skillPanel.open,
      skills: skillPanel.browser.state,
      mcpOpen: mcpPanel.open,
      mcp: mcpPanel.browser,
      modelOpen: modelPanel.open,
      models: modelPanel.browser,
      setupOpen: setupPanel.controller.open,
      ...(setupPanel.controller.open ? { setup: setupPanel.controller.view } : {}),
      sessionsOpen,
      history: history.state,
      sessionList: history.state.catalog.data,
      sessionCursor: history.state.catalog.selected,
      swarm: daemonHook.swarm,
      ...swarmPanel.props,
      ...(approvalDraft || approvalFocusStale
        ? {
            approval: undefined,
            approvalDraftHint: ascii
              ? approvalFocusStale
                ? "Changed | Ctrl+E draft"
                : approvalId === undefined
                  ? "Ended | Ctrl+E return"
                  : "Pending | Ctrl+E back"
              : width < 32
                ? approvalFocusStale
                  ? "审批变化 Ctrl+E草稿"
                  : approvalId === undefined
                    ? "审批结束 Ctrl+E返回"
                    : "待审批 Ctrl+E返回"
                : approvalFocusStale
                  ? "审批已变化 · Ctrl+E 返回草稿"
                  : approvalId === undefined
                    ? "审批已结束 · Ctrl+E 返回常规"
                    : "审批待处理 · Ctrl+E 返回审批",
            approvalQueueHint: ascii
              ? daemonHook.inputQueue.capability === false
                ? "Local pending only"
                : daemonHook.inputQueue.capability === undefined
                  ? "Queue unconfirmed"
                  : "Shared queue available"
              : daemonHook.inputQueue.capability === false
                ? width < 32
                  ? "仅本地待发"
                  : "当前连接不支持共享队列 · 本地待发"
                : daemonHook.inputQueue.capability === undefined
                  ? width < 32
                    ? "共享队列未确认"
                    : "共享队列状态未确认"
                  : width < 32
                    ? "支持共享队列"
                    : "当前连接支持共享队列",
            ...(approvalDraft && queueOriginals.modeMenuOpen
              ? {
                  approvalMenuHint:
                    queueOriginals.restored?.edit === undefined
                      ? ascii
                        ? ["1 queue 2 interrupt", "3 guide Esc cancel"]
                        : ["1排队 2停止后发送", "3指导 Esc取消"]
                      : ascii
                        ? ["C copy as new", "Esc cancel"]
                        : ["C复制普通新稿", "Esc取消"],
                }
              : {}),
            approvalDraftMode,
            sendMode: restoredDraft
              ? `${approvalDraftMode}${separator}${restoredSendLabel ?? (ascii ? "Restored draft" : "恢复稿")}`
              : draftDelivery.mode === "queue"
                ? approvalDraftMode
                : `${approvalDraftMode}${separator}${queueMode.label}`,
            copy: { ...copy.state, open: false },
            workspaceDiff: { ...workspaceDiff.state, open: false },
            inputQueue: { ...queuePanel.visibleState, open: false },
            helpOpen: false,
            statusOpen: false,
            contextOpen: false,
            memoryOpen: false,
            skillOpen: false,
            mcpOpen: false,
            modelOpen: false,
            setupOpen: false,
            sessionsOpen: false,
            swarmOpen: false,
          }
        : {}),
      exitConfirm,
      ...(exitConfirmation === undefined ? {} : { exitConfirmation }),
      ...(exitWarning === undefined ? {} : { exitWarning }),
      screenReader,
    };
    model = fitScreenModel(screenProps);
    if (approvalFocusStale) model = { ...model, cursor: undefined };
  } catch (error) {
    // 渲染期同步异常由会话层收束为致命退出（R01）；hooks 均已无条件执行。
    onFatal(error);
    model = { lines: [], cursor: undefined };
  }
  modelRef.current = model;
  const forgetFrame = model.memoryForgetFrame;
  const forgetFrameKey = forgetFrame
    ? `${forgetFrame.layoutKey}:${forgetFrame.start}:${forgetFrame.end}:${forgetFrame.total}:${forgetFrame.canDelete}`
    : undefined;
  useEffect(() => {
    memoryForgetFrameRef.current = undefined;
    if (forgetFrame === undefined) {
      if (memory.state.confirmation !== undefined) memory.dismissForget();
      return;
    }
    let active = true;
    void waitUntilRenderFlush().then(
      () => {
        if (
          active &&
          terminalSizeMatches() &&
          sameMemoryForgetFrame(modelRef.current?.memoryForgetFrame, forgetFrame) &&
          memory.state.confirmation?.token === forgetFrame.token
        ) {
          memoryForgetFrameRef.current = forgetFrame;
          memory.ackForgetFrame(forgetFrame);
        }
      },
      () => {},
    );
    return () => {
      active = false;
      if (sameMemoryForgetFrame(memoryForgetFrameRef.current, forgetFrame))
        memoryForgetFrameRef.current = undefined;
    };
  }, [
    forgetFrame?.token,
    forgetFrameKey,
    memory,
    size.columns,
    size.rows,
    terminalSizeMatches,
    waitUntilRenderFlush,
  ]);
  const resumedKey = focusSettlementConfirmed ? resumeFrameKey(model) : undefined;
  const resumedSetupInput = model.setupInput;
  const resumedMentionOwner = model.mentionPanel?.owner;
  const resumedComposer = composerRef.current;
  const resumedRevision = draftGenerationRef.current;
  const resumedImageGeneration = imageDraft.generation;
  const resumedCapability = daemonHook.inputQueue.capability;
  useEffect(() => {
    resumeFrameRef.current = undefined;
    if (resumedKey === undefined || approvalFocusGuard === undefined) return;
    let active = true;
    void waitUntilRenderFlush().then(
      () => {
        if (
          active &&
          resumeFrameKey(modelRef.current) === resumedKey &&
          modelRef.current?.setupInput === resumedSetupInput &&
          modelRef.current?.mentionPanel?.owner === resumedMentionOwner &&
          composerRef.current === resumedComposer &&
          draftGenerationRef.current === resumedRevision &&
          imageDraft.generation === resumedImageGeneration &&
          getRestoredRef.current() === resumedRestored &&
          daemonHook.ownApprovalSettled(approvalFocusGuard)
        )
          resumeFrameRef.current = {
            id: approvalFocusGuard,
            key: resumedKey,
            setupInput: resumedSetupInput,
            mentionOwner: resumedMentionOwner,
            composer: resumedComposer,
            revision: resumedRevision,
            imageGeneration: resumedImageGeneration,
            delivery: resumedDelivery,
            restored: resumedRestored,
            capability: resumedCapability,
            columns: size.columns,
            rows: size.rows,
          };
      },
      () => {},
    );
    return () => {
      active = false;
      if (resumeFrameRef.current?.key === resumedKey) resumeFrameRef.current = undefined;
    };
  }, [
    resumedKey,
    resumedSetupInput,
    resumedMentionOwner,
    resumedComposer,
    resumedRevision,
    resumedImageGeneration,
    resumedDelivery,
    resumedRestored,
    resumedCapability,
    approvalFocusGuard,
    size.columns,
    size.rows,
    imageDraft,
    waitUntilRenderFlush,
    daemonHook.ownApprovalSettled,
  ]);
  useEffect(() => {
    setCursorPosition(model.cursor ? { x: model.cursor.x, y: model.cursor.y } : undefined);
    return () => setCursorPosition(undefined);
  });
  return { model, accent };
}
