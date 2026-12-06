import type { ModelTable, ProviderTable, ResolvedConfig } from "./config.js";
import { resolveModelEndpoint } from "./model-endpoint.js";
import { resolveModelBudgetContext } from "./model-budget-context.js";
import type { ModelBudgetScope } from "./token-budget.js";
import type { SearchPlanInput } from "../search/plan.js";
import type { BoundModel } from "./types.js";

/** Only construction; the original ModelClient must register its own capacity/search owners. */
export function constructModelBinding(
  config: ResolvedConfig,
  target: string,
  model: ModelTable,
  provider: ProviderTable,
  apiKey: string,
  budgetScope?: ModelBudgetScope,
): { bound: BoundModel; searchInput: SearchPlanInput } {
  const endpoint = resolveModelEndpoint(provider.base_url);
  const budget = resolveModelBudgetContext(model, endpoint.endpointClass);
  const searchInput: SearchPlanInput = structuredClone({
    wire: provider.type,
    provider: model.provider,
    baseUrl: endpoint.baseUrl,
    ...(config.webSearch !== undefined ? { webSearch: config.webSearch } : {}),
    ...(model.web_search !== undefined ? { modelWebSearch: model.web_search } : {}),
    ...(model.capabilities !== undefined ? { capabilities: model.capabilities } : {}),
  });
  const bound: BoundModel = Object.freeze({
    ...(budgetScope === undefined ? {} : { budgetScope }),
    capabilities: Object.freeze([...(model.capabilities ?? [])]),
    alias: target,
    provider: model.provider,
    wire: provider.type,
    baseUrl: endpoint.baseUrl,
    model: model.model,
    apiKey,
    retry: Object.freeze({
      maxRetries: provider.request_max_retries ?? 4,
      initialDelayMs: 500,
      maxDelayMs: 30_000,
    }),
    contextWindow: budget.contextWindow,
    ...(budget.maxOutputTokens !== undefined ? { maxOutputTokens: budget.maxOutputTokens } : {}),
    ...(model.chat_max_tokens_field === undefined
      ? {}
      : { chatMaxTokensField: model.chat_max_tokens_field }),
    contextBudget: budget.contextBudget,
    endpointClass: endpoint.endpointClass,
    inferenceLocation: endpoint.inferenceLocation,
    streamIdleTimeoutMs: provider.stream_idle_timeout_ms ?? 300_000,
    ...(endpoint.endpointClass === "loopback" ? { local: true } : {}),
  });
  return { bound, searchInput };
}
