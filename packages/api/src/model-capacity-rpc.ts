import type { ModelClient, ModelCapacitySnapshot } from "@codant/core/model";
import type { Socket } from "node:net";
import type { SwarmDeps } from "./connection-types.js";
import type { ConnectionProtocol } from "./protocol-initialization.js";
import type { ModelCapacityOperations } from "./model-capacity-operations.js";
import {
  modelCapacityParamsSchema,
  modelCapacityProbeParamsSchema,
  modelCapacityProbeStatusParamsSchema,
  type ModelCapacityActivity,
} from "./model-capacity-protocol.js";
import { ModelCapacityPages } from "./model-capacity-view.js";

interface CapacityRequestOptions {
  readonly instanceId: string;
  readonly client: ModelClient;
  readonly operations?: ModelCapacityOperations;
  readonly enabled: () => boolean;
  readonly activitySession?: () => { sessionId: string; busy: boolean } | undefined;
  readonly captureAuthority: () => () => void;
  readonly run: (operation: () => Promise<void>, onFailure: (error: unknown) => void) => void;
  readonly send: (value: unknown) => boolean;
  readonly fail: (id: string, code: number, message: string) => void;
  readonly failOperation: (id: string, error: unknown) => void;
  readonly unavailable?: () => void;
}

/** Connection state owns only its query view and subscription, never a second model owner. */
export class ModelCapacityRequests {
  readonly #pages: ModelCapacityPages;
  #detach: (() => void) | undefined;
  #disposed = false;
  #activitySessionId: string | undefined;
  #activityGroups = new Set<string>();
  constructor(private readonly options: CapacityRequestOptions) {
    this.#pages = new ModelCapacityPages(options.instanceId);
  }

  onInitialized(): void {
    queueMicrotask(() => {
      try {
        this.observe();
      } catch {
        this.options.unavailable?.();
      }
    });
  }

