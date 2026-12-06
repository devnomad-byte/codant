import { randomUUID } from "node:crypto";
import { SessionQueueClientError } from "@codant/api/session-queue-client";
import {
  SqliteOutbox,
  SqliteOutboxError,
  attemptFor,
  checkOutboxOriginal,
  verifyOutboxReceipt,
} from "@codant/api/sqlite-outbox";
import type { SessionQueueClient } from "@codant/api/session-queue-client";
import type {
  ClientOutboxEnvelope,
  ClientOutboxReceipt,
  SqliteOutboxDraft,
  SqliteOutboxRecovery,
  SqliteOutboxSummary,
} from "@codant/api/sqlite-outbox";
import {
  constrainPermissionMode,
  queuedInputBodySchema,
  sessionQueueInputParamsSchema,
} from "@codant/api/session-queue-protocol";
import type { QueuedInputBody, SessionQueueCommand } from "@codant/api/session-queue-protocol";
import type { PanelCapture, PanelScene } from "./panel-scene.js";
import type { PanelQueuedSubmission, PanelMode } from "./panel-types.js";

interface QueuedDraft {
  readonly capture: PanelCapture;
  readonly instanceId: string;
  readonly ceiling: PanelMode;
  readonly target:
    Extract<SessionQueueCommand, { mode: "steer" | "interrupt-send" }>["target"] | undefined;
  envelope: ClientOutboxEnvelope | undefined;
  readonly persistence: SqliteOutboxDraft;
  readonly handoff: Promise<boolean>;
  saved: boolean;
  attemptStarted: boolean;
  attemptRecorded: boolean;
  attempt: ReturnType<typeof attemptFor> | undefined;
  settlement: Promise<void> | undefined;
  body: QueuedInputBody | undefined;
  command: SessionQueueCommand | undefined;
  value: PanelQueuedSubmission;
}

function saveFailure(cause: unknown): string {
  return (
    (cause instanceof SqliteOutboxError && cause.kind === "capacity"
      ? "本地保稿容量已满。"
      : "本地保稿存储或状态未确认，请检查数据目录权限与磁盘空间。") +
    "未发送；完整原稿仅保留在当前窗口内存，请恢复到输入框。"
  );
}

/** This lane serializes bounded body transfers only, never model execution or daemon queue order. */
export class PanelQueuedDrafts {
  readonly #drafts = new Map<string, QueuedDraft>();
  readonly #waiting: QueuedDraft[] = [];
  readonly #outboxes = new Map<string, SqliteOutbox>();
  #closing: Promise<void> | undefined;
  #running = false;
  #stopped = false;
  constructor(private readonly scene: PanelScene) {}

