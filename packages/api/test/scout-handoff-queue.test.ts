import { resolve } from "node:path";
import { expect, it, vi } from "vitest";

import { ScoutHandoffQueue } from "../src/scout-handoff-queue.js";

type HandoffRequest = Parameters<ScoutHandoffQueue["acquire"]>[0];

function request(dir: string): HandoffRequest {
  return {
    root: { executionRoot: resolve(dir) } as HandoffRequest["root"],
    signal: new AbortController().signal,
    assertCurrent: () => {},
    assertSettled: () => {},
  };
}

it("waits for a sibling's closed transfer and keeps other parents independent", async () => {
  const queue = new ScoutHandoffQueue();
  const input = request("parent");
  const first = await queue.acquire(input);
  const ready = vi.fn();
  const second = queue.acquire(input).then((release) => {
    ready();
    return release;
  });
  const independent = await queue.acquire(request("other-parent"));
  expect(ready).not.toHaveBeenCalled();
  independent();
  first();
  (await second)();
  expect(ready).toHaveBeenCalledOnce();
});

it("removes an aborted waiter and holds the queue until the original transfer returns", async () => {
  const queue = new ScoutHandoffQueue();
  const input = request("parent");
  const first = await queue.acquire(input);
  const controller = new AbortController();
  const error = new Error("waiting child cancelled");
  const aborted = expect(queue.acquire({ ...input, signal: controller.signal })).rejects.toBe(
    error,
  );
  const current = vi.fn();
  const third = queue.acquire({ ...input, assertCurrent: current });
  controller.abort(error);
  await aborted;
  expect(current).toHaveBeenCalledTimes(1);
  first();
  (await third)();
  expect(current).toHaveBeenCalledTimes(2);
});

it("refuses successors until the original physical closure is confirmed", async () => {
  const queue = new ScoutHandoffQueue();
  const input = request("parent");
  const error = new Error("original transfer still owns a physical resource");
  let closed = false;
  const first = await queue.acquire({
    ...input,
    assertSettled: () => {
      if (!closed) throw error;
    },
  });
  const waiting = expect(queue.acquire(input)).rejects.toMatchObject({ cause: error });
  await expect(queue.acquire(request("parent"))).rejects.toThrow("未接受另一现场身份");
  first();
  await waiting;
  await expect(queue.acquire(request("parent"))).rejects.toMatchObject({ cause: error });
  closed = true;
  const admitted = await queue.acquire(request("parent"));
  admitted();
});
