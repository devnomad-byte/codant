import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import type { CapacityAttempt } from "../src/model/capacity-owner.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { ModelRequestBudget } from "../src/model/request-budget.js";
import { runSmoke } from "../src/model/smoke.js";
import type { BoundModel, NeutralResult, WireAdapter } from "../src/model/types.js";

const bound: BoundModel = {
  alias: "draft",
  provider: "fixture",
  wire: "openai-chat-completions",
  model: "fixture",
  baseUrl: "https://fixture.invalid/v1",
  apiKey: "",
  contextWindow: 128_000,
  streamIdleTimeoutMs: 300_000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};
const result: NeutralResult = {
  text: "OK",
  toolCalls: [],
  finishReason: "stop",
  usage: {},
  model: "fixture",
};
const retained: ModelCapacityOwner[] = [];
let denied = 0;
const deny = (): never => {
  denied++;
  throw new Error("External IO forbidden in setup smoke component test");
};
function capacity() {
  const owner = new ModelCapacityOwner();
  owner.apply(
    1,
    resolveCapacityConfig(
      undefined,
      { fixture: { base_url: bound.baseUrl } },
      { draft: { provider: "fixture" }, other: { provider: "fixture" } },
    ),
  );
  retained.push(owner);
  return {
    owner,
    binding: owner.bind({ kind: "model", name: "draft" }),
    configRevision: 1,
    context: { purpose: "probe" as const },
  };
}
function adapter(complete: WireAdapter["complete"]): WireAdapter {
  return {
    wire: "openai-chat-completions",
    complete,
    stream: vi.fn(() => {
      throw new Error("A cancelled/unclosed check must not start streaming");
    }),
  };
}
beforeEach(() => {
  if (retained.length !== 0) throw new Error("Original setup component owners retained");
  denied = 0;
  vi.stubGlobal("fetch", deny);
  vi.spyOn(process, "kill").mockImplementation(deny);
  vi.spyOn(process, "exit").mockImplementation(deny);
});
afterEach(async () => {
  expect(denied).toBe(0);
  for (const owner of retained) {
    // Failure preserves a real pending owner; never finish an unknown request in cleanup.
    expect(owner.hasActiveWork).toBe(false);
    owner.close();
    await owner.drain();
    expect(owner.snapshot().status).toBe("closed");
  }
  retained.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("setup fixed checks use original cancellation and physical ownership", () => {
  it("keeps the original body and held/sent capacity until their own releases", async () => {
    const ref = capacity(),
      { owner, binding } = ref;
    const other = owner.bind({ kind: "model", name: "other" });
    const budget = new ModelRequestBudget(
      bound,
      { messages: [{ role: "user", content: "fixed fixture" }] },
      "max_tokens",
      ref,
    );
    expect(owner.snapshot().bodies.count).toBe(1);
    expect(owner.bindingSettled(binding)).toBe(false);
    expect(owner.bindingSettled(other)).toBe(true);
    budget.endLogical("response-incomplete");
    expect(owner.bindingSettled(binding)).toBe(true);
    const request = owner.createRequest(binding, {
      purpose: "probe",
      demand: { kind: "token-free" },
    });
    const attempt = await owner.acquire(request);
    expect(owner.bindingSettled(binding)).toBe(false);
    const physical = {};
    expect(owner.markSent(attempt, physical)).toBe(true);
    expect(owner.bindingSettled(binding)).toBe(false);
    expect(owner.bindingSettled(other)).toBe(true);
    // This original RAM physical owner now confirms its close; there is no network IO.
    expect(owner.finish(attempt)).toBe(true);
    expect(owner.bindingSettled(binding)).toBe(true);
    expect(owner.hasActiveWork).toBe(false);
  });

  it("does not send any check when the original caller already cancelled", async () => {
    const controller = new AbortController(),
      cause = new Error("original user cancellation");
    controller.abort(cause);
    const complete = vi.fn<WireAdapter["complete"]>(async () => result);
    const wire = adapter(complete);
    await expect(runSmoke(bound, wire, { signal: controller.signal })).rejects.toBe(cause);
    expect(complete).not.toHaveBeenCalled();
    expect(wire.stream).not.toHaveBeenCalled();
  });

  it("stops later checks when cancellation arrives during the original plain check", async () => {
    const controller = new AbortController(),
      cause = new Error("original mid-check cancellation");
    const complete = vi.fn<WireAdapter["complete"]>(async (_model, request) => {
      expect(request.messages).toEqual([{ role: "user", content: "Reply with exactly: OK" }]);
      controller.abort(cause);
      expect(request.signal?.aborted).toBe(true);
      return result;
    });
    const wire = adapter(complete);
    await expect(runSmoke(bound, wire, { signal: controller.signal })).rejects.toBe(cause);
    expect(complete).toHaveBeenCalledOnce();
    expect(wire.stream).not.toHaveBeenCalled();
  });

  it("refuses the next check when the original logical result has unclosed physical capacity", async () => {
    const ref = capacity();
    let original: CapacityAttempt | undefined;
    const complete = vi.fn<WireAdapter["complete"]>(async () => {
      const request = ref.owner.createRequest(ref.binding, {
        purpose: "probe",
        demand: { kind: "token-free" },
      });
      original = await ref.owner.acquire(request);
      expect(ref.owner.markSent(original, {})).toBe(true);
      return result;
    });
    const wire = adapter(complete);
    await expect(runSmoke(bound, wire, { capacity: ref })).rejects.toMatchObject({
      code: "TRANSPORT",
      message: "原模型检查请求关闭未确认；已停止后续检查及保存。",
    });
    expect(complete).toHaveBeenCalledOnce();
    expect(wire.stream).not.toHaveBeenCalled();
    expect(ref.owner.bindingSettled(ref.binding)).toBe(false);
    if (original === undefined) throw new Error("Original RAM physical attempt missing");
    expect(ref.owner.finish(original)).toBe(true);
    expect(ref.owner.bindingSettled(ref.binding)).toBe(true);
    expect(ref.owner.hasActiveWork).toBe(false);
  });
});
