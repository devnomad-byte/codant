import type { ModelClient } from "@codant/core/model";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ModelRequests } from "../src/model-rpc.js";
import { modelDiscoverResponseSchema } from "../src/model-discovery-protocol.js";

// Only configuration/startup/discovery ports are RAM; the router and strict projection are real.
vi.mock("@codant/core/model", () => ({
  runSmoke: () => {
    throw new Error("Discovery regression must not execute a model");
  },
}));

const pending = new Map<Promise<unknown>, { outcome?: PromiseSettledResult<unknown> }>();
const expected = new Map<Promise<unknown>, unknown>();
let retained: AggregateError | undefined;
let timerProof: (() => void) | undefined;
function own<T>(original: Promise<T>): Promise<T> {
  const row: { outcome?: PromiseSettledResult<unknown> } = {};
  pending.set(original, row);
  void original.then(
    (value) => {
      row.outcome = { status: "fulfilled", value };
    },
    (reason: unknown) => {
      row.outcome = { status: "rejected", reason };
    },
  );
  return original;
}
function gate() {
  let resolve!: (value: undefined) => void, reject!: (reason: unknown) => void;
  const promise = own(
    new Promise<undefined>((done, fail) => {
      resolve = done;
      reject = fail;
    }),
  );
  return { promise, resolve, reject };
}
function fixture() {
  const startup = gate(),
    entered = gate();
  const readHuntCheckConfig = vi.fn(async () => ({ configSource: "fixture/config.toml" }));
  const waitForStartup = vi.fn<(signal: AbortSignal) => Promise<undefined>>(() => {
    entered.resolve(undefined);
    return startup.promise;
  });
  const discover = vi.fn(async () => [
    {
      provider: "fixture",
      status: "unchanged" as const,
      added: [],
      skippedNonChat: ["embedding"],
    },
  ]);
  const send = vi.fn<(value: unknown) => boolean>(() => true);
  const fail = vi.fn(),
    failOperation = vi.fn();
  const runs: Promise<void>[] = [];
  const requests = new ModelRequests({
    modelClient: { readHuntCheckConfig, waitForStartup, discover } as unknown as ModelClient,
    discoveryEnabled: () => true,
    run: (operation, failed) => {
      const original = own(operation());
      runs.push(original);
      own(original.then(undefined, failed));
    },
    send,
    fail,
    failOperation,
  });
  return {
    startup,
    entered,
    readHuntCheckConfig,
    waitForStartup,
    discover,
    send,
    fail,
    failOperation,
    runs,
    requests,
  };
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(pending.size + expected.size).toBe(0);
  const timers = vi.spyOn(globalThis, "setTimeout");
  const cleared = vi.spyOn(globalThis, "clearTimeout");
  timerProof = () => {
    const handles = timers.mock.calls.flatMap((args, index) =>
      args[1] === 120_000 ? [timers.mock.results[index]?.value] : [],
    );
    expect(handles).toHaveLength(1);
    expect(handles[0]).toBeDefined();
    expect(cleared.mock.calls.filter(([handle]) => handle === handles[0])).toHaveLength(1);
  };
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  try {
    if ([...pending.values()].some(({ outcome }) => outcome === undefined))
      throw new Error("Original discovery gate or operation remains pending; retain it");
    const originals = [...pending.keys()];
    const outcomes = await Promise.allSettled(originals);
    const consumed = new Set<Promise<unknown>>();
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status !== "rejected") continue;
      const original = originals[index];
      if (
        original === undefined ||
        !expected.has(original) ||
        expected.get(original) !== outcome.reason
      )
        throw outcome.reason;
      consumed.add(original);
    }
    expect(consumed.size).toBe(expected.size);
    timerProof?.();
  } catch (cause) {
    retained = new AggregateError([cause], "Original discovery RAM graph and timer retained", {
      cause,
    });
    throw retained;
  }
  pending.clear();
  expected.clear();
  timerProof = undefined;
  vi.restoreAllMocks();
});

