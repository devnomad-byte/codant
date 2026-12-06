import { createElement, useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ReactElement } from "react";
import {
  useApp,
  useCursor,
  useIsScreenReaderEnabled,
  usePaste,
  useStdout,
  useWindowSize,
} from "ink";
import { LocalImageInputs } from "@codant/api/local-image-input";
import { pasteTaskText } from "./draft-image-paste.js";
import { ImageDraft } from "./image-draft.js";
import { mentionKey, MentionSuggestions } from "./mention-suggestions.js";
import { WorkspaceDiffBrowser } from "./workspace-diff-browser.js";
import { daemonEndpoint, pingDaemon, type SqliteRuntime } from "@codant/api/client";

import { useDaemon } from "./useDaemon.js";
import { useRootInput } from "./root-input.js";
import { useRootSubmit } from "./root-submit.js";
import { sameMemoryForgetFrame, useRootScreen } from "./root-screen.js";
import { useRootApprovalDraft } from "./root-approval-draft.js";
import { useExitGuard } from "./exit-guard.js";
import { useSwarmPanel } from "./swarm-panel.js";
import { useSkillPanel } from "./skill-panel.js";
import { useSkillCommands } from "./skill-commands.js";
import { useMcpPanel } from "./mcp-panel.js";
import { useModelPanel } from "./model-panel.js";
import { useModelSetupPanel } from "./model-setup-panel.js";
import { useDaemonMessages } from "./daemon-messages.js";
import { useDaemonDraft } from "./daemon-draft.js";
import { useQueueMode } from "./queue-mode.js";
import { QueuePanel } from "./queue-panel.js";
import { useQueueOriginals, type RestoredQueueDraft } from "./queue-originals.js";
import { POSE_COUNT } from "./brand.js";
import { Composer } from "./composer.js";
import { computeLayout } from "./layout.js";
import { draftTextWidth, TuiView } from "./view.js";
import type { ProbeState, ScreenModel, ScreenProps } from "./screen-model-types.js";
import { HistoryBrowser } from "./history-browser.js";
import type { HistoryCloseStatus } from "./history-browser.js";
import { MemoryBrowser } from "./memory-browser.js";
import type { MemoryForgetFrame } from "./memory-browser.js";
import type { TuiOptions } from "./session.js";
import { TuiErrorBoundary } from "./error-boundary.js";
import { useComputerCommand } from "./computer-command.js";
import { useCopy } from "./use-copy.js";
import type { CopyController } from "./copy-controller.js";

const ANIMATION_FRAME_MS = 140;
const ANIMATION_MAX_MS = 800;

interface RootProps {
  readonly sqliteRuntime?: SqliteRuntime;
  readonly inputClose?: { current: (() => Promise<void>) | undefined };
  readonly historyClose?: { current: (() => Promise<HistoryCloseStatus>) | undefined };
  readonly memoryClose?: { current: (() => string | undefined) | undefined };
  readonly signalExit?: { current: (() => void) | undefined };
  readonly copy: CopyController;
  readonly computerClose?: { current: (() => Promise<void>) | undefined };
  readonly setupClose?: { current: (() => Promise<void>) | undefined };
  readonly options: TuiOptions;
  readonly version: string;
  readonly cwd: () => string;
  readonly terminalSize?: () => { columns: number | undefined; rows: number | undefined };
  readonly closing: { current: boolean };
  readonly onExit: (code: number) => void;
  readonly onFatal: (error: unknown) => void;
  readonly onBrandFrame?: (frame: number) => void;
}

