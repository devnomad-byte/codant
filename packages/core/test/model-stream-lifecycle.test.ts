import { capacityAdapter as adapterForWire } from "./model-capacity-fixture.js";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { adapterForWire as actualAdapterForWire, ModelClient } from "../src/model/client.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { ModelFailure } from "../src/model/types.js";
import type { NeutralStreamEvent, WireType } from "../src/model/types.js";

const wires: WireType[] = ["openai-chat-completions", "anthropic-messages", "openai-responses"];
const request = { messages: [{ role: "user" as const, content: "fixture" }] };
const encoder = new TextEncoder();
const bound = (wire: WireType) => ({
  alias: "fixture",
  provider: "fixture",
  wire,
  baseUrl: "https://fixture.invalid/v1",
  model: "fixture",
  apiKey: "",
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  contextWindow: 128_000,
  streamIdleTimeoutMs: 1000,
  maxOutputTokens: 321,
});

describe("WIKI117 original SSE cancellation ownership", () => {
  function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  /** Only fetch/source cancellation and capacity scheduling are RAM replacements. */
  function fixture(wire: WireType, fetchImpl: typeof globalThis.fetch) {
    const scheduled = new Set<() => void>();
    const owner = new ModelCapacityOwner({
      now: () => 0,
      schedule(callback, delay) {
        if (!Number.isFinite(delay) || delay < 0 || scheduled.size >= 4)
          throw new Error("Unexpected RAM capacity schedule");
        scheduled.add(callback);
        return () => scheduled.delete(callback);
      },
    });
    const model = bound(wire);
    owner.apply(
      1,
      resolveCapacityConfig(
        undefined,
        { fixture: { base_url: model.baseUrl } },
        { fixture: { provider: "fixture" } },
      ),
    );
    const reference = {
      owner,
      binding: owner.bind({ kind: "model", name: "fixture" }),
      configRevision: 1,
      context: { purpose: "conversation" as const },
    };
    return {
      owner,
      model,
      adapter: actualAdapterForWire(wire, fetchImpl, () => reference),
      close() {
        // A genuine failed RAM cancel remains unknown; never fake finish or await its drain.
        owner.close();
        expect(scheduled.size).toBe(0);
      },
    };
  }

  async function retired(owner: ModelCapacityOwner) {
    expect(owner.snapshot().requests).toHaveLength(0);
    expect(owner.snapshot().bodies).toMatchObject({ count: 0, bytes: 0 });
    expect(owner.hasActiveWork).toBe(false);
    await owner.drain();
  }

  function closing(owner: ModelCapacityOwner) {
    expect(owner.snapshot().requests).toHaveLength(1);
    expect(owner.snapshot().requests[0]?.phase).toBe("closing");
    expect(owner.snapshot().bodies.count).toBe(1);
    expect(owner.snapshot().bodies.bytes).toBeGreaterThan(0);
    expect(owner.hasActiveWork).toBe(true);
  }

  it.each(wires)("%s retires the original attempt after transport-owned abort", async (wire) => {
    const caller = new AbortController(),
      reason = new Error("RAM caller cancellation");
    const reading = gate();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let transportSignal: AbortSignal | undefined;
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>(
      {
        start(value) {
          controller = value;
          value.enqueue(encoder.encode(frame(wire)));
        },
        pull() {
          reading.release();
        },
        cancel: cancelled,
      },
      { highWaterMark: 0 },
    );
    const f = fixture(wire, async (_input, init) => {
      transportSignal = init?.signal ?? undefined;
      transportSignal?.addEventListener("abort", () => controller.error(transportSignal?.reason), {
        once: true,
      });
      return new Response(body);
    });
    const outcome = collect(f.adapter.stream(f.model, { ...request, signal: caller.signal })).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await Promise.race([
        reading.promise,
        outcome.then((cause) => {
          throw new Error("RAM model ended before its original read", { cause });
        }),
      ]);
      caller.abort(reason);
      expect(await outcome).toBe(reason);
      expect(transportSignal).not.toBe(caller.signal);
      expect(transportSignal?.reason).toBeInstanceOf(ModelFailure);
      expect(transportSignal?.reason).toMatchObject({ code: "TIMEOUT" });
      expect(transportSignal?.reason).not.toBe(reason);
      expect(cancelled).not.toHaveBeenCalled();
      expect(body.locked).toBe(false);
      await retired(f.owner);
    } finally {
      caller.abort(new Error("Owned RAM fixture cleanup"));
      await outcome;
      f.close();
    }
  });

  it("closes a transport-aborted stream paused at yield", async () => {
    const caller = new AbortController(),
      reason = new Error("RAM yield cancellation");
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>(
      {
        start(value) {
          controller = value;
          value.enqueue(encoder.encode(frame("openai-chat-completions")));
        },
      },
      { highWaterMark: 0 },
    );
    const f = fixture("openai-chat-completions", async (_input, init) => {
      init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
        once: true,
      });
      return new Response(body);
    });
    const iterator = f.adapter
      .stream(f.model, { ...request, signal: caller.signal })
      [Symbol.asyncIterator]();
    try {
      expect(await iterator.next()).toMatchObject({ value: { kind: "text-delta", text: "OK" } });
      caller.abort(reason);
      expect(await iterator.next().catch((error: unknown) => error)).toBe(reason);
      expect(body.locked).toBe(false);
      await retired(f.owner);
    } finally {
      caller.abort(new Error("Owned RAM fixture cleanup"));
      try {
        await iterator.return?.();
      } finally {
        f.close();
      }
    }
  });

  it.each(["caller", "AbortError"] as const)(
    "retains ownership when underlying cancel genuinely rejects %s",
    async (failureKind) => {
      const caller = new AbortController(),
        reason = new Error("RAM genuine cancellation");
      const failure =
        failureKind === "caller" ? reason : new DOMException("RAM cancel failure", "AbortError");
      const cancelled = vi.fn(() => {
        throw failure;
      });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(frame("openai-chat-completions")));
        },
        cancel: cancelled,
      });
      // This RAM source deliberately stays readable when fetch's signal aborts.
      const f = fixture("openai-chat-completions", async () => new Response(body));
      const iterator = f.adapter
        .stream(f.model, { ...request, signal: caller.signal })
        [Symbol.asyncIterator]();
      try {
        expect(await iterator.next()).toMatchObject({ value: { kind: "text-delta", text: "OK" } });
        caller.abort(reason);
        const error: unknown = await iterator.next().catch((cause: unknown) => cause);
        if (failureKind === "caller") expect(error).toBe(reason);
        else {
          expect(error).toBeInstanceOf(AggregateError);
          if (!(error instanceof AggregateError)) throw error;
          expect(error.errors).toContain(reason);
          expect(error.errors).toContain(failure);
        }
        expect(cancelled).toHaveBeenCalledTimes(1);
        expect(body.locked).toBe(false);
        closing(f.owner);
      } finally {
        caller.abort(new Error("Owned RAM fixture cleanup"));
        try {
          await iterator.return?.();
        } finally {
          f.close();
        }
      }
    },
  );

  it("waits for the original delayed cancel before retiring ownership", async () => {
    const caller = new AbortController();
    const entered = gate(),
      release = gate();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(frame("openai-chat-completions")));
      },
      async cancel() {
        entered.release();
        await release.promise;
      },
    });
    const f = fixture("openai-chat-completions", async () => new Response(body));
    const iterator = f.adapter
      .stream(f.model, { ...request, signal: caller.signal })
      [Symbol.asyncIterator]();
    let settled = false;
    let cleanup: Promise<IteratorResult<NeutralStreamEvent>> | undefined;
    try {
      expect(await iterator.next()).toMatchObject({ value: { kind: "text-delta", text: "OK" } });
      caller.abort(new Error("RAM delayed cancellation"));
      cleanup = iterator.return?.();
      const outcome = cleanup?.then(
        () => {
          settled = true;
        },
        (cause: unknown) => {
          settled = true;
          throw cause;
        },
      );
      await Promise.race([
        entered.promise,
        outcome?.then(() => {
          throw new Error("RAM iterator ended before source cancellation");
        }),
      ]);
      expect(settled).toBe(false);
      expect(body.locked).toBe(true);
      closing(f.owner);
      release.release();
      await outcome;
      expect(settled).toBe(true);
      expect(body.locked).toBe(false);
      await retired(f.owner);
    } finally {
      release.release();
      caller.abort(new Error("Owned RAM fixture cleanup"));
      try {
        await (cleanup ?? iterator.return?.());
      } finally {
        f.close();
      }
    }
  });
});
const frame = (wire: WireType) =>
  `data: ${JSON.stringify(
    wire === "openai-chat-completions"
      ? { choices: [{ delta: { content: "OK" } }] }
      : wire === "anthropic-messages"
        ? { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } }
        : { type: "response.output_text.delta", delta: "OK" },
  )}\n\n`;
