/**
 * 记忆管线（DDD12 §3.4/§6，statary 相位=会话静止期的系统巩固）：
 * Phase1 抽取（会话 JSONL → 候选知识卡，四桶+no-op 门+外部隔离）
 * Phase2 巩固（现有卡+候选 → ADD/UPDATE/DELETE/NOOP；热视图从活跃卡投影）
 * 模型调用走 ModelClient（默认当前模型；[memory] extract_model 可配后置）。
 */
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import type { ModelClient, ModelTargetIdentity } from "../model/client.js";
import { createMemoryModelCaller, type MemoryModelCaller } from "./model-call.js";
import { MemoryExtractor, type MemoryExtractionSource } from "./pipeline-extract.js";
import { bindConsolidationEvidence, type MemoryEvidenceBinding } from "./consolidation-evidence.js";
import { MemoryModelResponseError } from "./model-response-error.js";
import {
  hasHiddenMemoryPath,
  memoryCardPreview,
  memoryFailurePreview,
  redactMemoryPaths,
} from "./model-evidence-privacy.js";
import { memoryQualifiedTextSchema } from "../context/memory-evidence-schema.js";
import type { MemoryCard, MemoryStore, MemoryType } from "./store.js";
import { memoryCardId, projectScope, redactSecrets } from "./store.js";
import { projectMemoryScopes } from "./project-scope.js";
import { memoryAntibodyTask, memoryAntibodyWatermark } from "./antibody-source.js";
import type { MemoryAntibodyFailure } from "./antibody-source.js";
import { MemoryCommitDeferredError } from "./commit-engine.js";
import type { MemoryCommitControl } from "./commit-engine.js";
import type { MemoryCommitSource } from "./commit-plan.js";
import type { MemoryCommitMutation } from "./commit-planner.js";
import {
  MemorySourceChangedError,
  memoryArcWorkspace,
  memorySessionWorkspace,
  readMemorySession,
} from "./session-source.js";
import type { MemorySessionRecord, MemorySessionSource } from "./session-source.js";
import type { MemoryJobControl } from "./scheduler.js";
import {
  CONSOLIDATE_SYSTEM,
  ANTIBODY_SYSTEM,
  eligibleMemoryRecords,
  recordsToTranscript,
  parseJsonBlock,
  isCandidate,
  isOperation,
} from "./pipeline-candidates.js";
import { ModelViewFiles } from "../ant/model-view.js";
import { readMemoryTask } from "./task-source.js";
import type { ChildMemoryTrace } from "./child-task-trace.js";
import type { HistorySourceFiles } from "../ant/history-source.js";
import type { MemoryTaskCapture, MemoryTaskSource } from "../context/memory-task-source-schema.js";
import { processMemoryTask } from "./task-pipeline.js";
import {
  memoryTaskIdentitySchema,
  memoryTaskOutcomeSchema,
} from "../context/memory-task-source-schema.js";

/** Host verifier for a child's original task, parent history and retained artifacts. */
export type VerifyChildMemorySource = (
  source: MemoryTaskSource,
  trace: ChildMemoryTrace,
  files: HistorySourceFiles,
  signal?: AbortSignal,
) => Promise<boolean>;

/** 候选知识卡（Phase1 产物）。 */
export interface MemoryCandidate {
  readonly title: string;
  readonly type: MemoryType;
  readonly importance: number;
  readonly content: string;
}

/** 巩固操作（Phase2 产物，Mem0 语义）。 */
export interface ConsolidateOp {
  readonly op: "ADD" | "UPDATE" | "DELETE" | "NOOP";
  readonly id?: string;
  readonly candidate?: MemoryCandidate;
}

export class MemoryPipeline {
  readonly #taskFiles = new ModelViewFiles();
  readonly #store: MemoryStore;
  readonly #modelClient: ModelClient;
  readonly #lastConsolidated = new Map<string, number>();
  #consolidationTail: Promise<void> = Promise.resolve();
  readonly #sessions = new Map<
    string,
    {
      source: Promise<MemorySessionSource>;
      result?: Promise<number>;
      workspaceRoot?: string;
      users: number;
      job: MemoryJobControl | undefined;
      settled: Promise<void>;
      settle(): void;
    }
  >();