export function Root({
  sqliteRuntime,
  inputClose,
  historyClose,
  memoryClose,
  signalExit,
  copy,
  computerClose,
  setupClose,
  options,
  version,
  cwd,
  terminalSize,
  closing,
  onExit,
  onFatal,
  onBrandFrame,
}: RootProps): ReactElement {
  const size = useWindowSize();
  const { stdout } = useStdout();
  const terminalSizeMatches = useCallback((): boolean => {
    try {
      const actual = terminalSize?.() ?? { columns: stdout.columns, rows: stdout.rows };
      return (
        typeof actual.columns === "number" &&
        Number.isInteger(actual.columns) &&
        actual.columns > 0 &&
        typeof actual.rows === "number" &&
        Number.isInteger(actual.rows) &&
        actual.rows > 0 &&
        actual.columns === size.columns &&
        actual.rows === size.rows &&
        stdout.columns === size.columns &&
        stdout.rows === size.rows
      );
    } catch {
      return false;
    }
  }, [terminalSize, stdout, size.columns, size.rows]);
  const screenReader = useIsScreenReaderEnabled();
  const { setCursorPosition } = useCursor();
  const { waitUntilRenderFlush } = useApp();
  const composerRef = useRef(new Composer());
  const exitingRef = useRef(false);
  const probeRunningRef = useRef(false);
  const criticalRef = useRef(false);
  const [, bump] = useReducer((count: number) => count + 1, 0);
  const [probe, setProbe] = useState<ProbeState>({ status: "probing" });
  const { messages, messageAnchor, setMessageAnchor, addMessage, onDaemonEvent, captureScene } =
    useDaemonMessages(options.ascii);
  const modelRef = useRef<ScreenModel | undefined>(undefined);
  const memoryForgetFrameRef = useRef<MemoryForgetFrame | undefined>(undefined);
  const [helpOpen, setHelpOpen] = useState(false);
  const [helpScroll, setHelpScroll] = useState(0);
  const [statusOpen, setStatusOpen] = useState(false);
  // DDD13：上下文构成浮层（/context）
  const [contextOpen, setContextOpen] = useState(false);
  const [compactCount, setCompactCount] = useState(0);
  const [contextData, setContextData] = useState<ScreenProps["contextData"]>();
  const contextRequest = useRef<symbol | undefined>(undefined);
  // DDD12：记忆浮层（/memory）
  const [memoryOpen, setMemoryOpen] = useState(false);
  const memoryRef = useRef<MemoryBrowser | undefined>(undefined);
  // DDD11：会话选择器浮层（/sessions）
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const historyRef = useRef<HistoryBrowser | undefined>(undefined);
  const [pasteMode, setPasteMode] = useState(false);
  const pasteModeRef = useRef(false);
  const imageDraftRef = useRef<ImageDraft | undefined>(undefined);
  const draftGenerationRef = useRef(0);
  const [brandFrame, setBrandFrame] = useState(0);
  const [edited, setEdited] = useState(false);
  const workspaceDiffRef = useRef<WorkspaceDiffBrowser | undefined>(undefined);
  const workspaceDiff = (workspaceDiffRef.current ??= new WorkspaceDiffBrowser(bump));
  const mentionSuggestionsRef = useRef<MentionSuggestions | undefined>(undefined);
  const mentionSuggestions = (mentionSuggestionsRef.current ??= new MentionSuggestions(bump));

  const composer = composerRef.current;
  const layout = computeLayout({
    columns: size.columns,
    rows: size.rows,
    // 对话预算与开场图案分开计算，首条提交不改变品牌尺寸。
    hasMessages: messages.some(
      (m) => m.kind === "user" || m.kind === "assistant" || m.kind === "tool",
    ),
    ...(messages.length > 0 ? { hasNotes: true } : {}),
  });
  criticalRef.current = layout.tier === "critical";
  const width = layout.usableColumns;
  const contentWidth = draftTextWidth(width);
  const draftLines = composer
    .visualLines(draftTextWidth(width))
    .map((line) => ({ text: line.clusters.join("") }));
  const cursorVisual = composer.cursorVisual(draftTextWidth(width));

  const runProbe = useCallback((): void => {
    if (probeRunningRef.current || closing.current) return;
    probeRunningRef.current = true;
    setProbe({ status: "probing" });
    void pingDaemon().then(
      (result) => {
        probeRunningRef.current = false;
        if (closing.current) return;
        setProbe({ status: "ok", at: new Date(), instanceId: result.instanceId });
      },
      (error: unknown) => {
        probeRunningRef.current = false;
        if (closing.current) return;
        const message = error instanceof Error ? error.message : "未知错误";
        setProbe({ status: "fail", versionMismatch: message.includes("-32001") });
      },
    );
  }, [closing]);

  useEffect(() => {
    runProbe();
  }, [runProbe]);

  const daemonHook = useDaemon(
    (event) => {
      if (event.kind === "session-restored" || event.kind === "session-cleared") copy.dismiss();
      if (
        (event.kind === "session-restored" || event.kind === "session-cleared") &&
        !event.preserveDraft
      ) {
        draftGenerationRef.current += 1;
        imageDraftRef.current?.reset();
      }
      onDaemonEvent(event);
    },
    daemonEndpoint(),
    options.mode,
    options.continueLast,
    sqliteRuntime,
    closing,
    captureScene,
    options.ascii,
  );
  if (computerClose) computerClose.current = daemonHook.computer.close;
  if (inputClose) inputClose.current = daemonHook.closeInputs;
  useEffect(
    () => workspaceDiff.sync(daemonHook.workspaceDiff),
    [workspaceDiff, daemonHook.workspaceDiff],
  );
  useEffect(
    () => () => {
      void workspaceDiff.dispose().catch(onFatal);
    },
    [workspaceDiff, onFatal],
  );
  const draftRevision = draftGenerationRef.current;
  const savedMentionPanel = mentionSuggestions.panel;
  const mentionPanel =
    savedMentionPanel !== undefined &&
    savedMentionPanel.revision === draftRevision &&
    savedMentionPanel.owner === daemonHook.fileSuggestions.owner &&
    daemonHook.fileSuggestions.isCurrent() &&
    savedMentionPanel.key === mentionKey(composer.text, composer.cursorUtf16)
      ? savedMentionPanel
      : undefined;
  useEffect(() => {
    mentionSuggestions.update(
      daemonHook.fileSuggestions,
      composer.text,
      composer.cursorUtf16,
      draftRevision,
    );
  }, [
    mentionSuggestions,
    daemonHook.fileSuggestions,
    composer.text,
    composer.cursorUtf16,
    draftRevision,
  ]);
  useEffect(() => () => mentionSuggestions.cancel(), [mentionSuggestions]);

  const imageDraft = (imageDraftRef.current ??= new ImageDraft(
    new LocalImageInputs(),
    bump,
    addMessage,
    options.ascii,
  ));
  const pendingImages = imageDraft.images,
    setPendingImages = imageDraft.update;
  useEffect(
    () => () => {
      void imageDraft.drain().catch(onFatal);
    },
    [imageDraft, onFatal],
  );
  const swarmPanel = useSwarmPanel(
    daemonHook.swarm,
    daemonHook.refreshSwarm,
    daemonHook.scheduler,
    options.ascii,
  );
  const swarmOpen = swarmPanel.props.swarmOpen === true;
  const skillPanel = useSkillPanel(daemonHook.skills, process.cwd(), options.ascii);
  const mcpPanel = useMcpPanel(daemonHook.mcp);
  const modelPanel = useModelPanel(daemonHook.modelSelection);
  const setupPanel = useModelSetupPanel(
    daemonHook.modelSetup,
    options.setup === true,
    async () => {
      const source = daemonHook.modelSelection;
      if (source.sessionId !== undefined && source.isCurrent())
        await source.query({ sessionId: source.sessionId });
    },
    options.ascii,
  );
  if (setupClose) setupClose.current = () => setupPanel.controller.close();
  const queueMode = useQueueMode(
    daemonHook,
    composerRef,
    addMessage,
    draftGenerationRef,
    options.ascii,
  );
  const queueOriginals = useQueueOriginals(
    daemonHook,
    composerRef,
    imageDraft,
    draftGenerationRef,
    addMessage,
    queueMode.ordinaryMessage,
    onDaemonEvent,
    captureScene,
    options.ascii,
  );
  const getRestoredRef = useRef(queueOriginals.getRestored);
  getRestoredRef.current = queueOriginals.getRestored;
  const queuePanelRef = useRef<QueuePanel | undefined>(undefined);
  const queuePanel = (queuePanelRef.current ??= new QueuePanel(bump, addMessage, options.ascii));
  const unsupportedQueue = daemonHook.inputQueue.unsupported;
  useEffect(() => queuePanel.bindEditor(queueOriginals.edit), [queuePanel, queueOriginals.edit]);
  useEffect(
    () => queuePanel.sync(daemonHook.inputQueue.state, unsupportedQueue),
    [queuePanel, daemonHook.inputQueue.state, unsupportedQueue],
  );
  const runSkillCommand = useSkillCommands({
    daemon: daemonHook,
    panel: skillPanel,
    composerRef,
    images: pendingImages,
    setImages: setPendingImages,
    clearImages: (images) => imageDraft.consume(images),
    capturing: imageDraft.capturing,
    delivery: queueMode.delivery,
    newDraft: queueMode.newDraft,
    draftGenerationRef,
    addMessage,
  });
  const history = (historyRef.current ??= new HistoryBrowser(
    daemonHook.history,
    bump,
    options.ascii,
  ));
  if (historyClose) historyClose.current = () => history.dispose();
  const copying = useCopy(
    copy,
    messages,
    composer,
    daemonHook.state.sessionId,
    history,
    () => setSessionsOpen(true),
    bump,
  );
  const memoryMounted = useRef(true);
  const memory = (memoryRef.current ??= new MemoryBrowser(daemonHook.memory, bump, (message) => {
    if (memoryMounted.current && !closing.current) addMessage(message);
  }));
  if (memoryClose) memoryClose.current = () => memory.forgetExitNotice();
  useEffect(() => {
    if (daemonHook.state.status !== "connected") memory.cancel(true);
  }, [daemonHook.state.status, memory]);
  useEffect(() => {
    memoryMounted.current = true;
    return () => {
      memoryMounted.current = false;
      memory.cancel();
    };
  }, [memory]);
  useEffect(() => {
    if (daemonHook.state.status !== "connected") history.disconnected();
  }, [daemonHook.state.status, history]);
  useEffect(
    () => () => {
      const operation = history.dispose();
      if (historyClose) {
        // The session consumes this same result, including on abnormal unmount.
        void operation.catch(() => undefined);
        return;
      }
      void operation.then(
        (status) => {
          try {
            for (const notice of status.unconfirmed) process.stderr.write(`${notice}\n`);
            if (status.failures.length)
              process.stderr.write("History overlay close failed: resource close unconfirmed\n");
          } catch {
            /* Diagnostic only. */
          }
        },
        (error: unknown) => {
          try {
            process.stderr.write(`History overlay close failed: ${String(error)}\n`);
          } catch {
            /* Diagnostic only. */
          }
        },
      );
    },
    [history, historyClose],
  );
  const submitDraft = useDaemonDraft({
    ascii: options.ascii,
    daemon: daemonHook,
    composerRef,
    pendingImages,
    imageOwner: imageDraft,
    clearImages: (images) => imageDraft.consume(images),
    draftGenerationRef,
    capturing: imageDraft.capturing,
    addMessage,
    delivery: queueMode.delivery,
    newDraft: (owner?: RestoredQueueDraft) => {
      if (queueOriginals.getRestored() !== owner) return;
      queueMode.newDraft();
      queueOriginals.newDraft(owner);
    },
    restored: queueOriginals.restored,
    getRestored: queueOriginals.getRestored,
  });
  const runComputerCommand = useComputerCommand(
    daemonHook,
    composer,
    addMessage,
    options.computerAllow,
  );
  const {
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
  } = useRootApprovalDraft({
    daemonHook,
    modelRef,
    composerRef,
    draftGenerationRef,
    imageDraft,
    size,
    queueMode,
    queueOriginals,
    getRestoredRef,
  });

  // DDD10：自动拉起后连接成功——刷新启动时失败的探测行，消除两行状态自相矛盾。
  useEffect(() => {
    if (daemonHook.state.status === "connected") runProbe();
  }, [daemonHook.state.status, runProbe]);

  useEffect(() => {
    if (!options.animation || edited || screenReader) return;
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started >= ANIMATION_MAX_MS) {
        clearInterval(timer);
        return;
      }
      // 极小窗口冻结动画状态更新；观察钩子报告实际采用的帧值（N01/V09）。
      setBrandFrame((frame) => {
        if (criticalRef.current) {
          onBrandFrame?.(frame);
          return frame;
        }
        const next = (frame + 1) % POSE_COUNT;
        onBrandFrame?.(next);
        return next;
      });
    }, ANIMATION_FRAME_MS);
    return () => clearInterval(timer);
  }, [options.animation, edited, screenReader]);

  const onExitSafe = useCallback(
    (code: number): void => {
      if (exitingRef.current) return;
      exitingRef.current = true;
      closing.current = true;
      let runtimeStopped: Promise<void>;
      try {
        daemonHook.stopRuntime?.();
        runtimeStopped = Promise.resolve();
      } catch (error) {
        runtimeStopped = Promise.reject(error);
      }
      void Promise.all([
        runtimeStopped,
        imageDraft.drain(),
        copy.close(),
        daemonHook.computer.close(),
        daemonHook.closeInputs?.(),
      ]).then(() => onExit(code), onFatal);
    },
    [
      closing,
      onExit,
      onFatal,
      imageDraft,
      copy,
      daemonHook.computer,
      daemonHook.closeInputs,
      daemonHook.stopRuntime,
    ],
  );
  const { requestExit, cancelExit, exitConfirm, exitWarning, exitConfirmation } = useExitGuard({
    ascii: options.ascii,
    ...(signalExit === undefined ? {} : { signalExit }),
    hasVolatileInputs: () =>
      daemonHook.hasVolatileInputs?.() === true ||
      submitDraft.hasPending() ||
      runSkillCommand.hasPending(),
    canConfirm: (owner) =>
      modelRef.current?.exitConfirmation === owner && modelRef.current.exitActionVisible === true,
    hasDraft: () => {
      const restored = queueOriginals.getRestored();
      return (
        !composerRef.current.isEmpty ||
        imageDraft.images.length > 0 ||
        imageDraft.capturing ||
        (restored !== undefined &&
          restored.composer === composerRef.current &&
          (restored.body.files?.length ?? 0) > 0)
      );
    },
    exit: () => onExitSafe(0),
    saveAndExit: async () => {
      await daemonHook.exitSession();
      onExitSafe(0);
    },
  });

  const markEdited = useCallback((): void => {
    draftGenerationRef.current += 1;
    setEdited(true);
    cancelExit();
    bump();
  }, [cancelExit]);

  const insertDraft = useCallback(
    (perform: () => "ok" | "limit"): void => {
      if (perform() === "limit") {
        addMessage(
          "草稿已达 " +
            composerRef.current.maxBytes / 1024 +
            " KiB 上限，本次输入已拒绝；原稿保留。",
        );
      }
      markEdited();
    },
    [addMessage, markEdited],
  );

  const { contextBreakdown } = daemonHook;
  const openContext = useCallback((): void => {
    const request = Symbol("context panel");
    contextRequest.current = request;
    setContextData(undefined);
    setHelpScroll(0);
    setContextOpen(true);
    const isCurrent = () => contextRequest.current === request && !closing.current;
    void contextBreakdown().then(
      (data) => {
        if (!isCurrent()) return;
        setContextData(data ?? null);
        if (data !== undefined) setCompactCount(data.compactCount);
      },
      () => {
        if (isCurrent()) setContextData(null);
      },
    );
  }, [closing, contextBreakdown]);
  const closeContext = (): void => {
    contextRequest.current = undefined;
    setContextOpen(false);
  };

  const confirmInput = useRootSubmit({
    approvalDraftRef,
    modelRef,
    composerRef,
    queueOriginals,
    imageDraft,
    layout,
    options,
    addMessage,
    submitDraft,
    cwd,
    runComputerCommand,
    copying,
    queueMode,
    setupPanel,
    modelPanel,
    daemonHook,
    queuePanel,
    runSkillCommand,
    mcpPanel,
    swarmPanel,
    pendingImages,
    setPendingImages,
    setHelpOpen,
    setHelpScroll,
    setStatusOpen,
    runProbe,
    requestExit,
    setSessionsOpen,
    history,
    workspaceDiff,
    setCompactCount,
    openContext,
    memory,
    setMemoryOpen,
    captureScene,
  });

  useRootInput({
    copy,
    copying,
    queueEditor: queueOriginals,
    queuePanel,
    exitingRef,
    approvalId,
    approvalDraft: approvalDraftInput,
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
    closeContext,
    memoryOpen,
    workspaceDiff,
    memory,
    memoryForgetFrameShown: (frame) =>
      terminalSizeMatches() && sameMemoryForgetFrame(frame, memoryForgetFrameRef.current),
    invalidateMemoryForgetFrame: () => {
      memoryForgetFrameRef.current = undefined;
    },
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
    captureClipboard: () => imageDraft.clipboard(),
    removeLastImage: () => imageDraft.remove(),
    togglePasteMode: () => {
      pasteModeRef.current = !pasteModeRef.current;
      setPasteMode(pasteModeRef.current);
    },
    pasteMode,
    mentionSuggestions,
    mentionTransport: daemonHook.fileSuggestions,
    draftGenerationRef,
    markEdited,
    insertDraft,
    confirmInput,
    contentWidth,
  });

  usePaste((text) => {
    if (approvalFocusStale) return;
    if (
      focusSettlementConfirmed &&
      !consumeApprovalResume(modelRef.current?.normalInputVisible === true)
    )
      return;
    if (approvalDraftRef.current) {
      if (
        !exitingRef.current &&
        !closing.current &&
        layout.tier !== "critical" &&
        (modelRef.current === undefined || modelRef.current.approvalDraftReady === true) &&
        !queueOriginals.editorMenuOpen()
      )
        insertDraft(() => composerRef.current.insert(text));
      return;
    }
    if (setupPanel.controller.open) {
      if (!exitingRef.current && !closing.current && daemonHook.approval === undefined)
        setupPanel.paste(text, modelRef.current);
      return;
    }
    if (
      exitingRef.current ||
      closing.current ||
      copy.state.open ||
      daemonHook.approval !== undefined ||
      helpOpen ||
      statusOpen ||
      contextOpen ||
      memoryOpen ||
      skillPanel.open ||
      mcpPanel.open ||
      modelPanel.open ||
      sessionsOpen ||
      swarmOpen ||
      workspaceDiff.state.open ||
      queueOriginals.editorMenuOpen() ||
      queuePanel.state.open
    )
      return;
    const sceneCurrent = captureScene();
    pasteTaskText(text, {
      workspace: cwd(),
      editor: composerRef,
      revision: draftGenerationRef,
      images: imageDraft,
      insert: insertDraft,
      allowsAttachment: () =>
        sceneCurrent() &&
        !exitingRef.current &&
        !closing.current &&
        !approvalDraftRef.current &&
        !pasteModeRef.current &&
        !copy.state.open &&
        !queueOriginals.editorMenuOpen() &&
        modelRef.current?.normalInputVisible === true,
    });
  });

  const { model, accent } = useRootScreen({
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
  });
  return createElement(TuiErrorBoundary, { onFatal }, createElement(TuiView, { model, accent }));
}
