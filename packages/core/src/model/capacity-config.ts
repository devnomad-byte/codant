import { z } from "zod";

import { resolveModelEndpoint } from "./model-endpoint.js";
import { ConfigError } from "./types.js";

const groupIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
  .refine((value) => !["constructor", "prototype", "__proto__"].includes(value));
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const capacityGroupsSchema = z
  .array(groupIdSchema)
  .min(1)
  .max(16)
  .refine((values) => new Set(values).size === values.length);

function realDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year = 0, month = 0, day = 0] = value.split("-").map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= (days[month - 1] ?? 0);
}

const sourceSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      value.trim().length > 0 &&
      ![...value].some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || (code >= 127 && code <= 159);
      }),
  );

const capacityGroupSchema = z
  .strictObject({
    scope: z.enum(["account", "product", "model"]),
    max_concurrency: positiveInteger.max(64),
    rpm: positiveInteger.optional(),
    tpm: positiveInteger.optional(),
    input_tpm: positiveInteger.optional(),
    output_tpm: positiveInteger.optional(),
    source_kind: z.enum(["user", "provider-doc", "provider-console"]),
    source: sourceSchema,
    observed_at: z.string().refine(realDate),
  })
  .superRefine((value, context) => {
    if (!/^(?:https?:|[a-z][a-z0-9+.-]*:(?!\s)|\/\/)/i.test(value.source.trim())) return;
    try {
      const url = new URL(value.source);
      const authority = value.source.slice(value.source.indexOf("://") + 3).split("/", 1)[0];
      if (
        !/^https?:\/\//i.test(value.source) ||
        !["http:", "https:"].includes(url.protocol) ||
        authority?.includes("@") ||
        url.username !== "" ||
        url.password !== "" ||
        url.search !== "" ||
        url.hash !== "" ||
        value.source.includes("?") ||
        value.source.includes("#") ||
        value.source.includes("\\") ||
        /\s/u.test(value.source)
      )
        throw new Error("invalid source");
    } catch {
      context.addIssue({
        code: "custom",
        path: ["source"],
        message: "来源须为无认证、查询或片段的HTTP(S)链接",
      });
    }
  });

export const modelCapacitySchema = z
  .strictObject({
    max_wait_ms: positiveInteger.min(1_000).max(3_600_000).default(120_000),
    max_pending: positiveInteger.max(1_024).default(128),
    max_pending_per_principal: positiveInteger.max(128).default(16),
    groups: z
      .preprocess(
        (value, context) => {
          // Zod record skips this raw key before its key schema; reject before it can vanish.
          if (typeof value === "object" && value !== null && Object.hasOwn(value, "__proto__"))
            context.addIssue({ code: "custom", message: "容量组ID不能为__proto__" });
          return value;
        },
        z
          .record(groupIdSchema, capacityGroupSchema)
          .refine((groups) => Object.keys(groups).length <= 128),
      )
      .default({}),
  })
  .superRefine((value, context) => {
    if (value.max_pending_per_principal > value.max_pending)
      context.addIssue({
        code: "custom",
        path: ["max_pending_per_principal"],
        message: "单主体等待上限不能超过总等待上限",
      });
  });

export type ModelCapacityConfig = z.infer<typeof modelCapacitySchema>;

export interface ResolvedCapacityGroup {
  readonly id: string;
  readonly scope: "account" | "product" | "model" | "endpoint";
  readonly maxConcurrency: number;
  readonly rpm?: number;
  readonly tpm?: number;
  readonly inputTpm?: number;
  readonly outputTpm?: number;
  readonly sourceKind: "user" | "provider-doc" | "provider-console" | "local-policy";
  readonly source?: string;
  readonly observedAt?: string;
}

export interface ResolvedModelCapacity {
  readonly maxWaitMs: number;
  readonly maxPending: number;
  readonly maxPendingPerPrincipal: number;
  readonly groups: Readonly<Record<string, ResolvedCapacityGroup>>;
  readonly providerGroups: Readonly<Record<string, readonly string[]>>;
  readonly modelGroups: Readonly<Record<string, readonly string[]>>;
  readonly mcpGroups?: Readonly<Record<string, readonly string[]>>;
}

interface CapacityProviderInput {
  readonly base_url: string;
  readonly capacity_groups?: readonly string[] | undefined;
}

