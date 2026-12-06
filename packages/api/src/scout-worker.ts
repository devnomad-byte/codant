import {
  constrainPermissionMode,
  createWriteDomain,
  DEFAULT_SCOUT_LIMITS,
  WorkerAnt,
} from "@codant/core/ant";

import type { ScoutTaskHistory } from "./scout-task-history.js";
import type { ScoutPreparation } from "./scout-preparation.js";
import { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";
import type { SubtaskMeta } from "./scout-subtask-types.js";
import type { ScoutRuntimeDeps } from "./scout-types.js";

type WorkerDeps = ConstructorParameters<typeof WorkerAnt>[0];

/** Construct every hunt Worker with its original physical resource proof. */
export function createScoutWorker(
  taskId: string,
  context: {
    config: ScoutRuntimeDeps;
    workspaceRoot: string;
    signal: AbortSignal;
    antId: string;
    getMode: NonNullable<WorkerDeps["getMode"]>;
    caste: "worker" | "scout";
    huntPlan?: HuntAcceptedTaskPlan;
    meta: SubtaskMeta | undefined;
    readResources: NonNullable<WorkerDeps["readResources"]>;
    hooks: NonNullable<WorkerDeps["hooks"]>;
    onFatal: NonNullable<WorkerDeps["onFatal"]>;
    approvalHandler: NonNullable<WorkerDeps["approvalHandler"]>;
    memory: WorkerDeps["memory"];
    proxyEnv: WorkerDeps["proxyEnv"];
    delegate: WorkerDeps["delegate"];
    collaboration: WorkerDeps["collaboration"];
    writeScope: NonNullable<WorkerDeps["writeScope"]>;
  },
  resources: {
    preparation: ScoutPreparation;
    history: ScoutTaskHistory;
  },
): WorkerAnt {
  const { config, caste, meta } = context;
  if (context.huntPlan !== undefined) HuntAcceptedTaskPlan.assert(context.huntPlan);
  if (meta !== undefined && (context.huntPlan === undefined || context.huntPlan !== meta.huntPlan))
    throw new Error("子Worker必须消费原meta的同一品牌检查计划，不能回退或替换");
  const executionRoot = resources.preparation.describeExecution();
  resources.preparation.assertExecution(executionRoot);
  if (
    context.workspaceRoot !== executionRoot.executionRoot ||
    taskId !== executionRoot.identity.taskId
  )
    throw new Error("Worker缺同原任务完成的隔离现场");
  const writeDomain = meta?.writeDomain ?? createWriteDomain(executionRoot.semanticRoot, [], caste);
  const getMode: NonNullable<WorkerDeps["getMode"]> = () => {
    const current = constrainPermissionMode(
      context.getMode(),
      config.bus.permissionCeilingForTask(taskId),
    );
    return constrainPermissionMode(current, meta?.permissionCeiling);
  };
  const deps: WorkerDeps = {
    gitMetadataPolicy: config.gitMetadataPolicy,
    ...(config.changes === undefined ? {} : { changes: config.changes }),
    caste,
    bus: config.bus,
    modelClient: config.modelClient,
    ...(config.budgetOwner === undefined ? {} : { budgetOwner: config.budgetOwner }),
    workspaceRoot: executionRoot.executionRoot,
    semanticWorkspaceRoot: executionRoot.semanticRoot,
    huntExecutionRoot: executionRoot,
    assertHuntExecutionRoot: (root) => resources.preparation.assertExecution(root),
    huntExecutionNamespace: {
      preflight: (root) => resources.preparation.preflightExecutionNamespace(root),
      assert: (witness) => resources.preparation.assertExecutionNamespace(witness),
      invalidate: (root) => resources.preparation.invalidateExecutionNamespace(root),
    },
    delegateScene: "hunt",
    signal: context.signal,
    getMode,
    readResources: context.readResources,
    imageFiles: resources.history.imageFiles,
    ...(resources.history.imageDirectory === undefined
      ? {}
      : { imageDirectory: resources.history.imageDirectory }),
    hooks: context.hooks,
    onFatal: context.onFatal,
    approvalHandler: context.approvalHandler,
    memoryWorkspaceRoot: executionRoot.semanticRoot,
    skillsWorkspaceRoot: executionRoot.semanticRoot,
    id: context.antId,
    ...(context.memory === undefined ? {} : { memory: context.memory }),
    ...(meta !== undefined
      ? { limits: { ...(config.limits ?? DEFAULT_SCOUT_LIMITS), maxTurns: meta.turns } }
      : config.limits === undefined
        ? {}
        : { limits: config.limits }),
    ...(config.skillsConfig === undefined ? {} : { skillsConfig: config.skillsConfig }),
    ...(config.getSkillsConfig === undefined ? {} : { getSkillsConfig: config.getSkillsConfig }),
    ...(config.skillsDataDirectory === undefined
      ? {}
      : { skillsDataDirectory: config.skillsDataDirectory }),
    ...(config.skillPublicationObserver === undefined
      ? {}
      : { skillPublicationObserver: config.skillPublicationObserver }),
    ...(config.skillGithubImporterHost === undefined
      ? {}
      : { skillGithubImporterHost: config.skillGithubImporterHost }),
    ...(config.mcp === undefined ? {} : { mcp: config.mcp }),
    ...(context.proxyEnv === undefined ? {} : { proxyEnv: context.proxyEnv }),
    ...(config.network === undefined ? {} : { network: config.network }),
    ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
    ...(config.commandRules === undefined ? {} : { commandRules: config.commandRules }),
    ...(context.collaboration === undefined ? {} : { collaboration: context.collaboration }),
    ...(caste === "worker" && meta === undefined && context.delegate !== undefined
      ? { delegate: context.delegate, delegateTaskId: taskId }
      : {}),
    writeScope: context.writeScope,
    writeDomain,
  };
  const worker = new WorkerAnt(deps);
  resources.preparation.registerWorker(worker, {
    plan: context.huntPlan ?? {
      deliverable: caste === "scout" ? "answer" : "workspace",
      checkIds: [],
    },
    readConfig: () => config.modelClient.readHuntCheckConfig(),
    ...(config.checkerHostSource === undefined
      ? {}
      : { checkerHostSource: config.checkerHostSource }),
    getMode,
    policy: () => worker.huntPolicyManager(),
    declaration: writeDomain,
    approvalHandler: context.approvalHandler,
    ...(config.network === undefined ? {} : { network: config.network }),
    ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
  });
  return worker;
}

/** Same original factory, with the runtime's live references read only at Worker construction. */
export class ScoutWorkerFactory {
  constructor(
    private readonly fixed: Omit<
      Parameters<typeof createScoutWorker>[1],
      | "workspaceRoot"
      | "signal"
      | "antId"
      | "getMode"
      | "caste"
      | "huntPlan"
      | "meta"
      | "memory"
      | "proxyEnv"
      | "delegate"
      | "collaboration"
    >,
    private readonly live: (
      taskId: string,
    ) => Pick<
      Parameters<typeof createScoutWorker>[1],
      "meta" | "memory" | "proxyEnv" | "delegate" | "collaboration"
    >,
    private readonly history: ScoutTaskHistory,
  ) {}

  create(
    taskId: string,
    workspaceRoot: string,
    signal: AbortSignal,
    antId: string,
    getMode: NonNullable<WorkerDeps["getMode"]>,
    caste: "worker" | "scout",
    preparation: ScoutPreparation,
    huntPlan?: HuntAcceptedTaskPlan,
  ): WorkerAnt {
    if (huntPlan !== undefined) HuntAcceptedTaskPlan.assert(huntPlan);
    return createScoutWorker(
      taskId,
      {
        ...this.fixed,
        ...this.live(taskId),
        workspaceRoot,
        signal,
        antId,
        getMode,
        caste,
        ...(huntPlan === undefined ? {} : { huntPlan }),
      },
      { preparation, history: this.history },
    );
  }
}
