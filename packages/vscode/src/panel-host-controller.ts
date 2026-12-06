import {
  sessionStartResponseSchema,
  sessionAttachResponseSchema,
  sessionResumeResponseSchema,
  sessionStateNotificationSchema,
  approvalRespondResponseSchema,
  modeSetResponseSchema,
  sessionInterruptResponseSchema,
} from "@codant/api/protocol";
import type {
  ApprovalNotice,
  ApprovalClosedNotification,
} from "@codant/api/approval-notice-protocol";
import type { InputImage } from "@codant/api/image-input-protocol";
import type { BridgeInputViewOwner, BridgeStatus, SessionEventWireLike } from "./bridge-client.js";
import type {
  PanelActionCommand,
  PanelHistoryImageReply,
  PanelSnapshot,
  PanelMode,
  ApprovalDecision,
} from "./panel-types.js";
import { BridgeClient } from "./bridge-client.js";
import { BridgeCallError } from "./bridge-rpc-owner.js";
import { parsePanelCommand } from "./panel-command.js";
import { emptyPanelSnapshot, emptyRead, PanelScene } from "./panel-scene.js";
import type { PanelCapture } from "./panel-scene.js";
import { PanelDraftController } from "./panel-draft-controller.js";
import { PanelReadController } from "./panel-read-controller.js";
import { PanelInspectController } from "./panel-inspect-controller.js";
import { PanelFileController } from "./panel-file-controller.js";
import { PanelQueueController } from "./panel-queue-controller.js";
import { PanelQueueActions } from "./panel-queue-actions.js";
import { PanelOriginalsController } from "./panel-originals-controller.js";
import { PanelInputViews } from "./panel-input-views.js";
import { PanelLocalDrafts } from "./panel-local-drafts.js";

type EarlyNotice =
  | { kind: "event"; value: SessionEventWireLike }
  | { kind: "state"; value: ReturnType<typeof sessionStateNotificationSchema.parse> }
  | { kind: "approval"; value: ApprovalNotice }
  | { kind: "approvalClosed"; value: ApprovalClosedNotification };
interface EarlyAttach {
  readonly owner: PanelCapture;
  readonly sessionId: string;
  readonly transport: BridgeInputViewOwner;
  readonly notices: EarlyNotice[];
  bytes: number;
  failed: boolean;
}

class AutoAttachWorkspaceRemoved extends Error {}

export interface PanelHostPorts {
  trusted(): boolean;
  recordPath(): string | undefined;
  chooseRecord(): Promise<string | undefined>;
  saveRecord(path: string): Promise<void>;
  chooseWorkspace(): Promise<{ path: string; label: string } | undefined>;
  workspaceCurrent?(path: string): boolean;
  chooseImage(current: () => boolean): Promise<InputImage | undefined>;
  chooseFile(paths: readonly string[]): Promise<string | undefined>;
  openDiffFile(root: string, path: string, current: () => boolean): Promise<void>;
  notifyApproval(notice: ApprovalNotice): Promise<"approved" | "denied" | undefined>;
  publish(snapshot: PanelSnapshot): void;
}
interface PanelHistoryImagePage {
  current(): boolean;
  reply(message: PanelHistoryImageReply): Promise<void>;
}
const historyOnlyActions = new Set<PanelActionCommand["command"]>([
  "catalog.open",
  "catalog.more",
  "catalog.previous",
  "history.open",
  "history.more",
  "history.close",
]);

