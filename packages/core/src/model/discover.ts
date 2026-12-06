import { authFilePath, resolveCredential } from "./auth.js";
import type { CredentialResolution } from "./auth.js";
import { classifyCredentialResolutionFailure } from "./credential-manager.js";
import { configFilePath, loadUserConfig, parseUserConfig } from "./config.js";
import type { ModelTable, ProviderTable, UserConfig } from "./config.js";
import type { ModelCapacityReference } from "./client.js";
import { resolveModelEndpoint } from "./model-endpoint.js";
import { resolveModelBudgetContext } from "./model-budget-context.js";
import type { ModelContextBudget } from "./model-budget-context.js";
import type { FetchLike } from "./http.js";
import { ConfigError } from "./types.js";
import { discoverModelIds, ModelDiscoveryFailure } from "./discover-service.js";
import type { ModelDiscoveryFailureReason } from "./discover-service.js";
import {
  readModelConfigText as readText,
  publishModelConfig as writeRaw,
  ModelConfigPublicationError,
} from "./config-publication.js";
export { discoverModelIds, ModelDiscoveryFailure } from "./discover-service.js";
export type { ModelDiscoveryFailureReason } from "./discover-service.js";

/** 旗舰优先（zcode modelOrder 精神）：自动设默认时优先主线对话模型。 */
const FLAGSHIP_ORDER: Readonly<Record<string, readonly string[]>> = {
  deepseek: ["deepseek-chat", "deepseek-flash", "deepseek-v4-pro"],
  bigmodel: ["glm-5.3", "glm-4.7", "glm-4.6"],
  zai: ["glm-5.3", "glm-4.7"],
  moonshot: ["kimi-k3", "kimi-k2"],
  minimax: ["minimax-m"],
};

export interface DiscoveredModel {
  readonly alias: string;
  readonly model: string;
  readonly contextWindow: number;
  readonly known: boolean;
  readonly source: "discovered";
  readonly availability: "server-visible";
  readonly contextBudget: ModelContextBudget;
}

export interface DiscoverReport {
  readonly provider: string;
  readonly status: "discovered" | "unchanged" | "empty" | "skipped" | "failed";
  readonly reason?: ModelDiscoveryFailureReason;
  readonly added: readonly DiscoveredModel[];
  readonly skippedNonChat: readonly string[];
}

const NON_CHAT_PATTERN = /embed|rerank|audio|tts|realtime|vision-ocr|image|whisper|bge-/i;

async function readRaw(path: string): Promise<{ raw: UserConfig; text: string }> {
  const text = await readText(path);
  return { raw: parseUserConfig(text, path), text };
}

/**
 * Explicit refresh may revisit configured models. Bootstrap only uses trusted configured
 * providers without model entries; built-in presence alone never authorizes a connection.
 * Only server-visible IDs are committed, without inferred windows or loaded capabilities.
 */
