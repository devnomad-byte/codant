import {
  skillsCatalogParamsSchema,
  skillsCatalogResponseSchema,
  skillsListParamsSchema,
  skillsListResponseSchema,
  skillsSetParamsSchema,
  skillsSetResponseSchema,
  skillsToggleParamsSchema,
  skillsToggleResponseSchema,
} from "./skills-protocol.js";
import type {
  SkillsCatalogParams,
  SkillsCatalogResponse,
  SkillsSetParams,
  SkillsSetResponse,
} from "./skills-protocol.js";

export interface SkillClientConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  isCurrent(): boolean;
  supported: boolean;
}

export interface SkillClient {
  catalog(params: SkillsCatalogParams): Promise<SkillsCatalogResponse>;
  set(params: SkillsSetParams): Promise<SkillsSetResponse>;
  legacyList(workspaceRoot: string): Promise<ReturnType<typeof skillsListResponseSchema.parse>>;
  legacyToggle(name: string, enabled: boolean): Promise<{ ok: boolean }>;
}

/** Capture one initialized transport owner; never replay a mutation with an unknown outcome. */
export function createSkillClient(connection: SkillClientConnection): SkillClient {
  function call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!connection.isCurrent()) throw new Error("技能请求连接已变化，请重新打开目录");
    if ((method === "skills/catalog" || method === "skills/set") && !connection.supported)
      throw new Error("完整技能管理需要协议0.7，请升级 daemon/client");
    return connection.call(method, params);
  }

  function read<T>(schema: { parse(value: unknown): T }, result: unknown): T {
    if (!connection.isCurrent()) throw new Error("技能请求连接已变化；原请求结果未知，请刷新");
    return schema.parse(result);
  }

  return {
    async catalog(params: SkillsCatalogParams): Promise<SkillsCatalogResponse> {
      return read(
        skillsCatalogResponseSchema,
        await call("skills/catalog", skillsCatalogParamsSchema.parse(params)),
      );
    },
    async set(params: SkillsSetParams): Promise<SkillsSetResponse> {
      return read(
        skillsSetResponseSchema,
        await call("skills/set", skillsSetParamsSchema.parse(params)),
      );
    },
    async legacyList(
      workspaceRoot: string,
    ): Promise<ReturnType<typeof skillsListResponseSchema.parse>> {
      return read(
        skillsListResponseSchema,
        await call("skills/list", skillsListParamsSchema.parse({ workspaceRoot })),
      );
    },
    async legacyToggle(name: string, enabled: boolean): Promise<{ ok: boolean }> {
      return read(
        skillsToggleResponseSchema,
        await call("skills/toggle", skillsToggleParamsSchema.parse({ name, enabled })),
      );
    },
  };
}