  readonly #extractModelAlias: string | undefined;
  readonly #signal: AbortSignal | undefined;
  readonly #complete: MemoryModelCaller;
  readonly #extractor: MemoryExtractor;

  constructor(deps: {
    store: MemoryStore;
    modelClient: ModelClient;
    extractModelAlias?: string;
    signal?: AbortSignal;
  }) {
    this.#store = deps.store;
    this.#modelClient = deps.modelClient;
    this.#extractModelAlias = deps.extractModelAlias;
    this.#signal = deps.signal;
    this.#complete = createMemoryModelCaller({
      client: deps.modelClient,
      alias: deps.extractModelAlias,
      signalFor: (job) => this.#signalFor(job),
      guard: (job) => this.#guard(job),
    });
    this.#extractor = new MemoryExtractor({
      complete: this.#complete,
      guard: (job) => this.#guard(job),
      writeEnabled: () => this.#store.writeEnabled,
    });
  }

  get hasActiveWork(): boolean {
    return this.#taskFiles.hasUnconfirmedClose;
  }

  async drain(): Promise<void> {
    const failures = await this.#taskFiles.drain();
    if (failures.length > 0) throw new AggregateError(failures, "Task记忆原文件关闭未确认");
  }

  async taskSource(directory: string, input: MemoryTaskCapture): Promise<MemoryTaskSource> {
    this.#guard();
    return (await readMemoryTask(directory, input, this.#taskFiles, this.#signal)).source;
  }

  async taskFailureScope(
    directory: string,
    input: MemoryTaskCapture,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    this.#guard();
    signal?.throwIfAborted();
    if (input.status !== "failed" || input.generation === undefined) return undefined;
    try {
      const read = await readMemoryTask(directory, input, this.#taskFiles, signal ?? this.#signal);
      this.#guard();
      signal?.throwIfAborted();
      return read.sharedFailureScope;
    } catch (error) {
      this.#guard();
      signal?.throwIfAborted();
      if (this.#taskFiles.hasUnconfirmedClose) throw error;
      // Historical failures may have a valid terminal diagnostic without a readable original trace.
      return undefined;
    }
  }

  async runForTask(
    directory: string,
    source: MemoryTaskSource,
    input: MemoryJobControl,
    verifyChild?: VerifyChildMemorySource,
  ): Promise<void> {
    const job: MemoryJobControl = {
      ...input,
      taskContext: { taskId: source.taskId, rootTaskId: source.rootTaskId },
    };
    const signal = this.#signalFor(job);
    const identity = memoryTaskIdentitySchema.strip().parse(source);
    let binding: MemoryEvidenceBinding | undefined;
    await processMemoryTask(source, job, {
      store: this.#store,
      guard: () => this.#guard(job),
      ...(signal === undefined ? {} : { signal }),
      read: () => readMemoryTask(directory, identity, this.#taskFiles, signal),
      ...(verifyChild === undefined
        ? {}
        : {
            verifyChild: (captured, trace, active) =>
              verifyChild(captured, trace, this.#taskFiles, active),
          }),
      extract: async (read, provenance, control) => {
        if (!eligibleMemoryRecords(read.records)) return undefined;
        const outcome = memoryTaskOutcomeSchema.parse({
          kind: "host-task-result",
          taskId: source.taskId,
          status: source.status,
          titlePreview: source.title.slice(0, 120),
          ...(source.failure === undefined ? {} : { failurePreview: source.failure.slice(0, 300) }),
        });
        const transcript = recordsToTranscript(read.records, 12_000, { taskOutcome: outcome });
        if (!transcript) return undefined;
        const target = await this.#modelClient.readTarget(this.#extractModelAlias);
        this.#guard(job);
        binding = bindConsolidationEvidence(target, transcript);
        return this.#extractor.extract(transcript, job, target, {
          source: provenance,
          verifySource: control.verifySource,
        });
      },
      consolidate: (candidates, provenance, control) =>
        this.#queueConsolidation(candidates, undefined, job, provenance, control, binding),
    });
  }

  #guard(job?: MemoryJobControl): void {
    this.#signal?.throwIfAborted();
    job?.signal.throwIfAborted();
    job?.assertCurrent();
  }

  #signalFor(job?: MemoryJobControl): AbortSignal | undefined {
    return job === undefined
      ? this.#signal
      : this.#signal
        ? AbortSignal.any([this.#signal, job.signal])
        : job.signal;
  }

  #commitControl(job?: MemoryJobControl, verifySource?: () => Promise<void>): MemoryCommitControl {
    const signal = this.#signalFor(job);
    return {
      ...(signal === undefined ? {} : { signal }),
      assertCurrent: () => this.#guard(job),
      verifySource: async () => {
        this.#guard(job);
        if (verifySource !== undefined) await verifySource();
        this.#guard(job);
      },
    };
  }

  /** Phase1：从会话 JSONL 抽取候选。返回 undefined=跳过（质量门拦截）。 */
  async extract(sessionJsonlPath: string): Promise<MemoryCandidate[] | undefined> {
    this.#guard();
    if (!this.#store.writeEnabled) return undefined;
    const source = await readMemorySession(sessionJsonlPath, this.#signal, this.#taskFiles);
    this.#guard();
    return this.#extractRecords(source.records);
  }

  async #extractRecords(
    records: readonly MemorySessionRecord[],
    job?: MemoryJobControl,
    summaryPreview?: string,
    target?: ModelTargetIdentity,
    capture?: (text: string) => void,
    checkpoint?: MemoryExtractionSource,
  ): Promise<MemoryCandidate[] | undefined> {
    this.#guard(job);
    if (!eligibleMemoryRecords(records)) return undefined;
    const transcript = recordsToTranscript(
      records,
      12_000,
      summaryPreview === undefined ? {} : { summaryPreview },
    );
    if (transcript.trim().length === 0) return undefined;
    capture?.(transcript);
    return this.#extractor.extract(transcript, job, target, checkpoint);
  }

  /** A summary inherits qualification from the immutable host snapshot, never from its text. */
  async extractCompacted(
    text: string,
    sourcePath: string,
    workspaceRoot: string,
  ): Promise<MemoryCandidate[] | undefined> {
    this.#guard();
    if (!this.#store.writeEnabled) return undefined;
    if (!isAbsolute(sourcePath) || !/\.arc-[1-9]\d*\.jsonl$/u.test(basename(sourcePath)))
      throw new Error("压缩记忆需要宿主创建的原始arc来源");
    const source = await readMemorySession(sourcePath, this.#signal, this.#taskFiles);
    this.#guard();
    memoryArcWorkspace(source, workspaceRoot);
    if (!eligibleMemoryRecords(source.records)) return undefined;
    return this.#extractRecords(source.records, undefined, text);
  }

  /** Extract already-qualified text. Compact callers must use extractCompacted with its source. */
  async extractDirect(
    text: string,
    job?: MemoryJobControl,
  ): Promise<MemoryCandidate[] | undefined> {
    this.#guard(job);
    if (!this.#store.writeEnabled || text.trim().length < 20) return undefined;
    const input = {
      kind: "qualified-text" as const,
      textPreview: redactMemoryPaths(text.slice(0, 12_000)),
    };
    while (JSON.stringify(input).length > 12_000)
      input.textPreview = input.textPreview.slice(0, Math.floor(input.textPreview.length / 2));
    return this.#extractor.extract(JSON.stringify(memoryQualifiedTextSchema.parse(input)), job);
  }

  /** Phase2：巩固——候选合并进现有卡 + ratchet；热视图由读取时投影。 */
  async consolidate(
    workspaceRoot: string,
    candidates: readonly MemoryCandidate[],
    originSession?: string,
    job?: MemoryJobControl,
  ): Promise<{
    added: number;
    updated: number;
    deleted: number;
  }> {
    if (
      originSession !== undefined &&
      (originSession === ".jsonl" ||
        originSession !== originSession.trim() ||
        !originSession.endsWith(".jsonl") ||
        /[\0\r\n/\\:]/u.test(originSession))
    )
      throw new Error("记忆会话来源名无效，未受理巩固");
    return this.#queueConsolidation(
      candidates,
      originSession,
      job,
      {
        kind: "direct",
        scope: projectScope(workspaceRoot),
        key: randomUUID(),
        version: "request-v1",
      },
      this.#commitControl(job),
    );
  }

  #queueConsolidation(
    candidates: readonly MemoryCandidate[],
    originSession: string | undefined,
    job: MemoryJobControl | undefined,
    source: MemoryCommitSource,
    control: MemoryCommitControl,
    binding?: MemoryEvidenceBinding,
  ): Promise<{ added: number; updated: number; deleted: number }> {
    const snapshot = candidates.map(({ title, type, importance, content }) => ({
      title,
      type,
      importance,
      content,
    }));
    const pending = this.#consolidationTail.then(async () => {
      if (binding !== undefined) await control.verifySource();
      return this.#consolidate(snapshot, originSession, job, source, control, binding);
    });
    this.#consolidationTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  async #consolidate(
    candidates: readonly MemoryCandidate[],
    originSession: string | undefined,
    job: MemoryJobControl | undefined,
    source: MemoryCommitSource,
    control: MemoryCommitControl,
    binding?: MemoryEvidenceBinding,
  ): Promise<{ added: number; updated: number; deleted: number }> {
    this.#guard(job);
    const signal = this.#signalFor(job);
    if (!this.#store.writeEnabled) return { added: 0, updated: 0, deleted: 0 };
    if (candidates.some((c) => hasHiddenMemoryPath(c.title) || hasHiddenMemoryPath(c.content)))
      throw new MemoryModelResponseError("consolidate");
    const scope = source.scope;

    let ops: ConsolidateOp[] = [];
    const targets = new Map<ConsolidateOp, MemoryCard>();
    if (candidates.length > 0) {
      const existing = await this.#store.consolidationCards(scope);
      this.#guard(job);
      const protectedIds = new Set<string>();
      const existingBrief = existing
        .map((card) => {
          const preview = memoryCardPreview(card);
          if (preview.protected) protectedIds.add(card.id);
          return preview.text;
        })
        .join("\n");
      const candidateBrief = candidates
        .map((c) =>
          JSON.stringify({
            title: c.title,
            type: c.type,
            importance: c.importance,
            content: c.content,
          }),
        )
        .join("\n");
      const result = await this.#complete(
        CONSOLIDATE_SYSTEM,
        `现有记忆：\n${existingBrief || "（无）"}\n\n来源证据：\n${binding?.preview ?? bindConsolidationEvidence().preview}\n\n新候选：\n${candidateBrief}`,
        job,
        undefined,
        "consolidate",
        binding?.target,
      );
      const parsed = parseJsonBlock<{ ops?: unknown }>(result);
      if (!Array.isArray(parsed?.ops) || !parsed.ops.every(isOperation))
        throw new MemoryModelResponseError("consolidate", "stop", false);
      ops = parsed.ops;
      const seen = new Set<string>();
      for (const op of ops) {
        this.#guard(job);
        if (op.op === "UPDATE" || op.op === "DELETE") {
          const before = existing.find((card) => card.id === op.id);
          if (
            before === undefined ||
            before.scope !== scope ||
            before.manual ||
            (before.status !== undefined && before.status !== "active") ||
            seen.has(before.id)
          )
            throw new Error("记忆巩固目标无效、重复、非活跃或手编，整批未应用");
          if (protectedIds.has(before.id)) throw new Error("记忆预览已隐藏路径，整批未应用");
          seen.add(before.id);
          await this.#store.validateAutomatic(before, signal);
          targets.set(op, before);
        } else if (op.op === "ADD" && op.candidate !== undefined) {
          const input = {
            scope,
            type: op.candidate.type,
            title: op.candidate.title,
            content: op.candidate.content,
            importance: op.candidate.importance,
          };
          const content = redactSecrets(input.content.trim());
          const same = (card: MemoryCard) =>
            card.type === input.type && card.title === input.title && card.content === content;
          const protectedDuplicate = existing.find(
            (card) =>
              card.manual && (card.status === undefined || card.status === "active") && same(card),
          );
          if (protectedDuplicate !== undefined) continue;
          const collision = existing.find((card) => card.id === memoryCardId(input));
          if (collision !== undefined && !same(collision))
            throw new Error("记忆新增ID与现存知识冲突，整批未应用");
          const duplicate = collision ?? existing.find(same);
          await this.#store.validateAutomatic(duplicate ?? input, signal);
        }
      }
      this.#guard(job);
    }

    const mutations: MemoryCommitMutation[] = [];
    for (const op of ops) {
      this.#guard(job);
      if (op.op === "ADD" && op.candidate !== undefined) {
        mutations.push({
          kind: "ADD",
          input: {
            scope,
            type: op.candidate.type,
            title: op.candidate.title,
            content: op.candidate.content,
            importance: op.candidate.importance,
            ...(originSession !== undefined ? { originSession } : {}),
          },
        });
      } else if (op.op === "UPDATE" && op.id !== undefined && op.candidate !== undefined) {
        const before = targets.get(op);
        if (before === undefined) throw new Error("记忆更新缺少本轮目标");
        mutations.push({ kind: "UPDATE", before, input: op.candidate });
      } else if (op.op === "DELETE" && op.id !== undefined) {
        const before = targets.get(op);
        if (before === undefined) throw new Error("记忆删除缺少本轮目标");
        mutations.push({ kind: "DELETE", before });
      }
    }
    const plan = await this.#store.prepareAutomatic(source, mutations, signal);
    const committed = await this.#store.commitAutomatic(plan, control);
    this.#guard(job);

    // Cooldown applies only to maintenance; distinct source candidates must not be discarded.
    const last = this.#lastConsolidated.get(scope);
    if (last === undefined || Date.now() - last >= 30 * 60_000) {
      await this.#store.ratchet();
      this.#guard(job);
      this.#lastConsolidated.set(scope, Date.now());
    }
    return { added: committed.added, updated: committed.updated, deleted: committed.deleted };
  }

  /**
   * 抗体提取（免疫启动/失败抗体，DDD §3.4）：hunt 失败 → symptom→cause→fix 三段卡。
   */
  async extractAntibody(input: {
    title: string;
    failure: string;
    workspaceRoot: string;
  }): Promise<void> {
    this.#guard();
    if (!this.#store.writeEnabled) return;
    if (input.failure.trim().length === 0) return;
    const failure = Object.freeze({ title: input.title, failure: input.failure });
    await this.#commitAntibody(
      {
        kind: "direct",
        scope: projectScope(input.workspaceRoot),
        key: randomUUID(),
        version: "request-v1",
      },
      async () => failure,
      memoryAntibodyWatermark(failure),
    );
  }

  /** Durable task jobs carry their expected full-evidence generation in the immutable job key. */
  async runAntibody(
    taskId: string,
    workspaceRoot: string,
    readFailure: () => Promise<MemoryAntibodyFailure | undefined>,
    job: MemoryJobControl,
    readSharedScope?: (failure: MemoryAntibodyFailure) => Promise<string | undefined>,
  ): Promise<void> {
    this.#guard(job);
    const task = memoryAntibodyTask(taskId, workspaceRoot);
    const expected = job.expectedWatermark;
    if (expected === undefined || !/^sha256-v1:[a-f0-9]{64}$/u.test(expected))
      throw new Error("抗体记忆作业缺少真实内容代次，未处理");
    await this.#commitAntibody(
      {
        kind: "antibody",
        scope: projectScope(task.workspaceRoot),
        key: task.taskId,
        version: expected,
      },
      readFailure,
      expected,
      job,
      readSharedScope === undefined
        ? undefined
        : { workspaceRoot: task.workspaceRoot, readSharedScope },
    );
  }

  async #commitAntibody(
    source: MemoryCommitSource,
    readFailure: () => Promise<MemoryAntibodyFailure | undefined>,
    expected: string,
    job?: MemoryJobControl,
    sharing?: {
      workspaceRoot: string;
      readSharedScope: (failure: MemoryAntibodyFailure) => Promise<string | undefined>;
    },
  ): Promise<void> {
    this.#guard(job);
    if (!this.#store.writeEnabled) throw new Error("记忆写入已关闭，未登记抗体已处理");
    const alternateScope =
      sharing === undefined ? undefined : projectMemoryScopes(sharing.workspaceRoot)[0];
    const control = (target: MemoryCommitSource): MemoryCommitControl =>
      this.#commitControl(job, async () => {
        const current = await readFailure();
        const required = target.kind === "direct" ? expected : target.version;
        if (current === undefined || memoryAntibodyWatermark(current) !== required)
          throw new MemorySourceChangedError();
        if (
          target.scope !== source.scope &&
          (sharing === undefined ||
            (await sharing.readSharedScope(current)) !== target.scope ||
            projectMemoryScopes(sharing.workspaceRoot)[0] !== target.scope)
        )
          throw new Error("原抗体失败来源或共享项目范围已变化，未发布");
      });
    const original =
      (await this.#store.pendingAutomatic(source, alternateScope))[0] ??
      (await this.#store.knownAutomatic(source, alternateScope));
    if (original !== undefined) {
      await this.#store.commitAutomatic(original, control(original.source));
      this.#guard(job);
      if (!this.#store.writeEnabled) throw new Error("记忆写入已关闭，未登记抗体已处理");
      if (original.source.version !== source.version) throw new MemoryCommitDeferredError();
      job?.recordWatermark?.(expected);
      return;
    }
    const observed = await readFailure();
    this.#guard(job);
    if (observed === undefined) throw new MemorySourceChangedError();
    const input = Object.freeze({ title: observed.title, failure: observed.failure });
    if (memoryAntibodyWatermark(input) !== expected) throw new MemorySourceChangedError();
    const target =
      sharing !== undefined &&
      alternateScope !== undefined &&
      alternateScope !== source.scope &&
      (await sharing.readSharedScope(input)) === alternateScope
        ? { ...source, scope: alternateScope }
        : source;
    const current = control(target);
    await current.verifySource();
    const result = await this.#complete(
      ANTIBODY_SYSTEM,
      JSON.stringify(memoryFailurePreview(input)),
      job,
      source.kind === "antibody" ? source.key : undefined,
    );
    const parsed = parseJsonBlock<unknown>(result);
    if (!Array.isArray(parsed)) throw new Error("抗体模型响应无效，未登记已处理");
    const mutations: MemoryCommitMutation[] = parsed.map((item: unknown) => {
      if (typeof item !== "object" || item === null || Array.isArray(item))
        throw new Error("抗体候选无效，整批未应用");
      const value = item as Record<string, unknown>;
      if (
        typeof value.title !== "string" ||
        typeof value.content !== "string" ||
        (value.importance !== undefined &&
          (typeof value.importance !== "number" || !Number.isFinite(value.importance)))
      )
        throw new Error("抗体候选无效，整批未应用");
      if (hasHiddenMemoryPath(value.title) || hasHiddenMemoryPath(value.content))
        throw new Error("抗体候选无效，整批未应用");
      const candidate: MemoryCandidate = {
        title: value.title.slice(0, 80),
        type: "antibody",
        content: value.content,
        importance: Math.max(6, Math.min(9, (value.importance as number | undefined) || 7)),
      };
      if (!isCandidate(candidate)) throw new Error("抗体候选无效，整批未应用");
      return { kind: "ADD", input: { scope: target.scope, ...candidate } };
    });
    await current.verifySource();
    const plan = await this.#store.prepareAutomatic(target, mutations, this.#signalFor(job));
    await this.#store.commitAutomatic(plan, current);
    this.#guard(job);
    if (!this.#store.writeEnabled) throw new Error("记忆写入已关闭，未登记抗体已处理");
    job?.recordWatermark?.(expected);
  }

  /**
   * D 组 D2：睡眠整理循环——扫描未处理会话文件（含 arc），逐文件抽取、按项目桶巩固、登记。
   * daemon 每 30 分钟调用 + 会话退出立即触发（同源入口）。
   */
  async sweepSessions(sessionsDir: string): Promise<{ processed: number; extracted: number }> {
    this.#guard();
    const names = await this.#store.listUnprocessed(sessionsDir);
    this.#guard();
    let extracted = 0;
    for (const name of names) {
      extracted += await this.processOne(name, sessionsDir);
    }
    return { processed: names.length, extracted };
  }

  /** 未处理文件发现面（DDD19 D 组：MemoryScheduler 的 enqueue 数据源）。 */
  async listPending(sessionsDir: string): Promise<string[]> {
    this.#guard();
    const names = await this.#store.listUnprocessed(sessionsDir, true);
    this.#guard();
    return names;
  }

  /** Only a completely owned generation can be queued without a legacy owner override. */
  async sessionGeneration(path: string, owner: string): Promise<string | undefined> {
    this.#guard();
    const source = await readMemorySession(path, this.#signal, this.#taskFiles);
    this.#guard();
    memorySessionWorkspace(source, owner);
    return source.unowned || source.roots.length === 0 ? undefined : source.watermark;
  }

  /**
   * 单文件处理单元（DDD19 D 组从 sweepSessions 抽出）：抽取→按项目巩固→登记。
   * MemoryScheduler 按 jobs 队列逐个认领调用（崩溃可复跑；processed 表防重复抽取）。
   */
  async processOne(
    name: string,
    sessionsDir: string,
    owner?: string,
    job?: MemoryJobControl,
  ): Promise<number> {
    this.#guard(job);
    if (
      name === ".jsonl" ||
      name !== name.trim() ||
      !name.endsWith(".jsonl") ||
      /[\0\r\n/\\:]/u.test(name)
    )
      throw new Error("记忆会话文件名无效，未读取或登记已处理");
    const path = resolve(join(sessionsDir, name));
    let accepted = this.#sessions.get(path);
    if (accepted !== undefined && accepted.job !== job) {
      await accepted.settled;
      this.#guard(job);
      return this.processOne(name, sessionsDir, owner, job);
    }
    if (accepted === undefined) {
      let settle!: () => void;
      const settled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      accepted = {
        source: readMemorySession(path, this.#signalFor(job), this.#taskFiles),
        users: 0,
        job,
        settled,
        settle,
      };
      this.#sessions.set(path, accepted);
    }
    accepted.users += 1;
    try {
      const source = await accepted.source;
      this.#guard(job);
      const workspaceRoot = /\.arc-[1-9]\d*\.jsonl$/u.test(name)
        ? memoryArcWorkspace(source, owner)
        : memorySessionWorkspace(source, owner);
      if (accepted.result !== undefined && accepted.workspaceRoot !== workspaceRoot)
        throw new Error("会话在途抽取项目与当前owner不一致，未共享或登记已处理");
      if (accepted.result === undefined) {
        accepted.workspaceRoot = workspaceRoot;
        accepted.result = this.#processSource(name, path, workspaceRoot, source, job);
      }
      const result = await accepted.result;
      this.#guard(job);
      return result;
    } finally {
      accepted.users -= 1;
      if (accepted.users === 0) {
        if (this.#sessions.get(path) === accepted) this.#sessions.delete(path);
        accepted.settle();
      }
    }
  }

  async #processSource(
    name: string,
    path: string,
    workspaceRoot: string,
    source: MemorySessionSource,
    job?: MemoryJobControl,
  ): Promise<number> {
    this.#guard(job);
    if (!this.#store.writeEnabled) throw new Error("记忆写入已关闭，未登记已处理");
    const exactScope = projectScope(workspaceRoot);
    const shared = source.sharedMemoryScope;
    const scope =
      shared !== undefined && projectMemoryScopes(workspaceRoot)[0] === shared
        ? shared
        : exactScope;
    const identity: MemoryCommitSource = {
      kind: "session",
      scope,
      key: name,
      version: source.watermark,
    };
    const control = (version: string, targetScope: string): MemoryCommitControl =>
      this.#commitControl(job, async () => {
        const current = await readMemorySession(path, this.#signalFor(job), this.#taskFiles);
        memorySessionWorkspace(current, workspaceRoot);
        if (current.watermark !== version) throw new MemorySourceChangedError();
        if (
          targetScope !== exactScope &&
          (current.sharedMemoryScope !== targetScope ||
            projectMemoryScopes(workspaceRoot)[0] !== targetScope)
        )
          throw new Error("原会话共享项目范围已变化，未继续新的记忆操作");
      });
    // Accepted plans, including completed facts before a metadata failure, precede any model.
    const expected = job?.expectedWatermark;
    const original =
      (await this.#store.pendingAutomatic(identity, exactScope, expected))[0] ??
      (await this.#store.knownAutomatic(
        expected !== undefined && expected !== source.watermark
          ? { ...identity, version: expected }
          : identity,
        exactScope,
      ));
    if (
      expected !== undefined &&
      expected !== source.watermark &&
      original?.source.version !== expected
    )
      throw new MemorySourceChangedError();
    if (original !== undefined) {
      const sameGeneration =
        original.source.version === source.watermark || expected === original.source.version;
      await this.#store.commitAutomatic(
        original,
        control(original.source.version, original.source.scope),
      );
      this.#recordProcessed(name, original.source.version, job, sameGeneration);
      if (!sameGeneration) throw new MemoryCommitDeferredError();
      return original.ops.length === 0 ? 0 : 1;
    }
    if (this.#store.hasProcessed(name, source.watermark)) {
      this.#guard(job);
      job?.recordWatermark?.(source.watermark);
      return 0;
    }
    const currentControl = control(source.watermark, scope);
    await currentControl.verifySource();
    // This is the generation actually read, including legacy/exit jobs without a queued watermark.
    if (job !== undefined) job = { ...job, expectedWatermark: source.watermark };
    const target = eligibleMemoryRecords(source.records)
      ? await this.#modelClient.readTarget(this.#extractModelAlias)
      : undefined;
    this.#guard(job);
    let sentView: string | undefined;
    const candidates = await this.#extractRecords(
      source.records,
      job,
      undefined,
      target,
      (text) => {
        sentView = text;
      },
      { source: identity, verifySource: currentControl.verifySource },
    );
    this.#guard(job);
    let extracted = 0;
    if (candidates !== undefined && candidates.length > 0) {
      await this.#queueConsolidation(
        candidates,
        name,
        job,
        identity,
        currentControl,
        target === undefined ? undefined : bindConsolidationEvidence(target, sentView),
      );
      extracted = 1;
    } else {
      const plan = await this.#store.prepareAutomatic(identity, [], this.#signalFor(job));
      await this.#store.commitAutomatic(plan, currentControl);
    }
    this.#recordProcessed(name, source.watermark, job);
    return extracted;
  }

  #recordProcessed(
    name: string,
    watermark: string,
    job?: MemoryJobControl,
    recordJobWatermark = true,
  ): void {
    this.#guard(job);
    if (!this.#store.writeEnabled) throw new Error("记忆写入已关闭，未登记已处理");
    this.#store.markProcessed(name, watermark);
    this.#guard(job);
    if (recordJobWatermark) job?.recordWatermark?.(watermark);
  }

  /** 明确退出已落盘的会话，由持久队列立即调用同源抽取入口。 */
  async runForSession(path: string, owner: string, job?: MemoryJobControl): Promise<void> {
    await this.processOne(basename(path), dirname(path), owner, job);
  }
}
export type { MemoryCard };