  #outbox(dataDirectory: string): SqliteOutbox {
    if (this.#stopped) throw new Error("本地保稿已关闭。");
    let box = this.#outboxes.get(dataDirectory);
    if (box === undefined) {
      box = new SqliteOutbox(dataDirectory);
      this.#outboxes.set(dataDirectory, box);
    }
    return box;
  }
  listOriginals(dataDirectory: string): Promise<SqliteOutboxSummary[]> {
    return this.#outbox(dataDirectory).list();
  }
  readOriginal(dataDirectory: string, operationId: string): Promise<SqliteOutboxRecovery | null> {
    return this.#outbox(dataDirectory).read(operationId);
  }
  checkOriginal(
    dataDirectory: string,
    client: Pick<SessionQueueClient, "supported" | "get">,
    sessionId: string,
    operationId: string,
    current: () => boolean,
    fingerprint: string,
  ) {
    return checkOutboxOriginal(
      this.#outbox(dataDirectory),
      client,
      sessionId,
      operationId,
      current,
      { expectedFingerprint: fingerprint },
    );
  }
  ownsOriginal(operationId: string): boolean {
    return [...this.#drafts.values()].some((job) => job.value.operationId === operationId);
  }
  originalBusy(operationId: string): boolean {
    return [...this.#drafts.values()].some(
      (job) =>
        job.value.operationId === operationId &&
        ["saving", "upload_wait", "sending", "unknown"].includes(job.value.phase),
    );
  }

  has(submissionId: string): boolean {
    return this.#drafts.has(submissionId);
  }
  publish(): void {
    const client = this.scene.client;
    this.scene.patch({
      queuedSubmissions: [...this.#drafts.values()]
        .filter(
          (job) =>
            client !== undefined &&
            job.capture.sessionId === this.scene.snapshot.sessionId &&
            job.value.dataDirectory === client.dataDirectory &&
            ((job.capture.client === client && !client.connected) ||
              client.negotiated?.instanceId === job.instanceId),
        )
        .map((job) => job.value),
    });
  }
  submit(
    submissionId: string,
    rawBody: QueuedInputBody,
    mode: SessionQueueCommand["mode"] = "queue",
    target?: QueuedDraft["target"],
  ): { readonly ready: Promise<void>; readonly handoff: (send: boolean) => void } {
    const capture = this.scene.capture(),
      pair = capture.client.inputQueue;
    const instanceId = capture.client.negotiated?.instanceId;
    const currentMode = this.scene.snapshot.session.mode;
    if (
      this.#stopped ||
      pair === undefined ||
      capture.sessionId === null ||
      instanceId === undefined ||
      currentMode === null
    )
      throw new Error("当前原队列或权限现场未就绪，原输入稿保留。");
    if (this.#drafts.has(submissionId)) throw new Error("原输入已有独立提交，不会重复发送。");
    if (mode !== "queue" && (target === undefined || target.sessionId !== capture.sessionId))
      throw new Error("请保留原稿，重新查看要打断或指导的原任务。");
    const ceiling = constrainPermissionMode(currentMode, rawBody.permissionCeiling);
    const body = queuedInputBodySchema.parse({ ...rawBody, permissionCeiling: ceiling });
    if (
      mode === "steer" &&
      (body.operation !== undefined || (body.intent ?? "message") !== "message")
    )
      throw new Error("当前指导不能同时初始化或建立并行任务，原稿保留。");
    // Confirmed metadata can be read again from daemon; unconfirmed full drafts never expire here.
    for (const [id, old] of this.#drafts) {
      if (this.#drafts.size < 32) break;
      if (old.body === undefined && ["stored", "transferred"].includes(old.value.phase))
        this.#drafts.delete(id);
    }
    const retained = [...this.#drafts.values()].reduce(
      (sum, job) =>
        sum + (job.body === undefined ? 0 : Buffer.byteLength(JSON.stringify(job.body))),
      0,
    );
    if (
      this.#drafts.size >= 32 ||
      retained + Buffer.byteLength(JSON.stringify(body)) > 64 * 1024 * 1024
    )
      throw new Error("本地保稿容量已满，请先处理原未确认输入；当前稿未丢弃。");
    const envelope: ClientOutboxEnvelope = {
      version: 1,
      sessionId: capture.sessionId,
      instanceId,
      inputId: randomUUID(),
      operationId: randomUUID(),
      submissionId,
      revision: 1,
      body,
      mode,
      ...(target === undefined ? {} : { target: { ...target } }),
      createdAt: Math.floor(Date.now() / 1000),
    };
    const dataDirectory = capture.client.dataDirectory;
    const outbox = this.#outbox(dataDirectory);
    // create performs its SQLite runtime gate synchronously, before the editor is cleared.
    const persistence = outbox.create(envelope);
    let handoff!: (send: boolean) => void;
    const handedOff = new Promise<boolean>((resolve) => {
      handoff = resolve;
    });
    const job: QueuedDraft = {
      capture,
      instanceId,
      ceiling,
      target: target === undefined ? undefined : { ...target },
      envelope,
      persistence,
      handoff: handedOff,
      saved: false,
      attemptStarted: false,
      attemptRecorded: false,
      attempt: undefined,
      settlement: undefined,
      body,
      command: undefined,
      value: {
        inputId: envelope.inputId,
        operationId: envelope.operationId,
        submissionId,
        dataDirectory,
        mode,
        phase: "saving",
        text: body.text,
        imageCount: body.images?.length ?? 0,
        fileCount: body.files?.length ?? 0,
        receipt: null,
        error: null,
      },
    };
    this.#drafts.set(submissionId, job);
    this.#waiting.push(job);
    void persistence.ready.then(
      () => {
        job.saved = true;
        if (!this.#stopped && job.value.phase === "saving") {
          job.value = { ...job.value, phase: "upload_wait" };
          this.publish();
        }
      },
      (cause: unknown) => {
        if (!this.#stopped && job.value.phase === "saving") {
          job.value = { ...job.value, phase: "not_sent", error: saveFailure(cause) };
          this.publish();
        }
      },
    );
    this.publish();
    void this.#pump();
    return { ready: persistence.ready, handoff };
  }
  async #pump(): Promise<void> {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    try {
      while (!this.#stopped) {
        const job = this.#waiting.shift();
        if (job === undefined) return;
        if (["not_sent", "transferred"].includes(job.value.phase)) continue;
        try {
          await job.persistence.ready;
          job.saved = true;
          if (this.#stopped) return;
          if (!(await job.handoff)) throw new Error("原编辑稿未移交，未开始上传。");
          if (this.#stopped) return;
          job.value = { ...job.value, phase: "upload_wait" };
          this.publish();
          const pair = job.capture.client.inputQueue,
            sessionId = job.capture.sessionId;
          if (
            !this.scene.current(job.capture) ||
            pair === undefined ||
            sessionId === null ||
            job.body === undefined
          )
            throw new Error("原待传输现场已变化，完整原稿未发送。");
          job.value = { ...job.value, phase: "sending", error: null };
          this.publish();
          await pair.client.claim({ sessionId, permissionCeiling: job.ceiling });
          if (this.#stopped) return;
          const page = await pair.client.list({ sessionId, limit: 1 });
          if (this.#stopped) return;
          if (!this.scene.current(job.capture) || job.capture.client.inputQueue !== pair)
            throw new Error("原输入传输前现场已变化，原稿保留。");
          // Only now freeze the first request watermark; never rebase a started upload or retry commit.
          const input = sessionQueueInputParamsSchema.parse({
            command: {
              sessionId,
              inputId: job.value.inputId,
              operationId: job.value.operationId,
              submissionId: job.value.submissionId,
              revision: 1,
              expectedQueueVersion: page.queueVersion,
              mode: job.value.mode,
              ...(job.target === undefined ? {} : { target: job.target }),
            },
            body: job.body,
          });
          job.command = input.command;
          const upload = { kind: "submit" as const, command: input.command };
          if (job.envelope === undefined) throw new Error("原保稿不可用。");
          job.attempt = attemptFor(job.envelope, upload, input.body);
          job.attemptStarted = true;
          await job.persistence.attempted(upload, input.body);
          job.attemptRecorded = true;
          if (this.#stopped) return;
          if (!this.scene.current(job.capture) || job.capture.client.inputQueue !== pair)
            throw new Error("记录发送后原现场已变化，未开始上传。");
          const receipt = await pair.body.send(upload, input.body);
          if (this.#stopped) return;
          await this.#confirm(job, receipt);
        } catch (cause) {
          if (this.#stopped) return;
          // A concurrent original-operation query can confirm commit before this send loses its ACK.
          if (job.value.receipt !== null && job.value.phase === "stored") {
            this.publish();
            continue;
          }
          let notSent = !job.attemptStarted;
          if (job.saved && notSent) {
            try {
              await job.persistence.notSent();
            } catch {
              // The original save remains available; do not invent its persisted status.
            }
          } else if (
            job.saved &&
            job.envelope !== undefined &&
            cause instanceof SessionQueueClientError
          ) {
            const upload = cause.upload;
            if (
              cause.kind === "not_sent" &&
              upload?.state === "not_opened" &&
              cause.identity.sessionId === job.envelope.sessionId &&
              cause.identity.inputId === job.envelope.inputId &&
              cause.identity.operationId === job.envelope.operationId &&
              upload.sessionId === job.envelope.sessionId &&
              upload.inputId === job.envelope.inputId &&
              upload.operationId === job.envelope.operationId &&
              upload.submissionId === job.envelope.submissionId &&
              upload.transferId === job.envelope.operationId
            ) {
              try {
                await job.persistence.refused(cause);
                notSent = true;
              } catch {
                // An unconfirmed refusal cannot be used to replay this input.
              }
            }
          }
          if (this.#stopped) return;
          job.value = {
            ...job.value,
            phase: notSent ? "not_sent" : "unknown",
            error: !job.saved
              ? saveFailure(cause)
              : notSent
                ? "原输入未发送；完整原稿保留，可恢复后明确发送。"
                : "原操作或上传状态未知，请查回原操作；本地原稿保留，不自动重发。",
          };
        }
        this.publish();
      }
    } finally {
      this.#running = false;
    }
  }
  async #confirm(job: QueuedDraft, raw: ClientOutboxReceipt): Promise<void> {
    if (job.envelope === undefined) {
      if (job.value.receipt !== null && JSON.stringify(job.value.receipt) === JSON.stringify(raw))
        return;
      throw new Error("原保稿已经结算，回执不一致。");
    }
    if (!job.attemptRecorded || job.attempt === undefined)
      throw new Error("原发送正文尚未确认，不能核销保稿。");
    const receipt = verifyOutboxReceipt(job.envelope, job.attempt, raw);
    if (job.settlement !== undefined) return job.settlement;
    job.value = { ...job.value, phase: "stored", receipt, error: null };
    const settlement = (async () => {
      try {
        await job.persistence.confirmed(receipt);
        job.body = undefined;
        job.envelope = undefined;
      } catch {
        job.value = {
          ...job.value,
          error: "后台回执已核实；本地原稿回收未确认，请查原操作，不要重发。",
        };
      }
    })();
    job.settlement = settlement;
    await settlement;
  }
  async query(submissionId: string): Promise<void> {
    const job = this.#drafts.get(submissionId),
      capture = this.scene.capture();
    const pair = capture.client.inputQueue;
    if (
      job === undefined ||
      pair === undefined ||
      capture.client.dataDirectory !== job.value.dataDirectory ||
      capture.sessionId !== job.capture.sessionId ||
      capture.client.negotiated?.instanceId !== job.instanceId ||
      capture.sessionId === null
    )
      throw new Error("当前现场不属于原提交，未查询其它实例或会话。");
    const result = await pair.client.get({
      view: "operation",
      sessionId: capture.sessionId,
      operationId: job.value.operationId,
    });
    if (!this.scene.current(capture)) return;
    if (result.view !== "operation") throw new Error("原操作回执类型不符。");
    if (result.result.status === "recorded") {
      await this.#confirm(job, result.result.receipt);
    } else job.value = { ...job.value, error: "尚未查到原持久操作；保留原稿与ID，不推断未送达。" };
    this.publish();
  }
  async copy(submissionId: string): Promise<QueuedInputBody & { permissionCeiling: PanelMode }> {
    const job = this.#drafts.get(submissionId),
      capture = this.scene.capture();
    if (
      job === undefined ||
      capture.client.dataDirectory !== job.value.dataDirectory ||
      capture.sessionId !== job.capture.sessionId ||
      capture.client.negotiated?.instanceId !== job.instanceId
    )
      throw new Error("原稿不属于当前会话。");
    if (
      job.value.phase === "saving" ||
      job.value.phase === "upload_wait" ||
      job.value.phase === "sending" ||
      job.value.phase === "unknown"
    )
      throw new Error("原操作仍在传输或结果未知，请先查回原ID，避免重复执行。");
    const ceiling = constrainPermissionMode(
      constrainPermissionMode(job.ceiling, job.attempt?.permissionCeiling),
      job.value.receipt?.input.permissionCeiling,
    );
    if (job.body !== undefined)
      return {
        ...queuedInputBodySchema.parse(job.body),
        permissionCeiling: constrainPermissionMode(ceiling, job.body.permissionCeiling),
      };
    const pair = capture.client.inputQueue,
      snapshot = job.value.receipt?.input;
    if (pair === undefined || snapshot === undefined) throw new Error("原完整输入尚不可读取。");
    const body = await pair.body.read(snapshot);
    if (!this.scene.current(capture)) throw new Error("读取后原现场已变化。");
    return {
      ...body,
      permissionCeiling: constrainPermissionMode(
        constrainPermissionMode(ceiling, snapshot.permissionCeiling),
        body.permissionCeiling,
      ),
    };
  }
  stop(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#stopped = true;
    this.#closing = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let results: PromiseSettledResult<void>[];
      try {
        results = await Promise.race([
          Promise.allSettled([
            ...[...this.#drafts.values()].map((job) => job.persistence.ready),
            ...[...this.#outboxes.values()].map((box) => box.close()),
          ]),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("原保稿关闭等待超时，状态未确认。")), 30_000);
          }),
        ]);
      } catch (error) {
        // Release the process wait only; the original workers continue to own unknown resources.
        for (const box of this.#outboxes.values()) void box.close(0).catch(() => undefined);
        throw error;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length > 0) throw new AggregateError(failures, "本地保稿关闭未确认。");
    })();
    return this.#closing;
  }
  /** Release only a proven unsubmitted local body after the complete replacement draft is installed. */
  transferred(submissionId: string): void {
    const job = this.#drafts.get(submissionId);
    if (job?.value.phase !== "not_sent") return;
    job.body = undefined;
    job.envelope = undefined;
    job.value = {
      ...job.value,
      phase: "transferred",
      error:
        "完整原稿已交给新输入框，尚未发送。本地副本可能仍在：新稿保存后可在同数据根 /queue drafts 核对，并对明确拒绝的原操作使用 /queue discard-refused <原操作ID> 自主处理。",
    };
    this.publish();
  }
}
