import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionControlRequests } from "../src/session-control-rpc.js";
import type { ScoutRuntimeLike } from "../src/connection-types.js";

const pending = new Set<Promise<unknown>>(),
  work: Promise<void>[] = [];
let retained: unknown;
function track<T>(original: Promise<T>): Promise<T> {
  pending.add(original);
  void original.then(
    () => {
      pending.delete(original);
    },
    () => {
      pending.delete(original);
    },
  );
  return original;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
});
afterEach(async () => {
  if (pending.size) {
    retained = { pending, work };
    throw new Error("Original session/context API graph retained", { cause: retained });
  }
  await Promise.all(work);
  work.length = 0;
});
function host(sessions: Partial<ScoutRuntimeLike["sessions"]>) {
  const send = vi.fn(() => true),
    fail = vi.fn(),
    failOperation = vi.fn();
  const requests = new SessionControlRequests({
    runtime: { sessions } as ScoutRuntimeLike,
    approvals: undefined,
    ownerId: "ram-owner",
    sessionId: "s",
    setStartupMode: () => {
      throw new Error("Unexpected mode mutation");
    },
    run: (operation, onFailure) => {
      const original = track(operation());
      work.push(track(original.then(undefined, onFailure)));
    },
    send,
    fail,
    failOperation,
  });
  return { requests, send, fail, failOperation };
}
const breakdown = {
  systemEstimate: 2000,
  historyTokens: 10,
  toolResults: 0,
  clearedResults: 0,
  compactCount: 0,
  usedTokens: 2010,
  contextWindow: 32768,
  ratio: 0.06,
  source: "estimate" as const,
};

it("awaits the real async session/context path without sync fallback on pending, failure or missing sessions, and supports an old sync-only runtime", async () => {
  let release: ((value: typeof breakdown) => void) | undefined;
  const gate = track(
    new Promise<typeof breakdown>((done) => {
      release = done;
    }),
  );
  const read = vi.fn(() => gate),
    sync = vi.fn(() => breakdown);
  const f = host({ readContextBreakdown: read, contextBreakdown: sync });
  expect(f.requests.handle("one", "session/context", { sessionId: "s" })).toBe(true);
  expect(read).toHaveBeenCalledWith("s");
  expect(sync).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.fail).not.toHaveBeenCalled();
  if (!release) throw new Error("Original API gate missing");
  release(breakdown);
  await Promise.all(work);
  expect(f.send).toHaveBeenCalledExactlyOnceWith({ jsonrpc: "2.0", id: "one", result: breakdown });
  expect(f.failOperation).not.toHaveBeenCalled();
  expect(sync).not.toHaveBeenCalled();

  const reason = new Error("Original async context refusal");
  const refused = host({
    readContextBreakdown: () => track(Promise.reject(reason)),
    contextBreakdown: sync,
  });
  refused.requests.handle("two", "session/context", { sessionId: "s" });
  await Promise.all(work);
  expect(refused.failOperation).toHaveBeenCalledExactlyOnceWith("two", reason);
  expect(refused.send).not.toHaveBeenCalled();
  expect(sync).not.toHaveBeenCalled();

  const missing = host({
    readContextBreakdown: () => track(Promise.resolve(undefined)),
    contextBreakdown: sync,
  });
  missing.requests.handle("three", "session/context", { sessionId: "missing" });
  await Promise.all(work);
  expect(missing.fail).toHaveBeenCalledExactlyOnceWith("three", -32022, "会话不存在");
  expect(missing.send).not.toHaveBeenCalled();
  expect(sync).not.toHaveBeenCalled();

  const legacy = host({ contextBreakdown: sync });
  legacy.requests.handle("four", "session/context", { sessionId: "s" });
  await Promise.all(work);
  expect(sync).toHaveBeenCalledExactlyOnceWith("s");
  expect(legacy.send).toHaveBeenCalledExactlyOnceWith({
    jsonrpc: "2.0",
    id: "four",
    result: breakdown,
  });
  expect(legacy.failOperation).not.toHaveBeenCalled();
});
