import { HUNT_PROTOCOL_VERSION, initializeV12ResponseSchema } from "./protocol.js";
import { initializeSharedHuntResponseSchema } from "./protocol-initialization.js";
import {
  HUNT_ARTIFACT_METHODS,
  taskArtifactListParamsSchema,
  taskArtifactListResponseSchema,
  taskArtifactReadParamsSchema,
  taskArtifactReadResponseSchema,
} from "./hunt-artifact-protocol.js";
import type {
  TaskArtifactListParams,
  TaskArtifactListResponse,
  TaskArtifactReadParams,
  TaskArtifactReadResponse,
} from "./hunt-artifact-protocol.js";

export interface HuntArtifactConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** The actual daemon initialize result for this already initialized transport owner. */
  ready?: Promise<unknown>;
}
export interface HuntArtifactClient {
  list(params?: TaskArtifactListParams): Promise<TaskArtifactListResponse>;
  read(params: TaskArtifactReadParams): Promise<TaskArtifactReadResponse>;
}

class HuntArtifactInitializationError extends Error {
  readonly outcome = "not-sent" as const;
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "HuntArtifactInitializationError";
  }
}

/** Keep one connection and its original negotiation; never replay a query or fall back to FS. */
export function createHuntArtifactClient(connection: HuntArtifactConnection): HuntArtifactClient {
  let ready: Promise<void> | undefined;
  function initialized(): Promise<void> {
    ready ??= (async () => {
      let result: unknown;
      let usesSharedReady = false;
      try {
        const externalReady = connection.ready;
        usesSharedReady = externalReady !== undefined && externalReady !== null;
        result = await (externalReady ??
          connection.call("daemon/initialize", {
            protocolVersion: HUNT_PROTOCOL_VERSION,
          }));
      } catch (cause) {
        const unsupported =
          typeof cause === "object" &&
          cause !== null &&
          "code" in cause &&
          (cause.code === -32001 || cause.code === -32601);
        throw new HuntArtifactInitializationError(
          unsupported
            ? "保留工件查询需要协议0.12，请升级daemon/client后按原ID查询；未发送工件查询。"
            : "工件查询初始化未取得回执，未发送查询；请检查原连接失败原因。",
          cause,
        );
      }
      const schema = usesSharedReady
        ? initializeSharedHuntResponseSchema
        : initializeV12ResponseSchema;
      const parsed = schema.safeParse(result);
      if (!parsed.success)
        throw new HuntArtifactInitializationError(
          usesSharedReady
            ? "保留工件查询需要有效的0.12–0.14回执，请升级daemon/client后按原ID查询；未发送查询。"
            : "保留工件查询需要有效的0.12回执，请升级daemon/client后按原ID查询；未发送查询。",
          parsed.error,
        );
      if (
        !HUNT_ARTIFACT_METHODS.every((method) =>
          (parsed.data.capabilities as readonly string[]).includes(method),
        )
      )
        throw new HuntArtifactInitializationError(
          "后台没有原工件库存查询能力；请升级或检查daemon装配，未发送查询，原工件保持保留。",
        );
    })();
    return ready;
  }
  return {
    async list(params: TaskArtifactListParams = {}): Promise<TaskArtifactListResponse> {
      const input = taskArtifactListParamsSchema.parse(params);
      await initialized();
      return taskArtifactListResponseSchema.parse(
        await connection.call("task/artifactList", input),
      );
    },
    async read(params: TaskArtifactReadParams): Promise<TaskArtifactReadResponse> {
      const input = taskArtifactReadParamsSchema.parse(params);
      await initialized();
      return taskArtifactReadResponseSchema.parse(
        await connection.call("task/artifactRead", input),
      );
    },
  };
}
