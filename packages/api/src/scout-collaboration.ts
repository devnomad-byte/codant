import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { z } from "zod";
import type {
  AntMailProjection,
  AntMessage,
  AntRegistry,
  CollaborationBridge,
  CollaborationCaller,
  Mailbox,
  SessionManager,
} from "@codant/core/ant";
import { BusStorageError, TERMINAL_STATUSES, collaborationAcceptedSchema } from "@codant/core/bus";
import type { PheromoneBus, TaskPublicView } from "@codant/core/bus";
import { filesystemPathKey } from "@codant/core/platform";
import type { ScoutTaskOwner } from "./scout-task-owner.js";
import { captureScoutParentSource } from "./scout-source-parent.js";
import { ScoutMessageEvidence } from "./scout-message-evidence.js";
import type { MessageRecord } from "./scout-message-evidence.js";
import { ScoutTerminalNotifications } from "./scout-terminal-notifications.js";

type Deps = {
  bus: PheromoneBus;
  tasks: ScoutTaskOwner;
  sessions: SessionManager;
  registry: AntRegistry | undefined;
  mailbox: Mailbox | undefined;
  closed: () => boolean;
  onError: (error: unknown) => void;
};
const sendSchema = z.strictObject({
  targetTaskId: z.string().min(1).max(256),
  requestId: z.uuid(),
  content: z
    .string()
    .min(1)
    .refine((value) => Buffer.byteLength(value, "utf8") <= 4096),
});
function relationship(
  from: TaskPublicView,
  to: TaskPublicView,
): "parent" | "child" | "sibling" | undefined {
  if (from.id === to.id || from.rootTaskId !== to.rootTaskId) return;
  if (from.parentTaskId === to.id) return "parent";
  if (to.parentTaskId === from.id) return "child";
  if (from.parentTaskId !== undefined && from.parentTaskId === to.parentTaskId) return "sibling";
  return;
}

