import { afterEach, expect, vi } from "vitest";
import type * as Memory from "@codant/core/memory";
import type * as Model from "@codant/core/model";

const forbidden = vi.hoisted(() =>
  vi.fn((operation: string): never => {
    throw new Error(`Offline fixture forbids ${operation}`);
  }),
);

vi.mock("@codant/core/memory", async (original) => ({
  ...(await original<typeof Memory>()),
  MemoryStore: class OfflineMemoryStore {
    constructor() {
      forbidden("default memory/runtime");
    }
    // 占位实例方法（eslint no-extraneous-class 规避——离线 fixture 语义）
    root = "offline";
  },
}));
vi.mock("@codant/core/model", async (original) => ({
  ...(await original<typeof Model>()),
  loadUserConfig: () => forbidden("user configuration"),
  discoverIntoConfig: () => forbidden("model discovery"),
}));

afterEach(() => {
  expect(forbidden).not.toHaveBeenCalled();
  forbidden.mockClear();
});
