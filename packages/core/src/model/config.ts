import { gitMetadataConfigSchema } from "../sandbox/git-metadata-policy.js";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { parse } from "smol-toml";
import { z } from "zod";

import { ConfigError, WIRES } from "./types.js";
import {
  McpConfigDiagnosticError,
  UserConfigParseError,
  UserConfigReadError,
} from "./config-errors.js";
import { DEFAULT_SHARED_TOKEN_BUDGET } from "./token-budget.js";
import { resolveModelEndpoint } from "./model-endpoint.js";
import {
  capacityGroupsSchema,
  modelCapacitySchema,
  resolveCapacityConfig,
} from "./capacity-config.js";
import type { ResolvedModelCapacity } from "./capacity-config.js";
import { mcpUserConfigSchema } from "../mcp/user-config.js";
import { isMcpConfigHintKey, MCP_CONFIG_HINTS } from "../mcp/config-diagnostic.js";
import { huntChecksSchema } from "./hunt-check-config.js";
import type { HuntCheckDefinition } from "./hunt-check-config.js";
import { kimiTimeWindowSchema } from "../search/kimi-input.js";
import { createNetworkPolicy } from "../sandbox/network-policy.js";
import {
  projectDocConfigSchema,
  projectDocFilenamesSchema,
} from "../context/project-doc-config.js";

export {
  McpConfigDiagnosticError,
  UserConfigParseError,
  UserConfigReadError,
} from "./config-errors.js";

/** 数据根（与 platform.runtimePaths 同一环境变量口径；config/auth 在根下而非 run/）。 */
export function codantHome(): string {
  return resolve(process.env.CODANT_DATA_DIR ?? `${homedir()}/.codant`);
}

export function configFilePath(): string {
  return resolve(process.env.CODANT_CONFIG_FILE ?? `${codantHome()}/config.toml`);
}

export const providerTableSchema = z.strictObject({
  type: z.enum(WIRES),
  base_url: z.string().min(1),
  api_key_env: z.string().min(1).optional(),
  /** Explicit none skips credentials; credential can override an anonymous builtin preset. */
  auth: z.enum(["none", "credential"]).optional(),
  request_max_retries: z.number().int().min(0).max(100).optional(),
  stream_idle_timeout_ms: z.number().int().min(1000).optional(),
  capacity_groups: capacityGroupsSchema.optional(),
});

export const CAPABILITY_VALUES = [
  "tool_use",
  "json_output",
  "streaming",
  "web_search",
  "vision",
  "vision_detail",
  "vision_original",
] as const;

export const modelTableSchema = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1),
  /** Provenance declaration only; legacy absence proves neither discovery nor manual origin. */
  origin: z.enum(["discovered", "manual"]).optional(),
  context_window: z.number().int().min(1024).optional(),
  max_output_tokens: z.number().int().min(1).optional(),
  chat_max_tokens_field: z.enum(["max_tokens", "max_completion_tokens"]).optional(),
  capabilities: z.array(z.enum(CAPABILITY_VALUES)).optional(),
  /** DDD18：模型级搜索开关（覆盖 [web_search] enabled）。 */
  web_search: z.boolean().optional(),
  capacity_groups: capacityGroupsSchema.optional(),
});

/** DDD18 §5.1：[web_search] 表——厂商原生搜索配置面（默认禁用）。 */
export const webSearchUserLocationSchema = z.strictObject({
  country: z.string().min(1).optional(),
  region: z.string().min(1).optional(),
  city: z.string().min(1).optional(),
  timezone: z.string().min(1).optional(),
});

export const WEB_SEARCH_MODES = ["auto", "hosted", "client", "off"] as const;
export const WEB_SEARCH_ENGINES = [
  "auto",
  "search_std",
  "search_pro",
  "search_pro_sogou",
  "search_pro_quark",
  "basic",
  "pro",
] as const;
export const WEB_SEARCH_RECENCIES = [
  "oneDay",
  "oneWeek",
  "oneMonth",
  "threeMonths",
  "oneYear",
  "noLimit",
] as const;

