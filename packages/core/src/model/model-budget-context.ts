import { ConfigError } from "./types.js";
import type { ModelTable } from "./config.js";
import type { ModelEndpointClass } from "./model-endpoint.js";

export type ModelContextBudgetSource = "configured" | "conservative-local" | "legacy-default";

export interface ModelContextBudget {
  readonly source: ModelContextBudgetSource;
  readonly serviceVerified: false;
}

export interface ResolvedModelBudget {
  readonly contextWindow: number;
  readonly maxOutputTokens?: number;
  readonly contextBudget: ModelContextBudget;
}

/** Product admission budget, not a guarantee of the service's effective context capacity. */
export function resolveModelBudgetContext(
  model: Pick<ModelTable, "context_window" | "max_output_tokens">,
  endpointClass: ModelEndpointClass,
): ResolvedModelBudget {
  const local = endpointClass === "loopback";
  const contextWindow = model.context_window ?? (local ? 4096 : 128_000);
  const output =
    model.max_output_tokens ?? (local ? Math.min(4096, Math.floor(contextWindow / 8)) : undefined);
  if (
    !Number.isSafeInteger(contextWindow) ||
    contextWindow < 1024 ||
    (output !== undefined && (!Number.isSafeInteger(output) || output < 1))
  )
    throw new ConfigError("模型请求预算无效；请检查上下文窗口和输出上限配置");
  return Object.freeze({
    contextWindow,
    ...(output === undefined ? {} : { maxOutputTokens: output }),
    contextBudget: Object.freeze({
      source:
        model.context_window !== undefined
          ? "configured"
          : local
            ? "conservative-local"
            : "legacy-default",
      serviceVerified: false,
    }),
  });
}
