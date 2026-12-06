import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readJsonBody } from "../src/model/json-body.js";
import { ChatCompletionsAdapter } from "../src/model/chat.js";
import { AnthropicMessagesAdapter } from "../src/model/anthropic.js";
import { OpenAIResponsesAdapter } from "../src/model/responses.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import type { ModelCapacityReference } from "../src/model/client.js";
import { ModelFailure } from "../src/model/types.js";
import type { BoundModel, WireType } from "../src/model/types.js";

// Deliberately independent of implementation constants: these are the approved
// receiving limits. All bodies, fetches and capacity clocks stay in RAM.
const BYTE_LIMIT = 16 * 1024 * 1024;
const EMPTY_LIMIT = 65_536;
const encoder = new TextEncoder();
beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("Real network is forbidden in the JSON body fixture");
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function response(
  chunks: Iterable<Uint8Array>,
  cancel: () => void | Promise<void> = () => {},
  contentLength?: string,
) {
  const iterator = chunks[Symbol.iterator]();
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const next = iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: 200,
    headers: contentLength === undefined ? {} : { "content-length": contentLength },
  });
}

function read(original: Response) {
  const closed = vi.fn();
  const retained = new Map<string, object>();
  const result = readJsonBody(original, new AbortController().signal, closed, (role, value) => {
    retained.set(role, value);
  });
  return { result, closed, retained };
}

function capacity(wire: WireType) {
  const timers = new Set<() => void>();
  const owner = new ModelCapacityOwner({
    now: () => 0,
    schedule: (callback, delay) => {
      if (!Number.isFinite(delay) || delay < 0 || timers.size >= 4)
        throw new Error("Unexpected capacity timer registration");
      timers.add(callback);
      return () => {
        timers.delete(callback);
      };
    },
  });
  const settle = vi.fn();
  const unknown = vi.fn();
  const reserve = vi.fn(() => ({ id: "ram-budget-ticket", settle, unknown }));
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    wire,
    baseUrl: "https://fixture.invalid/v1",
    model: "fixture",
    apiKey: "",
    contextWindow: 8192,
    maxOutputTokens: 16,
    retry: { maxRetries: 2, initialDelayMs: 1, maxDelayMs: 2 },
    streamIdleTimeoutMs: 1000,
    budgetScope: {
      rootId: "ram-root",
      taskId: "ram-task",
      purpose: "message",
      reserve,
      reserveSearch: () => {
        throw new Error("No search is permitted in the JSON body fixture");
      },
    },
  };
  owner.apply(
    1,
    resolveCapacityConfig(
      undefined,
      { fixture: { base_url: bound.baseUrl } },
      { fixture: { provider: bound.provider } },
    ),
  );
  const reference: ModelCapacityReference = Object.freeze({
    owner,
    binding: owner.bind({ kind: "model", name: bound.alias }),
    configRevision: 1,
    context: Object.freeze({ purpose: "conversation" as const }),
  });
  return {
    bound,
    owner,
    reference,
    settle,
    unknown,
    reserve,
    close: () => {
      // A rejected physical cancellation deliberately retains unknown ownership;
      // do not fake finish it or wait indefinitely on owner.drain().
      owner.close();
      expect(timers.size).toBe(0);
    },
  };
}

