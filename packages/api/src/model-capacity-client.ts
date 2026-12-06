import {
  modelCapacityChangedSchema,
  modelCapacityResponseSchema,
  modelCapacityProbeParamsSchema,
  modelCapacityProbeStatusParamsSchema,
  modelCapacityProbeResponseSchema,
  type ModelCapacityProbeParams,
  type ModelCapacityProbeResponse,
  type ModelCapacityResponse,
} from "./model-capacity-protocol.js";

export interface ModelCapacityConnection {
  /** Use the already negotiated, original connection; never initialize it again here. */
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  isCurrent(): boolean;
  readonly instanceId: string;
  readonly supported: boolean;
}
export type ModelCapacityState = Omit<ModelCapacityResponse, "data" | "nextCursor"> & {
  readonly data: ReadonlyArray<ModelCapacityResponse["data"][number]>;
};

/** One bounded read per consumer, with coherent pages and explicit unsupported/changed errors. */
export class ModelCapacityClient {
  #reading: Promise<ModelCapacityState> | undefined;
  constructor(private readonly connection: ModelCapacityConnection) {}

  /** The caller creates and displays operationId before this one-shot dispatch. Never replay. */
  async probe(params: ModelCapacityProbeParams): Promise<ModelCapacityProbeResponse> {
    const input = modelCapacityProbeParamsSchema.parse(params);
    const c = this.connection;
    if (!c.supported || !c.isCurrent() || input.instanceId !== c.instanceId)
      throw new Error("当前连接不能发送恢复探测，请重新查询容量；未发送请求。");
    try {
      const value = await c.call("model/capacityProbe", input);
      if (!c.isCurrent()) throw new Error("connection changed");
      const result = modelCapacityProbeResponseSchema.parse(value);
      if (result.instanceId !== input.instanceId || result.operationId !== input.operationId)
        throw new Error("operation changed");
      if (
        !("reason" in result) &&
        (result.alias !== input.alias ||
          result.groupId !== input.groupId ||
          result.configRevision !== input.configRevision ||
          result.blockRevision !== input.blockRevision)
      )
        throw new Error("probe selection changed");
      return result;
    } catch {
      return {
        instanceId: input.instanceId,
        operationId: input.operationId,
        status: "unknown",
        reason: "transport-unconfirmed",
      };
    }
  }

  async status(params: {
    instanceId: string;
    operationId: string;
  }): Promise<ModelCapacityProbeResponse> {
    const input = modelCapacityProbeStatusParamsSchema.parse(params),
      c = this.connection;
    if (!c.supported || !c.isCurrent()) throw new Error("当前连接不能查询容量探测，请重新连接。");
    const result = modelCapacityProbeResponseSchema.parse(
      await c.call("model/capacityProbeStatus", input),
    );
    if (
      !c.isCurrent() ||
      result.instanceId !== c.instanceId ||
      result.operationId !== input.operationId
    )
      throw new Error("容量探测结果连接或操作已改变，未采用结果。");
    return result;
  }

  read(): Promise<ModelCapacityState> {
    if (this.#reading !== undefined) return this.#reading;
    const reading = this.#read();
    this.#reading = reading;
    void reading.then(
      () => {
        if (this.#reading === reading) this.#reading = undefined;
      },
      () => {
        if (this.#reading === reading) this.#reading = undefined;
      },
    );
    return reading;
  }

  /** Notifications invalidate a view; they never trigger a poll or a model request. */
  changed(notification: unknown): string | undefined {
    if (!this.connection.isCurrent()) return undefined;
    const result = modelCapacityChangedSchema.safeParse(notification);
    return result.success && result.data.params.instanceId === this.connection.instanceId
      ? result.data.params.seq
      : undefined;
  }

  async #read(): Promise<ModelCapacityState> {
    const connection = this.connection;
    if (!connection.supported) throw new Error("当前 daemon 不支持共享容量查询，请升级后重试。");
    let first: ModelCapacityResponse | undefined;
    const rows: ModelCapacityResponse["data"] = [];
    const identities = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page <= 1216; page++) {
      if (!connection.isCurrent()) throw new Error("容量查询连接已改变，请刷新当前连接。");
      const raw = await connection.call("model/capacity", {
        limit: 20,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (!connection.isCurrent()) throw new Error("容量查询连接已改变，未采用旧结果。");
      const result = modelCapacityResponseSchema.parse(raw);
      if (result.instanceId !== connection.instanceId)
        throw new Error("容量结果来自另一 daemon，未采用旧结果。");
      first ??= result;
      const header = (value: ModelCapacityResponse) => {
        const { data, nextCursor, ...metadata } = value;
        void data;
        void nextCursor;
        return JSON.stringify(metadata);
      };
      if (header(result) !== header(first)) throw new Error("容量分页快照不一致，请重新查询。");
      for (const row of result.data) {
        const identity = row.kind === "group" ? `group:${row.id}` : `request:${row.requestId}`;
        if (identities.has(identity)) throw new Error("容量分页包含重复记录，未采用结果。");
        identities.add(identity);
        rows.push(row);
      }
      const total = first.totals.groups + first.totals.requests;
      if (rows.length > total) throw new Error("容量记录超过快照总数，未采用结果。");
      if (result.nextCursor === null) {
        if (
          rows.length !== total ||
          rows.filter((row) => row.kind === "group").length !== first.totals.groups
        )
          throw new Error("容量分页未完整返回，未采用部分结果。");
        const { data, nextCursor, ...metadata } = first;
        void data;
        void nextCursor;
        return Object.freeze({ ...metadata, data: Object.freeze(rows) });
      }
      if (result.data.length === 0 || cursors.has(result.nextCursor))
        throw new Error("容量分页没有前进，查询已停止。");
      cursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new Error("容量分页超过有界记录数，查询已停止。");
  }
}
