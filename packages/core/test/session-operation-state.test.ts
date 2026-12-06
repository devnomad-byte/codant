import { expect, it, vi } from "vitest";
import { SessionOperations } from "../src/ant/session-operations.js";
import { BusStorageError } from "../src/bus/command-draft.js";

it("observes real busy transitions until the last FIFO operation settles and can unsubscribe", async () => {
  const operations = new SessionOperations(new AbortController().signal, () => undefined);
  const states: boolean[] = [],
    removed: boolean[] = [];
  expect(typeof operations.observe).toBe("function");
  const stop = operations.observe("S", () => states.push(operations.hasQueued("S")));
  const cancel = operations.observe("S", () => removed.push(operations.hasQueued("S")));
  cancel();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = operations.enqueue("S", () => gate);
  const second = operations.enqueue("S", () => "second");
  expect(states).toEqual([true]);
  expect(removed).toEqual([]);
  expect(operations.active).toBe(2);
  release();
  await first;
  expect(states).toEqual([true]);
  expect(await second).toBe("second");
  await operations.drain();
  expect(states).toEqual([true, false]);
  expect(operations.active).toBe(0);
  await operations.enqueue("S", () => "later");
  await vi.waitFor(() => expect(states).toEqual([true, false, true, false]));
  stop();
  const fresh: boolean[] = [];
  const stopFresh = operations.observe("S", () => fresh.push(operations.hasQueued("S")));
  stop();
  await operations.enqueue("S", () => undefined);
  await vi.waitFor(() => expect(fresh).toEqual([true, false]));
  expect(states).toEqual([true, false, true, false]);
  stopFresh();
});

it("isolates an observer exception from real operation results and other observers", async () => {
  const diagnostic = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const shutdown = new AbortController();
  const failures: unknown[] = [],
    states: boolean[] = [];
  const operations = new SessionOperations(shutdown.signal, (error) => {
    failures.push(error);
    shutdown.abort(error);
    operations.stopPending();
  });
  operations.observe("S", () => {
    throw new BusStorageError(new Error("OBSERVER_SECRET"));
  });
  operations.observe("S", () => states.push(operations.hasQueued("S")));
  try {
    expect(await operations.enqueue("S", () => "real result")).toBe("real result");
    await operations.drain();
    expect(states).toEqual([true, false]);
    expect(failures).toEqual([]);
    expect(shutdown.signal.aborted).toBe(false);
    expect(operations.active).toBe(0);
    expect(diagnostic.mock.calls.map(([text]) => String(text)).join("")).not.toContain(
      "OBSERVER_SECRET",
    );
  } finally {
    diagnostic.mockRestore();
  }
});
