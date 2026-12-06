import type { Dispatch, RefObject, SetStateAction } from "react";
import { useInput } from "ink";

import { approvalChoices, handleApprovalKey } from "./approval.js";
import type { Composer } from "./composer.js";
import { handleWorkspaceDiffInput } from "./workspace-diff-actions.js";
import type { WorkspaceDiffBrowser } from "./workspace-diff-browser.js";
import { handleMentionInput } from "./mention-actions.js";
import type { MentionSuggestions, MentionTransport } from "./mention-suggestions.js";
import type { HistoryBrowser } from "./history-browser.js";
import type { MemoryBrowser, MemoryForgetFrame } from "./memory-browser.js";
import type { useSkillPanel } from "./skill-panel.js";
import type { useMcpPanel } from "./mcp-panel.js";
import type { useModelPanel } from "./model-panel.js";
import type { useModelSetupPanel } from "./model-setup-panel.js";
import type { computeLayout } from "./layout.js";
import { scrollTranscript } from "./transcript.js";
import type { TranscriptAnchor } from "./transcript.js";
import type { useDaemon } from "./useDaemon.js";
import type { useSwarmPanel } from "./swarm-panel.js";
import type { fitScreenModel } from "./view.js";
import type { QueuePanel } from "./queue-panel.js";
import type { QueueDelivery } from "./queue-submissions.js";
import type { CopyController } from "./copy-controller.js";
import type { useCopy } from "./use-copy.js";

interface RootInputProps {
  readonly copy: CopyController;
  readonly copying: ReturnType<typeof useCopy>;
  readonly queueEditor: {
    rebase(): void;
    removeFile(): void;
    readonly fileMenuOpen: boolean;
    chooseFile(index: number): void;
    closeFileMenu(): void;
    readonly modeMenuOpen: boolean;
    openModeMenu(): void;
    closeModeMenu(): void;
    chooseMode(mode: QueueDelivery["mode"]): void;
    copyEdit(): void;
  };
  readonly queuePanel: QueuePanel;
  readonly exitingRef: RefObject<boolean>;
  readonly approvalId: string | undefined;
  readonly approvalDraft?: {
    readonly ref: RefObject<boolean>;
    readonly stale: boolean;
    readonly resumeCurrent?: () => boolean;
    readonly consumeResume?: (continueEditing: boolean) => boolean;
    readonly sealResume?: () => void;
    readonly resetResume?: () => void;
    set(value: boolean): void;
  };
  readonly requestExit: () => void;
  readonly daemonHook: ReturnType<typeof useDaemon>;
  readonly approvalSelection: number;
  readonly modelRef: RefObject<ReturnType<typeof fitScreenModel> | undefined>;
  readonly layout: ReturnType<typeof computeLayout>;
  readonly setApprovalCursor: (value: { id: string; selection: number; scroll: number }) => void;
  readonly approvalScroll: number;
  readonly helpOpen: boolean;
  readonly setHelpOpen: Dispatch<SetStateAction<boolean>>;
  readonly setHelpScroll: Dispatch<SetStateAction<number>>;
  readonly composerRef: RefObject<Composer>;
  readonly cancelExit: () => void;
  readonly contextOpen: boolean;
  readonly closeContext: () => void;
  readonly workspaceDiff: WorkspaceDiffBrowser;
  readonly memoryOpen: boolean;
  readonly memory: MemoryBrowser;
  readonly memoryForgetFrameShown: (frame: MemoryForgetFrame | undefined) => boolean;
  readonly invalidateMemoryForgetFrame: () => void;
  readonly skillPanel: ReturnType<typeof useSkillPanel>;
  readonly mcpPanel: ReturnType<typeof useMcpPanel>;
  readonly modelPanel: ReturnType<typeof useModelPanel>;
  readonly setupPanel: ReturnType<typeof useModelSetupPanel>;
  readonly setMemoryOpen: Dispatch<SetStateAction<boolean>>;
  readonly swarmOpen: boolean;
  readonly swarmPanel: ReturnType<typeof useSwarmPanel>;
  readonly sessionsOpen: boolean;
  readonly history: HistoryBrowser;
  readonly setSessionsOpen: Dispatch<SetStateAction<boolean>>;
  readonly statusOpen: boolean;
  readonly exitConfirm: boolean;
  readonly setStatusOpen: Dispatch<SetStateAction<boolean>>;
  readonly runProbe: () => void;
  readonly addMessage: (text: string) => void;
  readonly setMessageAnchor: Dispatch<SetStateAction<TranscriptAnchor | undefined>>;
  readonly captureClipboard: () => void;
  readonly removeLastImage: () => void;
  readonly togglePasteMode: () => void;
  readonly pasteMode: boolean;
  readonly mentionSuggestions: MentionSuggestions;
  readonly mentionTransport: MentionTransport;
  readonly draftGenerationRef: RefObject<number>;
  readonly markEdited: () => void;
  readonly insertDraft: (perform: () => "ok" | "limit") => void;
  readonly confirmInput: () => void;
  readonly contentWidth: number;
}

