/** Actual adapters, capacity and v1 bus facts. Fetch is a RAM substitute. */
import { afterEach, expect, it, vi } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { systemClock } from "../src/bus/clock.js";
import { budgetFactSchema } from "../src/model/budget-facts.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import type { CapacityClock } from "../src/model/capacity-owner.js";
import { adapterForWire } from "../src/model/client.js";
import { ModelBudgetError, ModelBudgetOwner } from "../src/model/token-budget.js";
import { ModelFailure } from "../src/model/types.js";
import type { BoundModel } from "../src/model/types.js";
import { executeKimiWebSearch, KimiSearchPermissionError } from "../src/search/kimi.js";

type RequestKind = "ordinary" | "hosted" | "kimi";
const capacityOwners = new Set<ModelCapacityOwner>();
const budgets = new Set<ModelBudgetOwner>();

afterEach(async () => {
  for (const owner of capacityOwners) owner.close();
  for (const budget of budgets) budget.close();
  try {
    for (const owner of capacityOwners) {
      await owner.drain();
      expect(owner.hasActiveWork).toBe(false);
      expect(owner.snapshot().bodies.count).toBe(0);
    }
  } finally {
    capacityOwners.clear();
    budgets.clear();
  }
});

function fixture(kind: RequestKind, limit?: number, clock?: CapacityClock) {
  const bus = new PheromoneBus(systemClock());
  const root = bus.submit({ title: "Root budget dispatch" }).id;
  const budget = new ModelBudgetOwner(bus, limit);
  budgets.add(budget);
  budget.initialize(root);
  const scope = budget.scope(root, kind === "kimi" ? "kimi" : "message");
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    wire: "openai-chat-completions",
    baseUrl: "https://fixture.invalid",
    model: "fixture",
    apiKey: "fixture-key",
    contextWindow: 32_768,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    budgetScope: scope,
  };
  const owner = new ModelCapacityOwner(clock);
  owner.apply(
    1,
    resolveCapacityConfig(
      undefined,
      { fixture: { base_url: bound.baseUrl } },
      {
        fixture: { provider: bound.provider },
      },
    ),
  );
  const capacity = {
    owner,
    binding: owner.bind({ kind: "model", name: bound.alias }),
    configRevision: 1,
    context: { purpose: "conversation" as const },
  };
  capacityOwners.add(owner);
  const facts = () =>
    bus
      .evidence(root, undefined, 20)
      .data.map(({ text }) => budgetFactSchema.parse(JSON.parse(text)));
  const replay = () => {
    const next = new ModelBudgetOwner(bus);
    budgets.add(next);
    return next.snapshot(root);
  };
  const run = (fetchImpl: typeof fetch, check: () => void, model = bound) =>
    kind === "kimi"
      ? executeKimiWebSearch({ query: "fixture" }, model, "basic", 5, fetchImpl, {
          capacity,
          beforeDispatch: check,
        })
      : adapterForWire(model.wire, fetchImpl, () => capacity).complete(model, {
          messages: [{ role: "user", content: "Fixture question" }],
          ...(kind === "hosted"
            ? {
                tools: [
                  { type: "web_search", vendor: "zhipu", settings: { engine: "search_std" } },
                ],
              }
            : {}),
          assertBeforeSend: check,
        });
  return { bound, scope, budget, facts, replay, run, capacity, root };
}

it.each(["ordinary", "hosted", "kimi"] as const)(
  "keeps the v1 ledger unchanged when the %s final dispatch guard rejects",
  async (kind) => {
    const f = fixture(kind);
    const before = f.facts();
    const initial = f.budget.snapshot(f.root);
    const refused = new KimiSearchPermissionError("Fixture terminal guard denied");
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.reject(new Error("Unexpected fetch")));
    let firstCheck = true;
    const result = f.run(fetchImpl, () => {
      if (!firstCheck) throw refused;
      firstCheck = false;
    });
    if (kind === "kimi")
      await expect(result).resolves.toEqual({ output: refused.message, isError: true });
    else await expect(result).rejects.toBe(refused);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(f.facts()).toEqual(before);
    expect(f.replay()).toEqual(initial);
    expect(f.capacity.owner.snapshot().requests).toEqual([]);
  },
);

