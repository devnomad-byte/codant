import { expect, it, vi } from "vitest";
import type { EnsureDaemonOptions, EnsureDaemonResult } from "../src/daemon-spawn.js";

const ports = vi.hoisted(() => ({
  ensure: vi.fn<(options?: EnsureDaemonOptions) => Promise<EnsureDaemonResult>>(),
  openBridge: vi.fn(() => {
    throw new Error("Startup cancellation must not open an IDE bridge");
  }),
}));
vi.mock("../src/daemon-spawn.js", () => ({ ensureDaemon: ports.ensure }));
vi.mock("@codant/api/ide-bridge", () => ({
  startIdeBridge: ports.openBridge,
  IdeBridgeStartupError: class extends Error {},
}));

import { runIdeServe } from "../src/serve-ide.js";

it.each(["SIGINT", "SIGTERM"] as const)(
  "cancels the active daemon startup wait on %s",
  async (name) => {
    const original = process.listeners(name);
    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const startup = Promise.withResolvers<EnsureDaemonResult>();
    ports.openBridge.mockClear();
    ports.ensure.mockImplementationOnce((options) => {
      const signal = options?.signal;
      signal?.addEventListener("abort", () => startup.reject(signal.reason), { once: true });
      entered.resolve(signal);
      return startup.promise;
    });
    const running = runIdeServe();
    try {
      const signal = await entered.promise;
      const stop = process.listeners(name).find((listener) => !original.includes(listener));
      expect(stop).toBeDefined();
      stop?.(name);
      expect(signal?.aborted).toBe(true);
      await expect(running).resolves.toBeUndefined();
      expect(ports.openBridge).not.toHaveBeenCalled();
      expect(process.listeners(name)).toEqual(original);
    } finally {
      startup.resolve("existing");
      await running.catch(() => undefined);
    }
  },
);

it("preserves a different startup failure after the IDE waiter is cancelled", async () => {
  const original = process.listeners("SIGINT");
  const entered = Promise.withResolvers<undefined>();
  const startup = Promise.withResolvers<EnsureDaemonResult>();
  const failure = new Error("original startup check failed");
  ports.openBridge.mockClear();
  ports.ensure.mockImplementationOnce(() => {
    entered.resolve(undefined);
    return startup.promise;
  });
  const running = runIdeServe();
  try {
    await entered.promise;
    const stop = process.listeners("SIGINT").find((listener) => !original.includes(listener));
    expect(stop).toBeDefined();
    stop?.("SIGINT");
    startup.reject(failure);
    await expect(running).rejects.toBe(failure);
    expect(ports.openBridge).not.toHaveBeenCalled();
    expect(process.listeners("SIGINT")).toEqual(original);
  } finally {
    startup.resolve("existing");
    await running.catch(() => undefined);
  }
});
