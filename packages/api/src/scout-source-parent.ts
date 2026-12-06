import { resolve } from "node:path";
import { filesystemPathKey } from "@codant/core/platform";
import type {
  DelegateContext,
  ExecutionLease,
  HuntExecutionRoot,
  HuntGitObjectRead,
  SessionManager,
} from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import type { ScoutTaskOwner } from "./scout-task-owner.js";
import type { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";

export type ScoutParentSource = Readonly<{
  taskId: string;
  kind: "hunt" | "session" | "exec";
  semanticRoot: string;
  sourceExecutionRoot: string;
  execution: ExecutionLease;
  huntExecutionRoot?: HuntExecutionRoot;
  huntPlan?: HuntAcceptedTaskPlan;
  assertCurrent: () => void;
  borrowGitObjects?: (child: ExecutionLease) => Promise<HuntGitObjectRead>;
}>;

/** Capture only the existing TaskRecord or original Session turn; model/caller paths cannot mint a scene. */
export function captureScoutParentSource(
  parentTaskId: string,
  deps: {
    bus: PheromoneBus;
    tasks: ScoutTaskOwner;
    sessions: SessionManager;
  },
): ScoutParentSource {
  const original = deps.tasks.capture(parentTaskId);
  if (original !== undefined) {
    const execution = deps.tasks.executionFor(parentTaskId),
      root = deps.tasks.captureExecutionRoot(parentTaskId),
      artifact = deps.tasks.captureArtifact(parentTaskId),
      huntPlan = deps.tasks.captureHuntPlan(parentTaskId),
      identity = original.identity;
    if (
      execution === undefined ||
      root === undefined ||
      artifact === undefined ||
      identity === undefined
    )
      throw new Error("原围猎父缺真实隔离执行根，不能从用户现场重取子基线");
    const binding = Object.freeze({
      record: original,
      execution,
      artifact,
      huntPlan,
      identity,
      root,
    });
    const assertCurrent = (): void => {
      if (!deps.tasks.matchesSourceBinding(parentTaskId, binding))
        throw new Error("原围猎父owner、执行租约或隔离现场已变化");
      execution.assertFor(deps.bus, parentTaskId, root.identity.agentId, root.identity.generation);
      root.assertCurrent();
    };
    assertCurrent();
    return Object.freeze({
      taskId: parentTaskId,
      kind: "hunt" as const,
      semanticRoot: root.semanticRoot,
      sourceExecutionRoot: root.executionRoot,
      execution,
      huntExecutionRoot: root,
      ...(huntPlan === undefined ? {} : { huntPlan }),
      assertCurrent,
      ...(root.git === null
        ? {}
        : {
            borrowGitObjects: (child: ExecutionLease): Promise<HuntGitObjectRead> => {
              const originalChild = deps.tasks.capture(child.taskId),
                childIdentity = originalChild?.identity;
              assertCurrent();
              // Creation lineage is immutable; prove its original journal prefix once at issuance.
              const delegation = deps.bus.delegationHistory(child.taskId);
              if (
                !delegation.sourceComplete ||
                delegation.task.id !== child.taskId ||
                delegation.task.parentTaskId !== parentTaskId ||
                delegation.task.rootTaskId !== root.identity.rootTaskId ||
                childIdentity === undefined ||
                delegation.identity?.agentId !== childIdentity.agentId ||
                delegation.identity.generation !== childIdentity.generation
              )
                throw new Error("父Git对象借读缺同原子任务/父根delegation及执行租约");
              const assertChild = (): void => {
                assertCurrent();
                if (
                  originalChild === undefined ||
                  originalChild.returned ||
                  deps.tasks.capture(child.taskId) !== originalChild ||
                  originalChild.identity !== childIdentity ||
                  deps.tasks.executionFor(child.taskId) !== child
                )
                  throw new Error("父Git对象借读缺同原子任务/父根delegation及执行租约");
                child.assertFor(
                  deps.bus,
                  child.taskId,
                  childIdentity.agentId,
                  childIdentity.generation,
                );
              };
              assertChild();
              return artifact.borrowGitObjects(root, child, assertChild);
            },
          }),
    });
  }
  const originalSession = deps.sessions.captureTask(parentTaskId),
    execution = originalSession?.execution;
  if (
    originalSession === undefined ||
    execution === undefined ||
    originalSession.identity.generation === undefined ||
    originalSession.sourceExecutionRoot === undefined
  )
    throw new Error("原会话/exec父缺真实轮次、执行租约或cwd，不能捕获子基线");
  const generation = originalSession.identity.generation;
  const assertCurrent = (): void => {
    if (deps.tasks.capture(parentTaskId) !== undefined)
      throw new Error("原父现场被另一任务引擎替换");
    const current = deps.sessions.captureTask(parentTaskId);
    if (
      current === undefined ||
      current.controller !== originalSession.controller ||
      current.done !== originalSession.done ||
      current.execution !== execution ||
      current.identity.agentId !== originalSession.identity.agentId ||
      current.identity.generation !== originalSession.identity.generation ||
      current.workspaceRoot !== originalSession.workspaceRoot ||
      current.sourceExecutionRoot !== originalSession.sourceExecutionRoot ||
      current.sourceKind !== originalSession.sourceKind
    )
      throw new Error("原会话/exec父物理owner或cwd已变化");
    originalSession.assertSourceCurrent();
    execution.assertFor(deps.bus, parentTaskId, originalSession.identity.agentId, generation);
  };
  assertCurrent();
  return Object.freeze({
    taskId: parentTaskId,
    kind: originalSession.sourceKind,
    semanticRoot: originalSession.workspaceRoot,
    sourceExecutionRoot: originalSession.sourceExecutionRoot,
    execution,
    assertCurrent,
  });
}

/** Compatibility permits omitted host fields, never inconsistent supplied paths/leases/capabilities. */
export function assertScoutParentContext(
  source: ScoutParentSource,
  context: DelegateContext,
): void {
  source.assertCurrent();
  if (
    context.parentTaskId !== source.taskId ||
    filesystemPathKey(resolve(context.workspaceRoot)) !==
      filesystemPathKey(resolve(source.semanticRoot)) ||
    (context.sourceExecutionRoot !== undefined &&
      filesystemPathKey(resolve(context.sourceExecutionRoot)) !==
        filesystemPathKey(resolve(source.sourceExecutionRoot))) ||
    (context.execution !== undefined && context.execution !== source.execution) ||
    (context.sourceKind !== undefined && context.sourceKind !== source.kind) ||
    (context.huntExecutionRoot !== undefined &&
      context.huntExecutionRoot !== source.huntExecutionRoot)
  )
    throw new Error("委派请求与原宿主语义根、执行现场或租约不符");
  context.parentSignal?.throwIfAborted();
}