it("retains a v1 unknown when a supplied scope changes permission after creating its ticket", async () => {
  const f = fixture("ordinary");
  let allowed = true;
  const refused = new Error("Fixture authorization changed inside scope");
  const model: BoundModel = {
    ...f.bound,
    budgetScope: {
      ...f.scope,
      reserve(bound, request) {
        const ticket = f.scope.reserve(bound, request);
        allowed = false;
        return ticket;
      },
    },
  };
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.reject(new Error("Unexpected fetch")));
  await expect(
    f.run(
      fetchImpl,
      () => {
        if (!allowed) throw refused;
      },
      model,
    ),
  ).rejects.toBe(refused);
  expect(fetchImpl).not.toHaveBeenCalled();
  const facts = f.facts();
  expect(facts.map((fact) => fact.kind)).toEqual(["init", "reserve", "unknown"]);
  expect(facts[2]).toMatchObject({ reason: "cancelled" });
  expect(f.replay().unknownReserved).toBeGreaterThan(0);
  expect(f.replay()).toEqual(f.budget.snapshot(f.root));
});

it("rechecks permission after sampling the host clock following the durable reservation", async () => {
  let reserved = false;
  let allowed = true;
  const refused = new Error("Fixture clock revoked original authority");
  const f = fixture("ordinary", undefined, {
    now: () => {
      if (reserved) allowed = false;
      return 1_000;
    },
    schedule(callback, delayMs) {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
  });
  const model: BoundModel = {
    ...f.bound,
    budgetScope: {
      ...f.scope,
      reserve(bound, request) {
        const ticket = f.scope.reserve(bound, request);
        reserved = true;
        return ticket;
      },
    },
  };
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.reject(new Error("Unexpected fetch")));
  await expect(
    f.run(
      fetchImpl,
      () => {
        if (!allowed) throw refused;
      },
      model,
    ),
  ).rejects.toBe(refused);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(f.facts().map((fact) => fact.kind)).toEqual(["init", "reserve", "unknown"]);
});

it("retires a composed recovery probe as unsent when the root budget refuses its ticket", async () => {
  const f = fixture("ordinary", 1);
  const { owner, binding } = f.capacity;
  const attempt = await owner.acquire(
    owner.createRequest(binding, {
      purpose: "conversation",
      demand: { kind: "unknown" },
    }),
  );
  expect(owner.markSent(attempt)).toBe(true);
  owner.failure(attempt, new ModelFailure("QUOTA", "Fixture provider quota"), 0);
  expect(owner.finish(attempt)).toBe(true);
  const group = owner.snapshot().groups.find((item) => item.blockRevision !== null);
  if (!group?.blockRevision) throw new Error("Fixture capacity group was not blocked");
  const probe = owner.prepareProbe(binding, f.bound, {
    alias: f.bound.alias,
    groupId: group.id,
    configRevision: f.capacity.configRevision,
    blockRevision: group.blockRevision,
  });
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.reject(new Error("Unexpected fetch")));
  const adapter = adapterForWire(f.bound.wire, fetchImpl, () => ({ ...f.capacity, probe }));
  try {
    await expect(
      adapter.complete(f.bound, {
        messages: [{ role: "user", content: "Fixture probe" }],
      }),
    ).rejects.toBeInstanceOf(ModelBudgetError);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(f.facts().map((fact) => fact.kind)).toEqual(["init"]);
  } finally {
    expect(owner.completeProbe(probe, false)).toBe("failed");
    await owner.probeSettled(probe);
  }
});

it.each(["ordinary", "kimi"] as const)(
  "records exactly one %s ticket before the original fetch and replays its v1 outcome",
  async (kind) => {
    const f = fixture(kind);
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.redirect).toBe(kind === "kimi" ? "manual" : undefined);
      expect(f.facts().map((fact) => fact.kind)).toEqual(["init", "reserve"]);
      return Response.json(
        kind === "kimi"
          ? { search_results: [] }
          : {
              choices: [{ message: { content: "Fixture answer" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 4, completion_tokens: 2 },
            },
      );
    });
    const result = await f.run(fetchImpl, () => {});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const facts = f.facts();
    if (kind === "kimi") {
      expect(result).toMatchObject({ output: expect.stringContaining("空结果不计费") });
      expect(facts[2]).toMatchObject({
        kind: "unknown",
        reason: "kimi-token-unknown",
        rawUsage: { request_attempts: 1, billable_search_requests: 0 },
      });
    } else {
      expect(result).toMatchObject({ text: "Fixture answer" });
      expect(facts[2]).toMatchObject({ kind: "settle", inputTokens: 4, outputTokens: 2 });
    }
    expect(facts).toHaveLength(3);
    expect(f.replay()).toEqual(f.budget.snapshot(f.root));
  },
);
