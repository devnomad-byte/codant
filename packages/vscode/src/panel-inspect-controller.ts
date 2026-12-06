import { createWorkspaceDiffClient } from "@codant/api/workspace-diff-client";
import { WorkspaceDiffDecoder } from "@codant/api/workspace-diff-decoder";
import {
  taskStatusSchema,
  pheromoneTypeSchema,
  swarmMessageResponseSchema,
} from "@codant/api/protocol";
import type { WorkspaceDiffClient } from "@codant/api/workspace-diff-client";
import type { SessionWorkspaceDiffResponse } from "@codant/api/workspace-diff-protocol";
import type { PanelSwarm } from "./panel-types.js";
import { failedRead } from "./panel-scene.js";
import type { PanelCapture, PanelScene } from "./panel-scene.js";
import { BridgeCallError } from "./bridge-rpc-owner.js";

type DiffPage = Extract<SessionWorkspaceDiffResponse, { kind: "page" }>;
interface DiffOwner {
  readonly owner: PanelCapture;
  readonly client: WorkspaceDiffClient;
  readonly decoder: WorkspaceDiffDecoder;
  readonly path: string | null;
  page: DiffPage | undefined;
  close: Promise<void> | undefined;
  sealed: boolean;
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function string(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function decodeSwarm(value: unknown): Omit<PanelSwarm, "message"> {
  if (
    !object(value) ||
    !count(value.seq) ||
    !Array.isArray(value.ants) ||
    !Array.isArray(value.tasks) ||
    !Array.isArray(value.pheromones)
  )
    throw new Error("原蚁群快照结构无效。");
  const ants = value.ants.map((item) => {
    if (
      !object(item) ||
      !string(item.id) ||
      !string(item.caste) ||
      !string(item.status) ||
      !string(item.agentPath) ||
      !count(item.depth) ||
      !count(item.spawnedAt) ||
      !count(item.lastActiveAt) ||
      (item.detail !== undefined && typeof item.detail !== "string")
    )
      throw new Error("原蚁个体字段无效。");
    return {
      id: item.id,
      caste: item.caste,
      status: item.status,
      agentPath: item.agentPath,
      depth: item.depth,
      spawnedAt: item.spawnedAt,
      lastActiveAt: item.lastActiveAt,
      detail: item.detail ?? null,
    };
  });
  const tasks = value.tasks.map((item) => {
    if (
      !object(item) ||
      !string(item.id) ||
      typeof item.title !== "string" ||
      (item.claimedBy !== undefined && !string(item.claimedBy))
    )
      throw new Error("原任务字段无效。");
    return {
      id: item.id,
      title: item.title,
      status: taskStatusSchema.parse(item.status),
      claimedBy: item.claimedBy ?? null,
      lease: null,
    };
  });
  const pheromones = value.pheromones.map((item) => {
    if (
      !object(item) ||
      !string(item.taskId) ||
      typeof item.effective !== "number" ||
      !Number.isFinite(item.effective) ||
      !count(item.count)
    )
      throw new Error("原信息素字段无效。");
    return {
      taskId: item.taskId,
      type: pheromoneTypeSchema.parse(item.type),
      effective: item.effective,
      count: item.count,
    };
  });
  if (
    new Set(ants.map((item) => item.id)).size !== ants.length ||
    new Set(tasks.map((item) => item.id)).size !== tasks.length
  )
    throw new Error("原蚁群身份重复。");
  return { seq: value.seq, ants, tasks, pheromones };
}

/** Full inert diff bytes and real swarm facts use the original API transport only. */
export class PanelInspectController {
  #diff: DiffOwner | undefined;
  #diffPending = false;
  #diffWork: Promise<void> | undefined;
  #swarmPending = false;
  #swarmAgain = false;
  #swarmSubscribed: PanelCapture | undefined;
  #messagePending = false;
  #failure: unknown;
  constructor(private readonly scene: PanelScene) {}
  get failureCause(): unknown {
    return this.#failure;
  }
  diff(path: string | null, more = false): Promise<void> {
    if (this.#diffPending) return this.#diffWork ?? Promise.resolve();
    const work = this.#readDiff(path, more);
    this.#diffWork = work;
    return work;
  }
  async drainDiff(): Promise<void> {
    await this.#diffWork;
    await this.closeDiff();
  }
  async #readDiff(path: string | null, more: boolean): Promise<void> {
    const owner = this.scene.capture();
    if (owner.sessionId === null) return;
    this.#diffPending = true;
    let diff = this.#diff;
    try {
      if (!more) {
        await this.closeDiff();
        if (!this.scene.current(owner)) return;
        diff = {
          owner,
          path,
          page: undefined,
          close: undefined,
          sealed: false,
          decoder: new WorkspaceDiffDecoder(),
          client: createWorkspaceDiffClient({
            call: (method, params, timeout) => owner.client.call(method, params, timeout),
            isCurrent: () =>
              this.scene.client === owner.client &&
              owner.client.connected &&
              owner.client.generation === owner.generation,
            supported: owner.client.negotiated?.supportsWorkspaceDiff === true,
          }),
        };
        this.#diff = diff;
      }
      if (
        diff === undefined ||
        diff.sealed ||
        !this.scene.current(diff.owner) ||
        diff.close !== undefined ||
        (more && diff.page?.nextCursor === undefined)
      )
        return;
      const previous = diff.page;
      this.scene.patch({ diff: { ...this.scene.snapshot.diff, phase: "loading", error: null } });
      const page = await diff.client.query(
        more && previous !== undefined
          ? {
              kind: "page",
              sessionId: owner.sessionId,
              queryId: previous.queryId,
              version: previous.version,
              cursor: previous.nextCursor ?? "",
            }
          : { kind: "open", sessionId: owner.sessionId, ...(path === null ? {} : { path }) },
      );
      if (page.kind !== "page") throw new Error("原差异查询未取得页。");
      // Preserve acquired original query even if the view/scene changes during its response.
      diff.page = page;
      if (!this.scene.current(owner) || this.#diff !== diff) {
        await this.closeDiff();
        return;
      }
      const records = await diff.decoder.accept(page);
      if (!this.scene.current(owner) || this.#diff !== diff) return;
      const old = more ? this.scene.snapshot.diff.value : null;
      this.scene.patch({
        diff: {
          phase: "available",
          error: null,
          more: page.nextCursor !== undefined,
          value: {
            queryId: page.queryId,
            version: page.version,
            capturedAt: page.capturedAt,
            summary: page.summary,
            scope: diff.decoder.scope ?? null,
            hints: diff.decoder.conversionHints ?? null,
            records: [...(old?.records ?? []), ...records],
            finished: diff.decoder.finished,
          },
        },
      });
    } catch (cause) {
      this.#failure = cause;
      if (diff !== undefined) diff.sealed = true;
      if (this.scene.current(owner))
        this.scene.patch({
          diff: {
            ...failedRead(
              this.scene.snapshot.diff,
              "原差异页读取、解码或关闭未确认；原字节快照保留，只可关闭或明确刷新。",
            ),
            more: false,
          },
        });
    } finally {
      this.#diffPending = false;
    }
  }
  moreDiff(): Promise<void> {
    return this.diff(this.#diff?.path ?? null, true);
  }
  refreshDiff(): Promise<void> {
    return this.diff(this.#diff?.path ?? null);
  }
  closeDiff(): Promise<void> {
    const diff = this.#diff;
    if (diff === undefined) return Promise.resolve();
    if (diff.page === undefined) {
      if (this.#diffPending)
        return Promise.reject(new Error("原差异打开尚未取得句柄，请等待原回执。"));
      this.#diff = undefined;
      return Promise.resolve();
    }
    const page = diff.page;
    diff.close ??= (async () => {
      await diff.client.query({ kind: "close", sessionId: page.sessionId, queryId: page.queryId });
      if (this.#diff === diff) {
        this.#diff = undefined;
        if (this.scene.current(diff.owner))
          this.scene.patch({ diff: { ...this.scene.snapshot.diff, more: false } });
      }
    })();
    return diff.close;
  }
  diffRecord(index: number): { root: string; path: string } {
    const diff = this.#diff,
      value = this.scene.snapshot.diff.value;
    if (
      diff === undefined ||
      diff.sealed ||
      !this.scene.current(diff.owner) ||
      value === null ||
      value.scope === null
    )
      throw new Error("原差异现场未提供可打开的根。");
    const record = value.records.find((item) => item.record === index);
    if (record === undefined) throw new Error("所选原差异记录不存在。");
    return { root: value.scope.workspaceRoot, path: record.metadata.path };
  }
  swarmEvent(): void {
    if (this.#swarmPending) {
      this.#swarmAgain = true;
      return;
    }
    if (this.scene.snapshot.swarm.value !== null) void this.swarm();
  }
  async swarm(): Promise<void> {
    if (this.#swarmPending) {
      this.#swarmAgain = true;
      return;
    }
    const owner = this.scene.capture(false);
    this.#swarmPending = true;
    try {
      const value = decodeSwarm(await owner.client.call("swarm/snapshot", {}));
      if (!this.scene.current(owner)) return;
      const previous = this.scene.snapshot.swarm.value;
      this.scene.patch({
        swarm: {
          phase: "available",
          error: null,
          more: false,
          value: {
            ...value,
            message: previous?.message ?? { antId: null, text: "", phase: "idle", error: null },
          },
        },
      });
      const subscribed = this.#swarmSubscribed;
      if (
        subscribed === undefined ||
        subscribed.client !== owner.client ||
        subscribed.generation !== owner.generation
      ) {
        const receipt: unknown = await owner.client.call("swarm/subscribe", { fromSeq: value.seq });
        if (
          !object(receipt) ||
          receipt.subscribed !== true ||
          receipt.fromSeq !== value.seq ||
          !(receipt.replay === null || Array.isArray(receipt.replay))
        )
          throw new Error("原蚁群订阅回执无效。");
        if (!this.scene.current(owner)) return;
        this.#swarmSubscribed = owner;
        if (receipt.replay === null || receipt.replay.length > 0) this.#swarmAgain = true;
      }
    } catch (cause) {
      this.#failure = cause;
      if (this.scene.current(owner))
        this.scene.patch({
          swarm: failedRead(
            this.scene.snapshot.swarm,
            "原蚁群快照或订阅未确认；不虚构蚁世代与任务归属。",
          ),
        });
    } finally {
      this.#swarmPending = false;
      if (this.#swarmAgain && this.scene.current(owner)) {
        this.#swarmAgain = false;
        void this.swarm();
      }
    }
  }
  async message(antId: string, text: string): Promise<void> {
    const owner = this.scene.capture(false),
      previous = this.scene.snapshot.swarm.value;
    if (this.#messagePending || previous === null || !previous.ants.some((ant) => ant.id === antId))
      throw new Error("原蚁个体或消息归属不可用。");
    this.#messagePending = true;
    this.scene.patch({
      swarm: {
        ...this.scene.snapshot.swarm,
        value: { ...previous, message: { antId, text, phase: "sending", error: null } },
      },
    });
    try {
      swarmMessageResponseSchema.parse(
        await owner.client.call("swarm/message", { antId, content: text }),
      );
      if (!this.scene.current(owner)) return;
      const latest = this.scene.snapshot.swarm.value ?? previous;
      this.scene.patch({
        swarm: {
          ...this.scene.snapshot.swarm,
          value: { ...latest, message: { antId, text, phase: "accepted", error: null } },
        },
      });
    } catch (cause) {
      this.#failure = cause;
      if (this.scene.current(owner))
        this.scene.patch({
          swarm: {
            ...this.scene.snapshot.swarm,
            value: {
              ...(this.scene.snapshot.swarm.value ?? previous),
              message: {
                antId,
                text,
                phase:
                  cause instanceof BridgeCallError && cause.kind === "not_sent"
                    ? "failed"
                    : "unknown",
                error: "原消息未确认，保留全文；不会自动重发。",
              },
            },
          },
        });
    } finally {
      this.#messagePending = false;
    }
  }
}
