import type { MemoryTaskSource } from "../context/memory-task-source-schema.js";
import { memoryTaskSourceSchema } from "../context/memory-task-source-schema.js";
import type { MemoryCandidate } from "./pipeline.js";
import type { MemoryTaskRead } from "./task-source.js";
import type { ChildMemoryTrace } from "./child-task-trace.js";
import type { MemoryJobControl } from "./scheduler.js";
import type { MemoryStore } from "./store.js";
import { projectScope } from "./store.js";
import { projectMemoryScopes } from "./project-scope.js";
import type { MemoryCommitControl } from "./commit-engine.js";
import { MemoryCommitDeferredError } from "./commit-engine.js";
import type { MemoryCommitSource } from "./commit-plan.js";
import { MemorySourceChangedError } from "./session-source.js";

/** Task provenance remains a separate source; the existing pipeline owns all card mutations. */
export async function processMemoryTask(
  input: MemoryTaskSource,
  job: MemoryJobControl,
  deps: {
    store: MemoryStore;
    read(): Promise<MemoryTaskRead>;
    verifyChild?: (
      source: MemoryTaskSource,
      trace: ChildMemoryTrace,
      signal?: AbortSignal,
    ) => Promise<boolean>;
    guard(): void;
    signal?: AbortSignal;
    extract(
      read: MemoryTaskRead,
      source: MemoryCommitSource,
      control: MemoryCommitControl,
    ): Promise<MemoryCandidate[] | undefined>;
    consolidate(
      candidates: readonly MemoryCandidate[],
      source: MemoryCommitSource,
      control: MemoryCommitControl,
    ): Promise<unknown>;
  },
): Promise<void> {
  const source = memoryTaskSourceSchema.parse(input);
  const exactScope = projectScope(source.workspaceRoot);
  const child = source.taskId !== source.rootTaskId;
  const availableScope = projectMemoryScopes(source.workspaceRoot)[0];
  const originalIdentity: MemoryCommitSource = {
    kind: "task",
    scope: exactScope,
    key: source.taskId,
    version: source.watermark,
  };
  const guard = (): void => {
    deps.guard();
    job.signal.throwIfAborted();
    job.assertCurrent();
    if (!deps.store.writeEnabled) throw new Error("记忆写入已关闭，Task水位未确认");
  };
  const sharedScope = async (read: MemoryTaskRead, target: string): Promise<boolean> => {
    if (projectMemoryScopes(source.workspaceRoot)[0] !== target) return false;
    if (!child) return read.sharedMemoryScope === target;
    const trace = read.childTrace;
    return (
      trace?.delegation.scope === target &&
      deps.verifyChild !== undefined &&
      (await deps.verifyChild(read.source, trace, deps.signal)) &&
      projectMemoryScopes(source.workspaceRoot)[0] === target
    );
  };
  const control = (watermark: string, targetScope: string): MemoryCommitControl => ({
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    assertCurrent: guard,
    verifySource: async () => {
      guard();
      const latest = await deps.read();
      if (latest.source.watermark !== watermark) throw new MemorySourceChangedError();
      if (targetScope !== exactScope && !(await sharedScope(latest, targetScope)))
        throw new Error("原Task共享项目范围已变化，未继续新的记忆操作");
      guard();
    },
  });
  guard();
  const original = child
    ? await deps.store.originalTaskPlan(originalIdentity)
    : ((await deps.store.pendingAutomatic(originalIdentity, availableScope))[0] ??
      (await deps.store.knownAutomatic(originalIdentity, availableScope)));
  if (original !== undefined) {
    await deps.store.commitAutomatic(
      original,
      control(original.source.version, original.source.scope),
    );
    guard();
    if (original.source.version !== source.watermark) throw new MemoryCommitDeferredError();
    job.recordWatermark?.(source.watermark);
    return;
  }
  const read = await deps.read();
  guard();
  if (read.source.watermark !== source.watermark) throw new MemorySourceChangedError();
  const targetScope =
    availableScope !== exactScope && (await sharedScope(read, availableScope))
      ? availableScope
      : exactScope;
  guard();
  const identity = { ...originalIdentity, scope: targetScope };
  const current = control(source.watermark, targetScope);
  const candidates = read.eligible ? await deps.extract(read, identity, current) : undefined;
  guard();
  if (candidates !== undefined && candidates.length > 0) {
    await deps.consolidate(candidates, identity, current);
  } else {
    const plan = await deps.store.prepareAutomatic(identity, [], deps.signal);
    await deps.store.commitAutomatic(plan, current);
  }
  guard();
  job.recordWatermark?.(source.watermark);
}
