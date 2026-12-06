import { relative, sep } from "node:path";
import type {
  SessionHeadlessCompletion,
  SessionHeadlessUnverifiedReason,
  SessionHeadlessValidation,
  TaskChangeStore,
  TaskWriteReview,
} from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import { ExecArtifactVerification, observeExecWrites } from "@codant/core/ant";

import type { ScoutReview } from "./scout-review.js";
import { appendScoutEvidence } from "./scout-evidence.js";

/** Consumes original guarded dispatch facts before the Session supervisor can complete. */
export class ExecCompletion {
  constructor(
    private readonly bus: PheromoneBus,
    private readonly review: ScoutReview,
    private readonly changes?: TaskChangeStore,
  ) {}

  async beforeComplete(context: SessionHeadlessCompletion): Promise<SessionHeadlessValidation> {
    const { entry, scout, execution, task, result, assertWorkspaceCurrent } = context;
    const generation = entry.session.generation;
    if (
      entry.session.executionOrigin !== "exec" ||
      entry.execution !== execution ||
      generation === undefined ||
      entry.session.taskId !== task.id
    )
      throw new Error("headless completion does not own the original Session turn");
    execution.assertFor(this.bus, task.id, scout.id, generation);
    const acquired = entry.headlessResult;
    const answerCompleted =
      acquired?.taskId === task.id &&
      acquired.agentId === scout.id &&
      acquired.generation === generation &&
      acquired.reply === result.reply &&
      acquired.answerCompleted &&
      result.reply.trim().length > 0;
    const activity = execution.activity;
    if (!answerCompleted) return { answerCompleted, taskValidation: "unverified" };
    const unverifiedReasons: SessionHeadlessUnverifiedReason[] = [];
    if (activity.unknownEffects > 0) unverifiedReasons.push("unknown_effects");
    if (activity.failedEffects > 0) unverifiedReasons.push("failed_effects");
    if (activity.approvalDenied) unverifiedReasons.push("approval_denied");
    const rejected = activity.rejectedPatchCalls ?? 0;
    const knownRejections = rejected <= activity.unclassifiedCalls ? rejected : 0;
    if (knownRejections > 0) unverifiedReasons.push("patch_rejected_before_dispatch");
    if (activity.unclassifiedCalls > knownRejections) unverifiedReasons.push("unclassified_calls");
    if (unverifiedReasons.length !== 0)
      return { answerCompleted, taskValidation: "unverified", unverifiedReasons };
    const checks = entry.session.artifactChecks;
    if (checks === undefined && activity.effects.length === 0)
      return { answerCompleted, taskValidation: "not_applicable" };
    if (checks !== undefined && activity.effects.length === 0)
      return {
        answerCompleted,
        taskValidation: "unverified",
        unverifiedReasons: ["trusted_check_coverage_missing"],
      };
    const takeChanged = scout.takeChanged;
    if (takeChanged === undefined)
      throw new Error("original Worker review capability is unavailable; acquired answer retained");
    const workspaceRoot = entry.session.workspaceRoot;
    const paths = new Set(
      [...takeChanged.call(scout).keys()].map((path) =>
        relative(workspaceRoot, path).split(sep).join("/"),
      ),
    );
    const actionIds = execution.successfulFileActionIds();
    const readResources = scout.readResources;
    let source: TaskWriteReview | undefined;
    if (paths.size > 0 || actionIds.size > 0) {
      const changes = this.changes;
      if (changes === undefined || readResources === undefined)
        throw new Error("无法取得原文件成果归档，已保留原回答和写入结果。");
      try {
        source = await changes.writeReview(
          {
            taskId: task.id,
            rootTaskId: task.rootTaskId,
            agentId: scout.id,
            generation,
            workspaceRoot,
          },
          paths,
          actionIds,
          execution.signal,
        );
      } catch (error) {
        if (changes.files.hasUnconfirmedFileCloseFor(task.id))
          readResources.capture(scout, {
            cause: error,
            confirmClose: () => changes.files.confirmFailedFilesFor(task.id),
          });
        throw error;
      }
    }
    const input = acquired?.reviewInput;
    const model = entry.session.boundModel;
    const submission = input === undefined ? undefined : this.bus.sessionSubmissionForTask(task.id);
    const reviewContext =
      input !== undefined &&
      input.sessionId === entry.session.id &&
      input.submissionId === entry.session.submissionId &&
      submission?.kind === "message" &&
      input.sessionId === submission.sessionId &&
      input.submissionId === submission.submissionId &&
      model !== undefined
        ? { text: input.text, model }
        : undefined;
    await this.review.reviewSession(
      task.id,
      scout.id,
      source,
      execution,
      generation,
      reviewContext,
    );
    execution.assertFor(this.bus, task.id, scout.id, generation);
    if (checks !== undefined) {
      if (
        source === undefined ||
        source.text.length === 0 ||
        this.bus.state(task.id).tasks.some((candidate) => candidate.id !== task.id)
      )
        return {
          answerCompleted,
          taskValidation: "unverified",
          unverifiedReasons: ["trusted_check_coverage_missing"],
        };
      const verified = await ExecArtifactVerification.check(checks, context, source);
      if ("failure" in verified)
        return {
          answerCompleted,
          taskValidation: "unverified",
          unverifiedReasons: [verified.failure],
        };
      return { answerCompleted, taskValidation: "verified", artifactProof: verified.proof };
    }
    if (source !== undefined && readResources !== undefined) {
      const observation = await observeExecWrites({
        workspaceRoot,
        files: source.files,
        signal: execution.signal,
        assertWorkspaceCurrent,
        readResources,
        owner: scout,
      });
      appendScoutEvidence(
        this.bus,
        task.id,
        JSON.stringify({
          version: 1,
          source: "exec-file-observation",
          agentId: scout.id,
          generation,
          fileChangeSourceSHA256: source.sourceSHA256,
          observedFileSHA256: observation.sha256,
          matchesArchivedContents: observation.matches,
          paths: source.files.map((file) => file.path),
        }),
        execution,
      );
      if (!observation.matches)
        return {
          answerCompleted,
          taskValidation: "unverified",
          unverifiedReasons: ["workspace_drift"],
        };
    }
    const current = this.bus.taskGet(task.id);
    if (
      current.task.acceptanceMet &&
      current.lease?.agentId === scout.id &&
      current.lease.generation === generation
    )
      return { answerCompleted, taskValidation: "verified" };
    return {
      answerCompleted,
      taskValidation: "unverified",
      unverifiedReasons: ["trusted_evidence_missing"],
    };
  }
}
