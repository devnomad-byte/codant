import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { filesystemPathKey } from "@codant/core/platform";
import type { ExecutionLease, HuntExecutionRoot, WriteScopeRegistry } from "@codant/core/ant";
import { ActionResourceConflict } from "@codant/core/bus";
import type { PheromoneBus } from "@codant/core/bus";

import { appendScoutEvidence } from "./scout-evidence.js";
import { scoutTaskFailure } from "./scout-task-owner.js";
import type { ScoutTaskOwner } from "./scout-task-owner.js";
import type { ScoutArtifact } from "./scout-artifact.js";
import type { SubtaskMeta } from "./scout-subtask-types.js";
import type { SubtaskParentOwner } from "./scout-subtask-authority.js";

type Candidate = Awaited<ReturnType<ScoutArtifact["prepareCandidate"]>>;
const HANDOFF_RESOURCE_WAIT_MS = 30_000;

/** One original child owns one preparation and at most one host transfer. No task/acceptance engine. */
export class ScoutHandoff {
  readonly #child: ScoutArtifact;
  readonly #parent: ScoutArtifact | undefined;
  readonly #originalChild: NonNullable<ReturnType<ScoutTaskOwner["capture"]>>;
  readonly #originalParent: SubtaskParentOwner;
  readonly #sourceSignature: string;
  #preparing: Promise<Candidate> | undefined;
  #candidate: Candidate | undefined;
  #delivered: Candidate | undefined;
  #installing: Promise<void> | undefined;
  #settled = true;
  #actionStarted = false;
  #failure: unknown;
  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      tasks: ScoutTaskOwner;
      scope: WriteScopeRegistry;
      taskId: string;
      meta: SubtaskMeta;
      execution: ExecutionLease;
      root: HuntExecutionRoot;
      parentOwner: () => SubtaskParentOwner | undefined;
      assertSubmission: () => void;
    },
  ) {
    const child = deps.tasks.captureArtifact(deps.taskId),
      originalChild = deps.tasks.capture(deps.taskId);
    const originalParent = deps.parentOwner();
    if (child === undefined || originalChild === undefined || originalParent?.done === undefined)
      throw new Error("成果交接缺原子/父物理owner或工件issuer");
    this.#child = child;
    this.#originalChild = originalChild;
    this.#originalParent = originalParent;
    this.#parent =
      deps.meta.parentSource.kind === "hunt"
        ? deps.tasks.captureArtifact(deps.meta.parentTaskId)
        : undefined;
    if (deps.meta.parentSource.kind === "hunt" && this.#parent === undefined)
      throw new Error("原围猎父没有同TaskOwner隔离工件，不能借其它现场交付");
    const source = deps.bus.delegationHistory(deps.taskId);
    this.#sourceSignature = this.#signature(source.task);
    this.assertCurrent();
  }

  #signature(task: ReturnType<PheromoneBus["delegationHistory"]>["task"]): string {
    return createHash("sha256")
      .update(
        JSON.stringify({
          id: task.id,
          parent: task.parentTaskId,
          root: task.rootTaskId,
          original: task.originalDelegation,
          attempt: task.retryAttempt,
        }),
      )
      .digest("hex");
  }

  assertCurrent(): void {
    const { bus, tasks, taskId, meta, execution, root } = this.deps;
    this.deps.assertSubmission();
    meta.parentSource.assertCurrent();
    const parent = this.deps.parentOwner(),
      source = bus.delegationHistory(taskId);
    const original = source.task.originalDelegation,
      attempt = source.task.retryAttempt;
    const parentRoot = meta.parentSource.huntExecutionRoot;
    if (
      original === undefined ||
      !source.sourceComplete ||
      this.#signature(source.task) !== this.#sourceSignature ||
      tasks.capture(taskId) !== this.#originalChild ||
      this.#originalChild.returned ||
      tasks.executionFor(taskId) !== execution ||
      tasks.captureArtifact(taskId) !== this.#child ||
      tasks.captureExecutionRoot(taskId) !== root ||
      parent?.controller !== this.#originalParent.controller ||
      parent.done !== this.#originalParent.done ||
      parent.returned ||
      parent.controller.signal.aborted ||
      parent.identity?.agentId !== (attempt?.agentId ?? original.parentAgentId) ||
      parent.identity.generation !== (attempt?.generation ?? original.parentGeneration) ||
      source.identity?.agentId !== root.identity.agentId ||
      source.identity.generation !== root.identity.generation ||
      source.task.parentTaskId !== meta.parentTaskId ||
      source.task.rootTaskId !== root.identity.rootTaskId ||
      root.identity.parentTaskId !== meta.parentTaskId ||
      root.identity.intentId !== original.intentId ||
      root.identity.attempt.logicalTaskId !== (attempt?.logicalTaskId ?? taskId) ||
      root.identity.attempt.ordinal !== (attempt?.ordinal ?? 0) ||
      root.identity.attempt.previousTaskId !== (attempt?.previousTaskId ?? null) ||
      root.identity.attempt.decisionId !== (attempt?.decisionId ?? null) ||
      !bus.taskGet(meta.parentTaskId).task.dependencies.includes(taskId) ||
      filesystemPathKey(resolve(original.workspaceRoot)) !==
        filesystemPathKey(resolve(meta.workspaceRoot)) ||
      !isDeepStrictEqual(original.writeDomain, meta.writeDomain) ||
      original.permissionCeiling !== meta.permissionCeiling ||
      original.turns !== meta.turns ||
      original.caste !== meta.caste ||
      original.kind !== meta.kind ||
      !isDeepStrictEqual(original.files, meta.files) ||
      filesystemPathKey(resolve(root.semanticRoot)) !==
        filesystemPathKey(resolve(meta.parentSource.semanticRoot)) ||
      filesystemPathKey(resolve(root.sourceExecutionRoot)) !==
        filesystemPathKey(resolve(meta.parentSource.sourceExecutionRoot)) ||
      (this.#parent !== undefined &&
        (parentRoot === undefined ||
          tasks.captureArtifact(meta.parentTaskId) !== this.#parent ||
          tasks.captureExecutionRoot(meta.parentTaskId) !== parentRoot))
    )
      throw new Error("原成果交接的持久委派、有效attempt、实际owner或执行映射变化");
    execution.assertFor(bus, taskId, root.identity.agentId, root.identity.generation);
    this.#child.assertExecution(root);
    const parentIdentity = parent.identity;
    if (parentIdentity?.generation === undefined) throw new Error("原父交接缺当前世代");
    meta.parentSource.execution.assertFor(
      bus,
      meta.parentTaskId,
      parentIdentity.agentId,
      parentIdentity.generation,
    );
    if (bus.executionSnapshot(meta.parentTaskId).execution?.activeAction !== undefined)
      throw new Error("原父仍有在途动作，成果保留，不能开始交接");
  }

  prepare(): Promise<Candidate> {
    this.assertCurrent();
    if (this.#preparing !== undefined) return this.#preparing;
    this.#settled = false;
    const original = this.#child
      .prepareCandidate()
      .then((candidate) => {
        this.assertCurrent();
        this.#child.assertCandidate(candidate);
        this.#candidate = candidate;
        this.#settled = true;
        appendScoutEvidence(
          this.deps.bus,
          this.deps.taskId,
          JSON.stringify({
            version: 1,
            source: "host-child-candidate",
            parentTaskId: this.deps.meta.parentTaskId,
            parentKind: this.deps.meta.parentSource.kind,
            artifactId: candidate.artifactId,
            baseSHA256: candidate.baseSHA256,
            oursSHA256: candidate.oursSHA256,
            theirsSHA256: candidate.theirsSHA256,
            status: candidate.status,
            complete: candidate.complete,
            changedPaths: candidate.changedPaths,
            candidateRoot: candidate.candidateRoot,
            delivery: "awaiting-real-candidate-validation",
          }),
          this.deps.execution,
        );
        return candidate;
      })
      .catch((error) => {
        this.#settled = true;
        this.#failure = error;
        throw error;
      });
    this.#preparing = original;
    return original;
  }

  /** S4's real validator calls this on the same issuer candidate; clean/version checks are not acceptance. */
  install(
    candidate: Candidate,
    checkValidatedCandidate: () => Promise<void>,
    publish?: (
      parent: Readonly<{
        taskId: string;
        execution: ExecutionLease;
        assertCurrent: () => void;
      }>,
    ) => Promise<void>,
  ): Promise<void> {
    this.assertCurrent();
    this.#child.assertCandidate(candidate);
    this.#child.assertValidatedCandidate(candidate); // Original S4 certificate, before any handoff IO/action.
    if (candidate !== this.#candidate) throw new Error("交接不是同原已计算candidate");
    if (this.#installing !== undefined) return this.#installing;
    if (this.#parent === undefined) {
      if (publish === undefined) throw new Error("普通会话/exec父缺本次原成果发布消费者");
      this.#settled = false;
      const original = publish(
        Object.freeze({
          taskId: this.deps.meta.parentTaskId,
          execution: this.deps.meta.parentSource.execution,
          assertCurrent: () => this.assertCurrent(),
        }),
      )
        .then(() => {
          this.assertCurrent();
          this.#child.assertHandoffSettled();
          this.#delivered = candidate;
          this.#settled = true;
        })
        .catch((error) => {
          this.#settled = true; // Business return; original Artifact, publication scope and lease retain physical proof.
          this.#failure = error;
          throw error;
        });
      this.#installing = original;
      return original;
    }
    this.#settled = false;
    const original = this.#install(candidate, checkValidatedCandidate).catch((error) => {
      if (!this.#actionStarted) this.#settled = true; // Business return; actual Artifact/parent IO still own physical proof.
      this.#failure ??= error;
      throw this.#failure;
    });
    this.#installing = original;
    return original;
  }

  async #install(
    candidate: Candidate,
    checkValidatedCandidate: () => Promise<void>,
  ): Promise<void> {
    const { bus, taskId, meta, root, execution, scope } = this.deps;
    const parent = this.#parent,
      parentRoot = meta.parentSource.huntExecutionRoot;
    if (
      parent === undefined ||
      parentRoot === undefined ||
      candidate.status !== "clean" ||
      !candidate.complete
    )
      throw new Error("真实冲突或不完整候选未交付，原输入与完整原因保留");
    await candidate.check();
    this.assertCurrent();
    this.#child.assertCandidate(candidate);
    if (candidate.changedPaths.length === 0) {
      this.#delivered = candidate;
      this.#settled = true;
      return;
    }
    const signal = AbortSignal.any([
      execution.signal,
      meta.parentSource.execution.signal,
      this.#originalParent.controller.signal,
    ]);
    const deadline = performance.now() + HANDOFF_RESOURCE_WAIT_MS;
    const actionId = randomUUID();
    let conflict: ActionResourceConflict | undefined;
    let witness: Awaited<ReturnType<ScoutArtifact["preflightExecutionNamespace"]>>;
    let action: Readonly<{
      actionId: string;
      agentId: string;
      generation: number;
      fingerprint: string;
    }>;
    for (;;) {
      signal.throwIfAborted();
      this.assertCurrent();
      if (conflict !== undefined) {
        if (performance.now() >= deadline) throw conflict;
        await checkValidatedCandidate();
        signal.throwIfAborted();
        this.assertCurrent();
        if (performance.now() >= deadline) throw conflict;
      }
      witness = await parent.preflightExecutionNamespace(parentRoot, true);
      signal.throwIfAborted();
      this.assertCurrent();
      this.#child.assertValidatedCandidate(candidate);
      parent.assertExecutionNamespace(witness);
      if (!witness.independent) throw new Error("父实际namespace未确认独立，原成果保留");
      if (conflict !== undefined && performance.now() >= deadline) throw conflict;
      action = Object.freeze({
        actionId,
        agentId: root.identity.agentId,
        generation: root.identity.generation,
        fingerprint: createHash("sha256")
          .update(
            JSON.stringify({
              kind: "original-parent-child-handoff",
              taskId,
              parentTaskId: meta.parentTaskId,
              child: root.identity,
              parent: parentRoot.identity,
              sourceSignature: this.#sourceSignature,
              candidate: {
                artifactId: candidate.artifactId,
                base: candidate.baseSHA256,
                ours: candidate.oursSHA256,
                theirs: candidate.theirsSHA256,
              },
              root: witness.scopeRoot,
              namespace: witness.sha256,
              changedPaths: candidate.changedPaths,
            }),
          )
          .digest("hex"),
      });
      try {
        bus.beginAction(
          taskId,
          {
            ...action,
            kind: "merge",
            resources: [
              { kind: "path", key: filesystemPathKey(parentRoot.executionRoot), scope: "tree" },
            ],
          },
          { kind: "policy" },
        );
        break;
      } catch (error) {
        if (!(error instanceof ActionResourceConflict)) throw error;
        conflict = error;
      }
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw conflict;
      await bus.waitForActionResource(conflict, signal, remaining);
    }
    this.#actionStarted = true;
    const reviewDelivery = (
      status: "prepared" | "started" | "confirmed" | "unknown",
      resourcesClosed: boolean,
    ): Promise<void> =>
      this.#child.recordChangeDelivery(candidate, {
        kind: "handoff",
        target: "parent",
        targetTaskId: meta.parentTaskId,
        publicationId: null,
        actionId: action.actionId,
        fingerprint: action.fingerprint,
        status,
        resourcesClosed,
      });
    let ticket: ReturnType<WriteScopeRegistry["captureHandoff"]> | undefined;
    try {
      ticket = scope.captureHandoff({
        bus,
        parentExecution: meta.parentSource.execution,
        childExecution: execution,
        parentRoot,
        childRoot: root,
        parentNamespace: witness,
        action,
        changedPaths: candidate.changedPaths,
        assertOriginal: () => this.assertCurrent(),
        assertResources: () => this.#child.assertHandoffSettled(),
      });
      await reviewDelivery("prepared", false);
      ticket.assertCurrent();
      await reviewDelivery("started", false);
      ticket.assertCurrent();
      await this.#child.installCandidate(candidate, parent, parentRoot, ticket);
      ticket.assertCurrent();
      this.#child.assertHandoffSettled();
      parent.invalidateExecutionNamespace(parentRoot);
      const fresh = await parent.preflightExecutionNamespace(parentRoot);
      parent.assertExecutionNamespace(fresh);
      ticket.assertCurrent();
      if (!fresh.independent) throw new Error("交接后完整父namespace缺独立证明，保留原hold");
      bus.settleAction(taskId, { ...action, outcome: "succeeded" });
      ticket.finish(fresh);
      this.#delivered = candidate;
      this.#actionStarted = false;
      this.#settled = true;
      appendScoutEvidence(
        bus,
        taskId,
        JSON.stringify({
          version: 1,
          source: "original-child-handoff",
          actionId: action.actionId,
          parentTaskId: meta.parentTaskId,
          candidateRoot: candidate.candidateRoot,
          changedPaths: candidate.changedPaths,
          deliveredTo: parentRoot.executionRoot,
          validation: "parent-combined-result-must-be-checked",
        }),
        execution,
      );
      await reviewDelivery("confirmed", true);
    } catch (error) {
      this.#failure = error;
      if (this.#settled) throw error; // A failed observation cannot revoke an already confirmed receipt.
      try {
        await reviewDelivery("unknown", false);
        bus.settleAction(taskId, {
          ...action,
          outcome: ticket === undefined ? "notDispatched" : "unknown",
          message:
            ticket === undefined
              ? "原交接未获scope，未派发写入"
              : "原交接或新父namespace未确认，原动作/工件/hold保留",
        });
        if (ticket === undefined) this.#settled = true;
      } catch (tail) {
        this.#failure = scoutTaskFailure(error, tail, "原交接及其持久receipt均未确认");
      }
      throw this.#failure;
    }
  }

  assertDelivered(candidate: Candidate): void {
    this.assertCurrent();
    this.#child.assertCandidate(candidate);
    if (candidate !== this.#delivered || !this.#settled || this.#actionStarted)
      throw new Error("原子任务只有准备事实或交付未确认，不能把完整候选当已安装成果");
  }

  assertSettled(): void {
    if (!this.#settled)
      throw new Error("原成果candidate/交接未确认，保留同TaskOwner与lease", {
        cause: this.#failure,
      });
  }
}
