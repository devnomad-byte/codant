import { BusError } from "@codant/core/bus";
import type { PheromoneBus } from "@codant/core/bus";

export type SubtaskParentOwner = {
  readonly controller: AbortController;
  readonly done?: Promise<unknown>;
  readonly returned?: boolean;
  readonly identity?: { agentId: string; generation?: number };
};
export type CapturedSubtaskParent = {
  identity: { agentId: string; generation: number };
  assertCurrent: () => void;
  signals: AbortSignal[];
  ancestors: readonly string[];
};

/** Only a known loss of the captured parent authority may be skipped by the queue. */
export class SubtaskParentRevoked extends Error {}

/** Admission and explicit retry share the same original controller/done/lease across every await. */
export function captureSubtaskParent(
  parentTaskId: string,
  signal: AbortSignal | undefined,
  deps: {
    bus: PheromoneBus;
    ownerOf: ((id: string) => SubtaskParentOwner | undefined) | undefined;
    assertOpen: () => void;
    closingParents: ReadonlySet<string>;
  },
): CapturedSubtaskParent {
  const original = new Map<
    string,
    {
      controller: AbortController;
      done: Promise<unknown>;
      identity: { agentId: string; generation: number };
    }
  >();
  let id: string | undefined = parentTaskId;
  while (id !== undefined) {
    const { task } = deps.bus.taskGet(id);
    const owner = deps.ownerOf?.(id);
    const identity = owner?.identity;
    if (owner?.done === undefined || identity?.generation === undefined)
      throw new SubtaskParentRevoked(`父任务 '${id}' 没有原物理owner/世代，不能开始新的子执行`);
    original.set(id, {
      controller: owner.controller,
      done: owner.done,
      identity: { agentId: identity.agentId, generation: identity.generation },
    });
    id = task.parentTaskId;
  }
  const assertCurrent = (): void => {
    deps.assertOpen();
    if (signal?.aborted) throw new SubtaskParentRevoked("原父提交已中断", { cause: signal.reason });
    for (const [id, owned] of original) {
      const owner = deps.ownerOf?.(id);
      if (
        deps.closingParents.has(id) ||
        owned.controller.signal.aborted ||
        owner?.controller !== owned.controller ||
        owner.done !== owned.done ||
        owner.identity?.agentId !== owned.identity.agentId ||
        owner.identity.generation !== owned.identity.generation
      )
        throw new SubtaskParentRevoked(`父任务 '${id}' 原执行已关闭或变化，不能开始新的子执行`);
      try {
        deps.bus.assertExecution(id, owned.identity.agentId, owned.identity.generation);
      } catch (error) {
        if (
          error instanceof BusError &&
          (error.code === "staleLease" || error.code === "invalidTaskState")
        )
          throw new SubtaskParentRevoked(`父任务 '${id}' 原执行权已失效`, { cause: error });
        throw error;
      }
    }
    if (signal?.aborted) throw new SubtaskParentRevoked("原父提交已中断", { cause: signal.reason });
  };
  assertCurrent();
  const identity = original.get(parentTaskId)?.identity;
  if (identity === undefined) throw new Error("父任务原身份未捕获");
  const signals = [...original.values()].map((owner) => owner.controller.signal);
  if (signal !== undefined) signals.push(signal);
  return {
    identity,
    assertCurrent,
    signals: [...new Set(signals)],
    ancestors: Object.freeze([...original.keys()]),
  };
}