/** Existing Root input callback, with the same current render values and owned refs. */
export function useRootInput({
  copy,
  copying,
  queueEditor,
  queuePanel,
  exitingRef,
  approvalId,
  approvalDraft,
  requestExit,
  daemonHook,
  approvalSelection,
  modelRef,
  layout,
  setApprovalCursor,
  approvalScroll,
  helpOpen,
  setHelpOpen,
  setHelpScroll,
  composerRef,
  cancelExit,
  contextOpen,
  workspaceDiff,
  closeContext,
  memoryOpen,
  memory,
  memoryForgetFrameShown,
  invalidateMemoryForgetFrame,
  skillPanel,
  mcpPanel,
  modelPanel,
  setupPanel,
  setMemoryOpen,
  swarmOpen,
  swarmPanel,
  sessionsOpen,
  history,
  setSessionsOpen,
  statusOpen,
  exitConfirm,
  setStatusOpen,
  runProbe,
  addMessage,
  setMessageAnchor,
  captureClipboard,
  removeLastImage,
  togglePasteMode,
  pasteMode,
  mentionSuggestions,
  mentionTransport,
  draftGenerationRef,
  markEdited,
  insertDraft,
  confirmInput,
  contentWidth,
}: RootInputProps): void {
  useInput((input, key) => {
    if (exitingRef.current) return;
    // Applies before every overlay branch, including its legacy Ctrl+C checks.
    if (key.ctrl && input === "c" && key.eventType !== undefined && key.eventType !== "press")
      return;
    const exitKey =
      (key.eventType === undefined || key.eventType === "press") &&
      key.ctrl &&
      input === "c" &&
      !key.meta &&
      !key.shift &&
      !key.super &&
      !key.hyper;
    if (exitConfirm) {
      if (key.eventType === "release") return;
      if (key.escape) {
        approvalDraft?.resetResume?.();
        cancelExit();
      } else if (
        exitKey ||
        ((key.eventType === undefined || key.eventType === "press") &&
          input.toLowerCase() === "y" &&
          !key.ctrl &&
          !key.meta &&
          !key.super &&
          !key.hyper)
      )
        requestExit();
      return;
    }
    const draftingApproval = approvalDraft?.ref.current === true;
    const staleApproval = approvalDraft?.stale === true;
    if (exitKey && (!setupPanel.controller.open || draftingApproval || staleApproval)) {
      approvalDraft?.sealResume?.();
      requestExit();
      return;
    }
    if (!draftingApproval && approvalDraft?.resumeCurrent && !approvalDraft.resumeCurrent()) return;
    if (
      key.ctrl &&
      (input === "e" || input === "\x05") &&
      !key.meta &&
      !key.shift &&
      !key.super &&
      !key.hyper &&
      (key.eventType === undefined || key.eventType === "press") &&
      (approvalId !== undefined ||
        draftingApproval ||
        staleApproval ||
        approvalDraft?.consumeResume !== undefined)
    ) {
      if (draftingApproval || layout.tier !== "critical")
        approvalDraft?.set(staleApproval || !draftingApproval);
      return;
    }
    if (staleApproval) {
      if (key.escape && layout.tier !== "critical") approvalDraft?.set(true);
      return;
    }
    if (
      !draftingApproval &&
      approvalDraft?.consumeResume !== undefined &&
      ((key.eventType !== undefined && key.eventType !== "press") ||
        !approvalDraft.consumeResume(
          modelRef.current?.normalInputVisible === true &&
            !key.ctrl &&
            !key.meta &&
            !key.super &&
            !key.hyper &&
            !key.return &&
            !key.escape &&
            input !== "\r" &&
            input !== "\n",
        ))
    )
      return;
    if (draftingApproval && key.escape && !queueEditor.fileMenuOpen && !queueEditor.modeMenuOpen) {
      approvalDraft?.set(false);
      return;
    }
    if (draftingApproval && layout.tier === "critical") return;
    if (approvalId !== undefined && !draftingApproval) {
      const choices = approvalChoices(daemonHook.approval);
      if (key.ctrl && input === "c") requestExit();
      else if (key.escape && modelRef.current?.approvalFrameId === approvalId)
        handleApprovalKey("escape", daemonHook.respondApproval);
      else if (key.return || input === "\r" || input === "\n") {
        handleApprovalKey(
          "return",
          daemonHook.respondApproval,
          approvalSelection,
          modelRef.current?.approvalActionVisible === true &&
            modelRef.current.approvalOwner?.id === approvalId &&
            modelRef.current.approvalOwner.selection === approvalSelection,
          choices,
        );
      } else if (layout.tier !== "critical" && (key.upArrow || key.downArrow)) {
        modelRef.current = undefined;
        setApprovalCursor({
          id: approvalId,
          scroll: approvalScroll,
          selection: Math.max(
            0,
            Math.min(choices.length - 1, approvalSelection + (key.upArrow ? -1 : 1)),
          ),
        });
      } else if (key.pageUp || key.pageDown) {
        const viewport = modelRef.current?.approvalViewport;
        const scroll = Math.max(
          0,
          Math.min(viewport?.maxStart ?? 0, (viewport?.start ?? 0) + (key.pageUp ? -3 : 3)),
        );
        modelRef.current = undefined;
        setApprovalCursor({ id: approvalId, selection: approvalSelection, scroll });
      }
      return;
    }
    if (!draftingApproval && setupPanel.controller.open) {
      setupPanel.handleKey(input, key, modelRef.current);
      return;
    }
    if (!draftingApproval && modelPanel.open) {
      if (
        key.eventType !== "release" &&
        key.ctrl &&
        input === "c" &&
        !key.meta &&
        !key.shift &&
        !key.super &&
        !key.hyper
      )
        requestExit();
      else modelPanel.handleKey(input, key, modelRef.current);
      return;
    }
    if (!draftingApproval && queuePanel.state.open) {
      if (key.ctrl && input === "c") requestExit();
      else queuePanel.handle(input, key, modelRef.current?.queueSelection);
      return;
    }
    if (!draftingApproval && mcpPanel.open) {
      if (
        key.eventType !== "release" &&
        key.ctrl &&
        input === "c" &&
        !key.meta &&
        !key.shift &&
        !key.super &&
        !key.hyper
      )
        requestExit();
      else mcpPanel.handleKey(input, key, modelRef.current);
      return;
    }
    if (!draftingApproval && skillPanel.open) {
      if (
        key.eventType !== "release" &&
        key.ctrl &&
        input === "c" &&
        !key.meta &&
        !key.shift &&
        !key.super &&
        !key.hyper
      )
        requestExit();
      else skillPanel.handleKey(input, key, modelRef.current);
      return;
    }
    if (!draftingApproval && helpOpen) {
      if (key.escape || (key.ctrl && input === "g")) {
        setHelpOpen(false);
        setHelpScroll(0);
      } else if (key.pageUp) {
        setHelpScroll((scroll) => Math.max(0, scroll - 3));
      } else if (key.pageDown) {
        setHelpScroll((scroll) => scroll + 3);
      }
      return;
    }
    if (!draftingApproval && contextOpen) {
      if (key.escape) {
        closeContext();
        setHelpScroll(0);
      } else if (key.ctrl && input === "c") requestExit();
      else if (key.eventType !== "release" && (key.pageUp || key.pageDown)) {
        const viewport = modelRef.current?.overlayViewport;
        if (viewport !== undefined)
          setHelpScroll((scroll) =>
            Math.max(
              0,
              Math.min(
                viewport.maxStart,
                Math.min(scroll, viewport.maxStart) + (key.pageUp ? -3 : 3),
              ),
            ),
          );
      }
      return;
    }
    if (!draftingApproval && memoryOpen) {
      if (memory.state.confirmation !== undefined) {
        const frame = modelRef.current?.memoryForgetFrame;
        if (key.escape) {
          invalidateMemoryForgetFrame();
          memory.dismissForget();
        } else if (key.ctrl && input === "c") requestExit();
        else if (
          !key.ctrl &&
          !key.meta &&
          !key.shift &&
          !key.super &&
          !key.hyper &&
          (key.eventType === undefined || key.eventType === "press") &&
          frame !== undefined &&
          memoryForgetFrameShown(frame)
        ) {
          const size = Math.max(1, frame.end - frame.start);
          const delta = key.upArrow
            ? -1
            : key.downArrow
              ? 1
              : key.pageUp
                ? -size
                : key.pageDown
                  ? size
                  : 0;
          if (delta !== 0) {
            const next = Math.max(
              0,
              Math.min(Math.max(0, frame.total - size), frame.start + delta),
            );
            if (next !== frame.start) {
              invalidateMemoryForgetFrame();
              memory.scrollForget(frame, delta);
            }
          } else if (input === "y" && frame.canDelete) {
            invalidateMemoryForgetFrame();
            void memory.confirmForget(frame.token, frame);
          }
        }
        return;
      }
      const detail = memory.state.mode === "detail";
      const viewport = modelRef.current?.memoryViewport;
      if (detail && !viewport) {
        if (key.escape) memory.showCatalog();
        else if (key.ctrl && input === "c") requestExit();
        return;
      }
      if (key.escape) {
        if (detail) memory.showCatalog();
        else {
          memory.cancel();
          setMemoryOpen(false);
        }
        setHelpScroll(0);
      } else if (key.ctrl && input === "c") requestExit();
      else if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        if (detail && viewport) memory.scroll(delta, viewport.total, viewport.capacity);
        else memory.move(delta);
      } else if (key.pageUp || key.pageDown) {
        const delta = key.pageUp ? -1 : 1;
        if (detail && viewport) void memory.page(delta, viewport.total, viewport.capacity);
        else void memory.load(undefined, delta);
      } else if (key.home) void memory.home();
      else if (input === "r" && !key.ctrl && !key.meta) void memory.retry();
      else if (!detail && key.return) {
        const selected = modelRef.current?.listSelection;
        if (selected?.kind === "memory" && selected.id === memory.selected?.id) void memory.open();
      } else if (
        !detail &&
        input === "d" &&
        !key.ctrl &&
        !key.meta &&
        !key.shift &&
        !key.super &&
        !key.hyper &&
        (key.eventType === undefined || key.eventType === "press")
      ) {
        const selected = modelRef.current?.listSelection;
        if (selected?.kind === "memory") memory.beginForget(selected.id);
      }
      return;
    }
    if (!draftingApproval && swarmOpen) {
      // 审批分支已优先返回；面板键只由当前可见模型处理。
      if (
        key.eventType !== "release" &&
        key.ctrl &&
        input === "c" &&
        !key.meta &&
        !key.shift &&
        !key.super &&
        !key.hyper
      ) {
        requestExit();
      } else swarmPanel.handleKey(input, key, modelRef.current);
      return;
    }
    if (!draftingApproval && copy?.state.open && !statusOpen && !workspaceDiff.state.open) {
      if (key.eventType === "release" || key.meta || key.shift || key.super || key.hyper) return;
      if (key.ctrl && input === "c") requestExit();
      else if (key.escape) copy.dismiss();
      else if (!key.ctrl && (key.upArrow || key.downArrow)) copy.move(key.upArrow ? -1 : 1);
      else if (!key.ctrl && key.return) {
        const selected = modelRef.current?.copySelection;
        if (selected && selected.id === copy.state.items[copy.state.selected]?.id)
          copying.selected(selected.id);
      } else if (!key.ctrl && input === "h" && modelRef.current?.copySelection) copying.history();
      return;
    }
    if (!draftingApproval && sessionsOpen) {
      // History is independent of the current conversation and retains its position under approvals.
      const detail = history.state.mode === "detail";
      const viewport = modelRef.current?.historyViewport;
      if (detail && !viewport) {
        if (key.escape) history.showCatalog();
        else if (key.ctrl && input === "c") requestExit();
        return;
      }
      if (
        detail &&
        input === "c" &&
        !key.ctrl &&
        !key.meta &&
        !key.shift &&
        !key.super &&
        !key.hyper &&
        key.eventType !== "release"
      ) {
        copy.history(history.state);
      } else if (key.escape) {
        if (detail) history.showCatalog();
        else setSessionsOpen(false);
      } else if (key.upArrow) {
        if (detail && viewport) history.scroll(-1, viewport.total, viewport.capacity);
        else history.moveSelection(-1);
      } else if (key.downArrow) {
        if (detail && viewport) history.scroll(1, viewport.total, viewport.capacity);
        else history.moveSelection(1);
      } else if (key.pageUp || key.pageDown) {
        if (detail && viewport)
          void history.page(key.pageUp ? -1 : 1, viewport.capacity, viewport.total);
        else void history.loadCatalog(key.pageUp ? "newer" : "older");
      } else if (detail && key.home) {
        void history.home();
      } else if (input === "r") {
        if (detail) void history.retry();
        else void history.loadCatalog();
      } else if (!detail && input === "a") {
        void history.loadCatalog(undefined, true);
      } else if (!detail && input === "v") {
        const selected = modelRef.current?.listSelection;
        if (selected?.kind === "sessions" && selected.id === history.selected?.id)
          void history.viewSelected();
      } else if (key.return) {
        const selected = modelRef.current?.listSelection;
        if (!detail && selected?.kind === "sessions" && selected.id === history.selected?.id) {
          if (history.state.catalog.source === "archives") void history.viewSelected();
          else {
            setSessionsOpen(false);
            void daemonHook.resumeSession(selected.id);
          }
        }
      } else if (key.ctrl && input === "c") {
        requestExit();
      }
      return;
    }
    if (!draftingApproval && statusOpen) {
      // 状态层分页可达；Esc 先取消退出确认、再关闭；确认横幅在层内可见（V07/V08）。
      if (key.escape) {
        if (exitConfirm) cancelExit();
        else {
          setStatusOpen(false);
          setHelpScroll(0);
        }
      } else if (key.ctrl && input === "g") {
        setStatusOpen(false);
        setHelpOpen(true);
      } else if (key.ctrl && input === "r") runProbe();
      else if (key.ctrl && input === "c") requestExit();
      else if (key.pageUp) setHelpScroll((scroll) => Math.max(0, scroll - 3));
      else if (key.pageDown) setHelpScroll((scroll) => scroll + 3);
      return;
    }
    if (!draftingApproval && workspaceDiff.state.open) {
      if (
        key.eventType !== "release" &&
        key.ctrl &&
        input === "c" &&
        !key.meta &&
        !key.shift &&
        !key.super &&
        !key.hyper
      )
        requestExit();
      else
        handleWorkspaceDiffInput(
          input,
          key,
          workspaceDiff,
          daemonHook.workspaceDiff,
          modelRef.current?.workspaceDiffViewport,
        );
      return;
    }
    if (queueEditor.fileMenuOpen) {
      if (draftingApproval) return;
      if (
        (key.eventType !== undefined && key.eventType !== "press") ||
        key.ctrl ||
        key.meta ||
        key.shift ||
        key.super ||
        key.hyper
      )
        return;
      if (key.escape) queueEditor.closeFileMenu();
      else if (key.pageUp || key.pageDown)
        setMessageAnchor(scrollTranscript(modelRef.current?.transcript, key.pageUp ? -3 : 3));
      else if (/^[1-8]$/u.test(input)) queueEditor.chooseFile(Number(input) - 1);
      return;
    }
    if (queueEditor.modeMenuOpen) {
      if (key.eventType === "release") return;
      if (key.escape) queueEditor.closeModeMenu();
      else if (!key.ctrl && !key.meta && !key.super && !key.hyper) {
        if (
          draftingApproval &&
          (modelRef.current?.approvalDraftReady !== true ||
            modelRef.current.approvalDraftMenuVisible !== true)
        )
          return;
        if (input === "1") queueEditor.chooseMode("queue");
        else if (input === "2") queueEditor.chooseMode("interrupt-send");
        else if (input === "3") queueEditor.chooseMode("steer");
        else if (input.toLowerCase() === "c") queueEditor.copyEdit();
      }
      return;
    }
    if (draftingApproval && modelRef.current !== undefined && !modelRef.current.approvalDraftReady)
      return;
    if (draftingApproval && key.ctrl && ["a", "g", "o"].includes(input)) {
      addMessage("审批草稿中请先返回审批或常规界面，再打开其他面板。");
      return;
    }
    if (key.ctrl && (input === "t" || input === "\x14")) {
      if (key.eventType !== "release" && !key.meta && !key.shift && !key.super && !key.hyper) {
        if (draftingApproval) modelRef.current = undefined;
        queueEditor.openModeMenu();
      }
      return;
    }
    if (key.ctrl && (input === "u" || input === "f")) {
      if (key.eventType !== "release" && !key.meta && !key.shift && !key.super && !key.hyper) {
        if (input === "u") queueEditor.rebase();
        else if (draftingApproval)
          addMessage("审批草稿中请返回常规界面后移除文件引用；附件和原稿保留。");
        else {
          queueEditor.removeFile();
          setMessageAnchor(undefined);
        }
      }
      return;
    }
    // Ordinary paste/Shift+Enter edits before suggestion selection.
    if ((key.return || input === "\n" || input === "\r") && (pasteMode || key.shift)) {
      insertDraft(() => composerRef.current.newline());
      return;
    }
    if (
      handleMentionInput(input, key, modelRef.current?.mentionPanel, {
        suggestions: mentionSuggestions,
        transport: mentionTransport,
        composerRef,
        revision: draftGenerationRef.current,
        markEdited,
        addMessage,
      })
    )
      return;
    if (key.ctrl && (input === "o" || input === "\x0f")) {
      if (
        key.eventType !== "release" &&
        !key.meta &&
        !key.shift &&
        !key.super &&
        !key.hyper &&
        !modelRef.current?.mentionPanel
      )
        copying.latest();
      return;
    }
    // DDD20 A：busy 且无浮层时 Esc=中断当前轮（业界惯例：Esc 停轮，Ctrl+C 退出）
    if (key.escape && daemonHook.state.busy) {
      void daemonHook.interruptTurn();
      addMessage("已请求中断当前轮…（运行中的操作可能部分执行）");
      return;
    }
    if (key.ctrl && input === "c") {
      requestExit();
      return;
    }
    daemonHook.noteKeystroke(); // 记录按键时间（审批打字延迟用）
    if (exitConfirm) cancelExit();
    if (key.escape) {
      // Esc 返回编辑视口：关闭局部视图并把消息浏览归零（R07）。
      setMessageAnchor(undefined);
      return;
    }
    if (key.ctrl && input === "g") {
      setHelpOpen(true);
      return;
    }
    if (key.ctrl && input === "r") {
      runProbe();
      return;
    }
    if (key.ctrl && input === "v") {
      // Ctrl+Alt+V is the alternative when the terminal owns Ctrl+V; /image paste
      // remains available when either binding is intercepted by the host.
      if (key.eventType !== "release" && !key.shift && !key.super && !key.hyper) captureClipboard();
      return;
    }
    if (key.ctrl && input === "d") {
      if (key.eventType !== "release") removeLastImage();
      return;
    }
    if (key.ctrl && input === "p") {
      togglePasteMode();
      return;
    }
    if (key.ctrl && input === "a") {
      if (key.eventType !== "release" && !key.meta && !key.shift && !key.super && !key.hyper)
        swarmPanel.openPanel();
      return;
    }
    if (key.ctrl && (input === "n" || input === "\x0e" || input === "j")) {
      // Ctrl+N(0x0e) 与可区分的增强 Ctrl+J（kitty）都是换行；
      // 传统 Ctrl+J 与裸 LF 同码（input="\n"），按统一键码规则走确认。
      insertDraft(() => composerRef.current.newline());
      return;
    }
    if (key.return) {
      if (pasteMode || key.shift) {
        insertDraft(() => composerRef.current.newline());
        return;
      }
      confirmInput();
      return;
    }
    if (input === "\n" || input === "\r") {
      // 裸 LF/CR 未带 return 标志时的统一键码规则：编辑态=确认，粘贴态=换行。
      if (pasteMode) insertDraft(() => composerRef.current.newline());
      else confirmInput();
      return;
    }
    if (key.backspace) {
      composerRef.current.backspace();
      markEdited();
      return;
    }
    if (key.delete) {
      composerRef.current.deleteForward();
      markEdited();
      return;
    }
    if (key.leftArrow) {
      composerRef.current.moveLeft();
      markEdited();
      return;
    }
    if (key.rightArrow) {
      composerRef.current.moveRight();
      markEdited();
      return;
    }
    if (key.upArrow) {
      composerRef.current.moveUp(contentWidth);
      markEdited();
      return;
    }
    if (key.downArrow) {
      composerRef.current.moveDown(contentWidth);
      markEdited();
      return;
    }
    if (key.home) {
      composerRef.current.moveHome(contentWidth);
      markEdited();
      return;
    }
    if (key.end) {
      composerRef.current.moveEnd(contentWidth);
      markEdited();
      return;
    }
    if (key.pageUp) {
      setMessageAnchor(scrollTranscript(modelRef.current?.transcript, -3));
      return;
    }
    if (key.pageDown) {
      setMessageAnchor(scrollTranscript(modelRef.current?.transcript, 3));
      return;
    }
    if (key.tab) {
      insertDraft(() => composerRef.current.insertTab(contentWidth));
      return;
    }
    if (input.length > 0 && !key.ctrl && !key.meta) {
      insertDraft(() => composerRef.current.insert(input));
    }
  });
}
