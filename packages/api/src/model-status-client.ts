import {
  modelListDetailedResponseSchema,
  modelListPageResponseSchema,
  modelListResponseSchema,
  type ModelListResponse,
} from "./model-list-protocol.js";

export interface ModelStatusConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  isCurrent(): boolean;
  rpcCode?(error: unknown): number | undefined;
}
export interface ModelStatusClient {
  list(): Promise<ModelListResponse>;
}

/** Read-only opt-in; only a definite old-server parameter rejection permits fallback. */
export function createModelStatusClient(connection: ModelStatusConnection): ModelStatusClient {
  const current = (): void => {
    if (!connection.isCurrent()) throw new Error("模型列表连接已改变，请重新连接。");
  };
  const legacy = async (): Promise<ModelListResponse> => {
    current();
    let value: unknown;
    try {
      value = await connection.call("model/list", { includeCredentialStatus: true });
    } catch (error) {
      if (!connection.isCurrent() || connection.rpcCode?.(error) !== -32602) throw error;
      value = await connection.call("model/list", {});
      current();
      return modelListResponseSchema.parse(value);
    }
    current();
    return modelListDetailedResponseSchema.parse(value);
  };
  return {
    async list() {
      const models: ModelListResponse["models"] = [];
      const aliases = new Set<string>();
      const encoder = new TextEncoder();
      let cursor: string | undefined;
      let revision: string | undefined;
      let total: number | undefined;
      let bytes = 2;
      for (;;) {
        current();
        let value: unknown;
        try {
          value = await connection.call("model/list", {
            includeCredentialStatus: true,
            paginate: true,
            ...(cursor === undefined ? {} : { cursor }),
          });
        } catch (error) {
          if (
            cursor === undefined &&
            connection.isCurrent() &&
            connection.rpcCode?.(error) === -32602
          )
            return legacy();
          throw error;
        }
        current();
        const page = modelListPageResponseSchema.parse(value);
        if (
          (revision !== undefined && revision !== page.revision) ||
          (total !== undefined && total !== page.total)
        )
          throw new Error("模型目录在读取期间变化，请重新读取列表。");
        revision = page.revision;
        total = page.total;
        for (const model of page.models) {
          if (aliases.has(model.alias)) throw new Error("模型分页包含重复别名，未采用不完整列表。");
          aliases.add(model.alias);
          bytes += encoder.encode(JSON.stringify(model)).byteLength + (models.length === 0 ? 0 : 1);
          if (bytes > 16 * 1024 * 1024 || models.length >= 16_384)
            throw new Error("模型列表超过读取预算，未采用不完整列表。");
          models.push(model);
        }
        if (page.nextCursor === null) {
          if (models.length !== total) throw new Error("模型分页条目数不完整，请重新读取列表。");
          return { models };
        }
        if (
          page.models.length === 0 ||
          models.length >= total ||
          page.nextCursor !== revision + ":" + String(models.length)
        )
          throw new Error("模型分页游标未前进，未采用不完整列表。");
        cursor = page.nextCursor;
      }
    },
  };
}