export async function discoverIntoConfig(
  options: {
    readonly configFile?: string;
    readonly authFile?: string;
    readonly fetchImpl?: FetchLike;
    readonly provider?: string;
    readonly bootstrap?: boolean;
    readonly signal?: AbortSignal;
    readonly withPublication?: (
      operation: () => Promise<DiscoverReport[]>,
    ) => Promise<DiscoverReport[]>;
    readonly credentialResolver?: (
      provider: string,
      apiKeyEnv?: string,
    ) => Promise<CredentialResolution>;
    readonly capacityResolver?: (
      provider: string,
      snapshot: ProviderTable,
    ) => Promise<ModelCapacityReference>;
  } = {},
): Promise<DiscoverReport[]> {
  if (options.capacityResolver === undefined) throw new ModelDiscoveryFailure("invalid");
  const configFile = options.configFile ?? configFilePath();
  const authFile = options.authFile ?? authFilePath();
  const initial = await readRaw(configFile);
  const config = await loadUserConfig(configFile);
  if ((await readText(configFile)) !== initial.text)
    throw new ConfigError("模型发现开始前用户配置已改变；请重试");
  if (options.signal?.aborted) throw new ModelDiscoveryFailure("unknown");
  const configured = new Set([
    ...Object.keys(initial.raw.providers ?? {}),
    ...Object.values(initial.raw.models ?? {}).map((model) => model.provider),
  ]);
  const selected = options.provider === undefined ? [...configured] : [options.provider];
  const reports = new Map<string, DiscoverReport>();
  const candidates = new Map<string, ModelTable>();
  for (const providerId of selected) {
    if (options.signal?.aborted) throw new ModelDiscoveryFailure("unknown");
    const provider = Object.hasOwn(config.providers, providerId)
      ? config.providers[providerId]
      : undefined;
    if (provider === undefined) {
      reports.set(providerId, {
        provider: providerId,
        status: "failed",
        reason: "invalid",
        added: [],
        skippedNonChat: [],
      });
      continue;
    }
    const hasModels = Object.values(config.models).some((model) => model.provider === providerId);
    if (options.bootstrap && (!configured.has(providerId) || hasModels)) {
      reports.set(providerId, {
        provider: providerId,
        status: "skipped",
        added: [],
        skippedNonChat: [],
      });
      continue;
    }
    let apiKey = "";
    try {
      if (provider.auth !== "none") {
        const credential =
          options.credentialResolver === undefined
            ? await resolveCredential(providerId, provider.api_key_env, authFile)
            : await options.credentialResolver(providerId, provider.api_key_env);
        if (credential.apiKey === undefined) throw new ModelDiscoveryFailure("auth");
        apiKey = credential.apiKey;
      }
    } catch (cause) {
      const reason =
        cause instanceof ModelDiscoveryFailure
          ? cause.reason
          : classifyCredentialResolutionFailure(cause);
      reports.set(providerId, {
        provider: providerId,
        status: "failed",
        reason,
        added: [],
        skippedNonChat: [],
      });
      if (reason !== "auth") {
        // An invalid or unconfirmed original credential operation admits no later IO or commit.
        return [...reports.values()].map((report): DiscoverReport =>
          report.added.length === 0 ? report : { ...report, status: "skipped", reason, added: [] },
        );
      }
      continue;
    }
    let ids: string[];
    try {
      const capacity = await options.capacityResolver(providerId, provider);
      ids = await discoverModelIds(providerId, provider, apiKey, options.fetchImpl, {
        capacity,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (cause) {
      if (cause instanceof ModelDiscoveryFailure && cause.streamUnconfirmed) throw cause;
      const reason = cause instanceof ModelDiscoveryFailure ? cause.reason : "unknown";
      reports.set(providerId, {
        provider: providerId,
        status: "failed",
        reason,
        added: [],
        skippedNonChat: [],
      });
      if (reason === "unknown") {
        // Unknown original cancellation/stream settlement admits no later request or config commit.
        return [...reports.values()].map((report): DiscoverReport =>
          report.added.length === 0
            ? report
            : { ...report, status: "skipped", reason: "unknown", added: [] },
        );
      }
      continue;
    }
    const endpoint = resolveModelEndpoint(provider.base_url);
    const added: DiscoveredModel[] = [],
      skipped: string[] = [];
    for (const id of ids) {
      if (NON_CHAT_PATTERN.test(id)) {
        skipped.push(id);
        continue;
      }
      const alias = providerId + "/" + id;
      if (Object.hasOwn(config.models, alias)) continue;
      const model: ModelTable = { provider: providerId, model: id, origin: "discovered" };
      const budget = resolveModelBudgetContext(model, endpoint.endpointClass);
      candidates.set(alias, model);
      added.push({
        alias,
        model: id,
        contextWindow: budget.contextWindow,
        known: false,
        source: "discovered",
        availability: "server-visible",
        contextBudget: budget.contextBudget,
      });
    }
    reports.set(providerId, {
      provider: providerId,
      status:
        added.length > 0
          ? "discovered"
          : ids.length === 0
            ? "empty"
            : skipped.length === ids.length
              ? "skipped"
              : "unchanged",
      added,
      skippedNonChat: skipped,
    });
  }
  if (![...reports.values()].some((report) => report.added.length > 0))
    return [...reports.values()];
  const publish = async (): Promise<DiscoverReport[]> => {
    if (options.signal?.aborted) throw new ModelDiscoveryFailure("unknown");
    // The network wait owns neither the current provider nor the current config image.
    const { raw, text } = await readRaw(configFile);
    const latestModels = { ...raw.models };
    let defaultCandidate: string | undefined;
    let changed = false;
    for (const report of reports.values()) {
      if (report.added.length === 0) continue;
      const providerUnchanged =
        JSON.stringify(raw.providers?.[report.provider]) ===
        JSON.stringify(initial.raw.providers?.[report.provider]);
      const stillConfigured =
        Object.hasOwn(raw.providers ?? {}, report.provider) ||
        Object.values(latestModels).some((model) => model.provider === report.provider);
      const hasLatestModels = Object.values(latestModels).some(
        (model) => model.provider === report.provider,
      );
      if (!providerUnchanged || (options.bootstrap && (!stillConfigured || hasLatestModels))) {
        reports.set(report.provider, {
          ...report,
          status: "skipped",
          reason: "invalid",
          added: [],
        });
        continue;
      }
      const added = report.added.filter((entry) => !Object.hasOwn(latestModels, entry.alias));
      for (const entry of added) {
        const candidate = candidates.get(entry.alias);
        if (candidate === undefined) throw new ConfigError("模型发现原候选身份不匹配；未提交");
        latestModels[entry.alias] = candidate;
      }
      if (added.length > 0) {
        changed = true;
        defaultCandidate ??= preferredAlias(report.provider, added);
      }
      reports.set(report.provider, {
        ...report,
        status: added.length > 0 ? "discovered" : "unchanged",
        added,
      });
    }
    if (!changed) return [...reports.values()];
    raw.models = latestModels;
    if (raw.default_model === undefined && defaultCandidate !== undefined)
      raw.default_model = defaultCandidate;
    try {
      await writeRaw(raw, configFile, text, options.signal, true);
    } catch (error) {
      if (
        error instanceof ModelConfigPublicationError &&
        !error.renameDispatched &&
        !error.lockUnconfirmed
      )
        throw error.cause;
      throw error;
    }
    return [...reports.values()];
  };
  return options.withPublication === undefined ? publish() : options.withPublication(publish);
}

function preferredAlias(provider: string, added: readonly DiscoveredModel[]): string | undefined {
  const order = FLAGSHIP_ORDER[provider];
  if (order === undefined) return added[0]?.alias;
  for (const prefix of order) {
    const match = added.find((entry) => entry.model.startsWith(prefix));
    if (match !== undefined) return match.alias;
  }
  return added[0]?.alias;
}

/** 设默认模型（codant model use）：校验存在后写回 config.toml。 */
export async function setDefaultModel(alias: string, configFile = configFilePath()): Promise<void> {
  const { raw, text } = await readRaw(configFile);
  if (!(alias in (raw.models ?? {}))) {
    throw new ConfigError(`模型 '${alias}' 不存在；可用别名见 codant model list`);
  }
  raw.default_model = alias;
  await writeRaw(raw, configFile, text);
}

/** Explicit user declaration only; changing the default shares this original config commit. */
export async function configureModelVision(
  alias: string,
  enabled: boolean,
  options: { configFile?: string; makeDefault?: boolean } = {},
): Promise<void> {
  if (
    typeof alias !== "string" ||
    alias.length === 0 ||
    typeof enabled !== "boolean" ||
    (options.makeDefault !== undefined && typeof options.makeDefault !== "boolean")
  )
    throw new ConfigError("图片能力设置需要有效模型别名和明确的布尔选择");
  const configFile = options.configFile ?? configFilePath();
  const { raw, text } = await readRaw(configFile);
  const model = Object.hasOwn(raw.models ?? {}, alias) ? raw.models?.[alias] : undefined;
  if (model === undefined)
    throw new ConfigError(`模型 '${alias}' 不存在；可用别名见 codant model list`);
  const capabilities = model.capabilities ?? [];
  if (enabled && !capabilities.includes("vision")) model.capabilities = [...capabilities, "vision"];
  else if (!enabled && capabilities.includes("vision"))
    model.capabilities = capabilities.filter((capability) => capability !== "vision");
  if (options.makeDefault === true) raw.default_model = alias;
  await writeRaw(raw, configFile, text);
}
