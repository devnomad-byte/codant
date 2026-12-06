import { LogicalHistorySource as HistorySource, historyLogicalInfo } from "@codant/core/ant";
import { lstat, realpath, stat } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { TextDecoder } from "node:util";

import {
  ExecArtifactPlan,
  ExecArtifactSelectionError,
  findProjectRoot,
  HuntCheckFiles,
  readHistoryCatalog,
} from "@codant/core/ant";
import type { AntRegistry, HistoryCatalogOptions, ScoutSession } from "@codant/core/ant";
import type { PheromoneBus, TaskCard, TaskStore } from "@codant/core/bus";
import { ConfigError, loadProjectConfig } from "@codant/core/model";
import type { ModelClient } from "@codant/core/model";
import type { z } from "zod";

import { redactEventText } from "./event-redaction.js";
import {
  EXEC_MODEL_SELECTION_REJECTION,
  EXEC_TEXT_BYTES,
  execRequestSchema,
  execCeilingRequestSchema,
  execStatusParamsSchema,
  execCancelParamsSchema,
} from "./exec-protocol.js";
import type {
  ExecCeilingRequest,
  ExecResult,
  execCancelResponseSchema,
  execStatusResponseSchema,
} from "./exec-protocol.js";
import { hasPermissionCeiling } from "./permission-ceiling-protocol.js";
import type { ScoutRuntime } from "./scout.js";
import type { SessionEventWire } from "./session-event-protocol.js";
import type { SessionEventRouter, SessionEventWriter } from "./session-events.js";
import type { SessionTaskAcceptedNotification as SessionTaskAccepted } from "./submission-protocol.js";

type ExecStatus = z.infer<typeof execStatusResponseSchema>;
type ExecCancel = z.infer<typeof execCancelResponseSchema>;
type Result = Omit<ExecResult, "reply">;
type Outcome = { result: Result; reply?: string };

export class ExecModelSelectionError extends ConfigError {}

export interface ExecRuntimeCallbacks {
  onAccepted(receipt: SessionTaskAccepted): void;
  onEvent(event: SessionEventWire): void;
  readonly protocolVersion?: string;
  readonly supportsSearchStatusEvents?: boolean;
  preflightEvent?(event: SessionEventWire): void;
  alive(): boolean;
  backlogged(): boolean;
}
export interface ExecRuntimeDeps {
  runtime: ScoutRuntime;
  bus: PheromoneBus;
  modelClient: ModelClient;
  registry: AntRegistry;
  events: SessionEventRouter;
  store: TaskStore;
  root: string;
}
interface Running {
  receipt?: SessionTaskAccepted;
  session?: ScoutSession;
  operation?: Promise<Outcome>;
}
interface Retained {
  session: ScoutSession;
  receipt?: SessionTaskAccepted;
  failure: unknown;
}
function errorText(error: unknown): string {
  return redactEventText(error instanceof Error ? error.message : String(error)).slice(0, 4096);
}
function sameSource(first: BigIntStats, second: BigIntStats): boolean {
  return (
    second.isFile() &&
    first.dev === second.dev &&
    first.ino === second.ino &&
    first.size === second.size &&
    first.mtimeNs === second.mtimeNs &&
    first.ctimeNs === second.ctimeNs
  );
}
function receiptOf(task: TaskCard): SessionTaskAccepted | undefined {
  const submission = task.sessionSubmission;
  return submission === undefined
    ? undefined
    : {
        version: 1,
        status: "accepted",
        sessionId: submission.sessionId,
        submissionId: submission.submissionId,
        taskId: task.id,
        rootTaskId: task.rootTaskId,
        createdAt: task.createdAt,
      };
}

