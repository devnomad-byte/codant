import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobQueue } from "@codant/core/memory";
import type { ModelClient } from "@codant/core/model";
import { DefaultSwarmCloseError, DefaultSwarmOwner } from "../src/default-swarm-owner.js";
import type { ScoutRuntime } from "../src/scout.js";

// All owner dependencies are RAM objects; no filesystem, network or child process is used.
beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("network forbidden");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function fixture(modelFailure = false, onSettle?: (stillNormal: () => boolean) => Promise<void>) {
  const events: string[] = [],
    owner = new DefaultSwarmOwner();
  const scout = {
    stop: () => {
      events.push("scout-stop");
    },
    drain: async () => {
      events.push("scout-drain");
    },
    hasActiveWork: () => false,
    settleMemoryShutdownUnsent: async (_model: ModelClient, stillNormal: () => boolean) => {
      events.push(stillNormal() ? "settle" : "settle-refused");
      await onSettle?.(stillNormal);
      return true;
    },
  } as unknown as ScoutRuntime;
  const model = {
    hasActiveWork: false,
    drain: async () => {
      events.push("model-drain");
      if (modelFailure) throw new Error("model close unknown");
    },
  } as unknown as ModelClient;
  owner.scoutRuntime = scout;
  owner.modelClient = model;
  owner.jobQueue = {
    close: () => {
      events.push("queue-close");
    },
  } as unknown as JobQueue;
  return { owner, events };
}

describe("DDD19 shutdown settlement owner", () => {
  it("settles after the original scout and model drains and before queue close", async () => {
    const f = fixture();
    await f.owner.close(() => true);
    expect(f.owner.resourcesConfirmed).toBe(true);
    expect(f.events.indexOf("scout-drain")).toBeLessThan(f.events.indexOf("model-drain"));
    expect(f.events.indexOf("model-drain")).toBeLessThan(f.events.indexOf("settle"));
    expect(f.events.indexOf("settle")).toBeLessThan(f.events.indexOf("queue-close"));
  });

  it("retains the original queue when model drain is not confirmed", async () => {
    const f = fixture(true);
    await expect(f.owner.close(() => true)).rejects.toBeInstanceOf(DefaultSwarmCloseError);
    expect(f.owner.resourcesConfirmed).toBe(false);
    expect(f.events).not.toContain("settle");
    expect(f.events).not.toContain("queue-close");
  });

  it("does not settle without a confirmed normal shutdown", async () => {
    const absent = fixture();
    await absent.owner.close();
    expect(absent.events).not.toContain("settle");
    expect(absent.events).toContain("queue-close");

    const refused = fixture();
    await refused.owner.close(() => false);
    expect(refused.events).not.toContain("settle");
  });

  it("rechecks shutdown qualification during settlement", async () => {
    let normal = true;
    let observed = true;
    const f = fixture(false, async (stillNormal) => {
      normal = false;
      observed = stillNormal();
    });
    await f.owner.close(() => normal);
    expect(f.events).toContain("settle");
    expect(observed).toBe(false);
  });

  it("does not settle on retry after an owner close failure", async () => {
    const f = fixture(true);
    await expect(f.owner.close(() => true)).rejects.toBeInstanceOf(DefaultSwarmCloseError);
    f.owner.modelClient = {
      hasActiveWork: false,
      drain: async () => {},
    } as unknown as ModelClient;
    await f.owner.close(() => true);
    expect(f.events).not.toContain("settle");
    expect(f.events).toContain("queue-close");
  });
});
