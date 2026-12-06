import { randomUUID } from "node:crypto";
import { filesystemPathKey } from "@codant/core/platform";
import { createHuntPublicationPlan } from "@codant/core/ant";
import type {
  ExecutionLease,
  HuntMergeCandidate,
  HuntPublicationData,
  HuntPublicationPlan,
  WriteScopeRegistry,
} from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import type { HuntArtifactInventory } from "./hunt-artifact-inventory.js";
import type { ScoutPreparation } from "./scout-preparation.js";
import { appendScoutEvidence } from "./scout-evidence.js";
import { scoutTaskFailure } from "./scout-task-owner.js";

type Parent = { taskId: string; execution: ExecutionLease; assertCurrent: () => void };
type Source = ReturnType<ScoutPreparation["publicationSource"]>;

/** Actual user-root publication is distinct from an internal parent execution-root handoff. */
export class ScoutPublication {
  readonly #original = new WeakMap<HuntMergeCandidate, Promise<void>>();
  readonly #delivered = new WeakSet<HuntMergeCandidate>();
  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      scope: WriteScopeRegistry;
      inventory: HuntArtifactInventory | undefined;
    },
  ) {}

  publish(preparation: ScoutPreparation, parent?: Parent): Promise<void> {
    const source = preparation.publicationSource();
    source.assertOriginal();
    const previous = this.#original.get(source.candidate);
    if (previous !== undefined) return previous;
    const original = this.#publish(preparation, source, parent);
    this.#original.set(source.candidate, original);
    return original;
  }

  assertDelivered(candidate: HuntMergeCandidate): void {
    if (!this.#delivered.has(candidate)) throw new Error("原用户现场发布未获得实际安装与关闭证明");
  }

  async #publish(preparation: ScoutPreparation, source: Source, parent?: Parent): Promise<void> {
    const { artifact, candidate, plan: checks, context } = source;
    const { bus, scope, inventory } = this.deps;
    const identity = artifact.retained.identity;
    const execution = preparation.execution;
    const assertOriginal = (): void => {
      source.assertOriginal();
      parent?.assertCurrent();
      execution.assertFor(bus, identity.taskId, identity.agentId, identity.generation);
      if (context.getMode() === "plan") throw new Error("当前原权限只读，成果保留但不能发布");
    };
    assertOriginal();
    if (inventory === undefined) throw new Error("缺同默认启动库存，保留成果且拒绝集成");
    await inventory.assertIntegration(candidate.semanticRoot, execution.signal);
    assertOriginal();
    await preparation.checkValidatedCandidate(candidate);
    source.assertResources();
    assertOriginal();
    if (candidate.changedPaths.length === 0) {
      await artifact.checkCandidateRetained(candidate);
      source.assertResources();
      assertOriginal();
      this.#delivered.add(candidate);
      return;
    }
    const target = await artifact.describePublicationTarget(candidate);
    assertOriginal();
    const plan = createHuntPublicationPlan(
      candidate,
      checks.sha256,
      target.backupParent,
      target.factsSHA256,
    );
    const action = Object.freeze({
      actionId: randomUUID(),
      agentId: identity.agentId,
      generation: identity.generation,
      fingerprint: plan.fingerprint,
    });
    const approvalId = randomUUID();
    const started = new Set<number>(),
      confirmed = new Set<number>();
    let actionStarted = false,
      installDispatched = false,
      receiptConfirmed = false,
      targetConfirmed = false,
      delivered = false;
    let ticket: ReturnType<WriteScopeRegistry["capturePublication"]> | undefined;
    const base = Object.freeze({
      kind: "hunt-publication" as const,
      version: 1 as const,
      source: "hunt-publication" as const,
      publicationId: plan.publicationId,
      taskId: identity.taskId,
      rootTaskId: identity.rootTaskId,
      parentTaskId: identity.parentTaskId,
      agentId: identity.agentId,
      generation: identity.generation,
      artifactId: artifact.retained.artifactId,
      semanticRoot: plan.semanticRoot,
      candidateSHA256: candidate.sha256,
      checkPlanSHA256: checks.sha256,
      actionId: action.actionId,
      fingerprint: plan.fingerprint,
      backupRoot: plan.backupRoot,
    });
    const record = async (data: Omit<HuntPublicationData, keyof typeof base>): Promise<void> => {
      const original = Object.freeze({ ...base, ...data });
      await artifact.retained.append("publication-" + data.phase, assertOriginal, original);
      appendScoutEvidence(bus, identity.taskId, JSON.stringify(original), execution);
      await artifact.recordChangeDelivery(candidate, original);
    };
    try {
      // Inventory admission precedes this publisher's own planned rows.
      await record({
        phase: "planned",
        plan: {
          targetFactsSHA256: plan.targetFactsSHA256,
          backupParent: plan.backupParent,
          operations: plan.operations.length,
        },
        resourcesClosed: false,
        outcome: "unknown",
      });
      for (const operation of plan.operations) {
        const next = operation.next;
        await record({
          phase: "planned",
          ordinal: operation.ordinal,
          operation: {
            kind: operation.kind,
            path: operation.path,
            ...(operation.backupPath === null ? {} : { backupPath: operation.backupPath }),
            ...(operation.original === null ? {} : { originalVersion: operation.original }),
            ...(next === null
              ? {}
              : {
                  next: {
                    type: next.type,
                    mode: next.mode,
                    bytes: next.bytes,
                    sha256: next.sha256,
                    targetBytes: next.targetBytes,
                  },
                }),
          },
          resourcesClosed: false,
          outcome: "unknown",
        });
      }
      const preview = this.#preview(plan, artifact.retained.path, target.originalVersion);
      const decision = await context.approvalHandler({
        approvalId,
        tool: "hunt_publish",
        path: plan.semanticRoot,
        preview,
        execution: { ...action, taskId: identity.taskId, signal: execution.signal },
      });
      assertOriginal();
      if (decision !== "approved" && decision !== "approved_for_session")
        throw new Error("本次集成未获原用户新审批，完整成果与历史保留");
      // A fresh approval authorizes only this exact action; no session grant is reused.
      await target.backupParent.assertCurrent();
      await preparation.checkValidatedCandidate(candidate);
      assertOriginal();
      bus.beginAction(
        identity.taskId,
        {
          ...action,
          kind: "merge",
          resources: [
            { kind: "path", key: target.scopeRoot.key, scope: "tree" },
            { kind: "path", key: filesystemPathKey(plan.backupRoot), scope: "tree" },
          ],
        },
        { kind: "approval", approvalId },
      );
      actionStarted = true;
      ticket = scope.capturePublication({
        bus,
        execution,
        target,
        plan,
        action,
        declaration: context.declaration,
        ...(parent === undefined ? {} : { parent }),
        assertOriginal,
        assertResources: source.assertResources,
      });
      const originalTicket = ticket;
      installDispatched = true;
      await artifact.installPublication(candidate, plan, originalTicket, async (event) => {
        originalTicket.assertCurrent();
        if (
          event.ordinal === undefined ||
          event.operation === undefined ||
          (event.phase !== "operation-started" && event.phase !== "operation-confirmed")
        )
          throw new Error("实际publication事件缺同原操作身份");
        const operation = plan.operations[event.ordinal];
        if (
          operation === undefined ||
          operation.path !== event.operation.path ||
          operation.kind !== event.operation.kind
        )
          throw new Error("实际publication记录不属于已批准完整操作计划");
        if (event.phase === "operation-started") {
          if (started.has(event.ordinal)) throw new Error("实际发布操作不能重发");
          started.add(event.ordinal);
        } else {
          if (!started.has(event.ordinal) || confirmed.has(event.ordinal))
            throw new Error("实际发布确认缺同原开始或重复确认");
          confirmed.add(event.ordinal);
        }
        await record(event);
      });
      source.assertResources();
      originalTicket.assertCurrent();
      if (confirmed.size !== plan.operations.length)
        throw new Error("实际publication未确认完整操作集合，保留原动作与工件");
      targetConfirmed = true; // Actual full target graph and every original operation were confirmed.
      await record({ phase: "complete", resourcesClosed: true, outcome: "succeeded" });
      source.assertResources();
      originalTicket.assertCurrent();
      bus.settleAction(identity.taskId, { ...action, outcome: "succeeded" });
      receiptConfirmed = true;
      originalTicket.finish();
      delivered = true;
      this.#delivered.add(candidate);
    } catch (error) {
      if (delivered) throw error;
      if (receiptConfirmed) {
        try {
          appendScoutEvidence(
            bus,
            identity.taskId,
            JSON.stringify({
              ...base,
              source: "hunt-publication-observation-failed",
              actualActionOutcome: "succeeded",
              detail: error instanceof Error ? error.message : String(error),
            }),
          );
        } catch (audit) {
          throw scoutTaskFailure(error, audit, "已确认实际发布，但关闭观察与追加事实失败");
        }
        throw error;
      }
      let failure: unknown = error;
      let resourcesClosed = false;
      try {
        source.assertResources();
        resourcesClosed = true;
      } catch (resource) {
        failure = scoutTaskFailure(failure, resource, "发布及原物理资源未确认");
      }
      const outcome = !installDispatched
        ? ("notDispatched" as const)
        : resourcesClosed && targetConfirmed
          ? ("succeeded" as const)
          : ("unknown" as const);
      try {
        await record({
          phase:
            outcome === "unknown" ? "unknown" : outcome === "succeeded" ? "complete" : "failed",
          resourcesClosed,
          outcome: outcome === "notDispatched" ? "failed" : outcome,
        });
      } catch (audit) {
        failure = scoutTaskFailure(failure, audit, "发布事实未完整追加，保原历史");
      }
      if (actionStarted) {
        try {
          bus.settleAction(identity.taskId, {
            ...action,
            outcome,
            message:
              outcome === "unknown"
                ? "原发布操作或首次关闭未确认，原动作/工件/scope保留"
                : outcome === "succeeded"
                  ? "实际完整发布已确认，后续记录或观察失败；保留原成功事实"
                  : "本次发布未派发，实际已记录成果与保留前像不回滚",
          });
          if (outcome === "succeeded") receiptConfirmed = true;
        } catch (receipt) {
          failure = scoutTaskFailure(failure, receipt, "发布及原持久receipt均未确认");
        }
      }
      if (receiptConfirmed && outcome === "succeeded") {
        try {
          ticket?.finish();
          this.#delivered.add(candidate);
        } catch (observation) {
          failure = scoutTaskFailure(failure, observation, "实际发布已确认，原scope关闭观察未确认");
        }
      }
      throw failure;
    }
  }

  #preview(
    plan: HuntPublicationPlan,
    manifest: string,
    originalVersion: Readonly<Record<string, string>>,
  ): string {
    const candidate = plan.candidate;
    const describe = (
      node:
        | HuntPublicationPlan["operations"][number]["original"]
        | HuntPublicationPlan["operations"][number]["next"],
    ): unknown =>
      node === null
        ? null
        : {
            type: node.type,
            mode: node.mode,
            bytes: node.bytes,
            sha256: node.sha256,
            semanticLinkBytesBase64: node.targetBytes,
            content:
              node.type === "file"
                ? "byte-preserving (text or binary); full bytes retained"
                : node.type,
          };
    const body = {
      publicationId: plan.publicationId,
      semanticRoot: plan.semanticRoot,
      backupRoot: plan.backupRoot,
      fingerprint: plan.fingerprint,
      candidateSHA256: candidate.sha256,
      checkPlanSHA256: plan.checkPlanSHA256,
      baseSHA256: candidate.baseSHA256,
      oursSHA256: candidate.oursSHA256,
      theirsSHA256: candidate.theirsSHA256,
      target: { originalVersion, fullFactsSHA256: plan.targetFactsSHA256 },
      backupParent: plan.backupParent,
      operations: plan.operations.length,
      shown: 0,
      omitted: plan.operations.length,
      truncated: plan.operations.length !== 0,
      fullRetained: {
        taskId: candidate.identity.taskId,
        artifactId: candidate.artifactId,
        manifest,
        query: { method: "task/artifactList", params: { taskId: candidate.identity.taskId } },
        read: {
          method: "task/artifactRead",
          selection: "Use this artifact's returned entryId and read every nextCursor",
        },
        originalIndex:
          candidate.mode === "git"
            ? {
                written: false,
                evidenceKind: "git-input-entry",
                purpose: "index",
                note: "Exact original index presence/version/payload is retained in this manifest; immutable input gate rechecks it",
              }
            : { written: false, applicable: false, reason: "Filesystem mode has no Git index" },
        candidateGraph: {
          path: candidate.graph.path,
          bytes: candidate.graph.bytes,
          sha256: candidate.graph.sha256,
        },
        candidateRoot: candidate.candidateRoot,
      },
      changes: [] as {
        ordinal: number;
        kind: string;
        path: string;
        backupPath: string | null;
        original: unknown;
        next: unknown;
      }[],
    };
    for (const operation of plan.operations) {
      const changes = [
        ...body.changes,
        {
          ordinal: operation.ordinal,
          kind: operation.kind,
          path: operation.path,
          backupPath: operation.backupPath,
          original: describe(operation.original),
          next: describe(operation.next),
        },
      ];
      const omitted = plan.operations.length - changes.length;
      const next = { ...body, changes, shown: changes.length, omitted, truncated: omitted !== 0 };
      if (Buffer.byteLength(JSON.stringify(next)) > 8192) break;
      Object.assign(body, next);
    }
    const preview = JSON.stringify(body);
    if (Buffer.byteLength(preview) > 8192)
      throw new Error("集成审批元数据超过预算，原完整计划保留但未派发写入");
    return preview;
  }
}
