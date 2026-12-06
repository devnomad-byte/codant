import { createHash } from "node:crypto";

import { builtinBody } from "@codant/core/skills";
import type { DiscoveryResult, SkillsRuntimeConfig } from "@codant/core/skills";

import type {
  SkillCatalogItem,
  SkillCatalogRecord,
  SkillsCatalogResponse,
} from "./skills-protocol.js";

export const SKILL_CATALOG_PAGE_BYTES = 48 * 1024;

/** A single fresh owned discovery; retained only by the request that acquired it. */
export interface SkillCatalogSnapshot {
  readonly version: string;
  readonly configVersion: string;
  readonly globalEnabled: boolean;
  readonly complete: boolean;
  readonly namespaces: SkillsCatalogResponse["namespaces"];
  readonly data: readonly SkillCatalogItem[];
  readonly winners: readonly { name: string; recordId: string }[];
}

const hash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function projectSkillCatalog(
  discovery: DiscoveryResult,
  settings: {
    workspaceRoot: string;
    config: SkillsRuntimeConfig | undefined;
    configVersion: string;
    configuredDisabled: readonly string[];
    overrides: ReadonlyMap<string, boolean>;
  },
): SkillCatalogSnapshot {
  const effective = new Map(discovery.skills.map((skill) => [skill.name, skill]));
  const disabled = new Set(settings.config?.disabled ?? []);
  const configured = new Set(settings.configuredDisabled);
  const globalEnabled = settings.config?.enabled === true;
  const winners: { name: string; recordId: string }[] = [];
  const data: SkillCatalogItem[] = discovery.all.map((skill) => {
    const version = skill.source?.version;
    const sourceVersion =
      version === undefined
        ? undefined
        : {
            dev: version.dev.toString(),
            ino: version.ino.toString(),
            size: version.size.toString(),
            mtimeNs: version.mtimeNs.toString(),
            ctimeNs: version.ctimeNs.toString(),
            bytes: version.bytes,
            digest: version.digest,
          };
    const identity = {
      name: skill.name,
      scope: skill.scope,
      path: skill.bodyPath,
      sourceVersion: sourceVersion ?? hash(builtinBody(skill.name) ?? ""),
    };
    const recordId = hash(identity);
    const winner = effective.get(skill.name);
    const isWinner = winner === skill;
    if (isWinner) winners.push({ name: skill.name, recordId });
    const status: SkillCatalogRecord["status"] = isWinner
      ? globalEnabled && !disabled.has(skill.name)
        ? "active"
        : "disabled"
      : winner === undefined
        ? "unconfirmed"
        : "overridden";
    const override = settings.overrides.get(skill.name);
    return {
      kind: "skill",
      recordId,
      name: skill.name,
      scope: skill.scope,
      description: skill.description,
      allowImplicit: skill.allowImplicit,
      sourcePath: skill.bodyPath,
      status,
      enabled: status === "active",
      configuredDisabled: configured.has(skill.name),
      ...(override === undefined ? {} : { runtimeOverride: override }),
      ...(skill.shortDescription === undefined ? {} : { shortDescription: skill.shortDescription }),
      ...(skill.license === undefined ? {} : { license: skill.license }),
      ...(skill.compatibility === undefined ? {} : { compatibility: skill.compatibility }),
      ...(skill.metadata === undefined ? {} : { metadata: { ...skill.metadata } }),
      ...(skill.allowedTools === undefined ? {} : { allowedTools: skill.allowedTools }),
      ...(sourceVersion === undefined ? {} : { sourceVersion }),
      ...(skill.source === undefined ? {} : { resourceRoot: skill.source.skillRoot }),
    };
  });
  data.push(...discovery.diagnostics.map((item) => ({ kind: "diagnostic" as const, ...item })));
  if (data.length > 2048 || winners.length > 514) throw new Error("技能目录超过管理数量上限");
  const base = {
    configVersion: settings.configVersion,
    globalEnabled,
    complete: discovery.complete,
    namespaces: discovery.namespaces.map((item) => ({ ...item })),
    data,
  };
  return {
    ...base,
    winners,
    version: hash({ workspaceRoot: settings.workspaceRoot, config: settings.config, ...base }),
  };
}

export function pageSkillCatalog(
  snapshot: SkillCatalogSnapshot,
  cursor?: string,
  limit = 20,
): SkillsCatalogResponse {
  let offset = 0;
  if (cursor !== undefined) {
    const parsed = /^([a-f0-9]{64}):(\d{1,4})$/.exec(cursor);
    if (parsed === null || parsed[1] !== snapshot.version)
      throw new Error("技能目录已变化或游标无效，请刷新后继续查看");
    offset = Number(parsed[2]);
    if (offset > snapshot.data.length) throw new Error("技能目录游标超出范围，请刷新");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("技能分页数量无效");
  const base = {
    version: snapshot.version,
    configVersion: snapshot.configVersion,
    globalEnabled: snapshot.globalEnabled,
    complete: snapshot.complete,
    namespaces: snapshot.namespaces,
  };
  const data: SkillCatalogItem[] = [];
  let index = offset;
  while (index < snapshot.data.length && data.length < limit) {
    const candidate = {
      ...base,
      data: [...data, snapshot.data[index]!],
      ...(index + 1 < snapshot.data.length
        ? { nextCursor: `${snapshot.version}:${index + 1}` }
        : {}),
    };
    if (Buffer.byteLength(JSON.stringify(candidate)) > SKILL_CATALOG_PAGE_BYTES) {
      if (data.length === 0) throw new Error("单条技能详情超过传输预算，请缩小元数据或路径后刷新");
      break;
    }
    data.push(snapshot.data[index++]!);
  }
  const result = {
    ...base,
    data,
    ...(index < snapshot.data.length ? { nextCursor: `${snapshot.version}:${index}` } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(result)) > SKILL_CATALOG_PAGE_BYTES)
    throw new Error("技能目录页超过传输预算");
  return result;
}
