import { randomUUID } from "node:crypto";
import {
  sessionClaimInputControlParamsSchema,
  queuedInputSnapshotSchema,
  constrainPermissionMode,
} from "@codant/api/session-queue-protocol";
import type { QueuedInputBody } from "@codant/api/session-queue-protocol";
import { SessionQueueClientError } from "@codant/api/session-queue-client";
import type { Key } from "ink";
import type { DaemonHook } from "./daemon-types.js";
import type { InputQueueObserver, InputQueueState } from "./input-queue-observer.js";
import type { QueueEditSelection } from "./queue-submissions.js";
import { SavedQueuePanel } from "./queue-saved-panel.js";
import type { QueueDetailViewport, SavedQueuePanelState } from "./queue-saved-panel.js";

type QueueEditor = (
  body: QueuedInputBody,
  selection: QueueEditSelection | undefined,
  observer: InputQueueObserver,
) => void;

type Item = NonNullable<InputQueueState["page"]>["data"][number];
type Action = "pause" | "resume" | "withdraw" | "up" | "down" | "requeue" | "before" | "tail";

const asciiQueueErrorNotices = {
  not_sent: "Not sent. Keep draft and ID.",
  rejected: "Rejected. Refresh the queue.",
  unknown: "Unknown. Check ID. No resend",
};

export interface QueueSelection {
  readonly revision: number;
  readonly inputId: string;
  readonly detailViewport?: QueueDetailViewport;
}
export interface QueuePanelState {
  readonly open: boolean;
  readonly revision: number;
  readonly value: InputQueueState;
  readonly selected: number;
  readonly detail: boolean;
  readonly scroll: number;
  readonly busy: boolean;
  readonly moving:
    | { readonly inputId: string; readonly revision: number; readonly queueVersion: number }
    | undefined;
  readonly operations: readonly Pending[];
  readonly content: { readonly input: Item; readonly body: QueuedInputBody } | undefined;
  readonly notice?: string | undefined;
  readonly saved?: SavedQueuePanelState | undefined;
}
interface Pending {
  readonly operationId: string;
  readonly instanceId: string;
  readonly sessionId: string;
  readonly inputId: string;
  readonly revision: number;
  readonly submissionId?: string;
}

/** Selected metadata and original mutation receipts; daemon remains the sole execution queue. */
export class QueuePanel {
  state: QueuePanelState = {
    open: false,
    revision: 0,
    value: { phase: "disconnected" },
    selected: 0,
    detail: false,
    scroll: 0,
    busy: false,
    moving: undefined,
    operations: [],
    content: undefined,
  };
  #observer: InputQueueObserver | undefined;
  #unsupported: DaemonHook["inputQueue"]["unsupported"];
  #invalidated = false;
  #moving:
    | { readonly observer: InputQueueObserver; readonly input: Item; readonly queueVersion: number }
    | undefined;
  #ceiling = "confirm";
  #editor: QueueEditor | undefined;
  readonly #saved: SavedQueuePanel;
  bindEditor(editor: QueueEditor): void {
    this.#editor = editor;
  }
  readonly #pending = new Map<string, Pending>();
  constructor(
    private readonly changed: () => void,
    private readonly report: (text: string) => void,
    private readonly ascii = false,
  ) {
    this.#saved = new SavedQueuePanel((saved) => this.#show({ saved }), ascii);
  }

