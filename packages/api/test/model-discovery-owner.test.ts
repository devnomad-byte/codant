import { expect, it, vi } from "vitest";

import { DefaultSwarmOwner } from "../src/default-swarm-owner.js";

it("keeps startup waiting idle while shutdown cancels and drains its original promise", async () => {
  const ready = Promise.withResolvers<undefined>();
  const entered = Promise.withResolvers<undefined>();
  const operation = vi.fn(async () => []);
  let signal: AbortSignal | undefined;
  const owner = new DefaultSwarmOwner();
  owner.startModelDiscovery((originalSignal) => {
    signal = originalSignal;
    entered.resolve(undefined);
    return ready.promise;
  }, operation);
  await entered.promise;
  expect(owner.hasActiveWork).toBe(false);

  let closed = false;
  const closing = owner
    .close(() => true)
    .then(() => {
      closed = true;
    });
  await Promise.resolve();
  expect(signal?.aborted).toBe(true);
  expect(closed).toBe(false);
  ready.resolve(undefined);
  await closing;
  expect(operation).not.toHaveBeenCalled();
  expect(owner.resourcesConfirmed).toBe(true);
});

it("counts discovery as active after preparation and drains the original operation", async () => {
  const ready = Promise.withResolvers<undefined>();
  const entered = Promise.withResolvers<undefined>();
  const running = Promise.withResolvers<never[]>();
  let signal: AbortSignal | undefined;
  const owner = new DefaultSwarmOwner();
  owner.startModelDiscovery(
    () => ready.promise,
    (originalSignal) => {
      signal = originalSignal;
      entered.resolve(undefined);
      return running.promise;
    },
  );
  expect(owner.hasActiveWork).toBe(false);
  ready.resolve(undefined);
  await entered.promise;
  expect(owner.hasActiveWork).toBe(true);

  let closed = false;
  const closing = owner
    .close(() => true)
    .then(() => {
      closed = true;
    });
  await Promise.resolve();
  expect(signal?.aborted).toBe(true);
  expect(closed).toBe(false);
  running.resolve([]);
  await closing;
  expect(owner.resourcesConfirmed).toBe(true);
});
