import { useCallback, type RefObject } from "react";
import { normalizeDraftText, type Composer } from "./composer.js";
import { runRootMemoryCommand } from "./root-memory-command.js";
import { INIT_PROMPT } from "./init-prompt.js";
import { runModelCommand } from "./model-command.js";
import { runMcpCommand } from "./mcp-commands.js";
import { runNetworkCommand } from "./network-commands.js";
import { runSandboxCommand } from "./sandbox-commands.js";
import { runRulesSlash } from "../rules-command.js";
import { ModeSessionUnavailableError } from "./daemon-controls.js";
import { asciiSubmissionDetail } from "./daemon-submission.js";
import { runSchedulerCommand } from "./scheduler-commands.js";
import { forgetMemory, rememberMemory } from "./inventory-commands.js";
import { sanitize } from "./screen-text.js";
import {
  ambiguousLocalCommand,
  LOCAL_COMMANDS,
  sanitizeCommandName,
} from "./root-local-commands.js";
import type { ImageDraft } from "./image-draft.js";
import type { WorkspaceDiffBrowser } from "./workspace-diff-browser.js";
import type { useExitGuard } from "./exit-guard.js";
import type { useSwarmPanel } from "./swarm-panel.js";
import type { useSkillCommands } from "./skill-commands.js";
import type { useMcpPanel } from "./mcp-panel.js";
import type { useModelPanel } from "./model-panel.js";
import type { useModelSetupPanel } from "./model-setup-panel.js";
import type { useDaemonMessages } from "./daemon-messages.js";
import type { useDaemonDraft } from "./daemon-draft.js";
import type { DaemonHook } from "./daemon-types.js";
import type { useQueueMode } from "./queue-mode.js";
import type { QueuePanel } from "./queue-panel.js";
import type { useQueueOriginals } from "./queue-originals.js";
import type { Layout } from "./layout.js";
import type { fitScreenModel } from "./view.js";
import type { HistoryBrowser } from "./history-browser.js";
import type { MemoryBrowser } from "./memory-browser.js";
import type { TuiOptions } from "./session.js";
import type { useComputerCommand } from "./computer-command.js";
import type { useCopy } from "./use-copy.js";

interface RootSubmitOptions {
  approvalDraftRef: RefObject<boolean>;
  modelRef: RefObject<ReturnType<typeof fitScreenModel> | undefined>;
  composerRef: RefObject<Composer>;
  queueOriginals: ReturnType<typeof useQueueOriginals>;
  imageDraft: ImageDraft;
  layout: Pick<Layout, "tier">;
  options: Pick<TuiOptions, "ascii">;
  addMessage: ReturnType<typeof useDaemonMessages>["addMessage"];
  submitDraft: ReturnType<typeof useDaemonDraft>;
  cwd: () => string;
  runComputerCommand: ReturnType<typeof useComputerCommand>;
  copying: ReturnType<typeof useCopy>;
  queueMode: ReturnType<typeof useQueueMode>;
  setupPanel: ReturnType<typeof useModelSetupPanel>;
  modelPanel: ReturnType<typeof useModelPanel>;
  daemonHook: DaemonHook;
  queuePanel: QueuePanel;
  runSkillCommand: ReturnType<typeof useSkillCommands>;
  mcpPanel: ReturnType<typeof useMcpPanel>;
  swarmPanel: ReturnType<typeof useSwarmPanel>;
  pendingImages: ImageDraft["images"];
  setPendingImages: ImageDraft["update"];
  setHelpOpen: (open: boolean) => void;
  setHelpScroll: (scroll: number) => void;
  setStatusOpen: (open: boolean) => void;
  runProbe: () => void;
  requestExit: ReturnType<typeof useExitGuard>["requestExit"];
  setSessionsOpen: (open: boolean) => void;
  history: HistoryBrowser;
  workspaceDiff: WorkspaceDiffBrowser;
  setCompactCount: (count: number) => void;
  openContext: () => void;
  memory: MemoryBrowser;
  setMemoryOpen: (open: boolean) => void;
  captureScene: ReturnType<typeof useDaemonMessages>["captureScene"];
}

