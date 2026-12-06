import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ModelClient } from "../src/model/client.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";

const ports = vi.hoisted(() => ({
  load: vi.fn(),
  publish: vi.fn(),
  drain: vi.fn(),
  denied: vi.fn((): never => {
    throw new Error("Only the original in-memory startup owner may run");
  }),
}));
// Only persistent state IO is replaced. The client, owner, clock scheduler and
// CapacityChanges subscription/deadline implementation remain actual production.
vi.mock("../src/model/capacity-state.js", () => ({
  CapacityStateFile: class {
    load = ports.load;
    publish = ports.publish;
    drain = ports.drain;
    readonly hasActiveWork = false;
  },
}));
vi.mock("node:fs/promises", () => ({
  readFile: ports.denied,
  writeFile: ports.denied,
  open: ports.denied,
  mkdir: ports.denied,
  rename: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
  lstat: ports.denied,
  stat: ports.denied,
  realpath: ports.denied,
  readdir: ports.denied,
  access: ports.denied,
  chmod: ports.denied,
  chown: ports.denied,
  readlink: ports.denied,
  mkdtemp: ports.denied,
  copyFile: ports.denied,
  cp: ports.denied,
}));
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: ports.denied }));

const clients = new Set<ModelClient>();
const owners: ModelCapacityOwner[] = [];
const pending = new Set<Promise<unknown>>();
let subscriptions = 0;
let unsubscribed = 0;
let blocked: AggregateError | undefined;

function tracked<T>(promise: Promise<T>): Promise<T> {
  pending.add(promise);
  void promise.then(
    () => pending.delete(promise),
    () => pending.delete(promise),
  );
  return promise;
}
function createClient(): ModelClient {
  const client = new ModelClient({
    capacityStatePath: "RAM-only-state",
    authFile: "RAM-only-auth",
  });
  clients.add(client);
  return client;
}
function originalOwner(): ModelCapacityOwner {
  const owner = owners[0];
  if (owner === undefined || owners.length !== 1)
    throw new Error("Original capacity owner missing");
  return owner;
}

beforeEach(() => {
  if (blocked !== undefined) throw blocked;
  ports.denied.mockClear();
  ports.load.mockReset().mockResolvedValue(undefined);
  ports.publish.mockReset();
  ports.drain.mockReset().mockResolvedValue(undefined);
  subscriptions = 0;
  unsubscribed = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
  vi.setSystemTime(new Date("2026-10-19T00:00:00Z"));
  vi.stubGlobal("fetch", ports.denied);
  const initialize = ModelCapacityOwner.prototype.initialize;
  vi.spyOn(ModelCapacityOwner.prototype, "initialize").mockImplementation(function (
    this: ModelCapacityOwner,
    path,
  ) {
    owners.push(this);
    return initialize.call(this, path);
  });
  const observe = ModelCapacityOwner.prototype.observe;
  vi.spyOn(ModelCapacityOwner.prototype, "observe").mockImplementation(function (
    this: ModelCapacityOwner,
    listener,
  ) {
    const release = observe.call(this, listener);
    subscriptions += 1;
    let released = false;
    return () => {
      unsubscribed += 1;
      if (!released) {
        subscriptions -= 1;
        released = true;
      }
      release();
    };
  });
});
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    // Closing the actual owner wakes original pending waits, before timers are restored.
    for (const client of clients) client.close();
    await Promise.allSettled([...pending]);
    const results = await Promise.allSettled([...clients].map((client) => client.drain()));
    for (const result of results) if (result.status === "rejected") failures.push(result.reason);
    expect(subscriptions).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(ports.denied).not.toHaveBeenCalled();
  } catch (cause) {
    failures.push(cause);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
  if (failures.length) {
    blocked = new AggregateError(failures, "Original startup owners retained");
    throw blocked;
  }
  clients.clear();
  owners.length = 0;
  pending.clear();
});

describe("model smoke startup preparation", () => {
  it("waits for the original cold deadline and takes the warm path without another subscription", async () => {
    const client = createClient();
    await tracked(client.ready());
    const owner = originalOwner();
    const added = vi.spyOn(owner.lifetimeSignal, "addEventListener");
    const removed = vi.spyOn(owner.lifetimeSignal, "removeEventListener");
    expect(client.capacitySnapshot().startupUntilMonoMs).not.toBeNull();
    let settled = false;
    const waiting = tracked(client.waitForStartup());
    void waiting.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(subscriptions).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(client.capacitySnapshot().startupUntilMonoMs).toBeNull();
    expect(subscriptions).toBe(0);
    expect(unsubscribed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    const abort = added.mock.calls.find(([type]) => type === "abort");
    expect(abort).toBeDefined();
    expect(
      removed.mock.calls.some(([type, listener]) => type === "abort" && listener === abort?.[1]),
    ).toBe(true);
    await tracked(client.waitForStartup());
    expect(unsubscribed).toBe(1);
    expect(subscriptions).toBe(0);
    expect(client.capacitySnapshot().requests).toEqual([]);
    expect(ports.load).toHaveBeenCalledTimes(1);
  });

  it("rejects a pending wait with the same original close cause and removes its observer and timer", async () => {
    const client = createClient();
    await tracked(client.ready());
    const owner = originalOwner();
    const added = vi.spyOn(owner.lifetimeSignal, "addEventListener");
    const removed = vi.spyOn(owner.lifetimeSignal, "removeEventListener");
    const waiting = tracked(client.waitForStartup());
    await vi.advanceTimersByTimeAsync(0);
    expect(subscriptions).toBe(1);
    client.close();
    const originalCause: unknown = owner.lifetimeSignal.reason;
    await expect(waiting).rejects.toBe(originalCause);
    await tracked(client.drain());
    expect(subscriptions).toBe(0);
    expect(unsubscribed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    const abort = added.mock.calls.find(([type]) => type === "abort");
    expect(
      removed.mock.calls.some(([type, listener]) => type === "abort" && listener === abort?.[1]),
    ).toBe(true);
    await expect(tracked(client.waitForStartup())).rejects.toBe(originalCause);
  });
});
