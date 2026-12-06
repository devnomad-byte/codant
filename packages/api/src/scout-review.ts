import { createHash } from "node:crypto";

import { filterReviewForWorker, reviewDiff } from "@codant/core/ant";
import type {
  AntHandle,
  AntRegistry,
  ExecutionLease,
  WorkerAnt,
  HuntChecks,
  FrozenHuntCheckPlan,
  HuntValidationCertificate,
  HuntMergeCandidate,
  TaskWriteReview,
} from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import { BusStorageError } from "@codant/core/bus";
import type { BoundModel, ModelBudgetOwner, ModelClient } from "@codant/core/model";

import type { ScoutArtifact } from "./scout-artifact.js";
import { buildScoutCandidateDiff } from "./scout-candidate-diff.js";
import { scoutTaskFailure } from "./scout-task-owner.js";
import { appendScoutEvidence } from "./scout-evidence.js";

type ValidatedCandidate = Readonly<{
  artifact: ScoutArtifact;
  candidate: HuntMergeCandidate;
  execution: ExecutionLease;
  agentId: string;
  generation: number;
  checks: HuntChecks;
  certificate: HuntValidationCertificate;
}>;

/** The host registers only an actual independent review plus the original check producer's certificate. */
export class ScoutReview {
  #closed = false;
  readonly #owned = new Set<AntHandle>();
  readonly #validated = new Map<string, ValidatedCandidate>();
  readonly #bus: PheromoneBus;
  readonly #modelClient: ModelClient;
  readonly #budgetOwner: ModelBudgetOwner | undefined;
  readonly #registry: AntRegistry | undefined;

  constructor(
    bus: PheromoneBus,
    modelClient: ModelClient,
    registry: AntRegistry | undefined,
    budgetOwner?: ModelBudgetOwner,
  ) {
    this.#bus = bus;
    this.#modelClient = modelClient;
    this.#budgetOwner = budgetOwner;
    this.#registry = registry;
  }

