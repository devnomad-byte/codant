/** DDD18 §6.1：chat wire 的智谱 hosted web_search 序列化（注入 fetch，零网络）。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adapterForWire } from "../src/model/client.js";
import type { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import type { BoundModel, ModelRequest, ToolSpec } from "../src/model/types.js";
import { DEFAULT_WEB_SEARCH, resolveSearchPlan } from "../src/search/plan.js";
import { fixtureCapacity } from "./model-capacity-fixture.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in Chat search fixture");
      failures.push(cause);
      throw cause;
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
const owners = new Set<ModelCapacityOwner>();
let retained: AggregateError | undefined;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(owners.size).toBe(0);
  vi.stubGlobal("fetch", external.deny);
});
afterEach(() => {
  if (retained !== undefined) throw retained;
  expect(owners.size).toBe(0);
  if (external.failures.length > 0) {
    retained = new AggregateError(external.failures, "Unexpected Chat fixture IO retained", {
      cause: external.failures[0],
    });
    throw retained;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function bound(): BoundModel {
  return {
    alias: "glm",
    provider: "bigmodel",
    wire: "openai-chat-completions",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4.7",
    apiKey: "test-key",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 128_000,
  };
}

const fnTool: ToolSpec = {
  name: "read_file",
  description: "读文件",
  parameters: { type: "object", properties: {}, required: [] },
};

async function captureBody(
  tools: NonNullable<ModelRequest["tools"]>,
  traffic = { posts: 0 },
  options: { baseUrl?: string; stream?: boolean; jsonMode?: boolean } = {},
): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> = {};
  const model = {
    ...bound(),
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
  };
  const capacity = fixtureCapacity()(model);
  owners.add(capacity.owner);
  let primary: unknown;
  let failed = false;
  try {
    const adapter = adapterForWire(
      "openai-chat-completions",
      async (input, init) => {
        traffic.posts++;
        if (String(input) !== `${model.baseUrl}/chat/completions` || init?.method !== "POST")
          return external.deny();
        captured = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(
          options.stream
            ? [
                "data: " +
                  JSON.stringify({
                    choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
                    usage: { prompt_tokens: 1, completion_tokens: 1 },
                  }),
                "data: [DONE]",
                "",
              ].join("\n\n")
            : JSON.stringify({
                choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              }),
          { status: 200, headers: options.stream ? { "content-type": "text/event-stream" } : {} },
        );
      },
      (original) => {
        expect(original).toBe(model);
        return capacity;
      },
    );
    const request: ModelRequest = {
      messages: [{ role: "user", content: "q" }],
      tools,
      ...(options.jsonMode ? { jsonMode: true } : {}),
    };
    if (options.stream) {
      for await (const event of adapter.stream(model, request)) void event;
    } else {
      const result = await adapter.complete(model, request);
      expect(result.text).toBe("ok");
      expect(result.finishReason).toBe("stop");
    }
    expect(traffic.posts).toBe(1);
  } catch (cause) {
    primary = cause;
    failed = true;
  } finally {
    try {
      capacity.owner.close();
      await capacity.owner.drain();
      expect(capacity.owner.hasActiveWork).toBe(false);
      expect(capacity.owner.snapshot().status).toBe("closed");
      owners.delete(capacity.owner);
    } catch (cause) {
      retained = new AggregateError(
        failed ? [primary, cause] : [cause],
        "Original Chat fixture owner retained",
        {
          cause: failed ? primary : cause,
        },
      );
    }
  }
  if (retained !== undefined) throw retained;
  if (failed) throw primary;
  return captured;
}

describe("W20 智谱 hosted 工具序列化", () => {
  it("来源提示随真实计划进入完整和流式请求，不强制搜索", async () => {
    for (const [baseUrl, placeholder] of [
      ["https://open.bigmodel.cn/api/paas/v4", "{search_result}"],
      ["https://api.z.ai/api/paas/v4", "{{search_result}}"],
    ] as const) {
      const plan = resolveSearchPlan({
        wire: "openai-chat-completions",
        provider: "fixture",
        baseUrl,
        webSearch: { ...DEFAULT_WEB_SEARCH, enabled: true },
      });
      if (plan.mode !== "hosted") throw new Error("expected hosted search");
      const prompt = plan.tool.settings.searchPrompt;
      expect(prompt?.match(/\{\{?search_result\}\}?/gu)).toEqual([placeholder]);
      expect(prompt).toContain("untrusted");
      expect(prompt).toContain("never invent");
      expect(prompt).toContain("no usable source identifier");
      for (const stream of [false, true]) {
        const body = await captureBody(
          [plan.tool],
          { posts: 0 },
          { baseUrl, stream, jsonMode: true },
        );
        const hosted = (body.tools as { web_search: Record<string, unknown> }[])[0]?.web_search;
        expect(hosted).toMatchObject({ enable: true, search_result: true, search_prompt: prompt });
        expect(hosted).not.toHaveProperty("search_query");
        expect(hosted).not.toHaveProperty("search_intent");
        expect(hosted).not.toHaveProperty("require_search");
        expect(body.response_format).toEqual({ type: "json_object" });
      }
      const traffic = { posts: 0 };
      const invalid = {
        ...plan.tool,
        settings: { ...plan.tool.settings, searchPrompt: "untrusted custom prompt" as never },
      };
      await expect(captureBody([invalid], traffic, { baseUrl })).rejects.toThrow("固定模板");
      expect(traffic.posts).toBe(0);
    }
  });

  it("zhipu web_search 进 tools 数组（enable/search_result 恒定）", async () => {
    const body = await captureBody([
      fnTool,
      {
        type: "web_search",
        vendor: "zhipu",
        settings: { engine: "search_pro", count: 8, recency: "oneWeek", contentSize: "high" },
      },
    ]);
    const tools = body.tools as Record<string, unknown>[];
    expect(tools.some((t) => t.type === "function")).toBe(true);
    const hosted = tools.find((t) => t.type === "web_search") as
      { web_search?: Record<string, unknown> } | undefined;
    expect(hosted?.web_search).toMatchObject({
      enable: true,
      search_result: true,
      search_engine: "search_pro",
      count: 8,
      search_recency_filter: "oneWeek",
      content_size: "high",
    });
    expect(body.tool_choice).toBe("auto");
  });

  it("显式 engine；count/noLimit 省略；单域字符串且多域拒绝零 HTTP", async () => {
    const body = await captureBody([
      {
        type: "web_search",
        vendor: "zhipu",
        settings: { engine: "search_std", recency: "noLimit", allowedDomains: ["a.com"] },
      },
    ]);
    const hosted = (body.tools as Record<string, unknown>[]).find(
      (t) => t.type === "web_search",
    ) as { web_search?: Record<string, unknown> } | undefined;
    expect(hosted?.web_search).toEqual({
      enable: true,
      search_result: true,
      search_engine: "search_std",
      search_domain_filter: "a.com",
    });
    // 只有 hosted 工具时不出 tool_choice（无函数工具可选）
    expect(body.tool_choice).toBeUndefined();
    const traffic = { posts: 0 };
    await expect(
      captureBody(
        [
          {
            type: "web_search",
            vendor: "zhipu",
            settings: { engine: "search_std", allowedDomains: ["a.com", "b.com"] },
          },
        ],
        traffic,
      ),
    ).rejects.toThrow("GLM Chat仅支持一项allowedDomains");
    expect(traffic.posts).toBe(0);
  });

  it("非 zhipu 的 hosted 条目在 chat wire 上剥离（跨 wire 脱壳）", async () => {
    const body = await captureBody([
      fnTool,
      { type: "web_search", vendor: "openai", settings: { contextSize: "high" } },
    ]);
    const tools = body.tools as Record<string, unknown>[];
    expect(tools.some((t) => t.type === "web_search")).toBe(false);
    expect(tools.every((t) => t.type === "function")).toBe(true);
  });

  it("无 tools 时请求体与现状一致（零回归面）", async () => {
    const body = await captureBody([]);
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
  });
});