describe("WIKI-070 successful JSON receiving limits", () => {
  it("accepts exactly 16 MiB of complete JSON with a UTF-8 scalar split across chunks", async () => {
    const bytes = new Uint8Array(BYTE_LIMIT).fill(120);
    bytes[0] = 34;
    bytes[bytes.length - 1] = 34;
    bytes.set(encoder.encode("😀"), 4095);
    const cancelled = vi.fn();
    const original = response(
      [bytes.subarray(0, 4096), bytes.subarray(4096, 8192), bytes.subarray(8192)],
      cancelled,
    );
    const operation = read(original);
    const value = await operation.result;
    expect(typeof value).toBe("string");
    expect((value as string).length).toBe(BYTE_LIMIT - 4);
    expect((value as string).slice(4094, 4096)).toBe("😀");
    expect(cancelled).not.toHaveBeenCalled();
    expect(operation.closed).toHaveBeenCalledTimes(1);
    expect(original.body?.locked).toBe(false);
  });

  it("rejects single-chunk and cumulative actual byte overflow before decoding the excess chunk", async () => {
    const bytes = new Uint8Array(BYTE_LIMIT + 1).fill(120);
    bytes.set(encoder.encode("PRIVATE_PROVIDER_BODY"));
    for (const chunks of [[bytes], [bytes.subarray(0, BYTE_LIMIT), bytes.subarray(BYTE_LIMIT)]]) {
      const cancelled = vi.fn();
      const original = response(chunks, cancelled, "1");
      const decode = vi.spyOn(TextDecoder.prototype, "decode");
      try {
        const operation = read(original);
        const failure: unknown = await operation.result.catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(ModelFailure);
        expect(failure).toMatchObject({ code: "INVALID" });
        expect((failure as Error).message).not.toContain("PRIVATE_PROVIDER_BODY");
        expect(decode).toHaveBeenCalledTimes(chunks.length - 1);
        expect(cancelled).toHaveBeenCalledTimes(1);
        expect(operation.closed).toHaveBeenCalledTimes(1);
        expect(original.body?.locked).toBe(false);
      } finally {
        decode.mockRestore();
      }
    }
  });

  it("accepts the empty-chunk limit and counts further empty chunks across intervening nonempty data", async () => {
    for (const over of [false, true]) {
      function* chunks() {
        for (let index = 0; index < EMPTY_LIMIT + (over ? 1 : 0); index++) {
          if (index === EMPTY_LIMIT / 2) yield encoder.encode(" ");
          yield new Uint8Array(0);
        }
        yield encoder.encode("{}");
      }
      const cancelled = vi.fn();
      const original = response(chunks(), cancelled);
      const operation = read(original);
      if (over) await expect(operation.result).rejects.toMatchObject({ code: "INVALID" });
      else expect(await operation.result).toEqual({});
      expect(cancelled).toHaveBeenCalledTimes(over ? 1 : 0);
      expect(operation.closed).toHaveBeenCalledTimes(1);
      expect(original.body?.locked).toBe(false);
    }
  });

  it("waits for the original delayed cancellation before releasing the lock or reporting physical closure", async () => {
    const gate = deferred(),
      started = deferred();
    const original = response([new Uint8Array(BYTE_LIMIT + 1)], () => {
      started.resolve();
      return gate.promise;
    });
    const operation = read(original);
    let settled = false;
    const result = operation.result
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    try {
      await started.promise;
      expect(operation.retained.has("reader")).toBe(true);
      expect(operation.retained.get("cancel")).toBeInstanceOf(Promise);
      expect(operation.closed).not.toHaveBeenCalled();
      expect(settled).toBe(false);
      expect(original.body?.locked).toBe(true);
      gate.resolve();
      expect(await result).toMatchObject({ code: "INVALID" });
      expect(operation.closed).toHaveBeenCalledTimes(1);
      expect(original.body?.locked).toBe(false);
    } finally {
      gate.resolve();
      await result;
    }
  });

  it("keeps the real capacity owner unresolved when the original cancellation rejects", async () => {
    const fixture = capacity("openai-chat-completions");
    const cancelled = vi.fn(async () => {
      throw new Error("RAM cancellation rejection");
    });
    const original = response([new Uint8Array(BYTE_LIMIT + 1)], cancelled);
    const fetch = vi.fn(async () => original);
    const adapter = new ChatCompletionsAdapter(fetch, () => fixture.reference);
    try {
      await expect(
        adapter.complete(fixture.bound, { messages: [{ role: "user", content: "fixture" }] }),
      ).rejects.toMatchObject({ code: "TRANSPORT" });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(fixture.settle).not.toHaveBeenCalled();
      expect(fixture.unknown).toHaveBeenCalledTimes(1);
      expect(fixture.unknown).toHaveBeenCalledWith("response-incomplete", {});
      expect(original.body?.locked).toBe(true);
      expect(fixture.owner.hasActiveWork).toBe(true);
      expect(fixture.owner.snapshot().requests).toHaveLength(1);
      expect(fixture.owner.snapshot().requests[0]?.phase).toBe("closing");
      expect(fixture.owner.snapshot().bodies.count).toBe(1);
    } finally {
      fixture.close();
    }
  });

  it("rejects oversized success bodies on all three real complete wires without replay or zero settlement", async () => {
    const excess = new Uint8Array(BYTE_LIMIT + 1);
    for (const Adapter of [
      ChatCompletionsAdapter,
      OpenAIResponsesAdapter,
      AnthropicMessagesAdapter,
    ]) {
      const cancelled = vi.fn();
      const original = response([excess], cancelled);
      const fetch = vi.fn(async () => original);
      const adapter = new Adapter(fetch, () => fixture.reference);
      const fixture = capacity(adapter.wire);
      try {
        await expect(
          adapter.complete(fixture.bound, { messages: [{ role: "user", content: "fixture" }] }),
        ).rejects.toMatchObject({ code: "INVALID" });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fixture.reserve).toHaveBeenCalledTimes(1);
        expect(fixture.settle).not.toHaveBeenCalled();
        expect(fixture.unknown).toHaveBeenCalledTimes(1);
        expect(fixture.unknown).toHaveBeenCalledWith("response-incomplete", {});
        expect(cancelled).toHaveBeenCalledTimes(1);
        expect(original.body?.locked).toBe(false);
        expect(fixture.owner.hasActiveWork).toBe(false);
        expect(fixture.owner.snapshot().requests).toHaveLength(0);
        expect(fixture.owner.snapshot().bodies.count).toBe(0);
      } finally {
        fixture.close();
      }
    }
  });
});