  #label(english: string, chinese: string): string {
    return this.ascii ? english : chinese;
  }

  #show(change: Partial<QueuePanelState>): void {
    this.state = {
      ...this.state,
      ...change,
      operations: [...this.#pending.values()],
      revision: this.state.revision + 1,
    };
    this.changed();
  }
  open(daemon: DaemonHook, saved = false): void {
    if (this.state.busy) {
      this.report(
        this.#label(
          "The original queue operation is still settling. Wait for its result.",
          "原队列操作仍在收束，请等待原结果。",
        ),
      );
      return;
    }
    this.#moving = undefined;
    this.#observer = daemon.inputQueue.capture();
    const unsupported = daemon.inputQueue.unsupported;
    this.#unsupported =
      this.#observer === undefined && unsupported?.current() ? unsupported : undefined;
    this.#invalidated = false;
    this.#ceiling = daemon.state.permissionMode;
    this.#show({
      open: true,
      moving: undefined,
      value: this.#unsupported
        ? {
            phase: "unsupported",
            reason: "当前连接未提供完整共享队列能力。",
          }
        : this.#observer
          ? daemon.inputQueue.state.sessionId === this.#observer.sessionId
            ? daemon.inputQueue.state
            : { phase: "loading", sessionId: this.#observer.sessionId }
          : { phase: "disconnected" },
      selected: 0,
      detail: false,
      scroll: 0,
      content: undefined,
      notice: undefined,
    });
    if (saved) this.#saved.open(this.#observer);
  }
  sync(value: InputQueueState, unsupported?: DaemonHook["inputQueue"]["unsupported"]): void {
    if (!this.state.open || this.#invalidated) return;
    if (
      (this.#observer !== undefined && !this.#observer.current) ||
      (this.#unsupported !== undefined && !this.#unsupported.current())
    ) {
      this.#invalidated = true;
      this.#observer = undefined;
      this.#unsupported = undefined;
      this.#moving = undefined;
      if (this.state.saved !== undefined) this.#saved.disconnect();
      this.#show({
        value: { phase: "disconnected" },
        moving: undefined,
        selected: 0,
        detail: false,
        content: undefined,
        notice: this.#label(
          "The original session changed. Reopen the queue. Previous operations stay with that session.",
          "原现场已变化，关闭后重新打开；不会转交旧操作。",
        ),
      });
      return;
    }
    if (this.#observer === undefined) {
      if (this.#unsupported === undefined && unsupported?.current())
        this.#unsupported = unsupported;
      if (this.#unsupported !== undefined) {
        if (this.state.value.phase !== "unsupported")
          this.#show({
            value: {
              phase: "unsupported",
              reason: "当前连接未提供完整共享队列能力。",
            },
            notice: undefined,
          });
      } else if (
        this.state.notice === undefined &&
        (value.phase === "loading" || value.phase === "ready")
      ) {
        this.#show({
          notice: this.#label(
            "This panel has no queue binding. Close it and reopen it.",
            "当前面板尚未绑定队列；关闭后重新打开。",
          ),
        });
      }
      return;
    }
    if (value.sessionId !== this.#observer.sessionId || value === this.state.value) return;
    const moveChanged =
      this.#moving !== undefined &&
      value.page !== undefined &&
      value.page.queueVersion !== this.#moving.queueVersion;
    if (moveChanged) this.#moving = undefined;
    const id = this.state.value.page?.data[this.state.selected]?.inputId;
    const selected = value.page?.data.findIndex((item) => item.inputId === id) ?? -1;
    const item = value.page?.data[Math.max(0, selected)];
    this.#show({
      value,
      ...(moveChanged
        ? {
            moving: undefined,
            notice: this.#label(
              "The queue version changed. Select the move source again.",
              "队列版本已变化，原移动标记已取消，请明确重新选择。",
            ),
          }
        : {}),
      selected: Math.max(0, selected),
      content:
        this.state.content?.input.inputId === item?.inputId &&
        this.state.content?.input.revision === item?.revision
          ? this.state.content
          : undefined,
    });
  }
  get selected(): Item | undefined {
    return this.state.value.page?.data[this.state.selected];
  }
  get visibleState(): QueuePanelState {
    if (!this.state.open) return this.state;
    const expired =
      (this.#observer !== undefined && !this.#observer.current) ||
      (this.#unsupported !== undefined && !this.#unsupported.current());
    if (expired)
      return {
        ...this.state,
        value: { phase: "disconnected" },
        selected: 0,
        detail: false,
        moving: undefined,
        operations: [],
        content: undefined,
        notice: this.#label(
          "The original session changed. Reopen the queue. Previous operations stay with that session.",
          "原现场已变化，关闭后重新打开；不会转交旧操作。",
        ),
      };
    if (this.#observer === undefined) {
      return {
        ...this.state,
        value: this.#unsupported
          ? {
              phase: "unsupported",
              reason: "当前连接未提供完整共享队列能力。",
            }
          : { phase: "disconnected" },
        selected: 0,
        detail: false,
        moving: undefined,
        operations: [],
        content: undefined,
      };
    }
    return this.state;
  }
  pending(inputId: string): Pending | undefined {
    return [...this.#pending.values()].find((entry) => entry.inputId === inputId);
  }
  close(): void {
    this.#moving = undefined;
    this.#unsupported = undefined;
    if (this.state.saved !== undefined) this.#saved.close();
    this.#show({ open: false, content: undefined, moving: undefined });
  }
  async readBody(): Promise<void> {
    const observer = this.#observer,
      item = this.selected;
    if (!observer || !item || this.state.busy) return;
    this.#show({ busy: true, detail: true, content: undefined, scroll: 0 });
    try {
      this.#current(observer);
      const body = await observer.pair.body.read(item);
      this.#current(observer);
      if (
        !this.state.open ||
        this.selected?.inputId !== item.inputId ||
        this.selected.revision !== item.revision
      )
        return;
      this.#show({
        content: { input: item, body },
        notice: this.#label(
          "Full body and attachments verified against the original revision and SHA-256.",
          "完整正文与附件已按原修订及SHA-256确认。",
        ),
      });
    } catch (error) {
      this.#failure(error);
    } finally {
      this.#show({ busy: false });
    }
  }
  edit(): Promise<void> {
    return this.#openBody(false);
  }
  copy(): Promise<void> {
    return this.#openBody(true);
  }
  async #openBody(copy: boolean): Promise<void> {
    const observer = this.#observer,
      item = this.selected,
      version = this.state.value.page?.queueVersion,
      install = this.#editor;
    if (!observer || !item || version === undefined || !install || this.state.busy) return;
    this.#show({ busy: true });
    try {
      this.#current(observer);
      if (this.state.value.phase !== "ready" || item.sessionId !== observer.sessionId)
        throw new Error(
          this.#label(
            "Refresh the original queue before editing.",
            "所见队列尚未就绪，未打开编辑。",
          ),
        );
      if (
        copy &&
        ([item.delivery, item.taskOutcome, item.physicalState, item.adoption].includes("unknown") ||
          !(
            item.delivery === "withdrawn" ||
            ["completed", "failed", "cancelled"].includes(item.taskOutcome) ||
            ["adopted", "unconsumed"].includes(item.adoption)
          ))
      )
        throw new Error(
          this.#label(
            "Copy is available for confirmed finished, withdrawn or resolved steering inputs. Check any pending or unknown operation first.",
            "只可复制已确认终结、已撤回或已采用/未采用指导；待发或未知项请先核实原操作。",
          ),
        );
      if (!copy && this.pending(item.inputId))
        throw new Error(
          this.#label(
            "An operation for this input is unconfirmed. Check the original operation first.",
            "该输入仍有未确认操作，请先查原操作。",
          ),
        );
      if (
        !copy &&
        (!["queued", "paused", "waitingForStop"].includes(item.delivery) ||
          item.adoption === "unconsumed")
      )
        throw new Error(
          this.#label(
            "The original input has started, ended or is unconfirmed. Editing is unavailable.",
            "此输入已开始、状态未知或已终结，不能编辑原项。",
          ),
        );
      const body = await observer.pair.body.read(item);
      this.#current(observer);
      if (
        !this.state.open ||
        this.selected?.inputId !== item.inputId ||
        this.selected.revision !== item.revision
      )
        return;
      install(
        {
          ...body,
          permissionCeiling: constrainPermissionMode(
            item.permissionCeiling,
            body.permissionCeiling,
          ),
        },
        copy ? undefined : { input: item, queueVersion: version },
        observer,
      );
      this.close();
    } catch (error) {
      this.#failure(error);
    } finally {
      this.#show({ busy: false });
    }
  }
  #current(observer: InputQueueObserver): void {
    if (this.#observer !== observer || !observer.current)
      throw new Error(
        this.#label(
          "The original session or connection changed. The operation was not redirected.",
          "原会话或连接已变化；未改投新现场。",
        ),
      );
  }
  async read(next = false): Promise<void> {
    const observer = this.#observer;
    if (observer === undefined) return;
    try {
      this.#current(observer);
      if (next) await observer.nextPage();
      else await observer.refresh();
    } catch (error) {
      this.#failure(error);
    }
  }
  #failure(error: unknown, requestingResume = false): void {
    let notice: string;
    if (
      error instanceof SessionQueueClientError &&
      error.kind === "rejected" &&
      error.unconfirmedOrder
    )
      notice = requestingResume
        ? this.#label("No resume. Prior result unknown", "本次未恢复，前项结果未知。")
        : this.#label(
            "Queue outcome unconfirmed. State kept.",
            "相关队列项的执行结果未确认，原状态已保留。",
          );
    else if (error instanceof SessionQueueClientError && this.ascii)
      notice = asciiQueueErrorNotices[error.kind];
    else if (error instanceof Error) notice = error.message;
    else notice = this.#label("The original operation is unconfirmed.", "原操作未确认。");
    this.#show({ notice });
    this.report(notice);
  }
  cancelMove(): void {
    if (this.state.busy) {
      this.#show({
        notice: this.#label(
          "The sent operation is being checked. Wait for its result or check the original ID.",
          "原操作正在确认，不能撤回已发送操作；请等待原结果或查回原ID。",
        ),
      });
      return;
    }
    this.#moving = undefined;
    this.#show({
      moving: undefined,
      notice: this.#label(
        "Move selection cancelled. Queue order unchanged.",
        "移动标记已取消，原队列未改。",
      ),
    });
  }
  markMove(): void {
    if (this.state.busy) return;
    if (this.#moving !== undefined) {
      void this.manage("before");
      return;
    }
    const observer = this.#observer,
      input = this.selected,
      page = this.state.value.page;
    if (!observer || !input || !page) return;
    try {
      this.#current(observer);
      if (
        this.state.value.phase !== "ready" ||
        input.sessionId !== observer.sessionId ||
        this.pending(input.inputId) ||
        input.mode === "interrupt-send" ||
        !["queued", "paused"].includes(input.delivery) ||
        input.taskOutcome !== "none" ||
        input.physicalState !== "none" ||
        !["none", "pending"].includes(input.adoption)
      )
        throw new Error(
          this.#label(
            "Mark an editable pending input. Check unknown operations first. Explicitly requeue priority inputs.",
            "只能标记可编辑的普通待发输入；未知操作请先查原回执，优先项须显式改普通队尾。",
          ),
        );
      this.#moving = {
        observer,
        input: Object.freeze(queuedInputSnapshotSchema.parse(input)),
        queueVersion: page.queueVersion,
      };
      this.#show({
        moving: {
          inputId: input.inputId,
          revision: input.revision,
          queueVersion: page.queueVersion,
        },
        notice: this.#label(
          "Input marked. Select the target and press m to move before it, or x to cancel. The queue version must match.",
          "已标记原输入；可分页后在目标项按 m 移到其前，x取消。版本变化会拒绝。",
        ),
      });
    } catch (error) {
      this.#failure(error);
    }
  }
  async manage(action: Action): Promise<void> {
    const observer = this.#observer,
      moving = action === "before" ? this.#moving : undefined,
      target = this.selected,
      item = action === "before" ? moving?.input : target,
      page = this.state.value.page;
    const index = this.state.selected;
    if (observer === undefined || item === undefined || page === undefined || this.state.busy)
      return;
    let pending: Pending | undefined;
    let requestingResume = false;
    this.#show({ busy: true });
    try {
      this.#current(observer);
      if (this.state.value.phase !== "ready" || item.sessionId !== observer.sessionId)
        throw new Error(
          this.#label(
            "Refresh the original session queue before managing inputs.",
            "所见队列仍未就绪，请先刷新原会话。",
          ),
        );
      if (this.pending(item.inputId))
        throw new Error(
          this.#label(
            "Press o to check the original unconfirmed operation before submitting another.",
            "该输入仍有未确认操作，请先按 o 查询原操作，不能重复提交。",
          ),
        );
      if (this.#pending.size >= 32)
        throw new Error(
          this.#label(
            "32 management operations are unconfirmed. Check an original operation first.",
            "未确认管理操作已达32项，请先查回原操作。",
          ),
        );
      if (observer.instanceId === undefined)
        throw new Error(
          this.#label(
            "Queue management requires a confirmed daemon instance.",
            "原daemon实例未确认，不能管理输入。",
          ),
        );
      if (
        action === "before" &&
        (moving?.observer !== observer ||
          moving.queueVersion !== page.queueVersion ||
          target?.sessionId !== observer.sessionId ||
          target.inputId === item.inputId)
      )
        throw new Error(
          this.#label(
            "The move source, target or queue version changed. Mark the source again.",
            "移动源、所见目标或队列版本不符；请明确重新标记，未自动更新基点。",
          ),
        );
      const before =
        action === "before"
          ? target
          : action === "tail"
            ? undefined
            : action === "up"
              ? page.data[index - 1]
              : page.data[index + 2];
      if (
        (action === "up" && index === 0) ||
        (action === "down" && page.nextCursor !== undefined && before === undefined)
      )
        throw new Error(
          this.#label(
            "Read the relevant page to see the order first. Queue order unchanged.",
            "跨页顺序尚未显示，请先读取对应页；原顺序不变。",
          ),
        );
      const params = {
        sessionId: observer.sessionId,
        inputId: item.inputId,
        operationId: randomUUID(),
        expectedRevision: item.revision,
        expectedQueueVersion: page.queueVersion,
      };
      const submissionId =
        action === "requeue" ? randomUUID() : action === "resume" ? undefined : item.submissionId;
      await observer.claim(
        sessionClaimInputControlParamsSchema.shape.permissionCeiling.parse(this.#ceiling),
      );
      this.#current(observer);
      if (
        action === "before" &&
        (this.#moving !== moving ||
          this.state.value.page?.queueVersion !== params.expectedQueueVersion)
      )
        throw new Error(
          this.#label(
            "The queue version changed during the control request. Mark the source again.",
            "申请控制期间原移动版本已变化，请重新标记。",
          ),
        );
      pending = {
        ...params,
        instanceId: observer.instanceId,
        revision: item.revision + (action === "resume" || action === "requeue" ? 1 : 0),
        ...(submissionId === undefined ? {} : { submissionId }),
      };
      this.#pending.set(params.operationId, pending);
      let receipt;
      if (action === "up" || action === "down" || action === "before" || action === "tail") {
        receipt = await observer.pair.client.manage("move", {
          ...params,
          ...(before === undefined ? {} : { beforeInputId: before.inputId }),
        });
      } else if (action === "resume" || action === "requeue") {
        requestingResume = action === "resume";
        receipt = await observer.pair.client.manage(
          "resume",
          submissionId !== undefined
            ? { ...params, action: "requeue", submissionId }
            : { ...params, action: "resume" },
        );
        requestingResume = false;
      } else receipt = await observer.pair.client.manage(action, params);
      this.#pending.delete(params.operationId);
      this.report(
        this.#label(
          `Queue operation saved: ${receipt.operationId} | Revision ${receipt.input.revision}. Task and physical outcomes are separate.`,
          `队列操作已保存：${receipt.operationId} · 修订 ${receipt.input.revision}；Task和物理完成另行显示。`,
        ),
      );
      if (observer.current && this.#observer === observer) await observer.refresh();
    } catch (error) {
      if (
        pending !== undefined &&
        error instanceof SessionQueueClientError &&
        error.kind !== "unknown"
      )
        this.#pending.delete(pending.operationId);
      this.#failure(error, requestingResume && observer.current && this.#observer === observer);
    } finally {
      if (action === "before") this.#moving = undefined;
      this.#show({ busy: false, ...(action === "before" ? { moving: undefined } : {}) });
    }
  }
  async check(): Promise<void> {
    const observer = this.#observer,
      item = this.selected;
    const pending = item && this.pending(item.inputId);
    if (!observer || !pending || this.state.busy) return;
    this.#show({ busy: true });
    try {
      this.#current(observer);
      if (observer.instanceId !== pending.instanceId || observer.sessionId !== pending.sessionId)
        throw new Error(
          this.#label(
            "The operation belongs to another daemon or session. Its original ID is retained.",
            "原操作属于另一daemon实例或会话，保留原ID。",
          ),
        );
      const result = await observer.pair.client.get({
        view: "operation",
        sessionId: pending.sessionId,
        operationId: pending.operationId,
      });
      this.#current(observer);
      if (result.view !== "operation" || result.result.status !== "recorded")
        throw new Error(
          this.#label("Unconfirmed. No automatic resend.", "原操作仍未确认；不会自动重发。"),
        );
      const input = result.result.receipt.input;
      if (
        input.inputId !== pending.inputId ||
        input.revision !== pending.revision ||
        (pending.submissionId !== undefined && input.submissionId !== pending.submissionId)
      )
        throw new Error(
          this.#label(
            "The receipt does not match the original input. Its operation ID is retained.",
            "原操作回执与输入不符，保留原ID。",
          ),
        );
      this.#pending.delete(pending.operationId);
      this.#show({
        notice: this.#label(
          "The original receipt is confirmed. No duplicate operation was submitted.",
          "原操作已有严格回执；未重复提交。",
        ),
      });
      await observer.refresh();
    } catch (error) {
      this.#failure(error);
    } finally {
      this.#show({ busy: false });
    }
  }
  handle(input: string, key: Key, proof: QueueSelection | undefined): void {
    if (key.eventType === "release" || key.meta || key.shift || key.super || key.hyper || key.ctrl)
      return;
    const saved = this.state.saved;
    if (saved !== undefined) {
      this.#saved.handle(
        input,
        key,
        proof?.revision === this.state.revision &&
          proof.inputId === saved.page?.entries[saved.selected]?.inputId
          ? proof
          : undefined,
      );
      return;
    }
    if (input === "g" && this.#observer?.current && !this.state.busy) {
      this.#saved.open(this.#observer);
      return;
    }
    if (key.escape) {
      if (this.state.detail) this.#show({ detail: false, scroll: 0 });
      else this.close();
      return;
    }
    if (input === "x") {
      this.cancelMove();
      return;
    }
    if (input === "r") {
      void this.read();
      return;
    }
    if (input === "n") {
      void this.read(true);
      return;
    }
    if (
      proof?.revision !== this.state.revision ||
      proof.inputId !== this.selected?.inputId ||
      this.state.busy
    )
      return;
    if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
      const delta = (key.upArrow || key.pageUp ? -1 : 1) * (key.pageUp || key.pageDown ? 5 : 1);
      if (this.state.detail) {
        const viewport = proof.detailViewport;
        if (viewport === undefined) return;
        const scroll = Math.max(0, Math.min(viewport.start + delta, viewport.maxStart));
        if (scroll !== this.state.scroll) this.#show({ scroll });
      } else
        this.#show({
          selected: Math.max(
            0,
            Math.min((this.state.value.page?.data.length ?? 1) - 1, this.state.selected + delta),
          ),
        });
    } else if (key.return) this.#show({ detail: true, scroll: 0 });
    else if (input === "o") void this.check();
    else if (input === "b") void this.readBody();
    else if (input === "e") void this.edit();
    else if (input === "c") void this.copy();
    else if (input === "m") this.markMove();
    else {
      const action = (
        {
          p: "pause",
          s: "resume",
          w: "withdraw",
          u: "up",
          d: "down",
          t: "requeue",
          l: "tail",
        } as const
      )[input as "p"];
      if (action !== undefined) void this.manage(action);
    }
  }
}