export const webSearchTableSchema = z.strictObject({
  enabled: z.boolean().default(false),
  mode: z.enum(WEB_SEARCH_MODES).default("auto"),
  engine: z.enum(WEB_SEARCH_ENGINES).default("auto"),
  /** Anthropic max_uses（默认8，单模型请求内搜索次数上限，不是费用上限）。 */
  max_uses: z.number().int().min(1).max(100).default(8),
  /** OpenAI search_context_size。 */
  context_size: z.enum(["low", "medium", "high"]).default("medium"),
  /** 智谱 count(1–50) / Kimi limit(1–20，plan严格校验)。 */
  count: z.number().int().min(1).max(50).default(5),
  /** 智谱 search_recency_filter。 */
  recency: z.enum(WEB_SEARCH_RECENCIES).default("noLimit"),
  /** 智谱 content_size。 */
  content_size: z.enum(["medium", "high"]).default("medium"),
  allowed_domains: z.array(z.string().min(1)).default([]),
  blocked_domains: z.array(z.string().min(1)).default([]),
  user_location: webSearchUserLocationSchema.optional(),
  /** Kimi Basic正文选择；Pro正文由chunks提供。 */
  include_content: z.boolean().default(false),
  /** Kimi Pro日期窗口（支持单边界与三种精度）。 */
  time_window: kimiTimeWindowSchema.optional(),
});

/** DDD21 §4.5：[scheduler] 表——蚁群调度引擎（全默认值）。 */
export const schedulerTableSchema = z.strictObject({
  enabled: z.boolean().default(true),
  max_parallel_ants: z.number().int().min(0).max(8).default(3),
  max_turns_per_subtask: z.number().int().min(5).max(100).default(20),
  threshold_persist: z.boolean().default(true),
  shared_token_budget: z
    .number()
    .int()
    .min(1)
    .max(1_000_000_000)
    .default(DEFAULT_SHARED_TOKEN_BUDGET),
});

/** DDD22 §4.4：[skills] 表——技能系统（全默认值）。 */
export const skillsTableSchema = z.strictObject({
  enabled: z.boolean().default(true),
  implicit: z.boolean().default(true),
  max_active: z.number().int().min(1).max(8).default(4),
  disabled: z.array(z.string().min(1)).default([]),
});

/** DDD23 §4.4：[mcp_servers.<名>]——与 Claude Code/codex 配置形状兼容。 */
export const mcpServerTableSchema = mcpUserConfigSchema;

/** DDD27 C：[sandbox.network]——沙箱网络代理（默认 off=现状）。 */
export const sandboxNetworkSchema = z
  .strictObject({
    mode: z.enum(["off", "proxy", "full"]).default("off"),
    allowed_domains: z.array(z.string().min(1).max(1024)).max(256).default([]),
    denied_domains: z.array(z.string().min(1).max(1024)).max(256).default([]),
  })
  .superRefine((value, context) => {
    try {
      createNetworkPolicy({
        mode: value.mode,
        allowedDomains: value.allowed_domains,
        deniedDomains: value.denied_domains,
      });
    } catch (error) {
      context.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "网络配置非法",
      });
    }
  });

