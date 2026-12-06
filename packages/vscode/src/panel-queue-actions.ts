import { randomUUID } from "node:crypto";
import { SessionQueueClientError } from "@codant/api/session-queue-client";
import type { QueuedInputSnapshot } from "@codant/api/session-queue-protocol";
import { emptyRead, failedRead } from "./panel-scene.js";
import type { PanelCapture, PanelScene } from "./panel-scene.js";
import type { PanelQueueController } from "./panel-queue-controller.js";
import type { PanelQueueAction, PanelQueueSelection } from "./panel-types.js";

interface Action {
  readonly capture: PanelCapture;
  readonly instanceId: string;
  readonly revision: number;
  readonly submissionId: string | undefined;
  value: PanelQueueAction;
}
/** Explicit actions use exactly the displayed revision. No mutation is rebased or retried. */
export class PanelQueueActions {
  readonly #actions = new Map<string, Action>();
  #detailRevision = 0;
  #moving:
    | { capture: PanelCapture; input: QueuedInputSnapshot; selection: PanelQueueSelection }
    | undefined;
  constructor(
    private readonly scene: PanelScene,
    private readonly queue: PanelQueueController,
  ) {}

  selected(selection: PanelQueueSelection): QueuedInputSnapshot {
    const page = this.scene.snapshot.inputQueue.value;
    const input = page?.items.find(
      (item) => item.inputId === selection.inputId && item.revision === selection.revision,
    );
    if (page?.queueVersion !== selection.queueVersion || input === undefined)
      throw new Error("所选队列版本已变化，请查看当前队列后明确操作。");
    return input;
  }
  publish(): void {
    this.scene.patch({
      queueMove:
        this.#moving && this.scene.current(this.#moving.capture) ? this.#moving.selection : null,
      queueActions: [...this.#actions.values()]
        .filter((item) => {
          const client = this.scene.client;
          return (
            client !== undefined &&
            item.capture.sessionId === this.scene.snapshot.sessionId &&
            item.capture.client.dataDirectory === client.dataDirectory &&
            ((item.capture.client === client && !client.connected) ||
              client.negotiated?.instanceId === item.instanceId)
          );
        })
        .map((item) => item.value),
    });
  }
  markMove(selection: PanelQueueSelection | null): void {
    if (selection === null) this.#moving = undefined;
    else {
      const input = this.selected(selection);
      if (input.mode !== "queue" || !["queued", "paused"].includes(input.delivery))
        throw new Error("只能标记尚未开始的普通排队输入。");
      this.#moving = {
        capture: this.scene.capture(),
        input,
        selection: {
          inputId: input.inputId,
          revision: input.revision,
          queueVersion: selection.queueVersion,
        },
      };
    }
    this.publish();
  }
  async moveBefore(selection: PanelQueueSelection): Promise<void> {
    const moving = this.#moving,
      target = this.selected(selection);
    if (
      !moving ||
      !this.scene.current(moving.capture) ||
      moving.selection.queueVersion !== selection.queueVersion
    )
      throw new Error("移动源的现场或队列版本已变化，请重新标记；未自动重排。");
    if (
      target.inputId === moving.input.inputId ||
      target.mode !== "queue" ||
      !["queued", "paused"].includes(target.delivery)
    )
      throw new Error("请选择另一条尚未开始的普通排队输入作为目标。");
    this.#moving = undefined;
    this.publish();
    await this.#manage(moving.input, moving.selection, "move", target.inputId);
  }
  closeDetail(): void {
    this.#detailRevision++;
    this.scene.patch({ queueDetail: emptyRead() });
  }
  async detail(selection: PanelQueueSelection): Promise<void> {
    const input = this.selected(selection),
      capture = this.scene.capture();
    const pair = capture.client.inputQueue;
    if (pair === undefined) throw new Error("当前连接不支持输入队列。");
    const revision = ++this.#detailRevision;
    this.scene.patch({ queueDetail: { ...emptyRead(), phase: "loading" } });
    try {
      const body = await pair.body.read(input);
      if (!this.scene.current(capture) || revision !== this.#detailRevision) return;
      this.scene.patch({
        queueDetail: { phase: "available", more: false, error: null, value: { input, body } },
      });
    } catch (cause) {
      if (this.scene.current(capture) && revision === this.#detailRevision)
        this.scene.patch({
          queueDetail: failedRead(
            this.scene.snapshot.queueDetail,
            "完整原稿读取未确认，请重新查看；未采用部分正文。",
          ),
        });
      throw cause;
    }
  }
  async manage(
    selection: PanelQueueSelection,
    action: PanelQueueAction["action"],
    beforeInputId: string | null,
  ): Promise<void> {
    await this.#manage(this.selected(selection), selection, action, beforeInputId);
  }
  async #manage(
    input: QueuedInputSnapshot,
    selection: PanelQueueSelection,
    action: PanelQueueAction["action"],
    beforeInputId: string | null,
  ): Promise<void> {
    const capture = this.scene.capture();
    const instanceId = capture.client.negotiated?.instanceId,
      ceiling = this.scene.snapshot.session.mode;
    if (instanceId === undefined || ceiling === null) throw new Error("原队列现场未就绪。");
    if (
      action === "move" &&
      beforeInputId !== null &&
      !this.scene.snapshot.inputQueue.value?.items.some(
        (item) => item.inputId === beforeInputId && item.inputId !== input.inputId,
      )
    )
      throw new Error("移动目标不是当前队列中的另一项。");
    for (const [id, old] of this.#actions) {
      if (this.#actions.size < 32) break;
      if (old.value.phase === "recorded" || old.value.phase === "not_sent")
        this.#actions.delete(id);
    }
    if (
      this.#actions.size >= 32 ||
      [...this.#actions.values()].some(
        (item) =>
          item.capture.sessionId === capture.sessionId &&
          ["sending", "unknown"].includes(item.value.phase),
      )
    )
      throw new Error("请先查回原队列操作；不会重复提交未知操作。");
    const operationId = randomUUID();
    const owned: Action = {
      capture,
      instanceId,
      revision: input.revision + (action === "resume" || action === "requeue" ? 1 : 0),
      submissionId:
        action === "resume" ? undefined : action === "requeue" ? randomUUID() : input.submissionId,
      value: { operationId, inputId: input.inputId, action, phase: "sending", error: null },
    };
    this.#actions.set(operationId, owned);
    this.publish();
    let directResume = false;
    try {
      const pair = await this.queue.claim(ceiling);
      if (!this.scene.current(capture) || capture.client.inputQueue !== pair)
        throw new Error("原现场已变化，操作未发送。");
      const params = {
        sessionId: input.sessionId,
        inputId: input.inputId,
        operationId,
        expectedRevision: input.revision,
        expectedQueueVersion: selection.queueVersion,
      };
      if (action === "requeue" && owned.submissionId !== undefined)
        await pair.client.manage("resume", {
          ...params,
          action: "requeue",
          submissionId: owned.submissionId,
        });
      else if (action === "resume") {
        directResume = true;
        await pair.client.manage(action, { ...params, action: "resume" });
      } else if (action === "move")
        await pair.client.manage(action, {
          ...params,
          ...(beforeInputId === null ? {} : { beforeInputId }),
        });
      else if (action !== "requeue") await pair.client.manage(action, params);
      owned.value = { ...owned.value, phase: "recorded" };
    } catch (cause) {
      const unknown = cause instanceof SessionQueueClientError && cause.kind === "unknown";
      const unconfirmedOrder =
        cause instanceof SessionQueueClientError &&
        cause.kind === "rejected" &&
        cause.unconfirmedOrder;
      const orderNotice = directResume
        ? "本次未恢复。请查看前面结果未确认的输入。"
        : "相关队列项的执行结果未确认，原状态已保留。";
      owned.value = {
        ...owned.value,
        phase: unknown ? "unknown" : "not_sent",
        error: unknown
          ? "原操作结果未知，仅按原操作ID查回。"
          : unconfirmedOrder
            ? orderNotice
            : "操作未确认入队，请查看最新队列后明确操作。",
      };
    }
    this.publish();
    if (this.scene.current(capture)) await this.queue.refresh();
  }
  async status(operationId: string): Promise<void> {
    const owned = this.#actions.get(operationId),
      capture = this.scene.capture();
    const pair = capture.client.inputQueue;
    if (
      owned === undefined ||
      pair === undefined ||
      owned.capture.sessionId !== capture.sessionId ||
      owned.capture.client.dataDirectory !== capture.client.dataDirectory ||
      owned.instanceId !== capture.client.negotiated?.instanceId ||
      capture.sessionId === null
    )
      throw new Error("请连接原daemon并选择原会话查询。");
    if (owned.value.phase !== "unknown") throw new Error("仅查询未确认的原操作。");
    const result = await pair.client.get({
      sessionId: capture.sessionId,
      operationId,
      view: "operation",
    });
    if (!this.scene.current(capture)) return;
    if (result.view === "operation" && result.result.status === "recorded") {
      if (
        result.result.receipt.input.inputId !== owned.value.inputId ||
        result.result.receipt.input.revision !== owned.revision ||
        (owned.submissionId !== undefined &&
          result.result.receipt.input.submissionId !== owned.submissionId)
      )
        throw new Error("原操作回执身份不匹配。");
      owned.value = { ...owned.value, phase: "recorded", error: null };
      this.publish();
      await this.queue.refresh();
    }
  }
}