/** Routes the committed composer submission through the existing local command owners. */
export function useRootSubmit({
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
}: RootSubmitOptions): () => void {
  return useCallback((): void => {
    if (approvalDraftRef.current && modelRef.current?.approvalDraftReady !== true) return;
    const text = composerRef.current.text;
    const currentRestored = queueOriginals.getRestored();
    const imageCount = imageDraft.images.length;
    const onlyFiles =
      text.trim() === "" &&
      imageCount === 0 &&
      currentRestored?.composer === composerRef.current &&
      (currentRestored.body.files?.length ?? 0) > 0;
    if (text.trim() === "" && imageCount === 0 && !onlyFiles) return;
    if (layout.tier === "critical") {
      addMessage(
        options.ascii
          ? "Terminal too small to submit. Enlarge it and try again."
          : "窗口过小，暂不提交；请扩大窗口后重试。",
      );
      return;
    }
    if (onlyFiles) {
      if (text.length > 0) submitDraft();
      else
        addMessage(
          options.ascii
            ? "Enter a message before sending. File references stay in this draft."
            : "请填写消息后发送；文件引用仍保留在当前草稿中。",
        );
      return;
    }
    const singleLine = !text.includes("\n");
    const trimmed = text.trim();
    const restored = currentRestored;
    if (
      restored?.composer === composerRef.current &&
      text === normalizeDraftText(restored.body.text)
    ) {
      submitDraft();
      return;
    }
    if (ambiguousLocalCommand(text)) {
      addMessage(
        options.ascii
          ? "Command contains line breaks. Remove them before sending. Draft and attachments kept."
          : "命令含换行，请删除多余换行后再发送；草稿和附件已保留。",
      );
      return;
    }
    if (approvalDraftRef.current) {
      if (queueOriginals.blockModeCommand(text) || queueMode.command(text)) return;
      if (singleLine && /^\/image(?:\s|$)/u.test(trimmed)) {
        composerRef.current.clear();
        imageDraft.command(trimmed.slice("/image".length), cwd());
        return;
      }
      if (singleLine && trimmed.startsWith("/")) {
        addMessage(
          options.ascii
            ? "The approval draft supports /queue mode and /image. Return to the main view for other commands. Draft kept."
            : "审批草稿中仅支持 /queue mode 和 /image；其他命令请返回常规界面，原稿已保留。",
        );
        return;
      }
      submitDraft();
      return;
    }
    if (runComputerCommand(text)) return;
    if (copying.command(text)) return;
    if (queueOriginals.blockModeCommand(text)) return;
    if (queueMode.command(text)) return;
    if (queueOriginals.command(text)) return;
    if (singleLine && trimmed === "/model setup") {
      setupPanel.show();
      return;
    }
    if (runModelCommand({ text, panel: modelPanel, addMessage })) return;
    if (
      runRulesSlash({
        text,
        client: daemonHook.rules,
        clear: () => composerRef.current.clear(),
        publish: addMessage,
      })
    )
      return;
    if (trimmed === "/queue" || trimmed === "/queue saved") {
      composerRef.current.clear();
      queuePanel.open(daemonHook, trimmed === "/queue saved");
      return;
    }
    if (restored?.composer === composerRef.current) {
      submitDraft();
      return;
    }
    if (runSkillCommand(text)) return;
    if (runMcpCommand({ text, panel: mcpPanel, composerRef, addMessage, ascii: options.ascii }))
      return;
    if (
      runNetworkCommand({ text, daemon: daemonHook, composerRef, addMessage, ascii: options.ascii })
    )
      return;
    if (
      runSandboxCommand({ text, daemon: daemonHook, composerRef, addMessage, ascii: options.ascii })
    )
      return;
    if (
      runSchedulerCommand({
        text,
        daemon: daemonHook,
        panel: swarmPanel,
        composerRef,
        images: pendingImages,
        setImages: setPendingImages,
        clearImages: (images) => imageDraft.consume(images),
        capturing: imageDraft.capturing,
        submitDraft,
        addMessage,
      })
    )
      return;
    if (singleLine && LOCAL_COMMANDS.has(trimmed)) {
      composerRef.current.clear();
      if (trimmed === "/help") {
        setHelpOpen(true);
        setHelpScroll(0);
      } else if (trimmed === "/status") {
        setStatusOpen(true);
        setHelpScroll(0);
        runProbe();
      } else if (trimmed === "/exit") {
        requestExit("exit");
      } else if (trimmed === "/resume") {
        void daemonHook.resumeSession();
      } else if (trimmed === "/new") {
        void daemonHook.newSession().catch(() => undefined);
      } else if (trimmed === "/sessions") {
        setSessionsOpen(true);
        setHelpScroll(0);
        history.showCatalog();
        if (history.state.catalog.data.length === 0) void history.loadCatalog();
      } else if (trimmed === "/ants") {
        swarmPanel.openPanel();
      } else requestExit("quit");
      return;
    }
    if (singleLine && (trimmed === "/init" || trimmed.startsWith("/init "))) {
      if (daemonHook.state.permissionMode === "plan") {
        addMessage(
          options.ascii
            ? "Plan mode blocks /init. Draft kept. Use /mode confirm or /mode auto, then retry."
            : "计划模式（plan）下写工具已禁用——先 /mode confirm 或 auto 再 /init。",
        );
        return;
      }
      const instructions = trimmed.slice("/init".length).trim();
      const text =
        instructions.length === 0
          ? INIT_PROMPT
          : INIT_PROMPT + "\n\n用户初始化要求：\n" + instructions;
      submitDraft(text, "message", { kind: "init" });
      return;
    }
    if (singleLine && trimmed.startsWith("/")) {
      const args = trimmed.split(/\s+/);
      const commandName = args[0] ?? trimmed;
      if (commandName === "/mode") {
        composerRef.current.clear();
        const mode = args[1];
        if (
          args.length === 2 &&
          mode !== undefined &&
          ["plan", "confirm", "auto", "full"].includes(mode)
        ) {
          void daemonHook.setMode(mode).catch((error: unknown) => {
            if (!options.ascii) {
              addMessage(`模式切换失败：${error instanceof Error ? error.message : "未知错误"}`);
            } else if (error instanceof ModeSessionUnavailableError) {
              addMessage(
                "Cannot change permission mode. Daemon disconnected or no active session.",
              );
            } else {
              const detail =
                error instanceof Error ? asciiSubmissionDetail(error.message) : "Unknown error";
              addMessage(`Permission mode change was not confirmed. Details: ${detail}`);
            }
          });
        } else {
          addMessage(
            options.ascii
              ? "Usage: /mode <plan|confirm|auto|full>"
              : "用法: /mode <plan|confirm|auto|full>",
          );
        }
        return;
      }
      // ── DDD30 高频小件三命令 ──
      if (trimmed === "/diff" || trimmed.startsWith("/diff ")) {
        composerRef.current.clear();
        const target = trimmed.slice("/diff".length).trim();
        void workspaceDiff.open(daemonHook.workspaceDiff, target.length === 0 ? undefined : target);
        return;
      }
      if (trimmed === "/usage") {
        composerRef.current.clear();
        void daemonHook.showUsage();
        return;
      }
      const capacityCommand = /^\/(?:model\s+)?capacity(?:\s+(.*))?$/u.exec(trimmed);
      if (capacityCommand !== null) {
        composerRef.current.clear();
        void daemonHook.capacityCommand(capacityCommand[1] ?? "");
        return;
      }
      if (commandName === "/compact") {
        composerRef.current.clear();
        const instructions = trimmed.slice("/compact".length).trim();
        // DDD19 B3：计数从后端事实源取（成功才计）——压缩完成后刷新 /context 数据
        void daemonHook.compactNow(instructions.length > 0 ? instructions : undefined).then(() =>
          daemonHook.contextBreakdown().then((data) => {
            if (data !== undefined) setCompactCount(data.compactCount);
          }),
        );
        return;
      }
      if (trimmed === "/context") {
        composerRef.current.clear();
        openContext();
        return;
      }
      if (trimmed === "/refresh") {
        composerRef.current.clear();
        void daemonHook.refresh();
        return;
      }
      if (commandName === "/remember") {
        composerRef.current.clear();
        void rememberMemory(
          trimmed.slice("/remember".length),
          daemonHook.memorySave,
          addMessage,
          options.ascii,
        );
        return;
      }
      if (commandName === "/image") {
        composerRef.current.clear();
        imageDraft.command(trimmed.slice("/image".length), cwd());
        return;
      }
      if (commandName === "/screen") {
        composerRef.current.clear();
        imageDraft.screenCommand(trimmed.slice("/screen".length));
        return;
      }
      if (commandName === "/ant") {
        composerRef.current.clear();
        const rest = trimmed.slice("/ant".length).trim();
        const spaceAt = rest.indexOf(" ");
        const antId = spaceAt === -1 ? "" : rest.slice(0, spaceAt).trim();
        const message = spaceAt === -1 ? "" : rest.slice(spaceAt + 1).trim();
        if (antId.length === 0 || message.length === 0) {
          addMessage("用法：/ant <蚁id> <消息>（/ants 面板详情可复制 id）");
          return;
        }
        void daemonHook.antMessage(antId, message).then((result) => {
          if (result === undefined) return;
          addMessage(
            result.ok
              ? `已入邮箱：${sanitizeCommandName(antId)}（处理状态见蚁群/会话事件）`
              : result.unconfirmed
                ? `投递回执未确认：${sanitize(result.reason ?? "未收到有效回执")}；请先查看蚁群，避免重复发送`
                : `消息未受理：${sanitize(result.reason ?? "daemon 未受理消息")}`,
          );
        });
        return;
      }
      if (commandName === "/memory") {
        composerRef.current.clear();
        runRootMemoryCommand(
          trimmed,
          daemonHook,
          memory,
          addMessage,
          setHelpScroll,
          setMemoryOpen,
          options.ascii,
          captureScene,
        );
        return;
      }
      if (commandName === "/forget") {
        composerRef.current.clear();
        void forgetMemory(trimmed.slice("/forget".length), daemonHook, addMessage);
        return;
      }
      const shownCommand = sanitizeCommandName(commandName);
      addMessage(
        options.ascii
          ? `Unknown command ${asciiSubmissionDetail(shownCommand)}. Use /help to see available commands.`
          : `未知命令 ${shownCommand} · 可用 /help 查看已实现命令`,
      );
      return;
    }
    submitDraft();
  }, [
    addMessage,
    options.ascii,
    layout.tier,
    requestExit,
    runProbe,
    daemonHook,
    openContext,
    submitDraft,
    workspaceDiff,
    runSkillCommand,
    runComputerCommand,
    swarmPanel,
    pendingImages,
    imageDraft,
    cwd,
    queueMode,
    queuePanel,
    queueOriginals,
    copying,
    modelPanel,
    setupPanel,
  ]);
}