export const userConfigSchema = z.strictObject({
  git: gitMetadataConfigSchema.optional(),
  project_root_markers: projectDocFilenamesSchema.optional(),
  project_doc_fallback_filenames: projectDocFilenamesSchema.optional(),
  hunt_checks: huntChecksSchema.optional(),
  providers: z.record(z.string().min(1), providerTableSchema).optional(),
  models: z.record(z.string().min(1), modelTableSchema).optional(),
  default_model: z.string().min(1).optional(),
  model_capacity: modelCapacitySchema.optional(),
  /** DDD13 D4：记忆管线模型配置（抽取/巩固用的别名，缺省用默认模型）。 */
  memory: z.strictObject({ extract_model: z.string().min(1).optional() }).optional(),
  /** DDD18：厂商原生网络检索。 */
  web_search: webSearchTableSchema.optional(),
  /** DDD21：蚁群调度引擎。 */
  scheduler: schedulerTableSchema.optional(),
  /** DDD22：技能系统。 */
  skills: skillsTableSchema.optional(),
  /** DDD23：MCP 服务器（键=服务器名）。 */
  mcp_servers: z
    .record(z.string().min(1).max(256), mcpServerTableSchema)
    .refine((value) => Object.keys(value).length <= 32)
    .optional(),
  /** DDD27：沙箱网络代理。 */
  sandbox: z.strictObject({ network: sandboxNetworkSchema.optional() }).optional(),
  /** DDD32 A：生命周期 hooks（形状在 hooks.ts normalizeHooks 宽容校验——正则/matcher 非法停用不崩）。 */
  hooks: z.record(z.string(), z.unknown()).optional(),
  /** DDD32 A：codex legacy notify 兼容（=turn_end 单命令）。 */
  notify: z.union([z.string(), z.array(z.string().min(1))]).optional(),
});

/** 项目层 schema：denylist 由 strictObject 天然实现——出现任何 providers/api_key/base_url 即拒。 */
export const projectConfigSchema = z.strictObject({
  castes: z.record(z.string().min(1), z.string().min(1)).optional(),
  /** Suggestions are never selected or trusted by the project. */
  hunt_check_suggestions: huntChecksSchema.optional(),
});

export type ProviderTable = z.infer<typeof providerTableSchema>;
export type ModelTable = z.infer<typeof modelTableSchema>;
export type UserConfig = z.infer<typeof userConfigSchema>;
export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export type WebSearchTable = z.infer<typeof webSearchTableSchema>;
export type SchedulerTable = z.infer<typeof schedulerTableSchema>;
export type SkillsTable = z.infer<typeof skillsTableSchema>;
export type McpServerTable = z.infer<typeof mcpServerTableSchema>;
export type SandboxNetwork = z.infer<typeof sandboxNetworkSchema>;

/** 内置预设（DDD 05 §4.1 + DDD18 §5.2）：密钥一律 env 名引用。 */
export const BUILTIN_PROVIDERS: Readonly<Record<string, ProviderTable>> = {
  deepseek: {
    type: "openai-chat-completions",
    base_url: "https://api.deepseek.com",
    api_key_env: "DEEPSEEK_API_KEY",
  },
  bigmodel: {
    type: "openai-chat-completions",
    base_url: "https://open.bigmodel.cn/api/paas/v4",
    api_key_env: "ZHIPU_API_KEY",
  },
  zai: {
    type: "openai-chat-completions",
    base_url: "https://api.z.ai/api/paas/v4",
    api_key_env: "ZAI_API_KEY",
  },
  moonshot: {
    type: "openai-chat-completions",
    base_url: "https://api.moonshot.ai/v1",
    api_key_env: "KIMI_API_KEY",
  },
  minimax: {
    type: "openai-chat-completions",
    base_url: "https://api.minimax.chat/v1",
    api_key_env: "MINIMAX_API_KEY",
  },
  openai: {
    type: "openai-responses",
    base_url: "https://api.openai.com/v1",
    api_key_env: "OPENAI_API_KEY",
  },
  anthropic: {
    type: "anthropic-messages",
    base_url: "https://api.anthropic.com",
    api_key_env: "ANTHROPIC_API_KEY",
  },
  // DDD32 C：本地模型（OpenAI 兼容；无鉴权——127.0.0.1 服务）
  ollama: {
    type: "openai-chat-completions",
    base_url: "http://127.0.0.1:11434/v1",
    auth: "none",
  },
  lmstudio: {
    type: "openai-chat-completions",
    base_url: "http://127.0.0.1:1234/v1",
    auth: "none",
  },
};