/** Original live callers authorize routing; original bus evidence proves durable outcomes. */
export class ScoutCollaboration implements CollaborationBridge {
  readonly evidence: ScoutMessageEvidence;
  readonly notifications: ScoutTerminalNotifications;
  readonly #unobserve: (() => void) | undefined;
  constructor(private readonly deps: Deps) {
    this.evidence = new ScoutMessageEvidence(deps.bus);
    this.#unobserve = deps.mailbox?.observe({
      stored: (path, messages) => this.#stored(path, messages),
      submitted: (path, projections, receiver) => this.#submitted(path, projections, receiver),
    });
    deps.sessions.setCollaborationBridge(this);
    this.notifications = new ScoutTerminalNotifications({ ...deps, collaboration: this });
  }

  #caller(caller: CollaborationCaller): TaskPublicView {
    if (this.deps.closed()) throw new Error("协作运行时已关闭，消息未受理");
    caller.signal?.throwIfAborted();
    caller.execution.assertFor(this.deps.bus, caller.taskId, caller.agentId, caller.generation);
    const original = captureScoutParentSource(caller.taskId, this.deps);
    if (
      original.execution !== caller.execution ||
      filesystemPathKey(resolve(original.semanticRoot)) !==
        filesystemPathKey(resolve(caller.workspaceRoot))
    )
      throw new Error("消息调用者缺同原任务现场");
    return this.deps.bus.taskGet(caller.taskId).task;
  }

  #route(taskId: string): { path: string; generation: number } | undefined {
    const snapshot = this.deps.bus.executionSnapshot(taskId);
    if (
      TERMINAL_STATUSES.has(snapshot.status) ||
      snapshot.execution?.cancel !== undefined ||
      snapshot.execution?.blocked !== undefined ||
      snapshot.lease === undefined
    )
      return;
    const owner = this.deps.tasks.capture(taskId) ?? this.deps.sessions.captureTask(taskId);
    const identity = owner?.identity;
    if (
      owner === undefined ||
      owner.controller.signal.aborted ||
      identity?.generation === undefined ||
      identity.agentId !== snapshot.lease.agentId ||
      identity.generation !== snapshot.lease.generation
    )
      return;
    const handle = this.deps.registry?.get(identity.agentId);
    if (
      handle === undefined ||
      handle.abortController.signal.aborted ||
      handle.status !== "running"
    )
      return;
    return { path: handle.agentPath, generation: identity.generation };
  }

  async targets(input: { cursor?: string }, caller: CollaborationCaller): Promise<unknown> {
    const from = this.#caller(caller);
    const tasks = this.deps.bus
      .state(from.rootTaskId)
      .tasks.filter((task) => relationship(from, task) !== undefined)
      .sort((a, b) => a.id.localeCompare(b.id));
    const cursor = input.cursor;
    if (cursor !== undefined && (cursor.length > 256 || !tasks.some((task) => task.id === cursor)))
      throw new Error("通信目标游标无效");
    const start = cursor === undefined ? 0 : tasks.findIndex((task) => task.id === cursor) + 1;
    const selected = tasks.slice(start, start + 64);
    const last = selected.at(-1);
    const senderPath = this.#route(from.id)?.path;
    return {
      data: selected.map((task) => {
        const targetPath = this.#route(task.id)?.path;
        return {
          taskId: task.id,
          title: task.title.slice(0, 160),
          relationship: relationship(from, task),
          status: task.status,
          receiving:
            senderPath !== undefined &&
            targetPath !== undefined &&
            this.deps.mailbox?.canReceive(senderPath, targetPath) === true,
          evidence: `codant task evidence ${task.id}`,
        };
      }),
      ...(start + selected.length < tasks.length && last !== undefined
        ? { nextCursor: last.id }
        : {}),
    };
  }

  async sendMessage(
    input: { targetTaskId: string; requestId: string; content: string },
    caller: CollaborationCaller,
  ): Promise<unknown> {
    const parsed = sendSchema.parse(input),
      from = this.#caller(caller);
    const to = this.deps.bus.taskGet(parsed.targetTaskId).task;
    if (relationship(from, to) === undefined)
      throw new Error("只可向同一任务树的直接父、直接子或同级任务发送");
    const key = `${from.id}:${caller.generation}:${parsed.requestId}`;
    const records = this.evidence.records(from.rootTaskId),
      previous = records.get(key);
    if (previous !== undefined) {
      if (
        previous.accepted.targetTaskId !== to.id ||
        previous.accepted.message.content !== parsed.content
      )
        throw new Error("requestId已用于不同目标或正文；原消息未重发");
      return this.evidence.view(previous);
    }
    const normal = [...records.values()]
      .map((record) => record.accepted)
      .filter((record) => record.category === "message");
    const sentAt = Date.now();
    if (
      normal.length >= 512 ||
      normal.filter(
        (record) =>
          record.senderTaskId === from.id && record.senderGeneration === caller.generation,
      ).length >= 64
    )
      throw new Error("本任务世代64条或任务树512条协作限额已用完，消息未受理");
    if (
      normal.filter(
        (record) =>
          record.senderTaskId === from.id &&
          record.targetTaskId === to.id &&
          sentAt - record.message.sentAt < 60_000,
      ).length >= 8
    )
      throw new Error("此发送任务到目标任务每分钟最多8条，稍后使用新的requestId发送");
    const route = this.#route(to.id),
      sender = this.#route(from.id);
    if (sender === undefined) throw new Error("原发送者运行路径未确认");
    this.#caller(caller);
    const record = this.evidence.accept({
      kind: "accepted",
      category: "message",
      key,
      rootTaskId: from.rootTaskId,
      senderTaskId: from.id,
      senderGeneration: caller.generation,
      targetTaskId: to.id,
      ...(route === undefined ? {} : { targetGeneration: route.generation }),
      message: {
        id: randomUUID(),
        from: sender.path,
        to: route?.path ?? `/task/${to.id}`,
        content: parsed.content,
        deliveryMode: "queue",
        sentAt,
      },
      note: "协作消息已持久受理；不授予权限，不打断或启动目标任务。",
    });
    this.#deliver(record, route !== undefined);
    return this.evidence.view(record);
  }

  async receipt(input: { requestId: string }, caller: CollaborationCaller): Promise<unknown> {
    const from = this.#caller(caller),
      requestId = z.uuid().parse(input.requestId);
    const record = this.evidence
      .records(from.rootTaskId)
      .get(`${from.id}:${caller.generation}:${requestId}`);
    return record === undefined
      ? { state: "not-found", note: "当前任务世代未受理此requestId" }
      : this.evidence.view(record);
  }

  recoverInterruptedNotices(): void {
    for (const taskId of this.deps.bus.recoveredUnstartedChildIds()) {
      const task = this.deps.bus.taskGet(taskId).task;
      const snapshot = this.deps.bus.executionSnapshot(taskId);
      if (
        task.status !== "failed" ||
        task.parentTaskId === undefined ||
        this.deps.bus.terminalTaskGeneration(taskId) !== 0 ||
        snapshot.lease !== undefined ||
        snapshot.execution !== undefined
      )
        throw new Error("原重启子任务的未执行终态未确认，未写入通知。");
      const parent = this.deps.bus.taskGet(task.parentTaskId).task;
      if (relationship(task, parent) !== "parent")
        throw new Error("原重启子任务的直接父任务未确认，未写入通知。");

      const notice = collaborationAcceptedSchema.safeParse({
        kind: "accepted",
        category: "terminal",
        key: `terminal:${task.id}:0:failed`,
        rootTaskId: task.rootTaskId,
        senderTaskId: task.id,
        senderGeneration: 0,
        targetTaskId: parent.id,
        message: {
          id: randomUUID(),
          from: "/queen",
          to: `/task/${parent.id}`,
          content: [
            `子任务 ${task.id} 失败：${task.title.slice(0, 160)}`,
            "后台重启恢复时确认该子任务尚未领取或派发，故标记为失败。没有模型回复或工具结果。",
            `完整结果和通知：codant task evidence ${task.id}`,
          ].join("\n"),
          deliveryMode: "queue",
          sentAt: Date.now(),
        },
        note: "通知根据原任务的重启恢复终态保存，仅供直接父任务查阅，不授予权限。",
      });
      // Older task stores may have IDs that the mailbox format cannot represent.
      if (notice.success) this.evidence.archiveRecoveredNotice(notice.data);
    }
  }

  terminal(task: TaskPublicView, generation: number, content: string): void {
    if (task.parentTaskId === undefined || !TERMINAL_STATUSES.has(task.status)) return;
    const key = `terminal:${task.id}:${generation}:${task.status}`;
    if (this.evidence.find(task.rootTaskId, key) !== undefined) return;
    const route = this.#route(task.parentTaskId);
    const record = this.evidence.accept({
      kind: "accepted",
      category: "terminal",
      key,
      rootTaskId: task.rootTaskId,
      senderTaskId: task.id,
      senderGeneration: generation,
      targetTaskId: task.parentTaskId,
      ...(route === undefined ? {} : { targetGeneration: route.generation }),
      message: {
        id: randomUUID(),
        from: "/queen",
        to: route?.path ?? `/task/${task.parentTaskId}`,
        content,
        deliveryMode: "queue",
        sentAt: Date.now(),
      },
      note: "子任务真实终态及原资源收束已确认；仅通知直接父，不自动唤醒关闭的父任务。",
    });
    this.#deliver(record, route !== undefined);
  }

  #deliver(record: MessageRecord, available: boolean): void {
    if (!available || this.deps.mailbox === undefined) {
      this.evidence.receipt(record, {
        state: "recipient-unavailable",
        note: "目标没有可接收的原执行者；消息保留在双方任务证据，未唤醒或重发。",
      });
      return;
    }
    try {
      this.deps.mailbox.accept(record.accepted.message);
      this.evidence.pin(record);
    } catch (error) {
      if (error instanceof BusStorageError) {
        this.deps.onError(error);
        throw error;
      }
      this.evidence.receipt(record, {
        state: "queue-rejected",
        note: `邮箱拒绝投递，原消息仍可查：${String(error).slice(0, 600)}`,
      });
      return;
    }
    this.evidence.receipt(record, {
      state: "queued",
      note: "已进入原接收者队列，尚未确认存史或模型请求采用。",
    });
  }

  async #stored(path: string, messages: readonly AntMessage[]): Promise<void> {
    for (const message of messages) {
      const record = this.evidence.byMessage(message.id),
        original = record?.accepted.message;
      if (
        record === undefined ||
        original === undefined ||
        !this.#matches(path, original, message) ||
        original.content !== message.content
      )
        continue;
      if (record.recorded === undefined)
        this.evidence.receipt(record, {
          state: "recorded",
          note: "接收方原始历史已保存；存史不代表模型理解或执行。",
        });
      this.evidence.unpin(message.id);
    }
  }

  async #submitted(
    path: string,
    projections: readonly AntMailProjection[],
    receiver: { taskId: string; generation: number },
  ): Promise<void> {
    for (const projection of projections) {
      const rootTaskId = this.deps.bus.taskGet(receiver.taskId).task.rootTaskId;
      const record = this.evidence.findMessage(rootTaskId, projection.message.id),
        accepted = record?.accepted;
      if (
        record === undefined ||
        accepted === undefined ||
        record.recorded === undefined ||
        accepted.targetTaskId !== receiver.taskId ||
        accepted.targetGeneration !== receiver.generation ||
        !this.#matches(path, accepted.message, projection.message) ||
        !accepted.message.content.startsWith(projection.message.content) ||
        projection.totalBytes !== Buffer.byteLength(accepted.message.content, "utf8") ||
        projection.visibleBytes !== Buffer.byteLength(projection.message.content, "utf8") ||
        projection.truncated !== projection.visibleBytes < projection.totalBytes ||
        (record.submitted?.visibleBytes ?? -1) >= projection.visibleBytes
      )
        continue;
      this.evidence.receipt(record, {
        state: "model-request",
        visibleBytes: projection.visibleBytes,
        totalBytes: projection.totalBytes,
        truncated: projection.truncated,
        note: `实际模型请求已采用${projection.truncated ? "部分" : "完整"}投影且原响应已保存；不代表模型理解或完成协作工作。`,
      });
    }
  }

  #matches(path: string, original: AntMessage, observed: AntMessage): boolean {
    return (
      path === original.to &&
      observed.id === original.id &&
      observed.from === original.from &&
      observed.to === original.to &&
      observed.sentAt === original.sentAt &&
      observed.deliveryMode === original.deliveryMode
    );
  }

  dispose(): void {
    this.notifications.dispose();
    this.#unobserve?.();
  }
}
