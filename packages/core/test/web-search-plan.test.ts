/** DDD18 §5.3：resolveSearchPlan 能力解析矩阵（纯函数，零网络）。 */
import { describe, expect, it } from "vitest";

import { resolveSearchPlan } from "../src/search/plan.js";
import type { SearchPlanInput } from "../src/search/plan.js";
import type { WebSearchTable } from "../src/model/config.js";
import { ModelFailure } from "../src/model/types.js";

function cfg(overrides: Partial<WebSearchTable> = {}): WebSearchTable {
  return {
    enabled: true,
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
    ...overrides,
  };
}

function input(overrides: Partial<SearchPlanInput> = {}): SearchPlanInput {
  return {
    wire: "openai-chat-completions",
    provider: "bigmodel",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    webSearch: cfg(),
    ...overrides,
  };
}

describe("plan：开关与门（W01）", () => {
  it("未配置/未启用 → none", () => {
    expect(resolveSearchPlan(input({ webSearch: undefined })).mode).toBe("none");
    expect(resolveSearchPlan(input({ webSearch: cfg({ enabled: false }) })).mode).toBe("none");
  });

  it("mode=off → none", () => {
    expect(resolveSearchPlan(input({ webSearch: cfg({ mode: "off" }) })).mode).toBe("none");
  });

  it("capabilities 未含 web_search → INVALID；模型级 false 覆盖全局 true", () => {
    expect(() =>
      resolveSearchPlan(input({ capabilities: ["tool_use", "streaming"] })),
    ).toThrowError(/capabilities/);
    expect(resolveSearchPlan(input({ modelWebSearch: false })).mode).toBe("none");
  });

  it("模型级 true 在全局未启用时也能开启（走默认档位）", () => {
    const plan = resolveSearchPlan(input({ webSearch: undefined, modelWebSearch: true }));
    expect(plan.mode).toBe("hosted");
  });
});

describe("plan：hosted 形态（W02）", () => {
  it("bigmodel → hosted/zhipu，默认使用 search_std", () => {
    const plan = resolveSearchPlan(input());
    expect(plan).toMatchObject({ mode: "hosted" });
    if (plan.mode !== "hosted") return;
    expect(plan.tool.vendor).toBe("zhipu");
    expect(plan.tool.settings.engine).toBe("search_std");
    expect(plan.tool.settings.count).toBe(5);
    expect(plan.tool.settings.recency).toBe("noLimit");
    expect(plan.tool.settings.contentSize).toBe("medium");
  });

  it("智谱 engine=search_pro 直取；白名单映射 allowedDomains", () => {
    const plan = resolveSearchPlan(
      input({ webSearch: cfg({ engine: "search_pro", allowed_domains: ["docs.example.com"] }) }),
    );
    if (plan.mode !== "hosted") throw new Error("expect hosted");
    expect(plan.tool.settings.engine).toBe("search_pro");
    expect(plan.tool.settings.allowedDomains).toEqual(["docs.example.com"]);
  });

  it("openai-responses wire → hosted/openai（contextSize/域过滤/userLocation）", () => {
    const plan = resolveSearchPlan(
      input({
        wire: "openai-responses",
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        webSearch: cfg({
          context_size: "high",
          allowed_domains: ["a.com"],
          blocked_domains: ["b.com"],
          user_location: { country: "CN", city: "上海", timezone: "Asia/Shanghai" },
        }),
      }),
    );
    if (plan.mode !== "hosted") throw new Error("expect hosted");
    expect(plan.tool.vendor).toBe("openai");
    expect(plan.tool.settings.contextSize).toBe("high");
    expect(plan.tool.settings.allowedDomains).toEqual(["a.com"]);
    expect(plan.tool.settings.blockedDomains).toEqual(["b.com"]);
    expect(plan.tool.settings.userLocation).toEqual({
      country: "CN",
      city: "上海",
      timezone: "Asia/Shanghai",
    });
  });

  it("anthropic-messages wire → hosted/anthropic（maxUses）", () => {
    const plan = resolveSearchPlan(
      input({
        wire: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        webSearch: cfg({ max_uses: 4 }),
      }),
    );
    if (plan.mode !== "hosted") throw new Error("expect hosted");
    expect(plan.tool.vendor).toBe("anthropic");
    expect(plan.tool.settings.maxUses).toBe(4);
  });

  it("不支持原生搜索的端点明确启用 → INVALID", () => {
    expect(() =>
      resolveSearchPlan(input({ provider: "deepseek", baseUrl: "https://api.deepseek.com" })),
    ).toThrowError(/搜索兼容能力/);
  });
});