/** Sole typed panel host. Private record/transport/read handles stay outside every page snapshot. */
export class PanelHostController {
  readonly scene: PanelScene;
  readonly drafts: PanelDraftController;
  readonly reads: PanelReadController;
  readonly inspect: PanelInspectController;
  readonly files: PanelFileController;
  readonly queue: PanelQueueController;
  readonly queueActions: PanelQueueActions;
  readonly originals: PanelOriginalsController;
  readonly inputViews: PanelInputViews;
  readonly localDrafts: PanelLocalDrafts;
  readonly #approvals = new Map<
    string,
    { client: BridgeClient; generation: number; closed?: ApprovalClosedNotification }
  >();
  #stateStop: (() => void) | undefined;
  #sceneChange = false;
  #pendingAttach: { client: BridgeClient; generation: number; sessionId: string } | undefined;
  #attachedSelection: { client: BridgeClient; generation: number; sessionId: string } | undefined;
  // A reconnect uses the same BridgeClient; an explicit bridge selection creates a new one.
  #selectionClient: BridgeClient | undefined;
  #selectionSource: string | undefined;
  #selectionWorkspace: string | undefined;
  #reconnectCandidate: { client: BridgeClient; source: string } | undefined;
  #earlyAttach: EarlyAttach | undefined;
  #attachWarning:
    | { client: BridgeClient; dataDirectory: string; instanceId: string | undefined; text: string }
    | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;
  #failure: unknown;
  readonly #historyOnlyBase = emptyPanelSnapshot();
  #originalCopy: { readonly pending: NonNullable<PanelSnapshot["localOriginalCopy"]> } | undefined;
  #sessionRecovery:
    { owner: PanelCapture; value: NonNullable<PanelSnapshot["sessionResult"]> } | undefined;
  constructor(private readonly ports: PanelHostPorts) {
    this.scene = new PanelScene((snapshot) => this.#publish(snapshot));
    this.drafts = new PanelDraftController(this.scene, () => this.ports.trusted());
    this.localDrafts = new PanelLocalDrafts(
      this.scene,
      this.drafts,
      (path) => this.ports.workspaceCurrent?.(path) === true,
      (owner) => this.#attached(owner),
    );
    this.reads = new PanelReadController(this.scene, () => !this.#historyOnly());
    this.inspect = new PanelInspectController(this.scene);
    this.files = new PanelFileController(this.scene, this.drafts);
    this.queue = new PanelQueueController(this.scene);
    this.queueActions = new PanelQueueActions(this.scene, this.queue);
    this.inputViews = new PanelInputViews(this.scene);
    this.originals = new PanelOriginalsController(this.scene, this.drafts, () =>
      this.ports.trusted(),
    );
  }
  get failureCause(): unknown {
    return this.#failure;
  }
  #historyOnly(): boolean {
    return !this.ports.trusted() || this.scene.client?.readOnlyHistory === true;
  }
  #project(snapshot: PanelSnapshot): PanelSnapshot {
    if (this.#historyOnly()) {
      const client = this.scene.client;
      const reading = client?.readOnlyHistory === true;
      const base = this.#historyOnlyBase;
      return {
        ...base,
        historyOnly: true,
        viewId: snapshot.viewId,
        sceneRevision: snapshot.sceneRevision,
        connection: reading ? snapshot.connection : base.connection,
        features: reading && snapshot.features.includes("history") ? ["history"] : [],
        catalog: reading ? snapshot.catalog : base.catalog,
        history: reading ? snapshot.history : base.history,
        notice: this.ports.trusted()
          ? "当前桥仅供查看历史。请重新选择桥以使用可信工作区功能。"
          : "受限工作区仅可明确选择本机桥并查看会话目录和历史。",
      };
    }
    const recovery = this.#sessionRecovery;
    return {
      ...snapshot,
      ...this.localDrafts.snapshot(),
      ...(snapshot.sessionResult === undefined
        ? {}
        : {
            sessionResult: {
              ...snapshot.sessionResult,
              attachable:
                recovery !== undefined &&
                this.scene.current(recovery.owner) &&
                this.ports.workspaceCurrent?.(recovery.owner.cwd) === true,
              currentSource:
                recovery !== undefined &&
                this.scene.client === recovery.owner.client &&
                recovery.owner.client.connected &&
                recovery.owner.generation === recovery.owner.client.generation &&
                (snapshot.sessionResult.ready
                  ? snapshot.sessionId === snapshot.sessionResult.result.sessionId
                  : this.scene.current(recovery.owner)),
            },
          }),
    };
  }
  viewSnapshot(): PanelSnapshot {
    return this.#project(this.scene.snapshot);
  }
  #publish(snapshot: PanelSnapshot): void {
    this.ports.publish(this.#project(snapshot));
  }
  ready(): void {
    this.scene.patch({});
  }
  trustChanged(): void {
    this.files.dismiss();
    const client = this.scene.client;
    if (client?.readOnlyHistory === true) {
      this.#publish(this.scene.snapshot);
      return;
    }
    if (!this.#closed && !this.ports.trusted() && client !== undefined && !client.readOnlyHistory) {
      this.#stateStop?.();
      this.#stateStop = undefined;
      this.#revokeWorkspace(client);
      void client
        .close()
        .catch((cause: unknown) => this.#failed(cause, "信任变化后原桥关闭未确认。"));
      return;
    }
    if (!this.#closed && client !== undefined && this.scene.snapshot.sessionId !== null) {
      const cwd = client.connected
        ? this.scene.capture(false).cwd
        : this.#selectionClient === client || this.#reconnectCandidate?.client === client
          ? this.#selectionWorkspace
          : undefined;
      if (
        !this.ports.trusted() ||
        (cwd !== undefined && (cwd.length === 0 || this.ports.workspaceCurrent?.(cwd) !== true))
      )
        this.#revokeWorkspace(client);
    }
    this.#publish(this.scene.snapshot);
  }
  #revokeWorkspace(client: BridgeClient): void {
    const transport = client.connected ? client.captureInputViewOwner() : undefined;
    this.drafts.remember();
    this.#pendingAttach = undefined;
    this.#attachedSelection = undefined;
    this.#selectionClient = undefined;
    this.#selectionWorkspace = undefined;
    this.#reconnectCandidate = undefined;
    this.scene.invalidate();
    this.scene.patch({
      features: client.connected
        ? this.scene
            .features(client)
            .filter((feature) => ["history", "sessionAttach", "sessionResume"].includes(feature))
        : [],
      session: { busy: false, phase: "工作区已变化", mode: null },
      inputQueue: emptyRead(),
      notice: "原工作区或信任已变化；原稿保留，请明确选择当前工作区和会话。",
    });
    if (transport !== undefined)
      void Promise.allSettled([this.queue.close(), this.inputViews.close()]).then((results) => {
        const failures = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason as unknown] : [],
        );
        if (failures.length > 0) {
          transport.retire("原工作区变化后的观察关闭未确认，已退休原桥连接。");
          this.#failed(new AggregateError(failures), "原工作区观察关闭未确认。");
        }
      });
  }
  #trusted(): void {
    if (this.#historyOnly()) throw new Error("此操作需要受信任工作区与普通桥。");
  }
  async receive(raw: unknown, imagePage?: PanelHistoryImagePage): Promise<void> {
    let command: ReturnType<typeof parsePanelCommand> = null;
    try {
      command = parsePanelCommand(raw);
      if (command === null) return;
      if (command.command === "ready") {
        this.ready();
        return;
      }
      const historyOnly = this.#historyOnly();
      const origin = historyOnly
        ? { ...command, sessionId: this.scene.snapshot.sessionId }
        : command;
      if (
        this.#closed ||
        (historyOnly && command.sessionId !== null) ||
        !this.scene.accepts(origin)
      )
        return;
      if (command.command === "history.imageCancel") {
        if (historyOnly) return;
        if (imagePage?.current())
          this.reads.cancelHistoryImage(command.readerId, command.requestId);
        return;
      }
      if (command.command === "history.image") {
        if (historyOnly || imagePage === undefined) return;
        const selection = command;
        const current = () =>
          !this.#closed &&
          !this.#sceneChange &&
          this.ports.trusted() &&
          this.scene.accepts(selection) &&
          imagePage.current();
        await this.reads.previewHistoryImage(selection, current, async (image) => {
          if (!current()) return;
          const { viewId, sceneRevision, sessionId, readerId, requestId } = selection;
          await imagePage.reply({
            version: 1,
            kind: "history-image",
            viewId,
            sceneRevision,
            sessionId,
            readerId,
            requestId,
            ...(image === null ? { phase: "failed" } : { phase: "available", ...image }),
          });
        });
        return;
      }
      await this.action(command);
    } catch (cause) {
      this.#failed(cause, "操作未确认；原现场、输入稿和已取得快照保留。");
      if (
        (command?.command === "draft.replace" || command?.command === "image.paste") &&
        !this.#closed &&
        this.scene.accepts(command)
      )
        this.scene.patch({
          draft: {
            ...this.scene.snapshot.draft,
            error: "原稿同步未确认；页面中的文字和待处理图片保留，请检查工作区信任后重试。",
          },
        });
      if (
        (command?.command === "originals.copy" || command?.command === "localDraft.copy") &&
        !this.#closed &&
        this.scene.accepts(command) &&
        (this.#originalCopy === undefined ||
          this.scene.snapshot.localOriginalCopy !== this.#originalCopy.pending)
      )
        this.scene.patch({
          localOriginalCopy: {
            operationId: command.command === "originals.copy" ? command.operationId : command.token,
            submissionId: command.submissionId,
            revision: command.revision,
            requestId: command.requestId,
            phase: "failed",
          },
        });
    }
  }
  #failed(cause: unknown, message: string): void {
    this.#failure = cause;
    if (!this.#closed) this.scene.patch({ notice: this.#notice(message) });
  }
  #notice(fallback: string): string {
    const warning = this.#attachWarning,
      client = this.scene.client;
    return warning !== undefined &&
      client !== undefined &&
      (warning.client === client ||
        (warning.instanceId !== undefined &&
          client.dataDirectory === warning.dataDirectory &&
          (!client.connected || client.negotiated?.instanceId === warning.instanceId)))
      ? warning.text
      : fallback;
  }
  async #exclusive(operation: () => Promise<void>): Promise<void> {
    if (this.#closed || this.#sceneChange) throw new Error("原现场切换尚未确认，请等待。");
    this.#sceneChange = true;
    try {
      await operation();
    } finally {
      this.#sceneChange = false;
      this.#resumeAttach();
    }
  }
  #resumeAttach(): void {
    const pending = this.#pendingAttach;
    if (pending === undefined || this.#sceneChange || this.#closed) return;
    this.#pendingAttach = undefined;
    if (
      this.#historyOnly() ||
      this.scene.client !== pending.client ||
      !pending.client.connected ||
      pending.client.generation !== pending.generation ||
      this.scene.snapshot.sessionId !== pending.sessionId
    )
      return;
    const owner = this.scene.capture();
    void this.#exclusive(async () => {
      if (!this.scene.current(owner)) return;
      const workspaceCurrent = (): boolean =>
        owner.cwd.length === 0 || this.ports.workspaceCurrent?.(owner.cwd) === true;
      if (!workspaceCurrent()) {
        this.trustChanged();
        return;
      }
      await this.#attach(owner, pending.sessionId, true, false, () => {
        if (!workspaceCurrent())
          throw new AutoAttachWorkspaceRemoved("原工作区已移除，未自动附着原会话。");
      });
    }).catch((error: unknown) =>
      this.#failed(error, "重连原会话未确认；不会建立新会话或重放原UUID。"),
    );
  }
  #attached(owner: PanelCapture): boolean {
    const selected = this.#attachedSelection;
    return (
      owner.sessionId !== null &&
      selected?.client === owner.client &&
      selected.generation === owner.generation &&
      selected.sessionId === owner.sessionId &&
      this.scene.current(owner)
    );
  }
  #attachedClient(client: BridgeClient): boolean {
    const selected = this.#attachedSelection;
    return (
      selected?.client === client &&
      selected.generation === client.generation &&
      selected.sessionId === this.scene.snapshot.sessionId &&
      this.scene.client === client &&
      client.connected
    );
  }
  #requireAttached(): PanelCapture {
    const owner = this.scene.capture();
    if (!this.#attached(owner))
      throw new Error("当前桥尚未确认附着此会话；请明确新建或选择原会话。原稿保留。");
    return owner;
  }
  #stageEarly(client: BridgeClient, notice: EarlyNotice): boolean {
    const early = this.#earlyAttach;
    if (
      early === undefined ||
      early.owner.client !== client ||
      early.owner.generation !== client.generation ||
      this.scene.client !== client
    )
      return false;
    if (
      (notice.kind === "event" || notice.kind === "state") &&
      notice.value.sessionId !== early.sessionId
    )
      return false;
    if (early.failed) return true;
    try {
      const bytes = Buffer.byteLength(JSON.stringify(notice));
      if (early.notices.length >= 128 || early.bytes + bytes > 256 * 1024)
        throw new Error("原附着窗口事件超出保留预算。");
      early.bytes += bytes;
      early.notices.push(notice);
    } catch (cause) {
      early.failed = true;
      this.#failure = cause;
      this.#attachWarning = {
        client,
        dataDirectory: client.dataDirectory,
        instanceId: client.negotiated?.instanceId,
        text: "原附着窗口事件未完整保留，原连接已退休；请明确重新选择会话并核对历史。",
      };
      this.scene.patch({ notice: this.#attachWarning.text });
      if (this.#selectionClient === client) this.#selectionClient = undefined;
      this.#reconnectCandidate = undefined;
      early.transport.retire("原附着窗口事件未完整保留，已退休原桥连接。");
    }
    return true;
  }
  #sessionEvent(client: BridgeClient, event: SessionEventWireLike): void {
    if (!this.#attachedClient(client)) return;
    const accepted = this.scene.event(client, event);
    if (accepted?.type === "plan/updated" && this.scene.snapshot.features.includes("plan"))
      void this.reads.plan().catch((cause) => this.#failed(cause, "原计划确认读取未完成。"));
  }
  #sessionState(
    client: BridgeClient,
    value: ReturnType<typeof sessionStateNotificationSchema.parse>,
  ): void {
    if (!this.#attachedClient(client) || value.sessionId !== this.scene.snapshot.sessionId) return;
    if (value.status === "unavailable") {
      this.#attachedSelection = undefined;
      this.#selectionClient = undefined;
      this.#reconnectCandidate = undefined;
      void this.inputViews
        .close()
        .catch((error: unknown) => this.#failed(error, "原输入观察关闭未确认。"));
      this.scene.invalidate();
      this.scene.patch({
        features: this.scene
          .features(client)
          .filter((feature) => ["history", "sessionAttach", "sessionResume"].includes(feature)),
        session: {
          ...this.scene.snapshot.session,
          busy: false,
          phase: "原会话已不可用",
          mode: null,
        },
        notice: this.#notice("原会话不可用，保留历史与原稿；请明确选择会话，不会自动重建。"),
      });
    } else this.scene.selected(value.sessionId, value.status === "busy", value.mode, true);
  }
  #drainEarly(
    early: EarlyAttach,
    includeUnconfirmedApprovals: boolean,
    includeSessionEvents = true,
  ): void {
    // Keep the same buffer installed while publishing, including synchronous reentrant notices.
    for (let index = 0; index < early.notices.length && !early.failed; index++) {
      if (!this.#attachedClient(early.owner.client)) break;
      const notice = early.notices[index];
      if (notice === undefined) break;
      if (includeSessionEvents && notice.kind === "event")
        this.#sessionEvent(early.owner.client, notice.value);
      else if (includeSessionEvents && notice.kind === "state")
        this.#sessionState(early.owner.client, notice.value);
      else if (includeUnconfirmedApprovals && notice.kind === "approval")
        this.scene.approval(early.owner.client, notice.value, true);
      else if (notice.kind === "approvalClosed")
        this.#approvalClosed(early.owner.client, notice.value);
    }
  }
  async #releaseReads(): Promise<void> {
    // Each controller retains its first original close Promise and acquired handle on failure.
    const client = this.scene.client;
    const generation = client?.generation;
    const outcomes = await Promise.allSettled([
      this.reads.drainHistory(),
      this.inspect.drainDiff(),
      this.queue.close(),
      this.inputViews.close(),
    ]);
    this.files.dismiss();
    if (client !== undefined && this.scene.client === client && client.generation === generation)
      this.scene.patch({ inputQueue: emptyRead() });
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason as unknown] : [],
    );
    if (failures.length > 0) {
      if (
        client?.connected === true &&
        this.scene.client === client &&
        client.generation === generation
      ) {
        if (client.readOnlyHistory) {
          try {
            await client.close();
          } catch (cause) {
            failures.push(cause);
          }
        } else client.captureInputViewOwner().retire("原读取资源关闭未确认，已退休原桥连接。");
      }
      throw new AggregateError(failures, "原读取资源关闭未确认。");
    }
  }
  async connect(select = false): Promise<void> {
    await this.#exclusive(async () => {
      const readOnlyHistory = !this.ports.trusted();
      if (!select && (readOnlyHistory || this.scene.client?.readOnlyHistory === true)) return;
      if (this.drafts.hasPendingDraftSave) {
        this.scene.patch({ notice: "原输入正在保存，请等保存完成后再切换桥。" });
        return;
      }
      const original = this.scene.client;
      const path = select ? await this.ports.chooseRecord() : this.ports.recordPath();
      if (path === undefined || path.length === 0 || this.#closed) {
        this.scene.patch({ notice: "请明确选择 codant serve --ide 返回的本机准确记录。" });
        return;
      }
      if (!readOnlyHistory) this.#workspaceTrusted();
      if (this.drafts.hasPendingDraftSave) {
        this.scene.patch({ notice: "原输入正在保存，请等保存完成后再切换桥。" });
        return;
      }
      await this.#releaseReads();
      await original?.close();
      if (this.#closed || this.scene.client !== original) return;
      if (!readOnlyHistory) {
        this.#workspaceTrusted();
        if (select) await this.ports.saveRecord(path);
        this.#workspaceTrusted();
      }
      if (this.#closed) return;
      const reconnectSource =
        !readOnlyHistory && !select && original !== undefined && !original.readOnlyHistory
          ? this.#selectionClient === original
            ? this.#selectionSource
            : this.#reconnectCandidate?.client === original
              ? this.#reconnectCandidate.source
              : undefined
          : undefined;
      this.#stateStop?.();
      this.#stateStop = undefined;
      const client: BridgeClient = new BridgeClient(
        path,
        {
          onStatus: (status, detail, cause) => this.#status(client, status, detail, cause),
          onSessionEvent: (event) => {
            if (this.#stageEarly(client, { kind: "event", value: event })) return;
            try {
              this.#sessionEvent(client, event);
            } catch (cause) {
              this.#failed(cause, "原会话事件未通过实际格式校验。");
            }
          },
          onSwarmEvent: () => {
            if (this.scene.client === client) this.inspect.swarmEvent();
          },
          onApprovalRequest: (notice) => {
            if (!this.#stageEarly(client, { kind: "approval", value: notice }))
              this.#approval(client, notice);
          },
          onApprovalClosed: (notice) => {
            if (!this.#stageEarly(client, { kind: "approvalClosed", value: notice }))
              this.#approvalClosed(client, notice);
          },
        },
        { readOnlyHistory },
      );
      this.#reconnectCandidate =
        reconnectSource === undefined ? undefined : { client, source: reconnectSource };
      this.scene.patch({ queuedSubmissions: [] });
      this.scene.bind(client);
      if (readOnlyHistory) {
        this.scene.patch({
          features: [],
          catalog: emptyRead(),
          history: emptyRead(),
        });
      } else if (original?.readOnlyHistory === true) this.scene.invalidate();
      client.connect();
    });
  }
  #workspaceTrusted(): void {
    if (!this.ports.trusted()) throw new Error("工作区信任已变化，请重新选择本机桥。");
  }
  #status(client: BridgeClient, status: BridgeStatus, detail?: string, cause?: unknown): void {
    if (this.#closed || this.scene.client !== client) return;
    if (cause !== undefined) this.#failure = cause;
    if (client.readOnlyHistory) {
      this.scene.status(client, status, detail);
      return;
    }
    if (!this.ports.trusted()) return;
    if (this.#attachedClient(client)) this.drafts.queued.publish();
    else this.scene.patch({ queuedSubmissions: [] });
    const awaitingSelection = status === "connected" && !this.#attachedClient(client);
    this.scene.status(client, status, detail, awaitingSelection);
    if (status !== "connected") {
      this.#pendingAttach = undefined;
      this.#attachedSelection = undefined;
      this.inputViews.disconnected();
      this.queue.disconnected();
      this.#stateStop?.();
      this.#stateStop = undefined;
      return;
    }
    const generation = client.generation;
    const candidate = this.#reconnectCandidate;
    if (candidate?.client === client) {
      this.#reconnectCandidate = undefined;
      const instanceId = client.negotiated?.instanceId;
      if (
        instanceId !== undefined &&
        JSON.stringify([client.dataDirectory, instanceId]) === candidate.source
      )
        this.#selectionClient = client;
    }
    this.#stateStop = client.observe("session/state", (raw) => {
      if (this.scene.client !== client || client.generation !== generation || !client.connected)
        return;
      try {
        const value = sessionStateNotificationSchema.parse(raw);
        if (!this.#stageEarly(client, { kind: "state", value })) this.#sessionState(client, value);
      } catch (error) {
        this.#failed(error, "原会话状态通知未确认。");
      }
    });
    const id = this.scene.snapshot.sessionId;
    if (id !== null && this.#selectionClient === client) {
      this.scene.patch({
        session: { busy: false, phase: "正在确认原会话", mode: null },
        notice: this.#notice("正在确认重连原会话；原稿保留。"),
      });
      this.#pendingAttach = { client, generation, sessionId: id };
      this.#resumeAttach();
    } else if (id !== null) {
      this.scene.patch({
        session: { busy: false, phase: "等待在新桥选择会话", mode: null },
        notice: this.#notice(
          "已切换桥；当前显示的会话和原稿属于原桥。请在新桥明确新建或选择会话。",
        ),
      });
    }
  }
  async #attach(
    owner: PanelCapture,
    id: string,
    preserve = false,
    fresh = false,
    validate?: () => void,
    afterAttached?: () => void,
  ): Promise<void> {
    const transport = owner.client.captureInputViewOwner();
    try {
      await this.inputViews.close();
    } catch (cause) {
      if (this.#selectionClient === owner.client) this.#selectionClient = undefined;
      transport.retire("原输入观察关闭未确认，已退休原桥连接。");
      throw cause;
    }
    if (!this.scene.current(owner)) return;
    const validateDispatch = () => {
      if (!this.scene.current(owner)) throw new Error("原附着现场已变化。");
      this.#trusted();
      if (owner.client.negotiated?.supportsAttachment !== true)
        throw new Error("当前桥未声明会话附着能力。");
      validate?.();
    };
    const early: EarlyAttach = {
      owner,
      sessionId: id,
      transport,
      notices: [],
      bytes: 0,
      failed: false,
    };
    this.#earlyAttach = early;
    let value: ReturnType<typeof sessionAttachResponseSchema.parse>;
    try {
      try {
        validateDispatch();
      } catch (cause) {
        throw new BridgeCallError("not_sent", cause);
      }
      value = sessionAttachResponseSchema.parse(
        await owner.client.call("session/attach", { sessionId: id }, undefined, validateDispatch),
      );
      if (value.sessionId !== id) throw new Error("原附着回执不是所选会话。");
    } catch (cause) {
      const restoreOriginal =
        cause instanceof BridgeCallError && cause.kind === "not_sent" && this.#attached(owner);
      if (restoreOriginal && !early.failed) {
        try {
          this.#drainEarly(early, true, early.sessionId === owner.sessionId);
        } catch (deliveryFailure) {
          if (this.#earlyAttach === early) this.#earlyAttach = undefined;
          if (this.#selectionClient === owner.client) this.#selectionClient = undefined;
          transport.retire("原附着事件处理未确认，已退休原桥连接。");
          throw new AggregateError([cause, deliveryFailure], "原附着事件处理未确认。");
        }
      }
      if (this.#earlyAttach === early) this.#earlyAttach = undefined;
      if (early.failed) {
        if (this.#selectionClient === owner.client) this.#selectionClient = undefined;
        throw cause;
      }
      if (
        cause instanceof BridgeCallError &&
        cause.kind === "not_sent" &&
        cause.cause instanceof AutoAttachWorkspaceRemoved
      ) {
        if (this.scene.current(owner)) {
          this.files.dismiss();
          this.#revokeWorkspace(owner.client);
        }
        return;
      }
      if (this.#selectionClient === owner.client && !restoreOriginal)
        this.#selectionClient = undefined;
      if (this.scene.current(owner)) {
        if (cause instanceof BridgeCallError && cause.kind === "not_sent") {
          if (this.#attached(owner)) {
            if (this.ports.trusted() && this.ports.workspaceCurrent?.(owner.cwd) === true) {
              this.inputViews.open(false);
              try {
                await this.queue.open();
                this.queueActions.publish();
              } catch (reopenFailure) {
                throw new AggregateError([cause, reopenFailure], "原会话队列观察恢复未确认。", {
                  cause,
                });
              }
            }
          } else {
            if (this.#selectionClient === owner.client) this.#selectionClient = undefined;
            transport.retire("原连接尚未确认所选会话，已退休原桥连接。");
          }
        } else {
          if (this.#selectionClient === owner.client) this.#selectionClient = undefined;
          transport.retire("原会话选择未确认，已退休原桥连接。");
        }
      }
      throw cause;
    }
    if (!this.scene.current(owner)) {
      if (this.#earlyAttach === early) this.#earlyAttach = undefined;
      return;
    }
    if (early.failed) {
      if (this.#earlyAttach === early) this.#earlyAttach = undefined;
      throw new Error("原附着窗口事件未完整保留。");
    }
    const instanceId = owner.client.negotiated?.instanceId;
    if (instanceId === undefined) {
      if (this.#earlyAttach === early) this.#earlyAttach = undefined;
      transport.retire("原桥实例未确认，已退休原连接。");
      throw new Error("原桥实例未确认。");
    }
    const source = JSON.stringify([owner.client.dataDirectory, instanceId]);
    const differentSource = this.#selectionSource !== undefined && this.#selectionSource !== source;
    this.drafts.remember();
    this.scene.selected(
      value.sessionId,
      value.status === "busy",
      value.mode,
      preserve,
      differentSource,
    );
    this.#attachedSelection = {
      client: owner.client,
      generation: owner.generation,
      sessionId: value.sessionId,
    };
    this.#selectionClient = owner.client;
    this.#selectionSource = source;
    this.#selectionWorkspace = owner.cwd;
    if (differentSource) this.#approvals.clear();
    if (!preserve) this.drafts.selected(differentSource);
    this.#drainEarly(early, true);
    if (this.#earlyAttach === early) this.#earlyAttach = undefined;
    if (early.failed) throw new Error("原附着窗口事件未完整保留。");
    if (!this.#attachedClient(owner.client)) return;
    afterAttached?.();
    const warning = this.#attachWarning;
    if (
      warning !== undefined &&
      (warning.client === owner.client ||
        (warning.dataDirectory === owner.client.dataDirectory && warning.instanceId === instanceId))
    ) {
      this.#attachWarning = undefined;
      this.scene.patch({ notice: null });
    }
    this.inputViews.open(fresh);
    await this.queue.open();
    this.queueActions.publish();
  }
  async session(
    kind: "new" | "attach" | "resume",
    id?: string,
    source: "sessions" | "archives" = "sessions",
    localToken?: string,
  ): Promise<void> {
    this.#trusted();
    const localOwner = localToken === undefined ? undefined : this.scene.capture(false);
    const local =
      localToken === undefined || localOwner === undefined
        ? undefined
        : this.localDrafts.authorize(localToken, localOwner);
    if (local !== undefined && (kind !== "attach" || local.sessionId !== id))
      throw new Error("本窗口原稿与所选会话不一致。");
    const recovered = this.#sessionRecovery;
    const originalResult =
      kind === "attach" &&
      recovered !== undefined &&
      recovered.value.result.sessionId === id &&
      this.scene.current(recovered.owner);
    if (
      kind !== "new" &&
      (id === undefined || (!this.reads.catalogEntry(id, source) && !originalResult && !local))
    )
      throw new Error("所选会话不是当前宿主颁发的目录或原实际回执。");
    if (kind === "resume" && source === "archives")
      throw new Error("当前原恢复接口仅接受普通会话ID；归档请使用完整只读查看，未改写原归档。");
    await this.#exclusive(async () => {
      let owner = this.scene.capture(false);
      if (kind === "attach" && id !== undefined) {
        await this.#releaseReads();
        if (!this.scene.current(owner)) return;
        await this.#attach(
          owner,
          id,
          false,
          false,
          () => {
            if (originalResult && this.ports.workspaceCurrent?.(owner.cwd) !== true)
              throw new Error("原工作区已不在当前编辑器工作区，不能附着原回执。");
            if (localToken !== undefined && local !== undefined) {
              const verified = this.localDrafts.authorize(localToken, owner, local.draft);
              if (verified.sessionId !== id) throw new Error("原会话已变化。");
            }
          },
          originalResult
            ? () => {
                this.localDrafts.remember(this.scene.capture());
                this.scene.patch({});
              }
            : undefined,
        );
        if (
          originalResult &&
          recovered !== undefined &&
          !this.#closed &&
          this.scene.client === owner.client &&
          owner.client.connected &&
          owner.client.generation === owner.generation &&
          this.scene.snapshot.sessionId === id
        ) {
          this.#sessionResult(owner, recovered.value.method, recovered.value.result, true);
          this.localDrafts.remember(this.scene.capture());
          this.scene.patch({});
        }
        return;
      }
      const selected = await this.ports.chooseWorkspace();
      if (selected === undefined || !this.scene.current(owner)) return;
      if (
        kind === "resume" &&
        (owner.client.negotiated?.supportsAttachment !== true ||
          owner.client.negotiated?.supportsResumeCwd !== true)
      )
        throw new Error("当前桥未声明带工作区的会话恢复能力。");
      await this.#releaseReads();
      if (!this.scene.current(owner)) return;
      this.#trusted();
      if (
        kind === "resume" &&
        (owner.client.negotiated?.supportsAttachment !== true ||
          owner.client.negotiated?.supportsResumeCwd !== true)
      )
        throw new Error("当前桥未声明带工作区的会话恢复能力。");
      this.drafts.remember();
      this.scene.workspace(selected.path, selected.label);
      owner = this.scene.capture(false);
      const method = kind === "new" ? "session/start" : "session/resume";
      const transport = owner.client.captureInputViewOwner();
      const parse = (raw: unknown): NonNullable<PanelSnapshot["sessionResult"]>["result"] => {
        const result =
          kind === "new"
            ? sessionStartResponseSchema.parse(raw)
            : sessionResumeResponseSchema.parse(raw);
        if (kind === "resume" && result.sessionId !== id)
          throw new Error("原恢复回执不是所选会话。");
        return result;
      };
      let value: NonNullable<PanelSnapshot["sessionResult"]>["result"];
      this.#trusted();
      try {
        value = parse(
          await owner.client.call(
            method,
            kind === "new" ? { cwd: selected.path } : { sessionId: id, cwd: selected.path },
            600_000,
            () => {
              if (!this.scene.current(owner)) throw new Error("原会话现场已变化。");
              this.#trusted();
              if (this.ports.workspaceCurrent?.(selected.path) !== true)
                throw new Error("所选工作区已不在当前编辑器工作区。");
              if (
                kind === "resume" &&
                (owner.client.negotiated?.supportsAttachment !== true ||
                  owner.client.negotiated?.supportsResumeCwd !== true)
              )
                throw new Error("当前桥未声明带工作区的会话恢复能力。");
            },
          ),
        );
      } catch (cause) {
        if (this.scene.current(owner)) {
          if (cause instanceof BridgeCallError && cause.kind === "not_sent") {
            if (this.#attached(owner)) this.inputViews.open(false);
            else transport.retire("原连接尚未确认所选会话，已退休原桥连接。");
          } else transport.retire("原会话选择未确认，已退休原桥连接。");
        }
        if (cause instanceof BridgeCallError && cause.acquired !== undefined) {
          try {
            this.#sessionResult(owner, method, parse(cause.acquired), false);
          } catch (invalid) {
            throw new AggregateError(
              [cause, invalid],
              "原调用未确认，已获值不符合原会话回执；保留原失败原因。",
              { cause },
            );
          }
        }
        throw cause;
      }
      this.#attachedSelection = undefined;
      this.#sessionResult(owner, method, value, false);
      if (!this.scene.current(owner)) return;
      await this.#attach(owner, value.sessionId, false, kind === "new", undefined, () => {
        this.localDrafts.remember(this.scene.capture());
        this.scene.patch({});
      });
      const ready =
        !this.#closed &&
        this.scene.client === owner.client &&
        owner.client.connected &&
        owner.client.generation === owner.generation &&
        this.scene.snapshot.sessionId === value.sessionId;
      if (!ready) return;
      this.#sessionResult(owner, method, value, true);
      this.localDrafts.remember(this.scene.capture());
      this.scene.patch({
        notice:
          kind === "resume"
            ? "原会话已恢复；完整历史请从历史目录按原页读取，未将尾部预览当成完整对话。"
            : "已建立所选工作区的新会话。",
      });
    });
  }
  #sessionResult(
    owner: PanelCapture,
    method: "session/start" | "session/resume",
    result: NonNullable<PanelSnapshot["sessionResult"]>["result"],
    ready: boolean,
  ): void {
    const value = { method, result, ready };
    this.#sessionRecovery = { owner, value };
    this.scene.patch({
      sessionResult: value,
      notice: ready
        ? null
        : "已取得原会话ID与完整回执，附着/ready尚未确认；可查询或明确附着原ID，不会重新建立或自动重放。",
    });
  }
  #approval(client: BridgeClient, notice: ApprovalNotice): void {
    if (this.#closed || this.#historyOnly() || !this.#attachedClient(client)) return;
    this.#approvals.set(notice.approvalId, { client, generation: client.generation });
    this.scene.approval(client, notice);
    const original = this.#approvals.get(notice.approvalId);
    void this.ports
      .notifyApproval(notice)
      .then(async (decision) => {
        if (decision === undefined || this.#approvals.get(notice.approvalId) !== original) return;
        await this.approve(notice.approvalId, decision);
      })
      .catch((cause) => {
        if (this.#approvals.get(notice.approvalId) === original)
          this.#failed(cause, "原审批通知或决定未确认；卡片仍保留原预览。");
      });
  }
  #approvalClosed(client: BridgeClient, notice: ApprovalClosedNotification): void {
    const owner = this.#approvals.get(notice.approvalId);
    if (
      this.#closed ||
      owner?.client !== client ||
      this.scene.client !== client ||
      owner.generation !== client.generation ||
      !client.connected
    )
      return;
    owner.closed = notice;
    this.#approvals.delete(notice.approvalId);
    const decisions = {
      approved: "批准一次",
      approved_for_session: "批准本会话",
      denied: "拒绝",
      abort: "中止",
    };
    const text =
      notice.status === "settled"
        ? `后台已结算：${decisions[notice.decision]}。此状态只表示审批决定，不代表工具执行结果。`
        : "后台未能确认原审批结算，已停止接受决定；完整预览保留，请勿重发批准。";
    this.scene.patch({
      approvals: this.scene.snapshot.approvals.map((value) =>
        value.approvalId === notice.approvalId
          ? { ...value, phase: "unavailable", error: text }
          : value,
      ),
    });
  }
  async approve(id: string, decision: ApprovalDecision): Promise<void> {
    this.#trusted();
    // A close may already be staged behind an in-flight attach; never decide until it drains.
    if (this.#earlyAttach !== undefined)
      throw new Error("原会话附着期间审批状态尚未确认，请等待原事件处理。");
    this.#requireAttached();
    const owner = this.#approvals.get(id),
      card = this.scene.snapshot.approvals.find((value) => value.approvalId === id);
    if (
      owner === undefined ||
      card?.phase !== "pending" ||
      this.scene.client !== owner.client ||
      owner.client.generation !== owner.generation ||
      !owner.client.connected
    )
      throw new Error("原审批连接或一次决定归属已失效。");
    const patch = (phase: "pending" | "responding" | "unavailable", error: string | null): void =>
      this.scene.patch({
        approvals: this.scene.snapshot.approvals.map((value) =>
          value.approvalId === id ? { ...value, phase, error } : value,
        ),
      });
    patch("responding", null);
    try {
      approvalRespondResponseSchema.parse(
        await owner.client.call("approval/respond", { approvalId: id, decision }),
      );
      if (
        (this.#approvals.get(id) !== owner &&
          !(
            this.#approvals.get(id) === undefined &&
            owner.closed?.status === "settled" &&
            owner.closed.decision === decision
          )) ||
        this.scene.client !== owner.client ||
        owner.client.generation !== owner.generation
      )
        return;
      this.#approvals.delete(id);
      this.scene.patch({
        approvals: this.scene.snapshot.approvals.filter((value) => value.approvalId !== id),
      });
    } catch (cause) {
      if (
        this.#approvals.get(id) !== owner ||
        this.scene.client !== owner.client ||
        owner.client.generation !== owner.generation
      )
        return;
      this.#failure = cause;
      patch(
        cause instanceof BridgeCallError && cause.kind === "not_sent" ? "pending" : "unavailable",
        "原决定未确认，不猜测批准或自动重送；完整预览保留。",
      );
    }
  }
  async mode(mode: PanelMode): Promise<void> {
    this.#trusted();
    const owner = this.#requireAttached();
    const result = modeSetResponseSchema.parse(
      await owner.client.call("mode/set", { sessionId: owner.sessionId, mode }),
    );
    if (!this.scene.current(owner)) return;
    const confirmed = sessionAttachResponseSchema.shape.mode.parse(result.mode);
    this.scene.patch({ session: { ...this.scene.snapshot.session, mode: confirmed } });
  }
  async interrupt(): Promise<void> {
    this.#trusted();
    const owner = this.#requireAttached();
    const result = sessionInterruptResponseSchema.parse(
      await owner.client.call("session/interrupt", { sessionId: owner.sessionId }),
    );
    if (this.scene.current(owner))
      this.scene.patch({
        notice: result.ok
          ? "原中断请求已接受；实际终态以原事件与任务回执为准。"
          : "原中断未接受：" + (result.reason ?? "原因未提供"),
      });
  }
  async #image(command: {
    readonly submissionId: string;
    readonly revision: number;
  }): Promise<void> {
    this.drafts.assertEditable(command.submissionId, command.revision);
    const owner = this.scene.capture(),
      draft = this.scene.snapshot.draft;
    const current = (): boolean => {
      if (!this.scene.current(owner) || draft !== this.scene.snapshot.draft) return false;
      try {
        this.drafts.assertEditable(command.submissionId, command.revision);
        return true;
      } catch {
        return false;
      }
    };
    const image = await this.ports.chooseImage(current);
    if (image === undefined || !this.scene.current(owner) || draft !== this.scene.snapshot.draft)
      return;
    this.drafts.images({
      command: "image.paste",
      submissionId: command.submissionId,
      revision: command.revision,
      image,
    });
  }
  async #file(command: {
    readonly submissionId: string;
    readonly revision: number;
  }): Promise<void> {
    const owner = this.scene.capture();
    await this.files.query({
      command: "file.query",
      query: "",
      submissionId: command.submissionId,
      revision: command.revision,
    });
    if (!this.scene.current(owner)) return;
    const value = this.scene.snapshot.suggestions.value;
    if (value === null || value.draftRevision !== command.revision) return;
    const selected = await this.ports.chooseFile(
      value.page.items.filter((item) => item.kind !== "directory").map((item) => item.path),
    );
    if (
      !this.scene.current(owner) ||
      value !== this.scene.snapshot.suggestions.value ||
      selected === undefined
    )
      return;
    this.files.select(command.submissionId, command.revision, selected);
  }
  async action(command: PanelActionCommand): Promise<void> {
    if (this.#closed || this.#sceneChange) throw new Error("原现场未就绪。");
    if (this.#historyOnly()) {
      if (command.command === "bridge.select") return this.connect(true);
      if (this.scene.client?.readOnlyHistory !== true || !historyOnlyActions.has(command.command))
        throw new Error("受限工作区仅可明确选择本机桥并查看会话目录和历史。");
    }
    const withoutAttachedSession = [
      "localDraft.show",
      "localDraft.hide",
      "localDraft.attach",
      "bridge.select",
      "bridge.connect",
      "session.new",
      "session.attach",
      "session.resume",
      "catalog.open",
      "catalog.more",
      "catalog.previous",
      "history.open",
      "history.more",
      "history.close",
      "originals.list",
      "originals.show",
      "originals.close",
      "draft.replace",
      "image.paste",
      "image.remove",
      "file.dismiss",
    ];
    if (!withoutAttachedSession.includes(command.command)) this.#requireAttached();
    const readOnly = [
      "localDraft.show",
      "localDraft.hide",
      "bridge.select",
      "bridge.connect",
      "catalog.open",
      "catalog.more",
      "catalog.previous",
      "history.open",
      "history.more",
      "history.close",
      "plan.read",
      "plan.more",
      "context.read",
      "usage.read",
      "usage.more",
      "diff.open",
      "diff.more",
      "diff.refresh",
      "diff.close",
      "swarm.read",
      "submission.status",
      "queue.read",
      "queue.more",
      "queue.saved",
      "queue.savedNext",
      "queue.savedPrevious",
      "queue.savedClose",
      "queue.savedBody",
      "queue.detail",
      "queue.detailClose",
      "queue.status",
      "originals.list",
      "originals.show",
      "originals.close",
    ];
    if (!readOnly.includes(command.command) && command.command !== "approval.respond")
      this.#trusted();
    switch (command.command) {
      case "localDraft.show":
        this.localDrafts.show(command.token);
        return;
      case "localDraft.hide":
        this.localDrafts.hide();
        return;
      case "localDraft.copy": {
        const receipt = {
          operationId: command.token,
          submissionId: command.submissionId,
          revision: command.revision,
          requestId: command.requestId,
        };
        if (this.#originalCopy !== undefined) {
          if (this.scene.snapshot.localOriginalCopy !== this.#originalCopy.pending)
            this.scene.patch({ localOriginalCopy: { ...receipt, phase: "failed" } });
          return;
        }
        const pending = { ...receipt, phase: "pending" as const },
          guard = { pending };
        this.#originalCopy = guard;
        this.scene.patch({ localOriginalCopy: pending });
        try {
          this.#trusted();
          this.localDrafts.copy(
            command.token,
            this.#requireAttached(),
            command.submissionId,
            command.revision,
          );
          if (!this.#closed && this.scene.snapshot.localOriginalCopy === pending)
            this.scene.patch({ localOriginalCopy: { ...receipt, phase: "completed" } });
        } catch (cause) {
          this.#failure = cause;
          if (!this.#closed && this.scene.snapshot.localOriginalCopy === pending)
            this.scene.patch({
              localOriginalCopy: { ...receipt, phase: "failed" },
              notice: "原编辑或目标输入框已变化；未复制，原稿保留。",
            });
        } finally {
          if (this.#originalCopy === guard) this.#originalCopy = undefined;
        }
        return;
      }
      case "localDraft.attach": {
        const owner = this.scene.capture(false);
        const local = this.localDrafts.authorize(command.token, owner);
        return this.session("attach", local.sessionId, "sessions", command.token);
      }
      case "originals.list":
        return this.originals.list();
      case "originals.show":
        return this.originals.show(command.operationId);
      case "originals.check":
        return this.originals.check(command.operationId);
      case "originals.copy": {
        const receipt = {
          operationId: command.operationId,
          submissionId: command.submissionId,
          revision: command.revision,
          requestId: command.requestId,
        };
        if (this.#originalCopy !== undefined) {
          if (this.scene.snapshot.localOriginalCopy !== this.#originalCopy.pending)
            this.scene.patch({
              localOriginalCopy: { ...receipt, phase: "failed" },
              notice: "上一次保稿读取仍在收束；本次未复制，请稍后重新查看。",
            });
          return;
        }
        const pending = { ...receipt, phase: "pending" as const },
          token = { pending };
        this.#originalCopy = token;
        this.scene.patch({ localOriginalCopy: pending });
        try {
          const copied = await this.originals.copy(
            command.operationId,
            command.submissionId,
            command.revision,
          );
          if (!this.#closed && this.scene.snapshot.localOriginalCopy === pending)
            this.scene.patch({
              localOriginalCopy: { ...receipt, phase: copied ? "completed" : "failed" },
            });
        } catch (cause) {
          this.#failure = cause;
          if (!this.#closed && this.scene.snapshot.localOriginalCopy === pending)
            this.scene.patch({
              localOriginalCopy: { ...receipt, phase: "failed" },
              notice: "原保稿或输入框已变化；未复制，请重新查看。",
            });
        } finally {
          if (this.#originalCopy === token) this.#originalCopy = undefined;
        }
        return;
      }
      case "originals.close":
        this.originals.close();
        if (
          this.#originalCopy !== undefined &&
          this.scene.snapshot.localOriginalCopy === this.#originalCopy.pending
        )
          this.scene.patch({
            localOriginalCopy: { ...this.#originalCopy.pending, phase: "failed" },
            notice: "已取消复制；原保稿与输入框保留，原读取仍在收束。",
          });
        return;
      case "queue.compose":
        return this.drafts.composeQueue(
          this.queueActions.selected({
            inputId: command.inputId,
            revision: command.inputRevision,
            queueVersion: command.queueVersion,
          }),
          command.queueVersion,
          command.edit,
          command.submissionId,
          command.revision,
        );
      case "queue.editSave":
      case "queue.editCancel":
      case "queue.editRefresh":
      case "queue.editStatus":
      case "queue.editRelease":
        if ((await this.drafts.editQueue(command)) !== "local_detached")
          return this.queue.refresh();
        return;
      case "draft.deliver":
        return this.drafts.submit(command.submissionId, command.revision, "message", {
          mode: command.mode,
          target: command.target,
        });
      case "queue.read":
        return this.queue.refresh();
      case "queue.more":
        return this.queue.next();
      case "queue.saved":
        return this.queue.saved("first");
      case "queue.savedNext":
        return this.queue.saved("next");
      case "queue.savedPrevious":
        return this.queue.saved("previous");
      case "queue.savedClose":
        return this.queue.closeSaved();
      case "queue.savedBody":
        return this.queue.savedBody(command.inputId, command.revision);
      case "queue.detail":
        return this.queueActions.detail(command);
      case "queue.detailClose":
        return this.queueActions.closeDetail();
      case "queue.moveCancel":
        return this.queueActions.markMove(null);
      case "queue.moveMark":
        return this.queueActions.markMove(command);
      case "queue.moveBefore":
        return this.queueActions.moveBefore(command);
      case "queue.manage":
        return this.queueActions.manage(command, command.action, command.beforeInputId);
      case "queue.status":
        return this.queueActions.status(command.operationId);
      case "bridge.select":
        return this.connect(true);
      case "bridge.connect":
        return this.connect();
      case "session.new":
        return this.session("new");
      case "session.attach":
        return this.session("attach", command.id);
      case "session.resume":
        return this.session("resume", command.id, command.source);
      case "catalog.open":
        return this.reads.catalog(command.source);
      case "catalog.more":
        return this.reads.catalog(this.scene.snapshot.catalog.value?.source ?? "sessions", "older");
      case "catalog.previous":
        return this.reads.catalog(this.scene.snapshot.catalog.value?.source ?? "sessions", "newer");
      case "history.open":
        return this.reads.openHistory(command.id, command.source);
      case "history.more":
        return this.reads.moreHistory();
      case "history.close":
        return this.reads.drainHistory();
      case "plan.read":
        return this.reads.plan();
      case "plan.more":
        return this.reads.plan(true);
      case "context.read":
      case "context.compact":
      case "context.refresh":
        return this.reads.context(command.command);
      case "usage.read":
        return this.reads.usage();
      case "usage.more":
        return this.reads.usage(true);
      case "diff.open":
        return this.inspect.diff(command.path);
      case "diff.more":
        return this.inspect.moreDiff();
      case "diff.refresh":
        return this.inspect.refreshDiff();
      case "diff.close":
        return this.inspect.drainDiff();
      case "diff.openFile": {
        const owner = this.scene.capture(),
          record = this.inspect.diffRecord(command.record);
        await this.ports.openDiffFile(record.root, record.path, () => this.scene.current(owner));
        if (!this.scene.current(owner)) throw new Error("原差异现场已变化。");
        return;
      }
      case "swarm.read":
        return this.inspect.swarm();
      case "swarm.message":
        return this.inspect.message(command.antId, command.text);
      case "mode.set":
        return this.mode(command.mode);
      case "approval.respond":
        return this.approve(command.approvalId, command.decision);
      case "submission.status":
      case "submission.cancel":
        return this.drafts.status(command.submissionId, command.command === "submission.cancel");
      case "submission.copy":
        return this.drafts.copyQueued(command.submissionId);
      case "draft.replace":
        this.drafts.replace(command.submissionId, command.revision, command.text);
        this.files.dismiss();
        return;
      case "draft.submit":
        this.drafts.submit(command.submissionId, command.revision, command.operation);
        this.files.dismiss();
        return;
      case "image.choose":
        return this.#image(command);
      case "image.paste":
        this.drafts.images(command);
        this.files.dismiss();
        return;
      case "image.remove":
        this.drafts.removeImage(command.submissionId, command.revision, command.imageId);
        this.files.dismiss();
        return;
      case "file.choose":
        return this.#file(command);
      case "file.query":
        return this.files.query(command);
      case "file.more":
        return this.files.more(command.submissionId, command.revision);
      case "file.dismiss":
        this.files.dismiss();
        return;
      case "file.select":
        this.files.select(command.submissionId, command.revision, command.path);
        return;
      case "file.remove":
        this.drafts.files(command.submissionId, command.revision, command.index);
        this.files.dismiss();
        return;
    }
  }
  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    const client = this.scene.client;
    this.#closed = true;
    this.#pendingAttach = undefined;
    this.#attachedSelection = undefined;
    this.#earlyAttach = undefined;
    this.#reconnectCandidate = undefined;
    this.#stateStop?.();
    this.#stateStop = undefined;
    this.originals.stop();
    const draftsClosing = this.drafts.stop();
    this.scene.stop();
    this.#closing = (async () => {
      const results = await Promise.allSettled([
        draftsClosing,
        (async () => {
          const failures: unknown[] = [];
          try {
            await this.#releaseReads();
          } catch (cause) {
            failures.push(cause);
          }
          try {
            await client?.close();
          } catch (cause) {
            failures.push(cause);
          }
          if (failures.length > 0) throw new AggregateError(failures, "原桥及读取资源关闭未确认。");
        })(),
      ]);
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length > 0) throw new AggregateError(failures, "面板资源关闭未确认。");
    })();
    return this.#closing;
  }
}