const completePayload = (wire: WireType) =>
  wire === "openai-chat-completions"
    ? { choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }
    : wire === "anthropic-messages"
      ? { content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" }
      : {
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
        };
async function collect(stream: AsyncIterable<NeutralStreamEvent>) {
  const events: NeutralStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
afterEach(() => vi.useRealTimers());

describe("DDD05 binding and real stream ownership", () => {
  it.each([false, true])(
    "captures configured defaults for authenticated=%s",
    async (authenticated) => {
      const root = await mkdtemp(join(tmpdir(), "codant-model-defaults-"));
      const configFile = join(root, "config.toml");
      const authFile = join(root, "auth.toml");
      const config = (tokens: number) =>
        `default_model = "fixture"\n[providers.fixture]\ntype = "openai-chat-completions"\nbase_url = "https://fixture.invalid"\n${authenticated ? "" : 'auth = "none"\n'}stream_idle_timeout_ms = 1000\n[models.fixture]\nprovider = "fixture"\nmodel = "fixture"\nmax_output_tokens = ${tokens}\n`;
      await writeFile(configFile, config(321));
      if (authenticated)
        await writeFile(authFile, '[fixture]\napi_key = "fixture-only"\n', { mode: 0o600 });
      const client = new ModelClient({ configFile, authFile });
      const first = await client.bind();
      await writeFile(configFile, config(654));
      expect(first).toMatchObject({ maxOutputTokens: 321, streamIdleTimeoutMs: 1000 });
      expect(await client.bind()).toMatchObject({
        maxOutputTokens: 654,
        streamIdleTimeoutMs: 1000,
      });
    },
  );

  it.each(wires)("%s uses bound output default and request override", async (wire) => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = adapterForWire(wire, async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(completePayload(wire));
    });
    await adapter.complete(bound(wire), request);
    await adapter.complete(bound(wire), { ...request, maxOutputTokens: 17 });
    const field = wire === "openai-responses" ? "max_output_tokens" : "max_tokens";
    expect(bodies.map((body) => body[field])).toEqual([321, 17]);
  });

  it.each(wires)("%s waits for actual cancellation on consumer break", async (wire) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(frame(wire)));
      },
      async cancel() {
        await gate;
        cancelled = true;
      },
    });
    const stream = adapterForWire(wire, async () => new Response(body)).stream(
      bound(wire),
      request,
    );
    const iterator = stream[Symbol.asyncIterator]();
    expect(await iterator.next()).toMatchObject({ value: { kind: "text-delta", text: "OK" } });
    let settled = false;
    const closing = iterator.return?.().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const premature = settled;
    release();
    await closing;
    expect(premature).toBe(false);
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
  });

  it.each(wires)("%s enforces idle timeout and closes the raw body", async (wire) => {
    vi.useFakeTimers();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
      cancel() {
        cancelled = true;
      },
    });
    let settled = false;
    const reading = collect(
      adapterForWire(wire, async () => new Response(body)).stream(bound(wire), request),
    ).then((events) => {
      settled = true;
      return events;
    });
    await vi.advanceTimersByTimeAsync(1001);
    const withinDeadline = settled;
    if (!settled) controller.error(new Error("fixture stops old unbounded reader"));
    const events = await reading;
    expect(withinDeadline).toBe(true);
    expect(events.at(-1)).toMatchObject({
      kind: "finish",
      reason: "error",
      failure: { code: "TIMEOUT" },
    });
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
  });

  it.each(wires)("%s preserves owned caller abort and closes the body", async (wire) => {
    const signalOwner = new AbortController();
    const reason = new Error("fixture cancellation");
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    const adapter = adapterForWire(wire, async (_input, init) => {
      init?.signal?.addEventListener("abort", () => controller.error(reason), { once: true });
      return new Response(body);
    });
    const reading = collect(
      adapter.stream(bound(wire), { ...request, signal: signalOwner.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const outcome = reading.then(
      () => "resolved",
      (error: unknown) => error,
    );
    signalOwner.abort(reason);
    const result = await outcome;
    expect(result).toBe(reason);
    expect(body.locked).toBe(false);
  });

  it("does not time out while raw comment bytes keep arriving", async () => {
    vi.useFakeTimers();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    const reading = collect(
      adapterForWire("openai-chat-completions", async () => new Response(body)).stream(
        bound("openai-chat-completions"),
        request,
      ),
    );
    let settled = false;
    void reading.then(() => {
      settled = true;
    });
    for (let count = 0; count < 3; count += 1) {
      await vi.advanceTimersByTimeAsync(900);
      controller.enqueue(encoder.encode(": ping\n\n"));
      await vi.advanceTimersByTimeAsync(0);
    }
    const early = settled;
    controller.enqueue(
      encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
    );
    await reading;
    expect(early).toBe(false);
  });

  it.each(wires)("%s honors cancellation during terminal cleanup", async (wire) => {
    let entered!: () => void, release!: () => void;
    const cleaning = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const terminal =
      wire === "openai-chat-completions"
        ? 'data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        : wire === "anthropic-messages"
          ? 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\ndata: {"type":"message_stop"}\n\n'
          : 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(terminal));
      },
      async cancel() {
        entered();
        await gate;
      },
    });
    const owner = new AbortController(),
      reason = new Error("cancel while cleaning");
    const outcome = collect(
      adapterForWire(wire, async () => new Response(body)).stream(bound(wire), {
        ...request,
        signal: owner.signal,
      }),
    ).catch((error: unknown) => error);
    await cleaning;
    owner.abort(reason);
    release();
    expect(await outcome).toBe(reason);
    expect(body.locked).toBe(false);
  });

  it.each(wires)("%s owned abort error lifecycle preserves custom reason", async (wire) => {
    const owner = new AbortController(),
      reason = new Error("custom owner cancellation");
    const standardAbort = new DOMException("The operation was aborted.", "AbortError");
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    const adapter = adapterForWire(wire, async (_input, init) => {
      init?.signal?.addEventListener("abort", () => controller.error(standardAbort), {
        once: true,
      });
      return new Response(body);
    });
    const outcome = collect(
      adapter.stream(bound(wire), { ...request, signal: owner.signal }),
    ).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 0));
    owner.abort(reason);
    expect(await outcome).toBe(reason);
    expect(body.locked).toBe(false);
  });

  it("parser error lifecycle retains primary and genuine cleanup error", async () => {
    const cleanupFailure = new Error("genuine cancel failure");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: invalid json\n\n"));
      },
      cancel() {
        throw cleanupFailure;
      },
    });
    const error: unknown = await collect(
      adapterForWire("anthropic-messages", async () => new Response(body)).stream(
        bound("anthropic-messages"),
        request,
      ),
    ).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw error;
    expect(error.errors.some((failure: unknown) => failure instanceof SyntaxError)).toBe(true);
    expect(error.errors).toContain(cleanupFailure);
    expect(body.locked).toBe(false);
  });
});