describe("plan：client-kimi 形态（W03）", () => {
  it("moonshot → client-kimi，engine auto→basic；count超界明确拒绝", () => {
    const plan = resolveSearchPlan(
      input({
        provider: "moonshot",
        baseUrl: "https://api.moonshot.ai/v1",
        webSearch: cfg({ count: 20 }),
      }),
    );
    if (plan.mode !== "client-kimi") throw new Error("expect client-kimi");
    expect(plan.tool.name).toBe("web_search");
    expect(plan.tier).toBe("basic");
    expect(plan.limit).toBe(20);
    expect(plan.includeContent).toBe(false);
    expect(() =>
      resolveSearchPlan(
        input({
          provider: "moonshot",
          baseUrl: "https://api.moonshot.ai/v1",
          webSearch: cfg({ count: 50 }),
        }),
      ),
    ).toThrowError(/1–20整数/);
  });

  it("engine=pro → tier pro；count=5 时 limit=5", () => {
    const plan = resolveSearchPlan(
      input({
        provider: "moonshot",
        baseUrl: "https://api.moonshot.ai/v1",
        webSearch: cfg({ engine: "pro", count: 5 }),
      }),
    );
    if (plan.mode !== "client-kimi") throw new Error("expect client-kimi");
    expect(plan.tier).toBe("pro");
    expect(plan.limit).toBe(5);
  });
});

describe("plan：mode 显式指定与 baseUrl 兜底（W04）", () => {
  it("mode=hosted + moonshot / mode=client + zhipu → INVALID", () => {
    expect(() =>
      resolveSearchPlan(
        input({
          provider: "moonshot",
          baseUrl: "https://api.moonshot.ai/v1",
          webSearch: cfg({ mode: "hosted" }),
        }),
      ),
    ).toThrowError(/仅支持client/);
    expect(() => resolveSearchPlan(input({ webSearch: cfg({ mode: "client" }) }))).toThrowError(
      /仅支持hosted/,
    );
  });

  it("自定义 provider 走 baseUrl 主机名兜底（bigmodel.cn/z.ai→zhipu；moonshot→kimi）", () => {
    const zhipu = resolveSearchPlan(
      input({ provider: "my-gw", baseUrl: "https://open.bigmodel.cn/api/paas/v4" }),
    );
    expect(zhipu.mode).toBe("hosted");
    const kimi = resolveSearchPlan(
      input({ provider: "my-gw", baseUrl: "https://api.moonshot.cn/v1" }),
    );
    expect(kimi.mode).toBe("client-kimi");
  });
});

describe("plan：engine 档位错配 fail-fast（W05）", () => {
  it("kimi 档位配智谱 → INVALID 且信息可行动", () => {
    expect(() => resolveSearchPlan(input({ webSearch: cfg({ engine: "pro" }) }))).toThrowError(
      ModelFailure,
    );
    expect(() => resolveSearchPlan(input({ webSearch: cfg({ engine: "pro" }) }))).toThrowError(
      /bigmodel|zai/,
    );
  });

  it("智谱档位配 moonshot → INVALID", () => {
    expect(() =>
      resolveSearchPlan(
        input({
          provider: "moonshot",
          baseUrl: "https://api.moonshot.ai/v1",
          webSearch: cfg({ engine: "search_std" }),
        }),
      ),
    ).toThrowError(/moonshot/);
  });

  it("档位配 openai/anthropic（无档位概念）→ INVALID", () => {
    expect(() =>
      resolveSearchPlan(
        input({
          wire: "openai-responses",
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          webSearch: cfg({ engine: "pro" }),
        }),
      ),
    ).toThrowError(/不适用/);
  });
});