export interface ResolvedConfig {
  readonly gitMetadataReadFiles?: readonly string[];
  readonly configSource: string;
  readonly huntChecks?: readonly HuntCheckDefinition[];
  readonly projectDoc: z.infer<typeof projectDocConfigSchema>;
  readonly providers: Readonly<Record<string, ProviderTable>>;
  readonly models: Readonly<Record<string, ModelTable>>;
  readonly defaultModel?: string;
  /** Always supplied by loadUserConfig; optional for existing explicit library fixtures. */
  readonly modelCapacity?: ResolvedModelCapacity;
  /** DDD13 D4：记忆管线配置透传（[memory] extract_model）。 */
  readonly memory?: { readonly extract_model?: string };
  /** DDD18：[web_search] 表原样透传（能力解析在 search/plan.ts）。 */
  readonly webSearch?: WebSearchTable;
  /** DDD21：[scheduler] 表原样透传（调度引擎配置）。 */
  readonly scheduler?: SchedulerTable;
  /** DDD22：[skills] 表原样透传（技能系统配置）。 */
  readonly skills?: SkillsTable;
  /** DDD23：[mcp_servers] 表原样透传。 */
  readonly mcpServers?: Readonly<Record<string, McpServerTable>>;
  /** DDD27：[sandbox.network] 原样透传。 */
  readonly sandboxNetwork?: SandboxNetwork;
  /** DDD32 A：[hooks] 表+notify 兼容键原样透传（normalizeHooks 在 hooks.ts）。 */
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly notify?: string | readonly string[];
}

function mergeProviders(user: UserConfig): Record<string, ProviderTable> {
  const merged: Record<string, ProviderTable> = {};
  for (const [id, preset] of Object.entries(BUILTIN_PROVIDERS)) merged[id] = { ...preset };
  for (const [id, patch] of Object.entries(user.providers ?? {})) {
    const base = merged[id];
    const changedAnonymousPreset =
      base?.auth === "none" &&
      (resolveModelEndpoint(base.base_url).baseUrl !==
        resolveModelEndpoint(patch.base_url).baseUrl ||
        (patch.api_key_env !== undefined && patch.api_key_env !== base.api_key_env));
    merged[id] = {
      ...base,
      ...patch,
      ...(changedAnonymousPreset && patch.auth === undefined ? { auth: "credential" } : {}),
    };
  }
  for (const [id, provider] of Object.entries(merged)) {
    const endpoint = resolveModelEndpoint(provider.base_url);
    merged[id] = { ...provider, base_url: endpoint.baseUrl };
  }
  return merged;
}

function readToml(path: string, label: string): Promise<string> {
  return readFile(path, "utf8").catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw new ConfigError(`无法读取${label} ${path}；请检查文件权限和路径`);
  });
}

export function parseUserConfig(text: string, path: string): UserConfig {
  let raw: unknown = {};
  if (text.trim().length > 0) {
    try {
      raw = parse(text);
    } catch {
      throw new ConfigError(`config.toml 语法错误（${path}）；请检查 TOML 语法`);
    }
  }
  const parsed = userConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const timeWindowIssue = issue?.path[0] === "web_search" && issue.path[1] === "time_window";
    const field = timeWindowIssue
      ? "web_search.time_window"
      : issue?.code === "unrecognized_keys"
        ? issue.keys.join(", ")
        : issue?.path.join(".");
    const mcpHintKey =
      issue?.code === "custom" &&
      issue.path.length === 2 &&
      issue.path[0] === "mcp_servers" &&
      typeof issue.path[1] === "string" &&
      isMcpConfigHintKey(issue.message)
        ? issue.message
        : undefined;
    const mcpHint = mcpHintKey === undefined ? "" : `；${MCP_CONFIG_HINTS[mcpHintKey]}`;
    const hint = timeWindowIssue
      ? "；time_window仅接受start/end，使用真实日历YYYY、YYYY-MM或YYYY-MM-DD，按周期第一天比较，start不能晚于end"
      : issue?.code === "custom" && issue.path[0] === "sandbox" && issue.path[1] === "network"
        ? `；${issue.message}`
        : mcpHint;
    const message = `config.toml 校验失败（${path}）: ${field ?? "未知字段"}（${issue?.code ?? "类型错误"}）${hint}`;
    if (mcpHintKey !== undefined) throw new McpConfigDiagnosticError(message, mcpHintKey);
    throw new ConfigError(message);
  }
  const providers = mergeProviders(parsed.data);
  const models = parsed.data.models ?? {};
  for (const [alias, model] of Object.entries(models)) {
    if (!(model.provider in providers)) {
      throw new ConfigError(
        `config.toml（${path}）模型 '${alias}' 引用了未知的 provider '${model.provider}'`,
      );
    }
    if (
      model.chat_max_tokens_field !== undefined &&
      providers[model.provider]?.type !== "openai-chat-completions"
    ) {
      throw new ConfigError(
        `config.toml（${path}）模型 '${alias}' 的 chat_max_tokens_field 仅适用于 openai-chat-completions；请移除该字段或选择已确认支持 Chat 的 provider`,
      );
    }
  }
  const defaultModel = parsed.data.default_model;
  if (defaultModel !== undefined && !(defaultModel in models)) {
    throw new ConfigError(
      `config.toml（${path}）default_model '${defaultModel}' 未在 models 表中定义`,
    );
  }
  resolveCapacityConfig(parsed.data.model_capacity, providers, models, parsed.data.mcp_servers);
  return parsed.data;
}

