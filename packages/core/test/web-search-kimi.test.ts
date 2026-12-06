/** DDD18 §6.4：Kimi 搜索 REST 执行器（注入 fetch，零网络零真实 key）。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { executeKimiWebSearch as executeSearch } from "../src/search/kimi.js";
import type { BoundModel } from "../src/model/types.js";
import type { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { fixtureCapacity } from "./model-capacity-fixture.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in Kimi search fixture");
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
const runs = new Set<ReturnType<typeof executeSearch>>();
let retained: AggregateError | undefined;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(owners.size + runs.size).toBe(0);
  vi.stubGlobal("fetch", external.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const owner of owners) {
    try {
      owner.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const result of await Promise.allSettled(runs))
    if (result.status === "rejected") failures.push(result.reason);
  for (const owner of owners) {
    try {
      await owner.drain();
      expect(owner.hasActiveWork).toBe(false);
      expect(owner.snapshot().status).toBe("closed");
    } catch (cause) {
      failures.push(cause);
    }
  }
  failures.push(...external.failures);
  if (failures.length) {
    retained = new AggregateError(failures, "Original Kimi fixture owners retained", {
      cause: failures[0],
    });
    throw retained;
  }
  owners.clear();
  runs.clear();
  external.failures.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function executeKimiWebSearch(
  ...[args, model, tier, limit, fetchImpl, options = {}]: Parameters<typeof executeSearch>
): ReturnType<typeof executeSearch> {
  const capacity = fixtureCapacity()(model);
  owners.add(capacity.owner);
  const original = executeSearch(args, model, tier, limit, fetchImpl, { ...options, capacity });
  runs.add(original);
  void original.catch(() => undefined);
  return original;
}

function bound(): BoundModel {
  return {
    alias: "kimi",
    provider: "moonshot",
    wire: "openai-chat-completions",
    baseUrl: "https://api.moonshot.ai/v1",
    model: "kimi-k2.7",
    apiKey: "test-key",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 256_000,
  };
}

function okResponse(results: unknown[]): Response {
  return new Response(JSON.stringify({ search_results: results }), { status: 200 });
}

const sample = [
  {
    title: "Kimi K3 发布",
    url: "https://platform.kimi.com/docs/x",
    snippet: "K3 模型说明。",
    date: "2026-09-01",
    authority: "S",
    site_name: "Kimi",
    text: "",
  },
];

describe("W50 请求与结果拼装", () => {
  it("basic：POST {baseUrl}/tools/search，Bearer 认证，limit 默认走 fallback", async () => {
    let url = "";
    let init: RequestInit | undefined;
    const result = await executeKimiWebSearch(
      { query: "kimi k3" },
      bound(),
      "basic",
      5,
      async (input, requestInit) => {
        url = String(input);
        init = requestInit;
        return okResponse(sample);
      },
    );
    expect(url).toBe("https://api.moonshot.ai/v1/tools/search");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer test-key");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      text_query: "kimi k3",
      limit: 5,
      timeout_seconds: 20,
      include_content: false,
    });
    expect(result.output).toContain("找到 1 条结果（引擎：basic");
    expect(result.output).toContain(
      "[1] Kimi K3 发布 — https://platform.kimi.com/docs/x（2026-09-01，权威度 S，Kimi）",
    );
    expect(result.output).toContain("K3 模型说明。");
  });

  it("pro：端点为 /tools/search_pro；合法count覆盖与chunks正文", async () => {
    let url = "";
    let body: Record<string, unknown> = {};
    const result = await executeKimiWebSearch(
      JSON.stringify({ query: "q", count: 20 }),
      bound(),
      "pro",
      5,
      async (input, requestInit) => {
        url = String(input);
        body = JSON.parse(String(requestInit?.body)) as Record<string, unknown>;
        return okResponse([{ ...sample[0], chunks: [{ text: "正文片段", score: 1.2 }] }]);
      },
    );
    expect(url).toBe("https://api.moonshot.ai/v1/tools/search_pro");
    expect(body.limit).toBe(20);
    expect(result.output).toContain("引擎：pro");
    expect(result.output).toContain("正文片段");
  });

  it("include_content 场景：text 字段进正文摘录（2KiB 截断标记）", async () => {
    const long = "字".repeat(3000);
    const result = await executeKimiWebSearch(
      { query: "q" },
      bound(),
      "basic",
      5,
      async () => okResponse([{ ...sample[0], text: long }]),
      { includeContent: true },
    );
    expect(result.output).toContain("正文摘录：");
    expect(result.output).toContain("…");
  });
});

describe("W51 错误映射（无法确认的计费不声称免费）", () => {
  it("缺 query → 参数错误", async () => {
    const result = await executeKimiWebSearch({}, bound(), "basic", 5, async () => okResponse([]));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("query");
  });

  it("HTTP 429/504 → 固定提示与费用待确认", async () => {
    for (const status of [429, 504]) {
      const result = await executeKimiWebSearch(
        { query: "q" },
        bound(),
        "basic",
        5,
        async () => new Response("{}", { status }),
      );
      expect(result.isError).toBe(true);
      expect(result.output).toContain(`HTTP ${status}`);
      expect(result.output).toContain("计费状态未知");
    }
  });

  it("网络异常/非法 JSON → 错误输出", async () => {
    const networkError = await executeKimiWebSearch(
      { query: "q" },
      bound(),
      "basic",
      5,
      async () => {
        throw new Error("ECONNREFUSED");
      },
    );
    expect(networkError.isError).toBe(true);
    expect(networkError.output).toContain("Kimi 搜索失败");
    const badJson = await executeKimiWebSearch(
      { query: "q" },
      bound(),
      "basic",
      5,
      async () => new Response("not-json", { status: 200 }),
    );
    expect(badJson.isError).toBe(true);
    expect(badJson.output).toContain("JSON");
  });

  it("200 空结果 → 未找到（不计费，非 error）", async () => {
    const result = await executeKimiWebSearch({ query: "空" }, bound(), "basic", 5, async () =>
      okResponse([]),
    );
    expect(result.isError).toBeUndefined();
    expect(result.output).toContain("未找到结果");
    expect(result.output).toContain("不计费");
  });
});