  /** Original connection activation also reports current work before any manual capacity query. */
  observe(): void {
    const o = this.options;
    if (this.#disposed || !o.enabled() || this.#detach !== undefined) return;
    this.#detach = o.client.observeCapacity(() => this.#notify());
  }

  /** Re-project the current owner after an existing session has been attached. */
  refreshActivity(): void {
    try {
      this.observe();
      if (this.#detach !== undefined) this.#notify();
    } catch {
      this.options.unavailable?.();
    }
  }

  #notify(): void {
    const o = this.options;
    if (this.#disposed || !o.enabled()) return;
    const source = o.client.capacitySnapshot();
    // false is normal socket backpressure; the transport owns overflow/close disposal.
    o.send({
      jsonrpc: "2.0",
      method: "model/capacityChanged",
      params: {
        instanceId: o.instanceId,
        seq: source.seq,
        activity: this.#activity(source),
      },
    });
  }

  #activity(source: ModelCapacitySnapshot): ModelCapacityActivity | null {
    const session = this.options.activitySession?.();
    if (session?.sessionId !== this.#activitySessionId) {
      this.#activitySessionId = session?.sessionId;
      this.#activityGroups.clear();
    }
    if (session === undefined) return null;
    const base = { sessionId: session.sessionId, untilAt: null };
    if (!session.busy) {
      this.#activityGroups.clear();
      return { ...base, phase: "idle" };
    }
    const requests = source.requests.filter((row) => row.context.sessionId === session.sessionId);
    const queued = requests.filter((row) => row.phase === "queued");
    if (requests.length > 0)
      this.#activityGroups = new Set(requests.flatMap((row) => [...row.groupIds]));
    const groups = source.groups.filter((group) => this.#activityGroups.has(group.id));
    const taskIds = new Set(requests.map((row) => row.context.taskId));
    const taskId = taskIds.size === 1 ? [...taskIds][0] : undefined;
    const identity = { ...base, ...(taskId === undefined ? {} : { taskId }) };
    const blocked = groups.find((group) => group.blockedReason !== null);
    if (blocked?.blockedReason != null)
      return { ...identity, phase: "blocked", reason: blocked.blockedReason };
    if (queued.length > 0) {
      const cooldowns = new Map(groups.map((group) => [group.id, group.cooldown]));
      const { observedMonoMs } = source;
      const startup = Math.max(observedMonoMs, source.startupUntilMonoMs ?? observedMonoMs);
      let earliest: { at: number; reason: ModelCapacityActivity["reason"] } | undefined;
      // A request must pass all of its gates. Concurrent requests can become eligible separately.
      for (const request of queued) {
        let at = startup;
        let reason: ModelCapacityActivity["reason"];
        for (const id of request.groupIds) {
          const cooldown = cooldowns.get(id);
          if (cooldown?.phase !== "cooling") continue;
          const notBefore = cooldown.notBeforeMonoMs ?? Infinity;
          if (notBefore > at) {
            at = notBefore;
            reason = cooldown.reason;
          }
        }
        if (earliest === undefined || at < earliest.at) earliest = { at, reason };
      }
      const remaining = (earliest?.at ?? observedMonoMs) - observedMonoMs;
      const at = Math.ceil((Date.now() + remaining) / 1000);
      const untilAt = remaining > 0 && Number.isSafeInteger(at) && at >= 0 ? at : null;
      return earliest?.reason === undefined
        ? { ...identity, phase: "queued", untilAt }
        : { ...identity, phase: "cooling", reason: earliest.reason, untilAt };
    }
    return { ...identity, phase: requests.length > 0 ? "active" : "idle" };
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (!["model/capacity", "model/capacityProbe", "model/capacityProbeStatus"].includes(method))
      return false;
    const o = this.options;
    if (this.#disposed || !o.enabled()) o.fail(id, -32601, "Model capacity was not negotiated");
    else if (Buffer.byteLength(JSON.stringify(id)) > 4096)
      o.fail(id, -32600, "Capacity request id is too long");
    else if (method === "model/capacity") {
      const parsed = modelCapacityParamsSchema.safeParse(params);
      if (!parsed.success) o.fail(id, -32602, "Invalid params");
      else
        o.run(
          async () => {
            if (parsed.data.cursor === undefined) {
              this.observe();
              const source = await o.client.readCapacity();
              if (this.#disposed) return;
              this.#pages.capture(source);
            }
            if (!this.#disposed)
              o.send({ jsonrpc: "2.0", id, result: this.#pages.page(parsed.data) });
          },
          (error) => o.failOperation(id, error),
        );
    } else if (method === "model/capacityProbeStatus") {
      const parsed = modelCapacityProbeStatusParamsSchema.safeParse(params);
      if (!parsed.success) o.fail(id, -32602, "Invalid params");
      else
        o.send({
          jsonrpc: "2.0",
          id,
          result:
            parsed.data.instanceId !== o.instanceId
              ? {
                  instanceId: o.instanceId,
                  operationId: parsed.data.operationId,
                  status: "unknown",
                  reason: "instance-changed",
                }
              : (o.operations?.status(o.instanceId, parsed.data.operationId) ?? {
                  instanceId: o.instanceId,
                  operationId: parsed.data.operationId,
                  status: "unknown",
                  reason: "operation-not-found",
                }),
        });
    } else {
      const parsed = modelCapacityProbeParamsSchema.safeParse(params);
      if (!parsed.success) o.fail(id, -32602, "Invalid params");
      else if (parsed.data.instanceId !== o.instanceId)
        o.fail(id, -32003, "Daemon instance changed; no probe sent");
      else
        o.run(
          async () => {
            if (o.operations === undefined) throw new Error("原容量管理宿主不可用，未发送探测。");
            const result = await o.operations.start(parsed.data, o.captureAuthority());
            if (!this.#disposed) o.send({ jsonrpc: "2.0", id, result });
          },
          (error) => o.failOperation(id, error),
        );
    }
    return true;
  }

  dispose(): void {
    this.#disposed = true;
    this.#detach?.();
    this.#detach = undefined;
    this.#pages.dispose();
    this.#activityGroups.clear();
  }
}

/** Reuse the original connection authority and model owner for this feature's lifecycle. */
export function connectModelCapacity(
  socket: Socket,
  instanceId: string,
  swarm: SwarmDeps,
  protocol: ConnectionProtocol,
  ownerId: string,
  sessionId: () => string | undefined,
  io: Pick<CapacityRequestOptions, "run" | "send" | "fail" | "failOperation">,
): ModelCapacityRequests {
  const approvals = swarm.scoutRuntime?.approvals;
  const requests = new ModelCapacityRequests({
    ...io,
    instanceId,
    client: swarm.modelClient,
    ...(swarm.capacityOperations === undefined ? {} : { operations: swarm.capacityOperations }),
    enabled: () => protocol.initialized && protocol.modelCapacityEnabled,
    activitySession: () => {
      const current = sessionId();
      if (current === undefined) return undefined;
      try {
        const status = swarm.scoutRuntime?.sessions.status?.(current);
        return status === undefined ? undefined : { sessionId: current, busy: status.busy };
      } catch {
        // An exiting session no longer owns a display; keep the shared observer alive.
        return undefined;
      }
    },
    captureAuthority: () => {
      if (approvals === undefined || protocol.nonInteractive)
        throw new Error("恢复探测需要当前交互连接的明确请求。");
      return approvals.captureInteractiveOwnerCheck(ownerId);
    },
    unavailable: () => socket.destroy(new Error("容量状态订阅不可用，请重新连接。")),
  });
  socket.prependOnceListener("end", () => requests.dispose());
  socket.prependOnceListener("close", () => requests.dispose());
  return requests;
}