  stop(): void {
    this.#closed = true;
    const failures: unknown[] = [];
    for (const handle of [...this.#owned]) {
      try {
        handle.abortController.abort();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "Review shutdown failed");
  }

  assertValidatedCandidate(
    taskId: string,
    artifact: ScoutArtifact,
    candidate: HuntMergeCandidate,
  ): void {
    const held = this.#validated.get(taskId);
    if (
      this.#closed ||
      held === undefined ||
      held.artifact !== artifact ||
      held.candidate !== candidate
    )
      throw new Error("完整候选缺同原host兵蚁审查和真实checks联合证书");
    held.execution.assertFor(this.#bus, taskId, held.agentId, held.generation);
    held.execution.signal.throwIfAborted();
    artifact.assertCandidate(candidate);
    held.checks.assertCertificate(held.certificate, candidate);
  }

  async checkValidatedCandidate(
    taskId: string,
    artifact: ScoutArtifact,
    candidate: HuntMergeCandidate,
  ): Promise<void> {
    this.assertValidatedCandidate(taskId, artifact, candidate);
    const held = this.#validated.get(taskId);
    if (held === undefined) throw new Error("候选联合证书已不存在");
    await held.checks.checkCertificate(held.certificate, candidate);
    this.assertValidatedCandidate(taskId, artifact, candidate);
  }

  /** Original execution still owns its lease; Worker history stays sealed throughout review and checks. */
  async review(
    taskId: string,
    artifact: ScoutArtifact,
    candidate: HuntMergeCandidate,
    worker: Pick<WorkerAnt, "id">,
    execution: ExecutionLease,
    generation: number,
    checks: HuntChecks,
    plan: FrozenHuntCheckPlan,
  ): Promise<void> {
    let reviewSignal = execution.signal;
    const assertCurrent = (): void => {
      execution.assertFor(this.#bus, taskId, worker.id, generation);
      reviewSignal.throwIfAborted();
      if (this.#closed) throw new Error("兵蚁审查已停止，未形成完成证明");
      artifact.assertCandidate(candidate);
      if (
        candidate.identity !== artifact.retained.identity ||
        candidate.identity.taskId !== taskId ||
        candidate.identity.agentId !== worker.id ||
        candidate.identity.generation !== generation
      )
        throw new Error("完整审查candidate与原task/agent/generation不一致");
    };
    assertCurrent();
    const registry = this.#registry;
    let soldierHandle: AntHandle | undefined;
    let failure: unknown;
    let failed = false;
    let pending: string | undefined = "完整候选审查输入";
    let adopted: ValidatedCandidate | undefined;
    try {
      const diff = await buildScoutCandidateDiff(candidate, assertCurrent);
      pending = undefined;
      assertCurrent();
      if (registry !== undefined) {
        soldierHandle = registry.register("soldier");
        this.#owned.add(soldierHandle);
        reviewSignal = AbortSignal.any([execution.signal, soldierHandle.abortController.signal]);
        assertCurrent();
        registry.setStatus(soldierHandle.id, "running");
        registry.setDetail(soldierHandle.id, "审查完整候选产物");
      }
      assertCurrent();
      const card = this.#bus.taskGet(taskId).task;
      pending = "完整候选兵蚁审查";
      const report = await reviewDiff(
        this.#modelClient,
        card,
        diff.text,
        reviewSignal,
        this.#budgetOwner?.scope(taskId, "review"),
      );
      pending = undefined;
      const reportSHA256 = createHash("sha256").update(JSON.stringify(report)).digest("hex");
      const filtered = filterReviewForWorker(report);
      appendScoutEvidence(
        this.#bus,
        taskId,
        `── 完整候选兵蚁审查（${report.verdict}）──\n${JSON.stringify({ version: 1, source: "soldier-candidate-review", identity: candidate.identity, artifactId: candidate.artifactId, candidateSHA256: candidate.sha256, diffSHA256: diff.sha256, reportSHA256, changedPaths: diff.changedPaths, complete: true, truncated: false, adoption: "pending-current-authority-and-candidate-check", report })}${filtered.shouldShow ? `\n${filtered.message}` : ""}`,
        execution,
      );
      assertCurrent();
      await artifact.checkCandidate(candidate);
      assertCurrent();
      if (
        report.verdict === "fail" ||
        report.findings.some((finding) => finding.severity === "critical")
      ) {
        this.#bus.deposit(
          taskId,
          worker.id,
          generation,
          "alarm",
          8,
          `审查发现严重问题（${report.verdict}）`,
        );
        throw new Error(`完整候选兵蚁审查阻断：${report.verdict}`);
      }
      pending = "同完整候选的真实checks";
      const checkRoot = await artifact.preflightCandidateCheck(candidate);
      assertCurrent();
      const certificate = await checks.run(plan, candidate, checkRoot);
      await checks.checkCertificate(certificate, candidate);
      assertCurrent();
      checks.assertCertificate(certificate, candidate);
      appendScoutEvidence(
        this.#bus,
        taskId,
        JSON.stringify({
          version: 1,
          source: "host-candidate-validation",
          identity: candidate.identity,
          artifactId: candidate.artifactId,
          candidateSHA256: candidate.sha256,
          diffSHA256: diff.sha256,
          reviewReportSHA256: reportSHA256,
          checkCertificateSHA256: certificate.sha256,
          published: false,
        }),
        execution,
      );
      assertCurrent();
      pending = undefined;
      adopted = Object.freeze({
        artifact,
        candidate,
        execution,
        agentId: worker.id,
        generation,
        checks,
        certificate,
      });
      this.#bus.deposit(
        taskId,
        worker.id,
        generation,
        "success",
        3,
        report.verdict === "pass"
          ? "完整候选审查与所选检查通过"
          : "完整候选审查存在警告，所选检查通过",
      );
    } catch (error) {
      failed = true;
      failure = error;
      if (
        pending !== undefined &&
        !(error instanceof BusStorageError) &&
        !this.#closed &&
        !reviewSignal.aborted
      ) {
        try {
          appendScoutEvidence(this.#bus, taskId, `${pending}不可用：${String(error)}`);
        } catch (observation) {
          failure = scoutTaskFailure(error, observation, "候选审查/检查及其失败记录均未确认");
        }
      }
      throw failure;
    } finally {
      if (soldierHandle !== undefined && registry !== undefined) {
        this.#owned.delete(soldierHandle);
        try {
          registry.unregister(
            soldierHandle.id,
            this.#closed ? "shutdown" : failed ? "failed" : "completed",
          );
        } catch (settlement) {
          throw failed
            ? scoutTaskFailure(failure, settlement, "兵蚁审查与注销均未确认")
            : settlement;
        }
      }
    }
    execution.assertFor(this.#bus, taskId, worker.id, generation);
    execution.signal.throwIfAborted();
    reviewSignal.throwIfAborted();
    if (this.#closed || adopted === undefined) throw new Error("完整候选联合验收未形成或已停止");
    adopted.checks.assertCertificate(adopted.certificate, candidate);
    this.#validated.set(taskId, adopted);
  }

  /**
   * Existing DDD20 live-session review keeps its original scope and execution owner.
   * It never issues a DDD29 candidate/check certificate or authorizes publication.
   * 报告附进任务卡证据；critical/fail 或审查不可用必须拒绝后续合并。
   */
  async reviewSession(
    taskId: string,
    agentId: string,
    source: TaskWriteReview | undefined,
    execution: ExecutionLease,
    generation: number,
    sessionReview: { readonly text: string; readonly model: BoundModel } | undefined,
  ): Promise<void> {
    let reviewSignal = execution.signal;
    const assertCurrent = (): void => {
      execution.assertFor(this.#bus, taskId, agentId, generation);
      reviewSignal.throwIfAborted();
      if (this.#closed) throw new Error("兵蚁审查已停止，未形成完成证明");
    };
    assertCurrent();
    const registry = this.#registry;
    let soldierHandle: AntHandle | undefined;
    let failure: unknown;
    let failed = false;
    let reviewing = false;
    try {
      if (source === undefined || source.text.length === 0) {
        appendScoutEvidence(
          this.#bus,
          taskId,
          "兵蚁审查范围：文件登记没有差异；未审查未登记的 Bash/MCP 副作用，不能据此确认只读或验收。",
          execution,
        );
        return;
      }
      if (sessionReview === undefined)
        throw new Error("无法确认本轮原用户请求及模型，未派发文件成果审查。");
      if (registry !== undefined) {
        soldierHandle = registry.register("soldier");
        this.#owned.add(soldierHandle);
        reviewSignal = AbortSignal.any([execution.signal, soldierHandle.abortController.signal]);
        assertCurrent();
        registry.setStatus(soldierHandle.id, "running");
        registry.setDetail(soldierHandle.id, "审查变更");
      }
      assertCurrent();
      const card = this.#bus.taskGet(taskId).task;
      reviewing = true;
      const report = await reviewDiff(
        this.#modelClient,
        { ...card, sessionReview },
        source.text,
        reviewSignal,
        this.#budgetOwner?.scope(taskId, "review"),
      );
      reviewing = false;
      const filtered = filterReviewForWorker(report);
      appendScoutEvidence(
        this.#bus,
        taskId,
        `── 兵蚁审查（${report.verdict}）──\n${JSON.stringify({ version: 1, source: "soldier-review", agentId, generation, coverage: "file-tools-only", fileChangeSourceSHA256: source.sourceSHA256, fileChangeEntryIds: source.entryIds, report })}${filtered.shouldShow ? `\n${filtered.message}` : ""}`,
        execution,
      );
      assertCurrent();
      if (report.verdict === "fail" || report.findings.some((f) => f.severity === "critical")) {
        this.#bus.deposit(
          taskId,
          agentId,
          generation,
          "alarm",
          8,
          `原任务文件归档审查发现严重问题（${report.verdict}）`,
        );
        throw new Error(`兵蚁审查阻断：${report.verdict}`);
      } else {
        this.#bus.deposit(
          taskId,
          agentId,
          generation,
          "success",
          3,
          report.verdict === "pass" ? "原任务文件归档审查通过" : "原任务文件归档审查存在警告",
        );
      }
    } catch (error) {
      failed = true;
      failure = error;
      if (
        reviewing &&
        !(error instanceof BusStorageError) &&
        !this.#closed &&
        !reviewSignal.aborted
      ) {
        try {
          appendScoutEvidence(this.#bus, taskId, `兵蚁审查不可用：${String(error)}`);
        } catch (observation) {
          failure = scoutTaskFailure(error, observation, "兵蚁审查及其失败记录均未确认");
        }
      }
      throw failure;
    } finally {
      if (soldierHandle !== undefined && registry !== undefined) {
        this.#owned.delete(soldierHandle);
        try {
          registry.unregister(
            soldierHandle.id,
            this.#closed ? "shutdown" : failed ? "failed" : "completed",
          );
        } catch (settlement) {
          throw failed
            ? scoutTaskFailure(failure, settlement, "兵蚁审查与注销均未确认")
            : settlement;
        }
      }
    }
  }
}
