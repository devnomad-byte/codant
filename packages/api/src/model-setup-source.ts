import { resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  BUILTIN_PROVIDERS,
  modelTableSchema,
  parseUserConfig,
  providerTableSchema,
  readModelConfigText,
  resolveModelBudgetContext,
  resolveModelEndpoint,
} from "@codant/core/model";
import type {
  ModelClient,
  ModelTable,
  ProviderTable,
  ResolvedConfig,
  UserConfig,
} from "@codant/core/model";
import type {
  ModelSetupErrorCode,
  ModelSetupModel,
  ModelSetupParams,
  ModelSetupTarget,
} from "./model-setup-protocol.js";

export class ModelSetupRefusal extends Error {
  constructor(readonly code: ModelSetupErrorCode) {
    super("模型配置操作未完成；请查看原草稿状态，不要自动重发。");
  }
}
export interface ModelSetupSource {
  readonly config: ResolvedConfig;
  readonly raw: UserConfig;
  readonly text: string;
}
export interface ModelSetupConnection {
  readonly sourceProvider: string;
  readonly freshProvider: string;
  readonly provider: ProviderTable;
  readonly reuseAllowed: boolean;
  readonly target: ModelSetupTarget;
}

export async function readModelSetupSource(
  client: ModelClient,
  path: string,
): Promise<ModelSetupSource> {
  const source = resolve(path),
    text = await readModelConfigText(source);
  const config = await client.readHuntCheckConfig();
  if (resolve(config.configSource) !== source || (await readModelConfigText(source)) !== text)
    throw new ModelSetupRefusal("conflict");
  return { config, raw: parseUserConfig(text, source), text };
}

export function modelSetupProviderSource(
  source: ModelSetupSource,
  provider: string,
): "builtin" | "configured" {
  return Object.hasOwn(source.raw.providers ?? {}, provider) ||
    Object.values(source.raw.models ?? {}).some((model) => model.provider === provider) ||
    !Object.hasOwn(BUILTIN_PROVIDERS, provider)
    ? "configured"
    : "builtin";
}

export function createModelSetupConnection(
  source: ModelSetupSource,
  input: Extract<ModelSetupParams, { action: "create" }>,
): ModelSetupConnection {
  const choice = input.provider;
  const freshProvider = `codant-setup-${createHash("sha256").update(input.draftId).digest("hex").slice(0, 32)}`;
  const sourceProvider = choice.kind === "existing" ? choice.provider : freshProvider;
  const original =
    choice.kind === "existing"
      ? source.config.providers[sourceProvider]
      : { type: choice.wire, base_url: choice.baseUrl, auth: choice.auth };
  if (original === undefined) throw new ModelSetupRefusal("not_found");
  const provider = providerTableSchema.parse(original);
  provider.base_url = resolveModelEndpoint(provider.base_url).baseUrl;
  const kind =
    choice.kind === "custom" ? "custom" : modelSetupProviderSource(source, sourceProvider);
  return {
    sourceProvider,
    freshProvider,
    provider,
    reuseAllowed: choice.kind === "existing",
    target: {
      provider: sourceProvider,
      wire: provider.type,
      baseUrl: provider.base_url,
      auth: provider.auth ?? "credential",
      source: kind,
      configSource: source.config.configSource,
    },
  };
}

function origin(baseUrl: string): string {
  const url = new URL(resolveModelEndpoint(baseUrl).baseUrl);
  url.hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  return url.origin;
}

/** Only trusted source references can be copied into a fresh connection. */
export function newModelSetupProvider(
  source: ModelSetupSource,
  connection: ModelSetupConnection,
): ProviderTable {
  const { api_key_env, capacity_groups, ...provider } = connection.provider;
  void api_key_env;
  void capacity_groups;
  const sameOrigin = Object.values(source.config.providers).filter(
    (entry) => origin(entry.base_url) === origin(provider.base_url),
  );
  const explicit = sameOrigin.filter((entry) => entry.capacity_groups !== undefined);
  // The old config grammar cannot express a union of automatic origin and named groups.
  // Refuse this ambiguous new connection rather than silently weaken either admission.
  if (explicit.length !== 0 && explicit.length !== sameOrigin.length)
    throw new ModelSetupRefusal("model_source");
  const groups = [...new Set(explicit.flatMap((entry) => entry.capacity_groups ?? []))];
  if (groups.length > 16) throw new ModelSetupRefusal("resource_limit");
  return providerTableSchema.parse({
    ...provider,
    ...(groups.length ? { capacity_groups: groups } : {}),
  });
}

export interface ModelSetupTestCandidate {
  readonly model: ModelTable;
  readonly view: ModelSetupModel;
  readonly sourceAlias?: string;
}

export function createModelSetupTestCandidate(
  source: ModelSetupSource,
  connection: ModelSetupConnection,
  input: Extract<ModelSetupParams, { action: "test" }>,
  discovered: readonly string[],
): ModelSetupTestCandidate {
  const requested = input.model;
  const matches = Object.entries(source.config.models).filter(
    ([, model]) => model.provider === connection.sourceProvider && model.model === requested.id,
  );
  const alias = requested.sourceAlias ?? (matches.length === 1 ? matches[0]?.[0] : undefined);
  if (alias === undefined && matches.length > 1) throw new ModelSetupRefusal("model_source");
  const previous = alias === undefined ? undefined : source.config.models[alias];
  if (
    alias !== undefined &&
    (previous?.provider !== connection.sourceProvider || previous.model !== requested.id)
  )
    throw new ModelSetupRefusal("model_source");
  const model = modelTableSchema.parse({
    ...previous,
    provider: connection.sourceProvider,
    model: requested.id,
    origin: discovered.includes(requested.id) ? "discovered" : "manual",
    ...(requested.contextWindow === undefined ? {} : { context_window: requested.contextWindow }),
    ...(requested.maxOutputTokens === undefined
      ? {}
      : { max_output_tokens: requested.maxOutputTokens }),
    ...(requested.chatMaxTokensField === undefined
      ? {}
      : { chat_max_tokens_field: requested.chatMaxTokensField }),
    capabilities: ["streaming", "tool_use", "json_output", ...(input.vision ? ["vision"] : [])],
  });
  const budget = resolveModelBudgetContext(
    model,
    resolveModelEndpoint(connection.provider.base_url).endpointClass,
  );
  return {
    model,
    ...(alias === undefined ? {} : { sourceAlias: alias }),
    view: {
      id: model.model,
      ...(alias === undefined ? {} : { sourceAlias: alias }),
      contextWindow: budget.contextWindow,
      ...(budget.maxOutputTokens === undefined ? {} : { maxOutputTokens: budget.maxOutputTokens }),
      ...(model.chat_max_tokens_field === undefined
        ? {}
        : { chatMaxTokensField: model.chat_max_tokens_field }),
      vision: input.vision,
    },
  };
}
