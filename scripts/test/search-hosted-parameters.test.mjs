// DDD18 S2: actual plan/types/chat/anthropic; parameter JSON and pre-HTTP failures.
// Run only after the final same-SHA safety gate, with --experimental-vm-modules.
import assert from "node:assert/strict";
import test from "node:test";
import { createSearchParameterFixture } from "./fixtures/search-anthropic-current.mjs";

const domestic = "https://open.bigmodel.cn/api/paas/v4";
const international = "https://api.z.ai/api/paas/v4";
const anthropic = "https://api.anthropic.com";
const defaults = {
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
};
const model = {
  alias: "fixture",
  provider: "misleading-name",
  wire: "openai-chat-completions",
  baseUrl: domestic,
  model: "fixture-model",
  apiKey: "memory-only-credential",
  retry: { maxRetries: 4, initialDelayMs: 500, maxDelayMs: 30000 },
  contextWindow: 128000,
};
const request = { messages: [{ role: "user", content: "parameter probe" }] };

const closedModules = createSearchParameterFixture;

function invalid(h, error) {
  return error instanceof h.ModelFailure && error.code === "INVALID" && error.message.length > 0;
}

test("S2: domestic engines and international jina produce official Chat parameter JSON", async () => {
  const h = await closedModules();
  const adapter = new h.Chat(h.capture);
  const cases = [
    [domestic, {}, "search_std", 5],
    [domestic, { engine: "search_pro", count: 7 }, "search_pro", 7],
    [domestic, { engine: "search_pro_sogou", count: 20 }, "search_pro_sogou", 20],
    [domestic, { engine: "search_pro_quark" }, "search_pro_quark", undefined],
    [international, {}, "search_pro_jina", 5],
  ];
  for (const [baseUrl, options, engine, count] of cases) {
    const quark = engine === "search_pro_quark";
    const webSearch = {
      ...defaults,
      ...options,
      recency: "oneMonth",
      content_size: "high",
      allowed_domains: quark ? [] : ["docs.example.com"],
    };
    const plan = h.resolve({ wire: model.wire, provider: "moonshot", baseUrl, webSearch });
    assert.equal(plan.mode, "hosted");
    assert.equal(plan.tool.vendor, "zhipu");
    assert.equal(plan.tool.settings.engine, engine);
    assert.equal(Object.hasOwn(plan.tool.settings, "count"), !quark);
    const result = await adapter.complete(
      { ...model, baseUrl },
      { ...request, tools: [plan.tool] },
    );
    assert.equal(result.finishReason, "stop");
    const sent = h.state.requests.at(-1);
    assert.equal(sent.url, `${baseUrl}/chat/completions`);
    assert.equal(sent.body.stream, false);
    const search = sent.body.tools[0].web_search;
    assert.equal(search.enable, true);
    assert.equal(search.search_result, true);
    assert.equal(search.search_engine, engine);
    assert.equal(search.search_recency_filter, "oneMonth");
    assert.equal(search.content_size, "high");
    assert.equal(Object.hasOwn(search, "count"), !quark);
    assert.equal(Object.hasOwn(search, "search_domain_filter"), !quark);
    if (!quark) {
      assert.equal(search.count, count);
      assert.equal(search.search_domain_filter, "docs.example.com");
      assert.equal(typeof search.search_domain_filter, "string");
    }
  }
  assert.equal(h.state.httpCalls, cases.length);
  assert.equal(h.state.fetchCalls, cases.length);
  assert.equal(h.state.outsideCalls, 0);
});

test("S2: unsupported GLM restrictions and engine counts fail in the actual plan", async () => {
  const h = await closedModules();
  for (const baseUrl of [domestic, international]) {
    for (const options of [
      { blocked_domains: ["blocked.example"] },
      { allowed_domains: ["one.example", "two.example"] },
      { recency: "threeMonths" },
      { user_location: { city: "Shanghai" } },
    ]) {
      assert.throws(
        () =>
          h.resolve({
            wire: model.wire,
            provider: "p",
            baseUrl,
            webSearch: { ...defaults, ...options },
          }),
        (error) => invalid(h, error),
      );
    }
  }
  for (const options of [
    { engine: "search_pro_quark", allowed_domains: ["one.example"] },
    { engine: "search_pro_quark", count: 6 },
    { engine: "search_pro_sogou" }, // Shared default 5 is not a legal Sogou count.
    { engine: "search_pro_sogou", count: 15 },
    { engine: "basic" },
    { engine: "pro" },
  ]) {
    assert.throws(
      () =>
        h.resolve({
          wire: model.wire,
          provider: "p",
          baseUrl: domestic,
          webSearch: { ...defaults, ...options },
        }),
      (error) => invalid(h, error),
    );
  }
  for (const engine of ["search_std", "search_pro", "search_pro_sogou", "search_pro_quark"]) {
    assert.throws(
      () =>
        h.resolve({
          wire: model.wire,
          provider: "p",
          baseUrl: international,
          webSearch: { ...defaults, engine },
        }),
      (error) => invalid(h, error),
    );
  }
  assert.equal(h.state.httpCalls, 0);
  assert.equal(h.state.fetchCalls, 0);
  assert.equal(h.state.outsideCalls, 0);
});

