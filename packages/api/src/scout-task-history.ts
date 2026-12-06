import { join, resolve } from "node:path";

import {
  envelopesOf,
  recordOf,
  SessionHistoryPersistence,
  SessionHistoryWriter,
  ImageFiles,
  stageMailboxDelivery,
  projectPersistedMessage,
  confirmMcpAudit,
  readPlanHistory,
  TaskHistoryReader,
} from "@codant/core/ant";
import type {
  ExecutionLease,
  Mailbox,
  WorkerTaskObservation,
  HistoryEnvelope,
  PlanConfirmation,
  PlanHistoryResult,
  TaskContextStore,
  TaskHistoryReadInput,
  TaskHistoryReadResult,
} from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import { issueCollaborationEvidence } from "@codant/core/bus";
import { ConfigError } from "@codant/core/model";
import {
  memoryAntibodyWatermark,
  ProjectMemoryEvidence,
  sharedMemoryProofOf,
} from "@codant/core/memory";
import type { NeutralMessage } from "@codant/core/model";
import { ScoutTaskContext } from "./scout-task-context.js";
import { terminalSourceSchema } from "./scout-message-evidence.js";
import type { ChildProjectMemorySource } from "./scout-subtask-types.js";

interface TaskHistory {
  readonly taskId: string;
  readonly rootTaskId: string;
  readonly agentId: string;
  readonly generation: number;
  readonly workspaceRoot: string;
  readonly history: NeutralMessage[];
  readonly observations: WeakMap<NeutralMessage, WorkerTaskObservation>;
  readonly writer: SessionHistoryWriter | undefined;
  path: string | undefined;
  binding: ReturnType<Mailbox["bind"]> | undefined;
  readonly execution: ExecutionLease;
  persisted: number;
  pending?: {
    readonly payload: string;
    readonly end: number;
    readonly start: number;
    readonly messages: readonly HistoryEnvelope[];
  };
  closed: boolean;
  context?: ScoutTaskContext;
  failure?: unknown;
  terminalSourceSaved?: boolean;
  projectMemoryEvidence?: ProjectMemoryEvidence;
  readonly childMemorySource?: { readonly proof: ChildProjectMemorySource; readonly title: string };
  failureRecord?: NeutralMessage;
  failureScopeReceipt?: {
    readonly message: NeutralMessage;
    readonly value: {
      readonly version: 1;
      readonly scope: string;
      readonly failureRecordId: string;
      readonly watermark: string;
    };
  };
}

/** Host-owned Task facts and accepted storage; no model dispatch or business cleanup. */
export class ScoutTaskHistory {
  readonly imageFiles = new ImageFiles();
  get imageDirectory(): string | undefined {
    return this.#dir;
  }
  readonly #entries = new Map<string, TaskHistory>();
  readonly #recovery = new SessionHistoryPersistence();
  readonly #historyReader = new TaskHistoryReader(this.#recovery.views);
  readonly #dir: string | undefined;
  #ready: boolean;
  #recovering: Promise<void> | undefined;
  #recoveryFailure: unknown;

  constructor(
    private readonly bus: PheromoneBus,
    private readonly mailbox?: Mailbox,
    dataDirectory?: string,
  ) {
    this.#dir =
      dataDirectory === undefined ? undefined : join(resolve(dataDirectory), "task-history");
    this.#ready = this.#dir === undefined;
  }

  get hasActiveWork(): boolean {
    return (
      this.#entries.size > 0 ||
      this.#recoveryFailure !== undefined ||
      this.#recovery.hasActiveWork ||
      this.imageFiles.hasActiveWork
    );
  }