export async function loadUserConfig(path = configFilePath()): Promise<ResolvedConfig> {
  const configSource = resolve(path);
  let text: string;
  try {
    text = await readToml(configSource, "用户配置");
  } catch (error) {
    if (error instanceof ConfigError) throw new UserConfigReadError(error.message);
    throw error;
  }
  let user: UserConfig;
  try {
    user = parseUserConfig(text, configSource);
  } catch (error) {
    if (error instanceof McpConfigDiagnosticError) throw error;
    if (error instanceof ConfigError) throw new UserConfigParseError(error.message);
    throw error;
  }
  const defaultModel = user.default_model;
  const extractModel = user.memory?.extract_model;
  const providers = mergeProviders(user);
  const models = user.models ?? {};
  return {
    configSource,
    ...(user.hunt_checks !== undefined ? { huntChecks: user.hunt_checks } : {}),
    providers,
    models,
    modelCapacity: resolveCapacityConfig(user.model_capacity, providers, models, user.mcp_servers),
    projectDoc: projectDocConfigSchema.parse({
      rootMarkers: user.project_root_markers,
      fallbackFilenames: user.project_doc_fallback_filenames,
    }),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(extractModel !== undefined ? { memory: { extract_model: extractModel } } : {}),
    ...(user.web_search !== undefined ? { webSearch: user.web_search } : {}),
    ...(user.scheduler !== undefined ? { scheduler: user.scheduler } : {}),
    ...(user.skills !== undefined ? { skills: user.skills } : {}),
    ...(user.mcp_servers !== undefined ? { mcpServers: user.mcp_servers } : {}),
    ...(user.sandbox?.network !== undefined ? { sandboxNetwork: user.sandbox.network } : {}),
    ...(user.git === undefined ? {} : { gitMetadataReadFiles: user.git.metadata_read_files }),
    ...(user.hooks !== undefined ? { hooks: user.hooks } : {}),
    ...(user.notify !== undefined ? { notify: user.notify } : {}),
  };
}

export async function loadProjectConfig(path: string): Promise<ProjectConfig> {
  const text = await readToml(path, "项目配置");
  if (text.trim().length === 0) return {};
  let raw: unknown;
  try {
    raw = parse(text);
  } catch {
    throw new ConfigError(`codant.toml 语法错误（${path}）；请检查 TOML 语法`);
  }
  const parsed = projectConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const key = parsed.error.issues[0]?.path.join(".");
    throw new ConfigError(
      `项目配置不能改变模型出口：不允许的字段 '${key ?? "未知"}'（codant.toml 仅允许蚁种映射及检查建议；建议不能授予执行权）`,
    );
  }
  return parsed.data;
}