it("waits for original startup preparation before discovery and sends the strict result once", async () => {
  const f = fixture();
  expect(f.requests.handle("cold", "model/discover", { provider: "fixture" })).toBe(true);
  await f.entered.promise;
  expect(f.readHuntCheckConfig).toHaveBeenCalledTimes(1);
  expect(f.waitForStartup).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
  expect(f.discover).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.fail).not.toHaveBeenCalled();
  expect(f.failOperation).not.toHaveBeenCalled();
  f.startup.resolve(undefined);
  await Promise.all(f.runs);
  expect(f.discover).toHaveBeenCalledExactlyOnceWith({
    provider: "fixture",
    signal: expect.any(AbortSignal),
  });
  expect(f.send).toHaveBeenCalledExactlyOnceWith({
    jsonrpc: "2.0",
    id: "cold",
    result: {
      configSource: "fixture/config.toml",
      totals: { providers: 1, added: 0, skippedNonChat: 1, failed: 0 },
      reports: [
        {
          provider: "fixture",
          status: "unchanged",
          addedCount: 0,
          skippedNonChatCount: 1,
          added: [],
          skippedNonChat: ["embedding"],
          truncated: false,
        },
      ],
      truncated: false,
    },
  });
  const frame = f.send.mock.calls[0]?.[0];
  if (typeof frame !== "object" || frame === null || !("result" in frame))
    throw new Error("Original discovery result frame is missing");
  expect(modelDiscoverResponseSchema.safeParse(frame.result).success).toBe(true);
  expect(f.readHuntCheckConfig.mock.invocationCallOrder[0]).toBeLessThan(
    f.waitForStartup.mock.invocationCallOrder[0] ?? 0,
  );
  expect(f.waitForStartup.mock.invocationCallOrder[0]).toBeLessThan(
    f.discover.mock.invocationCallOrder[0] ?? 0,
  );
  expect(f.fail).not.toHaveBeenCalled();
  expect(f.failOperation).not.toHaveBeenCalled();
});

it("preserves the exact startup rejection without discovering or sending a result", async () => {
  const f = fixture(),
    cause = new Error("original startup owner rejected");
  expect(f.requests.handle("rejected", "model/discover", { provider: "fixture" })).toBe(true);
  await f.entered.promise;
  expect(f.discover).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
  f.startup.reject(cause);
  const original = f.runs[0];
  if (original === undefined) throw new Error("Original discovery operation was not captured");
  await expect(original).rejects.toBe(cause);
  expect(f.failOperation).toHaveBeenCalledExactlyOnceWith("rejected", cause);
  expect(f.waitForStartup).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
  expect(f.discover).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.fail).not.toHaveBeenCalled();
  expected.set(f.startup.promise, cause);
  expected.set(original, cause);
});

it("passes the original request deadline to startup preparation", async () => {
  const f = fixture();
  f.startup.resolve(undefined);
  let signal: AbortSignal | undefined;
  f.waitForStartup.mockImplementation((originalSignal) => {
    signal = originalSignal;
    f.entered.resolve(undefined);
    return new Promise<undefined>((_resolve, reject) => {
      originalSignal.addEventListener("abort", () => reject(originalSignal.reason), { once: true });
    });
  });
  expect(f.requests.handle("timeout", "model/discover", { provider: "fixture" })).toBe(true);
  await f.entered.promise;
  const timer = vi.mocked(setTimeout).mock.calls.find((args) => args[1] === 120_000)?.[0];
  if (typeof timer !== "function") throw new Error("Original request timer was not captured");
  timer();
  const original = f.runs[0];
  if (original === undefined || signal === undefined)
    throw new Error("Original startup operation was not captured");
  await expect(original).rejects.toBe(signal.reason);
  expected.set(original, signal.reason);
  expect(f.discover).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});
