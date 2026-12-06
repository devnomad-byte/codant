import { ActionResourceConflict } from "../bus/action-commands.js";
import type { ActionIdentity, ActionPermit } from "../bus/action-commands.js";
import type { PheromoneBus } from "../bus/bus.js";

/** Only vetted built-in checkers can wait for an action that has already acquired resources. */
export async function beginHuntCheckAction(options: {
  bus: PheromoneBus;
  taskId: string;
  identity: ActionIdentity;
  permit: ActionPermit;
  signal: AbortSignal;
  resourceWaitMs: number;
  verify: () => Promise<void>;
}): Promise<void> {
  const { bus, taskId, identity, permit, signal, resourceWaitMs, verify } = options;
  const deadline = performance.now() + resourceWaitMs;
  let conflict: ActionResourceConflict | undefined;
  for (;;) {
    signal.throwIfAborted();
    await verify();
    signal.throwIfAborted();
    if (conflict && performance.now() >= deadline) throw conflict;
    try {
      bus.beginAction(
        taskId,
        { ...identity, kind: "bash", resources: [{ kind: "global" }] },
        permit,
      );
      return;
    } catch (error) {
      if (!(error instanceof ActionResourceConflict)) throw error;
      conflict = error;
    }
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw conflict;
    await bus.waitForActionResource(conflict, signal, remaining);
  }
}