  assertReady(): void {
    if (this.#dir === undefined || !this.#ready || this.#recoveryFailure !== undefined)
      throw new ConfigError("持久Task轨迹尚未准备完成，任务未受理");
  }

  /** Read the original raw owner without recovery, dispatch, or another FD manager. */
  readHistory(input: TaskHistoryReadInput, signal?: AbortSignal): Promise<TaskHistoryReadResult> {
    this.assertReady();
    if (this.#dir === undefined) throw new ConfigError("原 Task 持久轨迹不可用");
    return this.#historyReader.read(this.#dir, input, signal);
  }

  /** Read the original raw owner without recovery, dispatch, or another FD manager. */
  readPlan(
    taskId: string,
    confirmation: PlanConfirmation | undefined,
    signal?: AbortSignal,
  ): Promise<PlanHistoryResult> {
    this.assertReady();
    if (this.#dir === undefined) throw new ConfigError("原 Task 持久轨迹不可用");
    return readPlanHistory(
      this.#dir,
      { kind: "task", id: taskId },
      confirmation,
      this.#recovery.views,
      signal,
    );
  }

  recoverPending(retry = false): Promise<void> {
    if (this.#ready) return Promise.resolve();
    if (this.#recovering !== undefined) return this.#recovering;
    if (!retry && this.#recoveryFailure !== undefined) return Promise.reject(this.#recoveryFailure);
    const recovering = (this.#recovering = Promise.resolve()
      .then(async () => {
        if (this.#dir !== undefined) {
          await this.#recovery.recoverPending(this.#dir, undefined, true);
          const failures = await this.#recovery.drain();
          if (failures.length > 0) throw new AggregateError(failures, "原Task启动存储关闭未确认");
        }
        this.#ready = true;
        this.#recoveryFailure = undefined;
      })
      .catch((error: unknown) => {
        this.#recoveryFailure = error;
        throw error;
      }));
    const clear = (): void => {
      if (this.#recovering === recovering) this.#recovering = undefined;
    };
    void recovering.then(clear, clear);
    return recovering;
  }

  begin(
    taskId: string,
    workspaceRoot: string,
    execution: ExecutionLease,
    agentId: string,
    generation: number,
    path?: string,
    projectMemoryEvidence?: ProjectMemoryEvidence,
    childProjectMemorySource?: ChildProjectMemorySource,
  ): {
    history: NeutralMessage[];
    observations: WeakMap<NeutralMessage, WorkerTaskObservation>;
    persistHistory: () => Promise<void>;
    contextStore?: TaskContextStore;
    projectMemoryEvidence?: ProjectMemoryEvidence;
    projectMemoryRead?: true;
    scoutExecutionGuidance?: true;
    confirmProjectMemory?: (message: NeutralMessage) => void;
  } {
    if (this.#entries.has(taskId)) throw new ConfigError("原Task轨迹已登记，未替换owner");
    const { task } = this.bus.taskGet(taskId);
    execution.assertFor(this.bus, taskId, agentId, generation);
    const writer =
      this.#dir === undefined
        ? undefined
        : new SessionHistoryWriter(this.#dir, taskId, { segmented: true });
    const childSource =
      childProjectMemorySource !== undefined &&
      childProjectMemorySource.childTaskId === task.id &&
      childProjectMemorySource.parentTaskId === task.parentTaskId &&
      childProjectMemorySource.parentTaskId === task.rootTaskId
        ? childProjectMemorySource
        : undefined;
    const entry: TaskHistory = {
      taskId,
      rootTaskId: task.rootTaskId,
      agentId,
      generation,
      workspaceRoot: resolve(workspaceRoot),
      execution,
      writer,
      path: undefined,
      history: [],
      observations: new WeakMap(),
      persisted: 0,
      closed: false,
      binding: undefined,
      ...(writer !== undefined && childSource !== undefined
        ? { childMemorySource: { proof: childSource, title: task.title } }
        : {}),
    };
    // Register the original writer before fallible binding or the first asynchronous operation.
    this.#entries.set(taskId, entry);
    if (writer !== undefined && this.#dir !== undefined) {
      entry.context = new ScoutTaskContext({
        identity: {
          taskId,
          rootTaskId: entry.rootTaskId,
          agentId,
          generation,
          workspaceRoot: entry.workspaceRoot,
        },
        dir: this.#dir,
        writer,
        files: this.#recovery.views,
        history: entry.history,
        append: () => this.#append(entry),
        assertOriginal: () => this.#original(entry),
        assertCurrent: () => {
          this.#original(entry);
          if (entry.closed) throw new ConfigError("Task context原执行已关闭");
          execution.assertFor(this.bus, taskId, agentId, generation);
        },
        evidence: (text) => this.bus.appendEvidence(taskId, text),
      });
    }
    if (path !== undefined && this.mailbox !== undefined) {
      const binding = this.mailbox.bind(path, {
        preflight: () => {
          this.#original(entry);
          if (entry.closed) throw new ConfigError("原Task接收者正在关闭，消息未入队");
        },
        trigger: () => {}, // The active Task's original model loop consumes this same queue.
        failed: (_id, error) => {
          entry.failure ??= error;
        },
      });
      entry.binding = binding;
      entry.path = path;
    }
    const childEvidence =
      entry.childMemorySource === undefined
        ? undefined
        : ProjectMemoryEvidence.begin(workspaceRoot);
    const evidence =
      childEvidence?.confirmedScope() === entry.childMemorySource?.proof.scope &&
      childEvidence !== undefined
        ? childEvidence
        : projectMemoryEvidence !== undefined &&
            writer !== undefined &&
            task.rootTaskId === taskId &&
            task.parentTaskId === undefined &&
            this.bus.sessionSubmissionForTask(taskId) === undefined &&
            task.dependencies.length === 0
          ? projectMemoryEvidence
          : undefined;
    if (evidence !== undefined) entry.projectMemoryEvidence = evidence;
    return {
      history: entry.history,
      observations: entry.observations,
      persistHistory: () => this.#append(entry),
      ...(childSource === undefined ? {} : { scoutExecutionGuidance: true }),
      ...(evidence !== undefined && evidence === childEvidence ? { projectMemoryRead: true } : {}),
      ...(evidence === undefined
        ? {}
        : {
            projectMemoryEvidence: evidence,
            confirmProjectMemory: (message: NeutralMessage) => {
              this.#original(entry);
              execution.assertFor(this.bus, taskId, agentId, generation);
              if (!entry.closed && entry.history.at(-1) === message)
                evidence.confirm(message, entry);
            },
          }),
      ...(entry.context === undefined ? {} : { contextStore: entry.context }),
    };
  }

  #original(entry: TaskHistory): void {
    if (
      this.#entries.get(entry.taskId) !== entry ||
      (entry.path === undefined) !== (entry.binding === undefined) ||
      (entry.writer !== undefined &&
        (entry.writer.dir !== this.#dir || entry.writer.sessionId !== entry.taskId)) ||
      !Number.isSafeInteger(entry.persisted) ||
      entry.persisted < 0 ||
      entry.persisted > entry.history.length
    )
      throw new ConfigError("原Task轨迹owner或游标未确认，原批次保留");
  }

  async #append(entry: TaskHistory, retry = false): Promise<void> {
    this.#original(entry);
    if (!retry && entry.failure !== undefined) throw entry.failure;
    try {
      await this.recoverPending(retry);
      this.#original(entry);
      await entry.context?.settle();
      while (entry.pending !== undefined || entry.persisted < entry.history.length) {
        if (entry.pending === undefined) {
          const messages = envelopesOf(entry.history.slice(entry.persisted));
          let payload = "",
            end = entry.persisted;
          for (const item of messages) {
            if (item.source === "model-repair")
              throw new ConfigError("模型配对修复不是Task原始事实，未落盘");
            const message = projectPersistedMessage(item.message);
            const sharedMemoryScope = sharedMemoryProofOf(item.message, entry);
            const failureScopeReceipt = entry.failureScopeReceipt;
            const childMemorySource = entry.childMemorySource;
            const line =
              JSON.stringify({
                ...recordOf(item.message, item.source, item),
                version: 1,
                source: "worker-task-history",
                taskId: entry.taskId,
                rootTaskId: entry.rootTaskId,
                agentId: entry.agentId,
                generation: entry.generation,
                workspaceRoot: entry.workspaceRoot,
                envelope: { ...item, message },
                message,
                ...(sharedMemoryScope === undefined ? {} : { sharedMemoryScope }),
                ...(end === 0 &&
                childMemorySource !== undefined &&
                item.source === "user" &&
                message.role === "user" &&
                message.content === childMemorySource.title
                  ? { childProjectMemorySource: childMemorySource.proof }
                  : {}),
                ...(failureScopeReceipt?.message === item.message
                  ? { sharedMemoryFailure: failureScopeReceipt.value }
                  : {}),
                ...(entry.observations.get(item.message) === undefined
                  ? {}
                  : {
                      observation: entry.observations.get(item.message),
                    }),
              }) + "\n";
            if (Buffer.byteLength(line) > 64 * 1024 * 1024)
              throw new ConfigError("单条Task原文超过64MiB，未截断保存");
            if (Buffer.byteLength(payload) + Buffer.byteLength(line) > 64 * 1024 * 1024) break;
            payload += line;
            end += 1;
          }
          entry.pending = Object.freeze({
            payload,
            end,
            start: entry.persisted,
            messages: Object.freeze(messages.slice(0, end - entry.persisted)),
          });
        }
        const pending = entry.pending;
        if (pending.end <= entry.persisted || pending.end > entry.history.length)
          throw new ConfigError("原Task冻结批次游标无效，未追加");
        this.#original(entry);
        if (entry.writer !== undefined) await entry.writer.append(pending.payload);
        this.#original(entry);
        if (
          entry.pending !== pending ||
          entry.persisted !== pending.start ||
          pending.messages.some(
            (item, index) => entry.history[pending.start + index] !== item.message,
          )
        )
          throw new ConfigError("原Task冻结批次或消息前缀已变化，未确认");
        if (entry.writer !== undefined)
          for (const item of pending.messages) confirmMcpAudit(item.message, item.id);
        entry.persisted = pending.end;
        delete entry.pending;
      }
      if (entry.writer?.hasUnconfirmedWork) {
        await entry.writer.drain();
        this.#original(entry);
      }
      if (retry) delete entry.failure;
    } catch (error) {
      entry.failure ??= error;
      throw error;
    }
  }

  seal(taskId: string): void {
    const entry = this.#entries.get(taskId);
    if (entry === undefined) return;
    this.#original(entry);
    entry.closed = true;
    entry.binding?.close();
  }

  sealAll(): void {
    for (const id of this.#entries.keys()) this.seal(id);
  }

  recordFailure(taskId: string, error: unknown): void {
    const entry = this.#entries.get(taskId);
    if (entry === undefined) return;
    this.#original(entry);
    const content = `执行未完成：${String(error)}`;
    const last = entry.history.at(-1);
    if (last?.role === "system" && last.content === content) return;
    const message = { role: "system" as const, content };
    entry.history.push(message);
    entry.failureRecord = message;
  }

  /** The original host writes a receipt only after the same failure has fully settled. */
  async confirmFailureScope(
    taskId: string,
    evidence: ProjectMemoryEvidence,
    failure: string,
  ): Promise<void> {
    const entry = this.#entries.get(taskId);
    if (
      entry === undefined ||
      entry.projectMemoryEvidence !== evidence ||
      entry.failureRecord === undefined ||
      entry.history.at(-1) !== entry.failureRecord ||
      entry.failureScopeReceipt !== undefined
    )
      return;
    this.assertSettled(taskId);
    entry.execution.assertFor(this.bus, taskId, entry.agentId, entry.generation);
    const scope = evidence.confirmedScope();
    if (scope === undefined) return;
    const failureRecord = envelopesOf([entry.failureRecord])[0];
    if (failureRecord === undefined) throw new ConfigError("缺少已保存的原失败记录");
    const message = { role: "system" as const, content: "" };
    entry.failureScopeReceipt = {
      message,
      value: {
        version: 1,
        scope,
        failureRecordId: failureRecord.id,
        watermark: memoryAntibodyWatermark({ title: this.bus.taskGet(taskId).task.title, failure }),
      },
    };
    entry.history.push(message);
    await this.#append(entry);
    this.assertSettled(taskId);
  }

  async close(taskId: string, retry = false): Promise<void> {
    const entry = this.#entries.get(taskId);
    if (entry === undefined) return;
    this.seal(taskId);
    await this.#append(entry, retry);
    for (
      let batch = 0;
      batch < 16 && entry.path !== undefined && this.mailbox?.hasUnread(entry.path);
      batch += 1
    ) {
      this.#original(entry);
      const receipt = stageMailboxDelivery(this.mailbox, entry.path, entry.history);
      await this.#append(entry, retry);
      this.#original(entry);
      if (
        !entry.closed ||
        entry.pending !== undefined ||
        entry.persisted !== entry.history.length ||
        entry.writer?.hasUnconfirmedWork
      )
        throw new ConfigError("原Task关闭存储未确认，邮箱未ACK");
      await receipt?.(true);
    }
    this.assertSettled(taskId);
    this.note(taskId);
  }

  assertSettled(taskId: string): void {
    const entry = this.#entries.get(taskId);
    if (entry === undefined) return;
    this.#original(entry);
    if (
      !entry.closed ||
      entry.failure !== undefined ||
      entry.pending !== undefined ||
      entry.persisted !== entry.history.length ||
      entry.writer?.hasUnconfirmedWork ||
      entry.context?.hasUnconfirmedWork ||
      (entry.path !== undefined && this.mailbox?.hasUnread(entry.path))
    )
      throw new ConfigError("原Task轨迹/未读/存储关闭未确认，原执行身份与资源保留", {
        ...(entry.failure === undefined ? {} : { cause: entry.failure }),
      });
  }

  /** Original closed raw facts, consumed synchronously before the physical owner releases them. */
  closedSource(
    taskId: string,
  ): Pick<
    TaskHistory,
    "taskId" | "rootTaskId" | "agentId" | "generation" | "history" | "observations"
  > & { path: string | undefined } {
    this.assertSettled(taskId);
    const entry = this.#entries.get(taskId);
    if (entry === undefined) throw new ConfigError("原Task完整工具历史缺失，不能补猜重试资格");
    return {
      taskId: entry.taskId,
      rootTaskId: entry.rootTaskId,
      agentId: entry.agentId,
      generation: entry.generation,
      history: entry.history,
      observations: entry.observations,
      path: this.#dir === undefined ? undefined : join(this.#dir, `${taskId}.jsonl`),
    };
  }

  note(taskId: string): void {
    const entry = this.#entries.get(taskId);
    if (entry === undefined) return;
    this.#original(entry);
    const confirmed =
      entry.closed &&
      entry.failure === undefined &&
      entry.pending === undefined &&
      entry.persisted === entry.history.length &&
      !entry.writer?.hasUnconfirmedWork &&
      !entry.context?.hasUnconfirmedWork &&
      !(entry.path !== undefined && this.mailbox?.hasUnread(entry.path));
    this.bus.appendEvidence(
      taskId,
      [
        `任务完整ID：${taskId}`,
        this.#dir === undefined
          ? "未配置持久轨迹；原文仅在当前进程持有。"
          : `原始轨迹：${join(this.#dir, taskId + ".jsonl")}`,
        `轨迹状态：${confirmed ? "已确认" : "保存未确认，原owner仍持有；请勿重发任务"}。`,
        "task/get 正文仅为8K预览；原文不裁剪。业务结果以任务状态及本世代验收为准。",
      ].join("\n"),
    );
  }

  /** After original ant retirement, retain the confirmed result source before releasing RAM. */
  release(taskId: string): void {
    const entry = this.#entries.get(taskId);
    if (entry === undefined) return;
    this.assertSettled(taskId);
    if (!entry.terminalSourceSaved) {
      const reply = entry.history.findLast(
        (message) =>
          message.role === "assistant" &&
          typeof message.content === "string" &&
          message.content.length > 0,
      );
      const fact = terminalSourceSchema.parse({
        kind: "terminal-source",
        taskId,
        generation: entry.generation,
        replyPreview: typeof reply?.content === "string" ? reply.content.slice(0, 1200) : "",
        toolResults: entry.history.filter((message) => message.role === "tool").length,
        ...(this.#dir === undefined ? {} : { historyPath: join(this.#dir, `${taskId}.jsonl`) }),
      });
      this.bus.appendCollaborationEvidence(issueCollaborationEvidence(taskId, fact));
      entry.terminalSourceSaved = true;
    }
    entry.binding?.release();
    this.#entries.delete(taskId);
  }

  async drain(): Promise<void> {
    const admission: unknown[] = [];
    try {
      await this.recoverPending(true);
    } catch (cause) {
      admission.push(cause);
    }
    const results = await Promise.allSettled(
      [...this.#entries.keys()].map((id) => this.close(id, true)),
    );
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    errors.push(
      ...admission,
      ...(await this.#recovery.drain()),
      ...(await this.imageFiles.drain()),
    );
    if (errors.length > 0) throw new AggregateError(errors, "原Task轨迹存储排空未确认");
  }
}
