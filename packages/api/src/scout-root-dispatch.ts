import { randomUUID } from "node:crypto";
import type { PheromoneBus } from "@codant/core/bus";
import { ConfigError } from "@codant/core/model";
import { ProjectMemoryEvidence } from "@codant/core/memory";
import { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";
import { appendScoutEvidence } from "./scout-evidence.js";
import { scoutTaskFailure } from "./scout-task-owner.js";
import type { ScoutRuntimeDeps } from "./scout-types.js";
import type { AntRegistry, Mailbox, PermissionMode, WorkerAnt } from "@codant/core/ant";

import type { ScoutAntRegistration } from "./scout-ant-registration.js";
import type { ScoutCancellation } from "./scout-cancellation.js";
import type { ScoutExecution } from "./scout-execution.js";
import type { ScoutBegin, ScoutPreparation } from "./scout-preparation.js";
import type { ScoutMemory } from "./scout-memory.js";

/** Register and prepare the two actual root castes under their original execution owner. */
export class ScoutRootDispatch {
  constructor(
    private readonly deps: {
      shutdown: AbortSignal;
      bus: PheromoneBus;
      memories: ScoutMemory;
      cancellation: ScoutCancellation;
      registration: ScoutAntRegistration;
      roots: Map<string, string>;
      registry: AntRegistry | undefined;
      mailbox: Mailbox | undefined;
      getMode: () => PermissionMode;
      execution: ScoutExecution;
      publish: (preparation: ScoutPreparation) => Promise<void>;
      createWorker: (
        taskId: string,
        workspaceRoot: string,
        signal: AbortSignal,
        antId: string,
        getMode: () => PermissionMode,
        caste: "worker" | "scout",
        preparation: ScoutPreparation,
        acceptedPlan?: HuntAcceptedTaskPlan,
      ) => WorkerAnt;
    },
  ) {}

  async prepareReuse(
    plan: HuntAcceptedTaskPlan,
    semanticRoot: string,
    source: Pick<ScoutRuntimeDeps, "artifactInventory">,
    assertTaskAdmission: () => void,
  ): Promise<void> {
    HuntAcceptedTaskPlan.assert(plan);
    assertTaskAdmission();
    if (plan.fromTaskId === undefined) return;
    const inventory = source.artifactInventory;
    if (inventory === undefined) throw new ConfigError("原工件库存owner未接入，冷成果任务未受理");
    const input = await inventory.prepareReuse(
      {
        fromTaskId: plan.fromTaskId,
        ...(plan.fromArtifactId === undefined ? {} : { fromArtifactId: plan.fromArtifactId }),
        semanticRoot,
      },
      this.deps.shutdown,
    );
    try {
      assertTaskAdmission();
      HuntAcceptedTaskPlan.bindReuse(plan, input);
    } catch (error) {
      try {
        await input.finish();
      } catch (close) {
        throw scoutTaskFailure(error, close, "冷输入受理与原关闭均失败");
      }
      throw error;
    }
  }

  async run(
    taskId: string,
    workspaceRoot: string,
    signal: AbortSignal,
    caste: "worker" | "scout",
    begin: ScoutBegin,
    acceptedPlan?: HuntAcceptedTaskPlan,
  ): Promise<void> {
    if (acceptedPlan !== undefined) HuntAcceptedTaskPlan.assert(acceptedPlan);
    const deps = this.deps;
    deps.shutdown.throwIfAborted();
    const handle = deps.registration.register(taskId, caste);
    deps.shutdown.throwIfAborted();
    if (handle !== undefined) deps.roots.set(taskId, handle.id);
    const agentId = handle?.id ?? randomUUID();
    const taskSignal = AbortSignal.any([
      deps.shutdown,
      signal,
      ...(handle === undefined ? [] : [handle.abortController.signal]),
    ]);
    if (deps.cancellation.revoked(taskId, taskSignal)) return;
    const preparation = begin(agentId, taskSignal);
    if (acceptedPlan !== undefined) {
      HuntAcceptedTaskPlan.assert(acceptedPlan);
      preparation.execution.assertCurrent();
      appendScoutEvidence(
        deps.bus,
        taskId,
        JSON.stringify({
          ...acceptedPlan,
          taskId,
          rootTaskId: deps.bus.taskGet(taskId).task.rootTaskId,
          workspaceRoot,
        }),
        preparation.execution,
      );
    }
    await preparation.prepareArtifact(workspaceRoot, workspaceRoot);
    const predecessor =
      acceptedPlan === undefined ? undefined : HuntAcceptedTaskPlan.reuse(acceptedPlan);
    if (predecessor !== undefined) await preparation.preparePredecessor(predecessor);
    const executionRoot = preparation.describeExecution();
    preparation.assertExecution(executionRoot);
    await deps.memories.recordAntibodyTask(taskId, workspaceRoot, { version: 1, kind: "task" });
    preparation.execution.assertCurrent();
    if (deps.cancellation.revoked(taskId, taskSignal)) return;
    const worker = deps.createWorker(
      taskId,
      executionRoot.executionRoot,
      taskSignal,
      agentId,
      deps.getMode,
      caste,
      preparation,
      acceptedPlan,
    );
    deps.shutdown.throwIfAborted();
    if (deps.cancellation.revoked(taskId, taskSignal)) return;
    const mailboxPath = deps.registry?.get(agentId)?.agentPath;
    if (deps.mailbox !== undefined && mailboxPath !== undefined)
      worker.attachMailbox(deps.mailbox, mailboxPath);
    await deps.execution.run(
      taskId,
      executionRoot.executionRoot,
      worker,
      preparation,
      () => deps.publish(preparation),
      mailboxPath,
      acceptedPlan !== undefined &&
        acceptedPlan.fromTaskId === undefined &&
        predecessor === undefined
        ? ProjectMemoryEvidence.begin(executionRoot.semanticRoot)
        : undefined,
    );
  }
}