interface CapacityModelInput {
  readonly provider: string;
  readonly capacity_groups?: readonly string[] | undefined;
}

/** Pure trusted-config resolution; no credentials, IO, timers or admission side effects. */
export function resolveCapacityConfig(
  config: ModelCapacityConfig | undefined,
  providers: Readonly<Record<string, CapacityProviderInput>>,
  models: Readonly<Record<string, CapacityModelInput>>,
  mcpServers: Readonly<Record<string, { readonly capacity_groups?: readonly string[] }>> = {},
): ResolvedModelCapacity {
  const parsed = modelCapacitySchema.safeParse(config ?? {});
  if (!parsed.success) throw new ConfigError("model_capacity配置非法；请检查字段、数值与来源");
  const value = parsed.data;
  const groups: Record<string, ResolvedCapacityGroup> = Object.create(null) as Record<
    string,
    ResolvedCapacityGroup
  >;
  const providerGroups: Record<string, readonly string[]> = Object.create(null) as Record<
    string,
    readonly string[]
  >;
  const modelGroups: Record<string, readonly string[]> = Object.create(null) as Record<
    string,
    readonly string[]
  >;
  const mcpGroups: Record<string, readonly string[]> = Object.create(null) as Record<
    string,
    readonly string[]
  >;
  for (const [name, group] of Object.entries(value.groups)) {
    const id = `user:${name}`;
    groups[id] = Object.freeze({
      id,
      scope: group.scope,
      maxConcurrency: group.max_concurrency,
      ...(group.rpm === undefined ? {} : { rpm: group.rpm }),
      ...(group.tpm === undefined ? {} : { tpm: group.tpm }),
      ...(group.input_tpm === undefined ? {} : { inputTpm: group.input_tpm }),
      ...(group.output_tpm === undefined ? {} : { outputTpm: group.output_tpm }),
      sourceKind: group.source_kind,
      source: group.source,
      observedAt: group.observed_at,
    });
  }
  const references = (ids: readonly string[] | undefined): string[] | undefined => {
    if (ids === undefined) return undefined;
    const valid = capacityGroupsSchema.safeParse(ids);
    if (!valid.success) throw new ConfigError("capacity_groups须为1至16个无重复的合法组ID");
    return valid.data.map((name) => {
      if (!Object.hasOwn(value.groups, name))
        throw new ConfigError("capacity_groups引用了未定义的容量组");
      return `user:${name}`;
    });
  };
  for (const [name, provider] of Object.entries(providers)) {
    let ids = references(provider.capacity_groups);
    if (ids === undefined) {
      const endpoint = new URL(resolveModelEndpoint(provider.base_url).baseUrl);
      endpoint.hostname = endpoint.hostname.toLowerCase().replace(/\.$/, "");
      const id = `origin:${endpoint.origin}`;
      if (id.length > 512) throw new ConfigError("容量默认origin身份超过长度上限");
      groups[id] ??= Object.freeze({
        id,
        scope: "endpoint",
        maxConcurrency: 4,
        sourceKind: "local-policy",
      });
      ids = [id];
    }
    providerGroups[name] = Object.freeze(ids);
  }
  for (const [name, model] of Object.entries(models)) {
    if (!Object.hasOwn(providerGroups, model.provider))
      throw new ConfigError("容量配置的模型引用了未知provider");
    const ids = [
      ...new Set([
        ...(providerGroups[model.provider] ?? []),
        ...(references(model.capacity_groups) ?? []),
      ]),
    ];
    if (ids.length > 16) throw new ConfigError("provider与model叠加后的容量组不能超过16个");
    modelGroups[name] = Object.freeze(ids);
  }
  if (Object.keys(groups).length > 128)
    throw new ConfigError("显式容量组与默认origin组总数不能超过128个");
  for (const [name, server] of Object.entries(mcpServers)) {
    const ids = references(server.capacity_groups);
    if (ids !== undefined) mcpGroups[name] = Object.freeze(ids);
  }
  return Object.freeze({
    maxWaitMs: value.max_wait_ms,
    maxPending: value.max_pending,
    maxPendingPerPrincipal: value.max_pending_per_principal,
    groups: Object.freeze(groups),
    providerGroups: Object.freeze(providerGroups),
    modelGroups: Object.freeze(modelGroups),
    mcpGroups: Object.freeze(mcpGroups),
  });
}
