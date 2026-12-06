import { expect, it, vi } from "vitest";

import { observeSessionInputViews } from "../src/session-input-view-client.js";
import type { SessionInputViewWire } from "../src/session-input-view-protocol.js";
import { SessionInputViews } from "../src/session-input-view.js";
import { SessionInputViewRequests } from "../src/session-input-view-rpc.js";

function harness() {
  const owner = {},
    views = new SessionInputViews();
  const listeners = new Set<(value: unknown) => void>();
  const pending = new Map<
    string,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();
  const retired = vi.fn();
  let next = 0;
  let connected = true;
  const requests = new SessionInputViewRequests({
    views,
    get accepting() {
      return connected;
    },
    capture: () => ({ owner, current: () => connected, watchUnavailable: () => () => undefined }),
    send: (value, done) => {
      const frame = value as { id?: string; method?: string; result?: unknown; params?: unknown };
      queueMicrotask(() => {
        if (frame.id !== undefined) {
          const request = pending.get(frame.id);
          pending.delete(frame.id);
          request?.resolve(frame.result);
        } else if (frame.method === "session/inputViewChanged") {
          for (const listener of listeners) listener(frame.params);
        }
        done?.();
      });
      return true;
    },
    fail: (id, code) => {
      if (id === null) return;
      const request = pending.get(id);
      pending.delete(id);
      request?.reject(Object.assign(new Error("rpc"), { code }));
    },
    close: () => {
      connected = false;
    },
  });
  const connection = {
    call(method: string, params: Record<string, unknown>): Promise<unknown> {
      const id = String(++next);
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        if (!requests.handle(id, method, params)) reject(new Error("unknown method"));
      });
    },
    current: () => connected,
    listen(listener: (value: unknown) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isMethodNotFound: () => false,
    retire: retired,
  };
  const publish = (number: number, text = `input-${number}`): void =>
    views.publish({
      sessionOwner: owner,
      sessionId: "s",
      taskId: `task-${number}`,
      turnId: `turn-${number}`,
      generation: 1,
      submissionId: `submission-${number}`,
      imageCount: 0,
      fileCount: 0,
      text,
    });
  return { connection, views, publish, requests, listeners, retired };
}

it("observes a real RPC owner and reads all pages with exact UTF-16 integrity", async () => {
  const h = harness();
  const input = vi.fn((value: SessionInputViewWire) => value.recordId),
    incomplete = vi.fn();
  const observer = await observeSessionInputViews(h.connection, "s", { input, incomplete });
  expect(observer).toBeDefined();
  expect(incomplete).toHaveBeenCalledWith("实时输入缓存不代表完整历史；较早内容请查看会话历史。");
  const text = `开始😀\ud800${"x".repeat(9000)}结束`;
  h.publish(1, text);
  await vi.waitFor(() => expect(input).toHaveBeenCalledOnce());
  const metadata = input.mock.calls[0]?.[0];
  if (observer === undefined || metadata === undefined) throw new Error("missing original view");
  expect(await observer.read(metadata)).toBe(text);
  await observer.close();
  expect(h.listeners.size).toBe(0);
  expect(h.retired).not.toHaveBeenCalled();
});

it("refreshes a stale initial snapshot once and preserves all original record identities", async () => {
  const h = harness();
  for (let index = 0; index < 6; index++) h.publish(index);
  let changed = false;
  const originalCall = h.connection.call.bind(h.connection);
  h.connection.call = (method, params) => {
    if (method === "session/inputViewList" && params.after !== 0 && !changed) {
      changed = true;
      h.publish(6);
    }
    return originalCall(method, params);
  };
  const found = new Set<string>();
  const observer = await observeSessionInputViews(h.connection, "s", {
    input: (input) => found.add(input.taskId),
    incomplete: () => undefined,
  });
  expect(found).toEqual(new Set(Array.from({ length: 7 }, (_, index) => `task-${index}`)));
  await observer?.close();
});

it("does not retire the original socket when an intentional selection change overtakes observe", async () => {
  let resolve!: (value: unknown) => void;
  const pending = new Promise<unknown>((done) => {
    resolve = done;
  });
  let cancelled = false;
  const retired = vi.fn(),
    stop = vi.fn();
  const connection = {
    call: () => pending,
    current: () => !cancelled,
    sameOwner: () => true,
    cancelled: () => cancelled,
    ownerWillChange: () => cancelled,
    listen: () => stop,
    isMethodNotFound: () => false,
    retire: retired,
  };
  const result = observeSessionInputViews(connection, "s", {
    input: () => undefined,
    incomplete: () => undefined,
  });
  cancelled = true;
  resolve({
    sessionId: "s",
    subscriptionId: "11111111-1111-4111-8111-111111111111",
    epoch: "22222222-2222-4222-8222-222222222222",
    version: 0,
    oldestRetainedVersion: 1,
    droppedThrough: 0,
    gap: false,
    historyUnknown: true,
    volatile: true,
    inputs: [],
  });
  expect(await result).toBeUndefined();
  expect(stop).toHaveBeenCalledOnce();
  expect(retired).not.toHaveBeenCalled();
});
