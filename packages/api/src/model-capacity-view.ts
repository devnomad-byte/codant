import { randomUUID } from "node:crypto";
import type { ModelCapacitySnapshot } from "@codant/core/model";

import {
  modelCapacityResponseSchema,
  type ModelCapacityParams,
  type ModelCapacityResponse,
} from "./model-capacity-protocol.js";

/** One immutable source snapshot per connection. A new first page invalidates its old cursor. */
export class ModelCapacityPages {
  #current: { id: string; source: ModelCapacitySnapshot; wall: number } | undefined;
  constructor(private readonly instanceId: string) {}

  capture(source: ModelCapacitySnapshot): void {
    this.#current = { id: randomUUID(), source, wall: Date.now() };
  }

  page(params: ModelCapacityParams): ModelCapacityResponse {
    const current = this.#current;
    if (current === undefined) throw new Error("容量快照不存在，请重新查询第一页。");
    let offset = 0;
    if (params.cursor !== undefined) {
      const match = /^([a-f0-9-]{36}):(0|[1-9][0-9]*)$/u.exec(params.cursor);
      if (match?.[1] !== current.id) throw new Error("容量快照已改变，请重新查询第一页。");
      offset = Number(match[2]);
    }
    const { source } = current;
    const length = source.groups.length + source.requests.length;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > length)
      throw new Error("容量分页位置无效，请重新查询第一页。");
    // Display conversion only; scheduling and admission always retain the original monotonic time.
    const at = (mono: number | null): number | null => {
      if (mono === null) return null;
      const seconds = Math.ceil((current.wall + mono - source.observedMonoMs) / 1000);
      return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null;
    };
    const result: ModelCapacityResponse = {
      instanceId: this.instanceId,
      snapshotId: current.id,
      seq: source.seq,
      configRevision: source.configRevision,
      observedAt: Math.floor(current.wall / 1000),
      startupUntilAt: at(source.startupUntilMonoMs),
      status: source.status,
      totals: { groups: source.groups.length, requests: source.requests.length },
      bodies: { ...source.bodies },
      data: [],
      nextCursor: null,
    };
    for (; offset < length && result.data.length < params.limit; offset++) {
      const group = source.groups[offset];
      if (group !== undefined) {
        result.data.push({
          kind: "group",
          id: group.id,
          scope: group.scope,
          metadata: group.metadata,
          configuration: group.configuration === null ? null : { ...group.configuration },
          effectiveConcurrency: group.effectiveConcurrency,
          blockedReason: group.blockedReason,
          blockRevision: group.blockRevision,
          cooldown:
            group.cooldown === null
              ? null
              : {
                  reason: group.cooldown.reason,
                  phase: group.cooldown.phase,
                  notBeforeAt: at(group.cooldown.notBeforeMonoMs),
                  probeActive: group.cooldown.probeActive,
                },
          counts: { ...group.counts },
          window: {
            rpmUsed: group.window.rpmUsed,
            inputTokens: group.window.inputTokens,
            outputTokens: group.window.outputTokens,
            unknownRequests: group.window.unknownRequests,
            nextChangeAt: at(group.window.nextChangeMonoMs),
          },
        });
      } else {
        const request = source.requests[offset - source.groups.length];
        if (request === undefined) throw new Error("容量快照缺少原请求记录。");
        result.data.push({
          kind: "request",
          requestId: request.requestId,
          context: { ...request.context },
          groupIds: [...request.groupIds],
          phase: request.phase,
          deadlineAt: at(request.deadlineMonoMs),
          demand: request.demand,
        });
      }
      result.nextCursor = `${current.id}:${offset + 1}`;
      if (Buffer.byteLength(JSON.stringify(result)) > 48 * 1024) {
        result.data.pop();
        if (result.data.length === 0) throw new Error("容量单项超过协议帧上限。");
        break;
      }
    }
    result.nextCursor = offset < length ? `${current.id}:${offset}` : null;
    return modelCapacityResponseSchema.parse(result);
  }

  dispose(): void {
    this.#current = undefined;
  }
}