/** Original Session owners execute work; this host retains only its own admission and close facts. */
export class ExecRuntime {
  readonly #running = new Map<string, Running>();
  readonly #results = new Map<string, Result>();
  readonly #retained = new Map<string, Retained>();
  readonly #descriptors = new Set<FileHandle | HistorySource>();
  readonly #catalogClosers = new Map<() => Promise<void>, unknown>();
  readonly #cancelJobs = new Set<Promise<void>>();
  readonly #stopFailures: unknown[] = [];
  readonly #shutdown = new AbortController();
  #draining: Promise<void> | undefined;
  readonly #sessionsDirectory: string;
  readonly #auditDirectory: string;

  constructor(private readonly deps: ExecRuntimeDeps) {
    if (!isAbsolute(deps.root) || deps.root.includes("\0"))
      throw new ConfigError("exec数据目录必须是宿主绑定的绝对路径。");
    this.#sessionsDirectory = resolve(deps.root, "sessions");
    this.#auditDirectory = resolve(deps.root, "exec-audit");
  }
  get supportsPermissionCeiling(): boolean {
    return this.deps.runtime.sessions.supportsPermissionCeiling === true;
  }
  #admission(): void {
    this.#shutdown.signal.throwIfAborted();
    this.deps.runtime.assertTaskAdmission();
    if (this.#catalogClosers.size > 0)
      throw new ConfigError("原exec历史来源关闭未确认，未受理新业务。");
  }
  #find(submissionId: string): TaskCard | undefined {
    let cursor = 0;
    for (;;) {
      const page = this.deps.store.scanProjections("task", cursor, 128);
      for (const row of page) {
        cursor = row.rowid;
        if (
          row.projection.kind === "task" &&
          row.projection.value.sessionSubmission?.submissionId === submissionId
        )
          return row.projection.value;
      }
      if (page.length < 128) return undefined;
    }
  }
  #save(result: Result): void {
    this.#results.set(result.receipt.submissionId, result);
    if (this.#results.size > 128) {
      const first = this.#results.keys().next().value;
      if (first !== undefined) this.#results.delete(first);
    }
  }
  status(submissionId: string): ExecStatus {
    execStatusParamsSchema.parse({ submissionId });
    const running = this.#running.get(submissionId);
    if (running !== undefined)
      return {
        submissionId,
        status: running.receipt === undefined ? "preparing" : "running",
        ...(running.receipt === undefined ? {} : { receipt: running.receipt }),
        physicalClosed: false,
      };
    const result = this.#results.get(submissionId);
    if (result !== undefined) return { submissionId, ...result };
    const task = this.#find(submissionId),
      receipt = task === undefined ? undefined : receiptOf(task);
    return receipt === undefined
      ? { submissionId, status: "not_found" }
      : {
          submissionId,
          status: "unconfirmed",
          receipt,
          physicalClosed: false,
          error: "原提交已受理；当前宿主没有该原owner的物理关闭确认，请查询原任务与审计。",
        };
  }
  async cancel(submissionId: string, reason: string): Promise<ExecCancel> {
    execCancelParamsSchema.parse({ submissionId, reason });
    const running = this.#running.get(submissionId);
    const retained = [...this.#retained.values()].find(
      (entry) => entry.receipt?.submissionId === submissionId,
    );
    const receipt =
      running?.receipt ?? retained?.receipt ?? this.#results.get(submissionId)?.receipt;
    if (receipt === undefined) {
      const old = this.#find(submissionId);
      const prior = old === undefined ? undefined : receiptOf(old);
      return prior === undefined
        ? { ok: false, status: "not_found" }
        : { ok: false, status: "unconfirmed", receipt: prior };
    }
    if (this.#results.get(submissionId)?.physicalClosed)
      return { ok: false, status: "already_finished", receipt };
    if (running === undefined && retained === undefined)
      return { ok: false, status: "unconfirmed", receipt };
    const accepted = await this.deps.runtime.cancelHunt(receipt.taskId, reason);
    return { ok: accepted.ok, status: accepted.ok ? "cancel_requested" : "unconfirmed", receipt };
  }
  run(input: ExecCeilingRequest, callbacks: ExecRuntimeCallbacks): Promise<Outcome> {
    this.#admission();
    const capped = hasPermissionCeiling(input);
    if (capped && (!this.supportsPermissionCeiling || input.permissionCeiling === undefined))
      throw new ConfigError("原Session完整执行上限未装配，exec尚未接触目录或创建任务。");
    const request: ExecCeilingRequest = (
      capped ? execCeilingRequestSchema : execRequestSchema
    ).parse(input);
    if (
      Buffer.byteLength(request.text) > EXEC_TEXT_BYTES ||
      Buffer.from(request.text).toString("utf8") !== request.text ||
      (request.text.trim().length === 0 && (request.images?.length ?? 0) === 0) ||
      (request.ephemeral && request.resumeLast)
    )
      throw new ConfigError("exec正文、图片或恢复范围无效，尚未受理任务。");
    for (const image of request.images ?? []) {
      const bytes = Buffer.from(image.dataB64, "base64");
      const mime = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? "image/png"
        : bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
          ? "image/jpeg"
          : ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))
            ? "image/gif"
            : bytes.length >= 12 &&
                bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
                bytes.subarray(8, 12).toString("ascii") === "WEBP"
              ? "image/webp"
              : undefined;
      if (bytes.toString("base64") !== image.dataB64 || mime !== image.mime)
        throw new ConfigError("exec图片不是声明格式的完整规范base64输入，尚未受理。");
    }
    if (this.#running.has(request.submissionId))
      throw new ConfigError("该提交正在由原owner处理，请查询原UUID，勿重发。");
    const old = this.#find(request.submissionId),
      prior = old === undefined ? undefined : receiptOf(old);
    if (prior !== undefined && old?.permissionCeiling !== request.permissionCeiling)
      throw new ConfigError("原UUID执行上限不一致，未重派已受理任务。");
    if (prior !== undefined)
      return Promise.resolve({
        result: {
          receipt: prior,
          status: "unconfirmed",
          answerCompleted: false,
          taskValidation: "unverified",
          physicalClosed: this.#results.get(request.submissionId)?.physicalClosed ?? false,
          error: "该UUID已受理，未重新执行；请查询原任务与完整审计。",
        },
      });
    if (this.#running.size + this.#retained.size >= 16 || this.#descriptors.size > 0)
      throw new ConfigError("exec原owner容量或读取关闭未确认，尚未受理新任务。");
    const running: Running = {};
    this.#running.set(request.submissionId, running);
    const operation = this.#execute(request, callbacks, running);
    running.operation = operation;
    void operation
      .finally(() => {
        if (this.#running.get(request.submissionId) === running)
          this.#running.delete(request.submissionId);
      })
      .catch(() => undefined);
    return operation;
  }
  async #execute(
    request: ExecCeilingRequest,
    callbacks: ExecRuntimeCallbacks,
    running: Running,
  ): Promise<Outcome> {
    const failures: unknown[] = [];
    let reply: string | undefined,
      session: ScoutSession | undefined,
      physicalClosed = false;
    let facts: Pick<Result, "answerCompleted" | "taskValidation"> | undefined;
    let memoryFailure: ConfigError | undefined;
    const protocolVersion = callbacks.protocolVersion;
    const writer: SessionEventWriter = {
      ...(protocolVersion === undefined ? {} : { protocolVersion }),
      supportsSearchStatusEvents: callbacks.supportsSearchStatusEvents === true,
      preflightNotification: (event) => callbacks.preflightEvent?.(event),
      get alive() {
        try {
          return callbacks.alive();
        } catch (error) {
          failures.push(error);
          throw error;
        }
      },
      backlogged: () => {
        try {
          return callbacks.backlogged();
        } catch (error) {
          failures.push(error);
          throw error;
        }
      },
      writeNotification: (event) => {
        try {
          callbacks.onEvent(event);
        } catch (error) {
          failures.push(error);
          throw error;
        }
      },
    };
    try {
      if (!isAbsolute(request.cwd) || request.cwd.includes("\0"))
        throw new ConfigError("exec工作目录必须是客户端提供的绝对路径。");
      const cwd = await realpath(request.cwd);
      this.#admission();
      if (!(await stat(cwd)).isDirectory()) throw new ConfigError("exec工作目录不是普通目录。");
      this.#admission();
      if (!request.skipGitRepoCheck) {
        const projectRoot = await findProjectRoot(cwd, [".git"]);
        this.#admission();
        let git: Awaited<ReturnType<typeof lstat>>;
        try {
          git = await lstat(join(projectRoot, ".git"));
        } catch (error) {
          throw new ConfigError("exec未确认Git目录；显式跳过仅取消此防误选检查，不授予权限。", {
            cause: error,
          });
        }
        if (!git.isDirectory() && !git.isFile()) throw new ConfigError("Git来源不是文件或目录。");
      }
      const project = await loadProjectConfig(join(cwd, "codant.toml"));
      this.#admission();
      const boundModel = await this.deps.modelClient
        .bind(request.modelAlias ?? project.castes?.worker)
        .catch((error: unknown) => {
          if (!(error instanceof ConfigError)) throw error;
          throw new ExecModelSelectionError(EXEC_MODEL_SELECTION_REJECTION, { cause: error });
        });
      await this.deps.modelClient.resolveWebSearch(boundModel);
      this.#admission();
      let artifactChecks: ExecArtifactPlan | undefined;
      if (request.checkIds !== undefined) {
        const assertCurrent = () => this.#admission();
        const config = await this.deps.modelClient.readHuntCheckConfig();
        this.#admission();
        const files = new HuntCheckFiles({
          signal: this.#shutdown.signal,
          assertCurrent,
          progress: () => undefined,
        });
        let primary: unknown;
        try {
          artifactChecks = await ExecArtifactPlan.freeze({
            config,
            workspaceRoot: cwd,
            checkIds: request.checkIds,
            submissionId: request.submissionId,
            files,
            assertCurrent,
          });
        } catch (error) {
          primary = error;
          throw error;
        } finally {
          const closed = files.finish();
          try {
            await closed;
          } catch (error) {
            this.#catalogClosers.set(() => closed, error);
            throw primary === undefined
              ? error
              : new AggregateError([primary, error], "原检查配置读取与关闭均未确认。", {
                  cause: primary,
                });
          }
        }
        this.#admission();
      }
      const capacity = this.deps.registry.capacityOf("worker");
      if (!capacity.depthOk || !capacity.slotsFree || !capacity.totalFree)
        throw new ConfigError("原工蚁registry容量不足，exec尚未建卡。");
      const historyDirectory = request.ephemeral ? this.#auditDirectory : this.#sessionsDirectory;
      await this.deps.runtime.sessions.recoverHeadlessHistory(historyDirectory);
      this.#admission();
      const options = {
        boundModel,
        mode: request.mode,
        ephemeral: request.ephemeral,
        historyDirectory,
        executionOrigin: "exec" as const,
        ...(artifactChecks === undefined ? {} : { artifactChecks }),
      };
      session = request.resumeLast
        ? await this.deps.runtime.sessions.resumeHeadless(await this.#latest(), cwd, options)
        : await this.deps.runtime.sessions.startHeadless(cwd, options);
      running.session = session;
      this.#admission();
      this.deps.events.bind(session.id, writer);
      const submitted = await this.deps.runtime.sessions.sendSubmission(session.id, request.text, {
        submissionId: request.submissionId,
        ...(request.permissionCeiling === undefined
          ? {}
          : { permissionCeiling: request.permissionCeiling }),
        ...(request.images === undefined
          ? {}
          : {
              images: request.images.map((image) => ({
                mime: image.mime,
                dataB64: image.dataB64,
                ...(image.detail === undefined ? {} : { detail: image.detail }),
              })),
            }),
        onTaskAccepted: (receipt) => {
          running.receipt = receipt;
          try {
            callbacks.onAccepted(receipt);
          } catch (error) {
            failures.push(error);
          }
        },
      });
      if (submitted.status === "pending")
        throw new ConfigError("原提交仍排队，未取得任务受理回执。请查询UUID，勿重发。");
      running.receipt ??= submitted.receipt;
      if (submitted.status === "completed") reply = submitted.reply;
      else failures.push(new ConfigError("原提交已受理，未重派任务；本次未取得原完整结果。"));
    } catch (error) {
      failures.push(error);
    } finally {
      try {
        this.deps.events.unbind(writer);
      } catch (error) {
        failures.push(error);
      }
      if (session !== undefined) {
        try {
          const current = this.deps.runtime.sessions.get(session.id);
          const captured = this.deps.runtime.sessions.headlessResultOf(session.id);
          if (
            current?.session === session &&
            captured !== undefined &&
            captured.taskId === running.receipt?.taskId &&
            captured.agentId === current.scout.id
          ) {
            reply ??= captured.reply;
            const original = this.deps.store.getProjection("task", captured.taskId);
            if (
              original?.kind === "task" &&
              original.value.nextGeneration === captured.generation &&
              original.value.sessionSubmission?.submissionId === request.submissionId &&
              original.value.sessionSubmission.sessionId === session.id
            )
              facts = {
                answerCompleted: captured.answerCompleted,
                taskValidation: captured.taskValidation,
              };
            else failures.push(new ConfigError("原exec回答代次身份未确认，完整已取得内容保留。"));
          }
        } catch (error) {
          failures.push(error);
        }
        try {
          if (
            this.#shutdown.signal.aborted &&
            this.deps.runtime.sessions.get(session.id) !== undefined
          )
            throw new ConfigError("exec已停止准入，等待原Scout确认此Session物理排空。", {
              cause: this.#shutdown.signal.reason,
            });
          await this.deps.runtime.sessions.exit(session.id);
          if (this.deps.runtime.sessions.get(session.id) !== undefined)
            throw new ConfigError("原exec会话关闭后仍登记，物理关闭未确认。");
          physicalClosed = true;
        } catch (error) {
          failures.push(error);
          this.#retained.set(session.id, {
            session,
            ...(running.receipt === undefined ? {} : { receipt: running.receipt }),
            failure: error,
          });
        }
        if (physicalClosed && !request.ephemeral && running.receipt !== undefined) {
          try {
            await this.deps.runtime.scheduleExecConsolidation(session.id, session.workspaceRoot);
          } catch (error) {
            memoryFailure = new ConfigError(
              `原exec会话已关闭；记忆受理或结算未确认，请查询原任务与记忆状态，勿重发：${errorText(error)}`,
              { cause: error },
            );
          }
        }
      }
    }
    const receipt = running.receipt;
    if (
      receipt === undefined &&
      session === undefined &&
      failures.length === 1 &&
      failures[0] instanceof ExecModelSelectionError
    )
      throw failures[0];
    if (receipt === undefined && failures[0] instanceof ExecArtifactSelectionError)
      throw new ExecArtifactSelectionError(failures[0].message, {
        cause: new AggregateError(failures),
      });
    if (receipt === undefined)
      throw new AggregateError(failures, "exec受理前失败，原来源和关闭原因保留", {
        cause: failures[0],
      });
    let task: ReturnType<PheromoneBus["executionSnapshot"]> | undefined;
    try {
      task = this.deps.bus.executionSnapshot(receipt.taskId);
    } catch (error) {
      failures.push(error);
    }
    const answerCompleted = facts?.answerCompleted ?? false;
    const taskValidation = facts?.taskValidation ?? "unverified";
    const reportedFailures = memoryFailure === undefined ? failures : [...failures, memoryFailure];
    const status: Result["status"] =
      !physicalClosed || task === undefined
        ? "unconfirmed"
        : task.status === "cancelled"
          ? "interrupted"
          : task.status === "completed" &&
              answerCompleted &&
              taskValidation !== "unverified" &&
              failures.length === 0
            ? "completed"
            : "failed";
    const result: Result = {
      receipt,
      status,
      answerCompleted,
      taskValidation,
      physicalClosed,
      ...(reportedFailures.length === 0
        ? {}
        : {
            error: errorText(
              new AggregateError(reportedFailures, reportedFailures.map(errorText).join("；"), {
                cause: reportedFailures[0],
              }),
            ),
          }),
    };
    this.#save(result);
    return { result, ...(reply === undefined ? {} : { reply }) };
  }
  async #header(row: {
    id: string;
    size: number;
    updatedAt: number;
  }): Promise<Record<string, unknown>> {
    this.#admission();
    const path = join(this.#sessionsDirectory, `${row.id}.jsonl`);
    let descriptor: HistorySource | undefined, header: Buffer | undefined;
    const failures: unknown[] = [];
    try {
      const source = await historyLogicalInfo(path, this.#shutdown.signal, (close, error) =>
        this.#catalogClosers.set(close, error),
      );
      if (
        !source.isFile() ||
        source.size !== BigInt(row.size) ||
        Number(source.mtimeNs / 1000000n) !== row.updatedAt
      )
        throw new ConfigError("exec历史候选来源已变化或不是普通文件，未恢复。");
      descriptor = await HistorySource.open(
        path,
        undefined,
        this.#shutdown.signal,
        (close, error) => this.#catalogClosers.set(close, error),
      );
      this.#descriptors.add(descriptor);
      const before = await descriptor.stat({ bigint: true });
      if (!sameSource(source, before)) throw new ConfigError("exec历史来源已变化，未选择或恢复。");
      const buffer = Buffer.alloc(Number(source.size < 1048577n ? source.size : 1048577n));
      let used = 0;
      while (used < buffer.length) {
        this.#admission();
        const read = await descriptor.read(
          buffer,
          used,
          Math.min(64 * 1024, buffer.length - used),
          used,
        );
        if (read.bytesRead === 0) throw new ConfigError("exec历史来源短读，原文保留。");
        used += read.bytesRead;
        const lf = buffer.subarray(0, used).indexOf(10);
        if (lf >= 0) {
          header = buffer.subarray(0, lf);
          break;
        }
      }
      header ??= used === Number(source.size) ? buffer.subarray(0, used) : undefined;
      if (header === undefined || header.length > 1048576)
        throw new ConfigError("exec历史首条超出1MiB来源预算，未截断后恢复。");
      if (
        !sameSource(source, await descriptor.stat({ bigint: true })) ||
        !sameSource(
          source,
          await historyLogicalInfo(path, this.#shutdown.signal, (close, error) =>
            this.#catalogClosers.set(close, error),
          ),
        )
      )
        throw new ConfigError("exec历史来源已变化，原文保留。");
    } catch (error) {
      failures.push(error);
    } finally {
      if (descriptor !== undefined) {
        try {
          await descriptor.close();
          this.#descriptors.delete(descriptor);
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, "exec历史读取或关闭未确认", { cause: failures[0] });
    this.#admission();
    if (header === undefined) throw new ConfigError("exec历史首条未取得，未恢复。");
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(header));
    } catch (error) {
      throw new ConfigError("exec历史首条UTF8或JSON损坏，原文保留且未恢复。", { cause: error });
    }
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new ConfigError("exec历史首条损坏，未恢复或重建原文。");
    return value as Record<string, unknown>;
  }
  async #latest(): Promise<string> {
    let cursor: HistoryCatalogOptions["cursor"];
    for (;;) {
      this.#admission();
      const page = await readHistoryCatalog(this.#sessionsDirectory, {
        source: "sessions",
        limit: 20,
        ...(cursor === undefined ? {} : { cursor }),
        signal: this.#shutdown.signal,
        // At most one failed original close per pending catalogue call; admission has at most 16 calls.
        onUnconfirmedClose: (close, failure) => {
          this.#catalogClosers.set(close, failure);
        },
      });
      for (const row of page.data) {
        const first = await this.#header(row);
        if (first.name === "codant_session_context") {
          if (
            first.role !== "system" ||
            first.version !== 1 ||
            typeof first.workspaceRoot !== "string" ||
            !isAbsolute(first.workspaceRoot) ||
            first.workspaceRoot.includes("\0")
          )
            throw new ConfigError("旧宿主context损坏或未知，未按legacy来源恢复。");
          if (first.executionOrigin === "exec") return row.id;
        } else if (first.source === "exec") return row.id;
      }
      if (page.nextCursor === undefined)
        throw new ConfigError("尚无默认归档的可恢复exec会话；ephemeral审计不在候选中。");
      cursor = page.nextCursor;
    }
  }
  get hasActiveWork(): boolean {
    return (
      this.#running.size > 0 ||
      this.#retained.size > 0 ||
      this.#descriptors.size > 0 ||
      this.#catalogClosers.size > 0 ||
      this.#cancelJobs.size > 0
    );
  }
  stop(): void {
    if (this.#shutdown.signal.aborted) return;
    this.#shutdown.abort(new ConfigError("exec宿主已封新准入，原任务与审计继续收束。"));
    const receipts = new Map<string, SessionTaskAccepted>();
    for (const owner of [...this.#running.values(), ...this.#retained.values()])
      if (owner.receipt !== undefined) receipts.set(owner.receipt.submissionId, owner.receipt);
    for (const receipt of receipts.values()) {
      let job: Promise<void>;
      try {
        job = this.deps.runtime.cancelHunt(receipt.taskId, "exec宿主停止，取消本owner原任务").then(
          () => undefined,
          (error: unknown) => {
            this.#stopFailures.push(error);
          },
        );
      } catch (error) {
        this.#stopFailures.push(error);
        continue;
      }
      this.#cancelJobs.add(job);
      void job.finally(() => this.#cancelJobs.delete(job));
    }
  }
  drain(): Promise<void> {
    if (this.#draining !== undefined) return this.#draining;
    const operation = Promise.resolve().then(async () => {
      const failures: unknown[] = [];
      await Promise.allSettled(
        [...this.#running.values()].flatMap((entry) =>
          entry.operation === undefined ? [] : [entry.operation],
        ),
      );
      await Promise.all(this.#cancelJobs);
      failures.push(...this.#stopFailures.splice(0));
      for (const descriptor of this.#descriptors) {
        try {
          await descriptor.close();
          this.#descriptors.delete(descriptor);
        } catch (error) {
          failures.push(error);
        }
      }
      for (const [close, original] of this.#catalogClosers) {
        try {
          await close();
          this.#catalogClosers.delete(close);
        } catch (error) {
          failures.push(
            new AggregateError([original, error], "原exec历史关闭重试未确认", { cause: original }),
          );
        }
      }
      for (const [id, retained] of this.#retained) {
        const current = this.deps.runtime.sessions.get(id);
        if (current !== undefined && current.session !== retained.session) {
          failures.push(new ConfigError("原exec会话归属发生变化，不能确认另一个owner。"));
          continue;
        }
        if (current !== undefined) {
          if (this.#shutdown.signal.aborted) continue; // Original Scout drain must confirm stopped Sessions first.
          try {
            await this.deps.runtime.sessions.exit(id);
          } catch (error) {
            failures.push(
              new AggregateError([retained.failure, error], "原exec关闭重试未确认", {
                cause: retained.failure,
              }),
            );
            continue;
          }
        }
        if (this.deps.runtime.sessions.get(id) !== undefined) continue;
        this.#retained.delete(id);
        const receipt = retained.receipt,
          result = receipt === undefined ? undefined : this.#results.get(receipt.submissionId);
        if (result !== undefined) this.#save({ ...result, physicalClosed: true });
      }
      if (failures.length > 0)
        throw new AggregateError(failures, "exec原owner排空失败", { cause: failures[0] });
    });
    this.#draining = operation;
    void operation
      .finally(() => {
        if (this.#draining === operation) this.#draining = undefined;
      })
      .catch(() => undefined);
    return operation;
  }
}