test("S2: direct Chat tools reject before HTTP in complete/stream and cancellation wins", async () => {
  const h = await closedModules();
  const adapter = new h.Chat(h.capture);
  const malformed = [
    {},
    { engine: "search-prime" },
    { engine: "search_std", blockedDomains: ["blocked.example"] },
    { engine: "search_std", allowedDomains: ["one.example", "two.example"] },
    { engine: "search_std", recency: "threeMonths" },
    { engine: "search_std", userLocation: { city: "Shanghai" } },
    { engine: "search_std", count: 0 },
    { engine: "search_std", count: 51 },
    { engine: "search_std", count: 1.5 },
    { engine: "search_std", count: Number.NaN },
    { engine: "search_pro_sogou", count: 5 },
    { engine: "search_pro_quark", count: 5 }, // Direct IR has no shared config default provenance.
    { engine: "search_pro_quark", allowedDomains: ["one.example"] },
  ];
  for (const settings of malformed) {
    const input = { ...request, tools: [{ type: "web_search", vendor: "zhipu", settings }] };
    await assert.rejects(
      () => adapter.complete(model, input),
      (error) => invalid(h, error),
    );
    await assert.rejects(
      () => adapter.stream(model, input).next(),
      (error) => invalid(h, error),
    );
    assert.equal(h.state.httpCalls, 0);
    assert.equal(h.state.fetchCalls, 0);
  }
  const controller = new AbortController();
  const cause = new Error("Controlled pre-cancellation");
  controller.abort(cause);
  for (const [Adapter, wire, baseUrl, tool] of [
    [h.Chat, model.wire, domestic, { type: "web_search", vendor: "zhipu", settings: {} }],
    [
      h.Anthropic,
      "anthropic-messages",
      anthropic,
      {
        type: "web_search",
        vendor: "anthropic",
        settings: { allowedDomains: ["one.example"], blockedDomains: ["blocked.example"] },
      },
    ],
  ]) {
    const cancelled = new Adapter(h.capture);
    const bound = { ...model, wire, baseUrl };
    const input = { ...request, tools: [tool], signal: controller.signal };
    await assert.rejects(
      () => cancelled.complete(bound, input),
      (error) => error === cause,
    );
    await assert.rejects(
      () => cancelled.stream(bound, input).next(),
      (error) => error === cause,
    );
    assert.equal(h.state.httpCalls, 0);
    assert.equal(h.state.fetchCalls, 0);
  }
  assert.equal(h.state.outsideCalls, 0);
});

test("S2: Anthropic preserves either domain list, rejects both, and OpenAI retains both", async () => {
  const h = await closedModules();
  const adapter = new h.Anthropic(h.capture);
  const both = { allowed_domains: ["one.example"], blocked_domains: ["blocked.example"] };
  assert.throws(
    () =>
      h.resolve({
        wire: "anthropic-messages",
        provider: "p",
        baseUrl: anthropic,
        webSearch: { ...defaults, ...both },
      }),
    (error) => invalid(h, error),
  );
  const invalidTool = {
    type: "web_search",
    vendor: "anthropic",
    settings: { allowedDomains: both.allowed_domains, blockedDomains: both.blocked_domains },
  };
  const bound = { ...model, wire: "anthropic-messages", baseUrl: anthropic };
  const invalidRequest = { ...request, tools: [invalidTool] };
  await assert.rejects(
    () => adapter.complete(bound, invalidRequest),
    (error) => invalid(h, error),
  );
  await assert.rejects(
    () => adapter.stream(bound, invalidRequest).next(),
    (error) => invalid(h, error),
  );
  assert.equal(h.state.httpCalls, 0);
  assert.equal(h.state.fetchCalls, 0);
  for (const options of [
    { allowed_domains: ["one.example", "two.example"] },
    { blocked_domains: ["blocked.example", "other.example"] },
  ]) {
    const plan = h.resolve({
      wire: "anthropic-messages",
      provider: "p",
      baseUrl: anthropic,
      webSearch: { ...defaults, ...options, max_uses: 3, user_location: { city: "Shanghai" } },
    });
    const result = await adapter.complete(bound, { ...request, tools: [plan.tool] });
    assert.equal(result.finishReason, "stop");
    const sent = h.state.requests.at(-1);
    assert.equal(sent.url, `${anthropic}/v1/messages`);
    const tool = sent.body.tools[0];
    assert.equal(tool.type, "web_search_20250305");
    assert.equal(tool.max_uses, 3);
    assert.equal(tool.user_location.type, "approximate");
    assert.equal(tool.user_location.city, "Shanghai");
    for (const field of ["allowed_domains", "blocked_domains"]) {
      assert.equal(Object.hasOwn(tool, field), Object.hasOwn(options, field));
      if (Object.hasOwn(options, field)) assert.deepEqual(tool[field], options[field]);
    }
  }
  const openai = h.resolve({
    wire: "openai-responses",
    provider: "p",
    baseUrl: "https://api.openai.com/v1",
    webSearch: { ...defaults, ...both, user_location: { city: "Shanghai" } },
  });
  assert.equal(openai.mode, "hosted");
  assert.equal(openai.tool.vendor, "openai");
  assert.deepEqual(Array.from(openai.tool.settings.allowedDomains), both.allowed_domains);
  assert.deepEqual(Array.from(openai.tool.settings.blockedDomains), both.blocked_domains);
  assert.equal(openai.tool.settings.userLocation.city, "Shanghai");
  assert.equal(h.state.httpCalls, 2);
  assert.equal(h.state.fetchCalls, 2);
  assert.equal(h.state.outsideCalls, 0);
});
