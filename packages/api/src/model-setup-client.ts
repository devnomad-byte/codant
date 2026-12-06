import {
  MODEL_SETUP_FRAME_BYTES,
  modelSetupParamsSchema,
  modelSetupResponseSchema,
} from "./model-setup-protocol.js";
import type { ModelSetupParams, ModelSetupResponse } from "./model-setup-protocol.js";

export interface ModelSetupClientConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
  supported(): boolean;
  isNotSent?(error: unknown): boolean;
  rpcCode?(error: unknown): number | undefined;
}
export interface ModelSetupClient {
  readonly supported: boolean;
  request(params: ModelSetupParams): Promise<ModelSetupResponse>;
}
export class ModelSetupClientError extends Error {
  constructor(
    readonly kind: "not_sent" | "unknown" | "invalid_response",
    readonly ownerId: string | undefined,
    readonly draftId: string | undefined,
    readonly operationId: string | undefined,
  ) {
    super(
      kind === "not_sent"
        ? "模型设置请求未发送；请核实已协商的连接与输入。"
        : kind === "unknown"
          ? "原模型设置结果未确认；请按原草稿与操作ID查询，勿自动重发。"
          : "模型设置回执来源或内容无效；请查询原草稿，不要重发写操作。",
    );
    this.name = "ModelSetupClientError";
  }
}
// Keep the original rejected/resolved transport work without exposing echoed secrets in Error.cause.
const originalWork = new WeakMap<ModelSetupClientError, Promise<unknown>>();

/** Hosts call this with their actual request/response envelope, including its original RPC ID. */
export function assertModelSetupFrame(envelope: unknown): void {
  try {
    const json = JSON.stringify(envelope);
    if (
      json === undefined ||
      new TextEncoder().encode(json + "\n").byteLength > MODEL_SETUP_FRAME_BYTES
    )
      throw new Error("frame");
  } catch {
    throw new Error("模型设置帧无法编码或超过64KiB预算；未允许后续发送或回执。");
  }
}
function belongs(params: ModelSetupParams, result: ModelSetupResponse): boolean {
  if (params.action !== result.action) return false;
  if (params.action === "providers")
    return (
      result.action === "providers" &&
      (params.ownerId === undefined || params.ownerId === result.ownerId) &&
      result.providers.length <= (params.limit ?? 20) &&
      result.total >= result.providers.length &&
      (result.nextCursor === null || result.providers.length > 0)
    );
  if (params.action === "models")
    return (
      result.action === "models" &&
      params.ownerId === result.ownerId &&
      params.draftId === result.draftId &&
      params.discoveryOperationId === result.discoveryOperationId &&
      result.models.length <= (params.limit ?? 20) &&
      result.total >= result.models.length &&
      (result.nextCursor === null || result.models.length > 0)
    );
  if (!("snapshot" in result)) return false;
  const snapshot = result.snapshot;
  if (snapshot.ownerId !== params.ownerId || snapshot.draftId !== params.draftId) return false;
  if (params.action === "create") return true;
  if (params.action === "query")
    return (
      params.operationId === undefined || snapshot.operation?.operationId === params.operationId
    );
  return (
    snapshot.operation?.operationId === params.operationId &&
    snapshot.operation.action === params.action &&
    snapshot.revision >= params.expectedRevision &&
    (params.action !== "commit" ||
      snapshot.commit === null ||
      snapshot.commit.commitId === params.operationId)
  );
}

/** No retries, new socket, polling or persistence. Unknown writes retain their original IDs. */
export function createModelSetupClient(connection: ModelSetupClientConnection): ModelSetupClient {
  const notSent = (error: unknown): boolean =>
    connection.isNotSent?.(error) === true ||
    [-32601, -32602, -32030].some((code) => code === connection.rpcCode?.(error));
  return {
    get supported() {
      return connection.isCurrent() && connection.supported();
    },
    async request(input) {
      let params: ModelSetupParams;
      const error = (kind: ModelSetupClientError["kind"], original?: Promise<unknown>) => {
        const value = new ModelSetupClientError(
          kind,
          "ownerId" in input ? input.ownerId : undefined,
          "draftId" in input ? input.draftId : undefined,
          "operationId" in input ? input.operationId : undefined,
        );
        if (original !== undefined) originalWork.set(value, original);
        return value;
      };
      try {
        params = modelSetupParamsSchema.parse(input);
        // This bounds payloads only. The physical transport must guard its actual full envelope.
        assertModelSetupFrame(params);
      } catch {
        throw error("not_sent");
      }
      if (!connection.isCurrent() || !connection.supported()) throw error("not_sent");
      let original: Promise<unknown>;
      try {
        const timeoutMs =
          params.action === "discover"
            ? 90_000
            : params.action === "test" || params.action === "cancel"
              ? 240_000
              : 30_000;
        original = connection.call("model/setup", params, timeoutMs);
      } catch (reason) {
        throw error(notSent(reason) ? "not_sent" : "unknown");
      }
      let raw: unknown;
      try {
        raw = await original;
      } catch (reason) {
        throw error(notSent(reason) ? "not_sent" : "unknown", original);
      }
      if (!connection.isCurrent()) throw error("unknown", original);
      try {
        assertModelSetupFrame(raw);
        const result = modelSetupResponseSchema.parse(raw);
        if (!belongs(params, result)) throw new Error("identity");
        return result;
      } catch {
        throw error(
          ["providers", "models", "query"].includes(params.action) ? "invalid_response" : "unknown",
          original,
        );
      }
    },
  };
}
