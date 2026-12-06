/**
 * 厂商原生搜索能力解析（DDD18 §5.3）：纯函数——wire×provider×配置 → 接入计划。
 * 两条形态：hosted（模型侧触发、厂商服务端执行）与 client-kimi（我方工具、
 * Kimi 搜索 REST 做引擎）。新增厂商只改本文件与对应适配器。
 */
import { BIGMODEL_SEARCH_PROMPT, ModelFailure, ZAI_SEARCH_PROMPT } from "../model/types.js";
import type {
  HostedToolSpec,
  ToolSpec,
  WebSearchHostedSettings,
  WireType,
} from "../model/types.js";
import type { WebSearchTable } from "../model/config.js";
import { validateKimiSearchSettings } from "./kimi-input.js";
import type { KimiTimeWindow } from "./kimi-input.js";

export type SearchPlan =
  | { readonly mode: "hosted"; readonly tool: HostedToolSpec }
  | {
      readonly mode: "client-kimi";
      readonly tool: ToolSpec;
      readonly tier: "basic" | "pro";
      readonly limit: number;
      readonly includeContent: boolean;
      readonly sites?: readonly string[];
      readonly timeWindow?: KimiTimeWindow;
    }
  | { readonly mode: "none"; readonly reason: string };

/** [web_search] 全字段默认值（表缺失/模型级开关单独开启时使用；与 zod default 一致）。 */
export const DEFAULT_WEB_SEARCH: WebSearchTable = {
  enabled: false,
  mode: "auto",
  engine: "auto",
  max_uses: 8,
  context_size: "medium",
  count: 5,
  recency: "noLimit",
  content_size: "medium",
  allowed_domains: [],
  blocked_domains: [],
  include_content: false,
};

