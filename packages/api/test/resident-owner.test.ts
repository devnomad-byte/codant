import { expect, it, vi } from "vitest";
import type { QueenAnt } from "@codant/core/ant";
import { BusError } from "@codant/core/bus";
import type { TaskStore } from "@codant/core/bus";

import { DefaultSwarmOwner } from "../src/default-swarm-owner.js";
import type { ScoutRuntime } from "../src/scout.js";

it("waits for the original resident before retiring it once during normal shutdown", async () => {
  const gate = Promise.withResolvers<undefined>();
  let active = true;
  const queen = {
    quiesce: vi.fn(),
    close: vi.fn(),
    drain: vi.fn(() => gate.promise),
    get hasActiveWork() {
      return active;
    },
  } as unknown as QueenAnt;
  const owner = new DefaultSwarmOwner();
  const retire = vi.fn();
  owner.queen = queen;
  owner.retainResident(queen, retire);

  const closing = owner.close(() => true);
  await Promise.resolve();
  expect(queen.quiesce).toHaveBeenCalledOnce();
  expect(retire).not.toHaveBeenCalled();
  active = false;
  gate.resolve(undefined);
  await closing;
  expect(retire).toHaveBeenCalledOnce();
  expect(queen.close).toHaveBeenCalledOnce();
  expect(vi.mocked(queen.close).mock.invocationCallOrder[0]).toBeGreaterThan(
    retire.mock.invocationCallOrder[0] ?? 0,
  );
  expect(owner.resourcesConfirmed).toBe(true);
});

it("retains an unconfirmed retirement and does not retry it or close the store", async () => {
  const queen = {
    quiesce: vi.fn(),
    close: vi.fn(),
    drain: vi.fn(async () => undefined),
    hasActiveWork: false,
  } as unknown as QueenAnt;
  const closeStore = vi.fn();
  const owner = new DefaultSwarmOwner();
  const retire = vi.fn(() => {
    throw new Error("commit outcome unconfirmed");
  });
  owner.queen = queen;
  owner.taskStore = { close: closeStore } as unknown as TaskStore;
  owner.retainResident(queen, retire);

  await expect(owner.close(() => true)).rejects.toThrow();
  await expect(owner.close(() => true)).rejects.toThrow();
  expect(retire).toHaveBeenCalledOnce();
  expect(closeStore).not.toHaveBeenCalled();
  expect(owner.resourcesConfirmed).toBe(false);
});

it("does not retire a partially initialized resident", async () => {
  const queen = {
    quiesce: vi.fn(),
    close: vi.fn(),
    drain: vi.fn(async () => undefined),
    hasActiveWork: false,
  } as unknown as QueenAnt;
  const owner = new DefaultSwarmOwner();
  const retire = vi.fn();
  owner.queen = queen;
  owner.retainResident(queen, retire);

  await owner.close();
  expect(retire).not.toHaveBeenCalled();
  expect(queen.quiesce).not.toHaveBeenCalled();
  expect(queen.close).toHaveBeenCalled();
});

it("closes physical resources after a confirmed pre-commit rejection", async () => {
  const queen = {
    quiesce: vi.fn(),
    close: vi.fn(),
    drain: vi.fn(async () => undefined),
    hasActiveWork: false,
  } as unknown as QueenAnt;
  const failure = new BusError("staleLease", "resident lease no longer belongs to this owner");
  const retire = vi.fn(() => {
    throw failure;
  });
  const closeStore = vi.fn();
  const owner = new DefaultSwarmOwner();
  owner.queen = queen;
  owner.taskStore = { close: closeStore } as unknown as TaskStore;
  owner.retainResident(queen, retire);

  const result = await owner.close(() => true).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(AggregateError);
  expect((result as AggregateError).errors).toContain(failure);
  expect(retire).toHaveBeenCalledOnce();
  expect(queen.close).toHaveBeenCalledOnce();
  expect(closeStore).toHaveBeenCalledOnce();
  expect(owner.resourcesConfirmed).toBe(true);
});

it("stops the original resident lease if shutdown fails unexpectedly after quiescing", async () => {
  const queen = {
    quiesce: vi.fn(),
    close: vi.fn(),
    drain: vi.fn(async () => undefined),
    hasActiveWork: false,
  } as unknown as QueenAnt;
  const failure = new Error("scout status unavailable");
  const owner = new DefaultSwarmOwner();
  const retire = vi.fn();
  const closeStore = vi.fn();
  owner.queen = queen;
  owner.scoutRuntime = {
    stop: vi.fn(),
    drain: vi.fn(async () => undefined),
    hasActiveWork: () => {
      throw failure;
    },
  } as unknown as ScoutRuntime;
  owner.taskStore = { close: closeStore } as unknown as TaskStore;
  owner.retainResident(queen, retire);

  await expect(owner.close(() => true)).rejects.toBe(failure);
  expect(queen.quiesce).toHaveBeenCalledOnce();
  expect(queen.close).toHaveBeenCalledOnce();
  expect(retire).not.toHaveBeenCalled();
  expect(closeStore).not.toHaveBeenCalled();
  expect(owner.resourcesConfirmed).toBe(false);
});