/** Kimi client 工具（DDD18 §6.4）：普通函数工具，执行走 search/kimi.ts。 */
export const KIMI_SEARCH_TOOL: ToolSpec = {
  name: "web_search",
  description:
    "联网搜索最新信息（Kimi 搜索引擎）。返回标题、URL、摘要列表，适合查时效性问题、新版本文档、新闻。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索关键词" },
      count: {
        type: "integer",
        minimum: 1,
        maximum: 20,
        description: "结果条数1–20；不填采用当前配置",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

type SearchVendor = "openai" | "anthropic" | "zhipu" | "zai" | "kimi";

const NATIVE_SEARCH_ENDPOINTS = new Map<
  string,
  { readonly vendor: SearchVendor; readonly wire: WireType; readonly paths: readonly string[] }
>([
  ["api.openai.com", { vendor: "openai", wire: "openai-responses", paths: ["/v1"] }],
  ["api.anthropic.com", { vendor: "anthropic", wire: "anthropic-messages", paths: ["", "/v1"] }],
  [
    "open.bigmodel.cn",
    { vendor: "zhipu", wire: "openai-chat-completions", paths: ["/api/paas/v4"] },
  ],
  ["api.z.ai", { vendor: "zai", wire: "openai-chat-completions", paths: ["/api/paas/v4"] }],
  ["api.moonshot.ai", { vendor: "kimi", wire: "openai-chat-completions", paths: ["/v1"] }],
  ["api.moonshot.cn", { vendor: "kimi", wire: "openai-chat-completions", paths: ["/v1"] }],
]);

/** 方言来自原生端点或明确兼容能力，不能由名称/URL子串/普通问答推定。 */
function detectVendor(input: SearchPlanInput): SearchVendor {
  let url: URL;
  try {
    url = new URL(input.baseUrl);
  } catch {
    throw new ModelFailure("INVALID", "[web_search] 模型 base_url 非法；请配置有效的HTTP(S)端点");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    url.href.includes("?") ||
    url.href.includes("#")
  ) {
    throw new ModelFailure(
      "INVALID",
      "[web_search] base_url须为HTTP(S)端点，且不能包含用户信息、查询参数或片段",
    );
  }
  const native = NATIVE_SEARCH_ENDPOINTS.get(url.hostname.replace(/\.$/, ""));
  if (native !== undefined) {
    if (
      url.protocol !== "https:" ||
      url.port !== "" ||
      input.wire !== native.wire ||
      !native.paths.includes(url.pathname.replace(/\/+$/, ""))
    ) {
      throw new ModelFailure(
        "INVALID",
        `[web_search] 原生端点与协议或路径不匹配；${native.vendor}须使用HTTPS默认端口、${native.wire}及对应官方base_url`,
      );
    }
    return native.vendor;
  }
  if (input.capabilities?.includes("web_search") === true) {
    if (input.wire === "openai-responses") return "openai";
    if (input.wire === "anthropic-messages") return "anthropic";
  }
  throw new ModelFailure(
    "INVALID",
    "[web_search] 无法确认端点的搜索兼容能力；请使用受支持的官方端点，或为兼容Responses/Messages模型显式声明capabilities包含web_search；未知Chat端点不支持原生搜索",
  );
}

export interface SearchPlanInput {
  readonly wire: WireType;
  readonly provider: string;
  readonly baseUrl: string;
  readonly webSearch?: WebSearchTable;
  /** 模型级 [models.*].web_search（覆盖全局 enabled）。 */
  readonly modelWebSearch?: boolean;
  /** 显式能力不含web_search时拒绝启用；缺省未知，仅原生端点可自动识别。 */
  readonly capabilities?: readonly string[];
}

export function resolveSearchPlan(input: SearchPlanInput): SearchPlan {
  const cfg = input.webSearch ?? DEFAULT_WEB_SEARCH;
  const enabled = input.modelWebSearch ?? cfg.enabled;
  if (!enabled) {
    return { mode: "none", reason: "未启用 [web_search]（config.toml）" };
  }
  if (cfg.mode === "off") {
    return { mode: "none", reason: "[web_search] mode=off" };
  }
  if (input.capabilities !== undefined && !input.capabilities.includes("web_search")) {
    throw new ModelFailure(
      "INVALID",
      "[web_search] 已启用，但模型capabilities未包含web_search；请关闭搜索或选用明确支持搜索的模型",
    );
  }
  const vendor = detectVendor(input);
  const hosted = vendor !== "kimi";
  if (cfg.mode === "hosted" && !hosted) {
    throw new ModelFailure(
      "INVALID",
      "[web_search] Kimi仅支持client形态；请将mode改为auto/client或关闭搜索",
    );
  }
  if (cfg.mode === "client" && hosted) {
    throw new ModelFailure(
      "INVALID",
      `[web_search] ${vendor}仅支持hosted形态；请将mode改为auto/hosted或关闭搜索`,
    );
  }
  const engine = resolveEngine(vendor, cfg.engine);
  if (hosted) {
    if (cfg.include_content === true || cfg.time_window !== undefined) {
      throw new ModelFailure(
        "INVALID",
        "[web_search] include_content/time_window仅适用于Kimi；当前厂商无法执行这些条件",
      );
    }
    return { mode: "hosted", tool: hostedTool(vendor, engine, cfg) };
  }
  const tier = engine === "pro" ? "pro" : "basic";
  if (!Number.isInteger(cfg.count) || cfg.count < 1 || cfg.count > 20) {
    throw new ModelFailure("INVALID", "[web_search] Kimi count须为1–20整数，不能夹取请求数量");
  }
  if (cfg.blocked_domains.length > 0 || cleanLocation(cfg.user_location) !== undefined) {
    throw new ModelFailure(
      "INVALID",
      "[web_search] Kimi不支持blocked_domains或user_location；请移除无法执行的条件",
    );
  }
  if (cfg.recency !== "noLimit") {
    throw new ModelFailure(
      "INVALID",
      "[web_search] Kimi不支持recency；请选择Pro的time_window显式日期，不自动猜相对日期",
    );
  }
  const includeContent = cfg.include_content ?? false;
  const settings = {
    includeContent,
    ...(cfg.allowed_domains.length > 0 ? { sites: [...cfg.allowed_domains] } : {}),
    ...(cfg.time_window !== undefined ? { timeWindow: { ...cfg.time_window } } : {}),
  };
  const error = validateKimiSearchSettings(tier, settings);
  if (error !== undefined) throw new ModelFailure("INVALID", `[web_search] ${error}`);
  return {
    mode: "client-kimi",
    tool: KIMI_SEARCH_TOOL,
    tier,
    limit: cfg.count,
    ...settings,
  };
}

/** engine 档位按厂商归一；档位与厂商不搭=配置错误（fail fast，信息可行动）。 */
function resolveEngine(
  vendor: SearchVendor,
  engine: WebSearchTable["engine"],
):
  | "auto"
  | "search_std"
  | "search_pro"
  | "search_pro_sogou"
  | "search_pro_quark"
  | "search_pro_jina"
  | "basic"
  | "pro" {
  if (engine === "auto") {
    if (vendor === "zhipu") return "search_std";
    if (vendor === "zai") return "search_pro_jina";
    return "auto";
  }
  const zhipuEngines = ["search_std", "search_pro", "search_pro_sogou", "search_pro_quark"];
  if (vendor === "zhipu") {
    if (
      engine === "search_std" ||
      engine === "search_pro" ||
      engine === "search_pro_sogou" ||
      engine === "search_pro_quark"
    )
      return engine;
    throw new ModelFailure(
      "INVALID",
      `[web_search] engine '${engine}' 不适用于 bigmodel；智谱可用档位：auto|${zhipuEngines.join("|")}`,
    );
  }
  if (vendor === "kimi") {
    if (engine === "basic" || engine === "pro") return engine;
    throw new ModelFailure(
      "INVALID",
      `[web_search] engine '${engine}' 不适用于 moonshot；Kimi 可用档位：auto|basic|pro`,
    );
  }
  throw new ModelFailure(
    "INVALID",
    `[web_search] engine '${engine}' 不适用于 ${vendor}（该厂商搜索无档位概念，请置 auto 或删除）`,
  );
}

type ResolvedEngine = ReturnType<typeof resolveEngine>;

function hostedTool(
  vendor: "openai" | "anthropic" | "zhipu" | "zai",
  engine: ResolvedEngine,
  cfg: WebSearchTable,
): HostedToolSpec {
  const hasAllowed = cfg.allowed_domains.length > 0;
  const hasBlocked = cfg.blocked_domains.length > 0;
  const location = cleanLocation(cfg.user_location);
  if (vendor === "zhipu" || vendor === "zai") {
    if (hasBlocked || cfg.allowed_domains.length > 1) {
      throw new ModelFailure(
        "INVALID",
        "[web_search] GLM Chat仅支持一项allowed_domains，不支持blocked_domains；不能省略域限制",
      );
    }
    if (location !== undefined || cfg.recency === "threeMonths") {
      throw new ModelFailure(
        "INVALID",
        "[web_search] GLM Chat不支持user_location或threeMonths；请移除位置并选择支持的recency",
      );
    }
    const quark = engine === "search_pro_quark";
    if (quark && (hasAllowed || cfg.count !== DEFAULT_WEB_SEARCH.count)) {
      throw new ModelFailure(
        "INVALID",
        "[web_search] Quark不支持域限制或count；需要控制数量请选择std/pro/sogou，共享默认5不会发送给Quark",
      );
    }
    if (
      !Number.isInteger(cfg.count) ||
      cfg.count < 1 ||
      cfg.count > 50 ||
      (engine === "search_pro_sogou" && cfg.count % 10 !== 0)
    ) {
      throw new ModelFailure(
        "INVALID",
        "[web_search] count须为1–50整数，Sogou只支持10/20/30/40/50",
      );
    }
    return {
      type: "web_search",
      vendor: "zhipu",
      settings: {
        engine: engine as NonNullable<WebSearchHostedSettings["engine"]>,
        ...(!quark ? { count: cfg.count } : {}),
        recency: cfg.recency,
        contentSize: cfg.content_size,
        searchPrompt: vendor === "zai" ? ZAI_SEARCH_PROMPT : BIGMODEL_SEARCH_PROMPT,
        ...(hasAllowed ? { allowedDomains: [...cfg.allowed_domains] } : {}),
      },
    };
  }
  if (vendor === "openai") {
    return {
      type: "web_search",
      vendor: "openai",
      settings: {
        contextSize: cfg.context_size,
        ...(hasAllowed ? { allowedDomains: [...cfg.allowed_domains] } : {}),
        ...(hasBlocked ? { blockedDomains: [...cfg.blocked_domains] } : {}),
        ...(location !== undefined ? { userLocation: location } : {}),
      },
    };
  }
  if (hasAllowed && hasBlocked) {
    throw new ModelFailure(
      "INVALID",
      "[web_search] Anthropic的allowed_domains与blocked_domains互斥；请选择一张域表",
    );
  }
  return {
    type: "web_search",
    vendor: "anthropic",
    settings: {
      maxUses: cfg.max_uses,
      ...(hasAllowed ? { allowedDomains: [...cfg.allowed_domains] } : {}),
      ...(hasBlocked ? { blockedDomains: [...cfg.blocked_domains] } : {}),
      ...(location !== undefined ? { userLocation: location } : {}),
    },
  };
}

/** zod 推断的 optional-undefined 形状 → exactOptionalPropertyTypes 干净对象（空=undefined）。 */
function cleanLocation(
  location: WebSearchTable["user_location"],
): WebSearchHostedSettings["userLocation"] {
  if (location === undefined) return undefined;
  const cleaned: { city?: string; region?: string; country?: string; timezone?: string } = {};
  if (location.city !== undefined) cleaned.city = location.city;
  if (location.region !== undefined) cleaned.region = location.region;
  if (location.country !== undefined) cleaned.country = location.country;
  if (location.timezone !== undefined) cleaned.timezone = location.timezone;
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}
