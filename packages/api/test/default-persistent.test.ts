import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BusStorageError, FakeClock, PheromoneBus, TaskStore } from "@codant/core/bus";
import type * as Ant from "@codant/core/ant";

import { createDefaultSwarm } from "../src/default-swarm.js";

const effects = vi.hoisted(() => ({
  opened: [] as string[],
  closed: [] as string[],
  roots: [] as string[],
  onFatal: undefined as ((error: Error) => void) | undefined,
  failClose: false,
}));
vi.mock("@codant/core/model", () => ({
  ModelClient: function ModelClient() {
    effects.opened.push("model");
  },
  loadUserConfig: async () => ({}),
  discoverIntoConfig: async () => undefined,
}));
vi.mock("@codant/core/hooks", () => ({
  initHooks: () => {
    effects.opened.push("hooks");
  },
}));
vi.mock("@codant/core/memory", () => ({
  MemoryStore: class {
    root = "unused";
    constructor(root: string) {
      effects.opened.push("memory");
      effects.roots.push(root);
    }
    restoreSettings(): void {}
    close(): void {
      effects.closed.push("memory");
    }
  },
  CompactionAudit: {
    open(root: string) {
      effects.opened.push("audit");
      effects.roots.push(root);
      return {
        close: () => {
          effects.closed.push("audit");
        },
      };
    },
  },
  JobQueue: {
    open(root: string) {
      effects.opened.push("queue");
      effects.roots.push(root);
      return {
        close: () => {
          effects.closed.push("queue");
        },
      };
    },
  },
}));
vi.mock("@codant/core/mcp", () => ({
  McpManager: class {
    async drain(): Promise<void> {}
    constructor() {
      effects.opened.push("mcp");
    }
    close(): void {
      effects.closed.push("mcp");
      if (effects.failClose) throw new Error("mcp close failed");
    }
  },
}));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  QueenAnt: class {
    constructor() {
      effects.opened.push("queen");
    }
    stopReaper(): void {
      effects.closed.push("queen");
    }
  },
}));
vi.mock("../src/scout.js", () => ({
  ScoutRuntime: class {
    constructor(deps: { onFatal: (error: Error) => void }) {
      effects.opened.push("scout");
      effects.onFatal = deps.onFatal;
    }
    sessions = {
      setMcpManager(): void {},
      async sweepExpired(): Promise<number> {
        return 0;
      },
    };
    setApprovalNotifier(): void {}
    delegateBridge(): undefined {
      return undefined;
    }
    stop(): void {
      effects.closed.push("scout");
    }
    async sweepMemories(): Promise<void> {}
  },
}));

function fixture(): string {
  // Dedicated databases and legacy inputs remain on disk for inspection.
  return mkdtempSync(join(tmpdir(), "codant-default-persistent-"));
}
const owners: Awaited<ReturnType<typeof createDefaultSwarm>>[] = [];
async function create(
  root: string,
  onFatal?: (error: Error) => void,
): Promise<Awaited<ReturnType<typeof createDefaultSwarm>>> {
  const owner = await createDefaultSwarm(root, onFatal);
  owners.push(owner);
  return owner;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  effects.opened = [];
  effects.closed = [];
  effects.roots = [];
  effects.onFatal = undefined;
  effects.failClose = false;
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
});
afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.close().catch(() => undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("default factory durable task ownership", () => {
  it("keeps original IDs and the task tree over two restarts without consuming legacy summaries", async () => {
    const rootDir = fixture();
    const legacy = join(rootDir, "tasks", "legacy", "facts.jsonl");
    mkdirSync(join(rootDir, "tasks", "legacy"), { recursive: true });
    const text = JSON.stringify({
      t: 1,
      type: "submit",
      taskId: "legacy",
      rootTaskId: "legacy",
      title: "untouched",
    });
    writeFileSync(legacy, text);
    let owner = await create(rootDir);
    try {
      expect(effects.roots).toEqual([rootDir, rootDir, rootDir]);
      const root = owner.swarm.bus.submit({ title: "root" });
      owner.swarm.bus.claim(root.id, "worker");
      const child = owner.swarm.bus.decompose(root.id, "worker", 1, [{ title: "child" }])[0];
      if (!child) throw new Error("Expected child");
      owner.swarm.bus.appendEvidence(child.id, "retained proof");
      const seq = owner.swarm.bus.lastSeq();
      await owner.close();
      owner = await create(rootDir);
      expect(owner.swarm.bus.taskGet(root.id).task).toMatchObject({
        id: root.id,
        status: "failed",
        dependencies: [child.id],
      });
      expect(owner.swarm.bus.taskGet(child.id).task).toMatchObject({
        rootTaskId: root.id,
        parentTaskId: root.id,
        acceptanceEvidence: "retained proof",
      });
      expect(owner.swarm.bus.lastSeq()).toBeGreaterThan(seq);
      await owner.close();
      const inspection = new TaskStore(join(rootDir, "task-state.sqlite"));
      try {
        expect(inspection.getProjection("task", root.id)).toHaveProperty("value.nextGeneration", 1);
      } finally {
        inspection.close();
      }
      vi.setSystemTime(800_000);
      owner = await create(rootDir);
      expect(owner.swarm.bus.taskGet(root.id).task.id).toBe(root.id);
      expect(
        owner.swarm.bus
          .state(child.id)
          .tasks.map((task) => task.id)
          .sort(),
      ).toEqual([root.id, child.id].sort());
      expect(owner.swarm.bus.state().tasks.some((task) => task.id === root.id)).toBe(false);
      expect(
        owner.swarm.bus.taskList().data.some((task) => task.title.startsWith("【恢复】")),
      ).toBe(false);
      expect(readFileSync(legacy, "utf8")).toBe(text);
    } finally {
      await owner.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves a raw store-opening cause and does not create external resources", async () => {
    const rootDir = fixture();
    writeFileSync(join(rootDir, "task-state.sqlite"), "invalid database");
    await expect(create(rootDir)).rejects.toMatchObject({
      name: "BusStorageError",
      cause: expect.any(Error),
    });
    expect(effects.opened).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects corrupt projection history before creating any external resources", async () => {
    const rootDir = fixture();
    const path = join(rootDir, "task-state.sqlite");
    const store = new TaskStore(path);
    const bus = new PheromoneBus(new FakeClock(100), { store });
    bus.submit({ title: "original" });
    store.close();
    const db = new DatabaseSync(path);
    try {
      db.exec("UPDATE tasks SET payload=json_set(payload,'$.title','corrupt')");
    } finally {
      db.close();
    }
    const close = vi.spyOn(TaskStore.prototype, "close");
    await expect(create(rootDir)).rejects.toBeInstanceOf(BusStorageError);
    expect(effects.opened).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes the owned store and preserves recovery failure before creating external resources", async () => {
    const rootDir = fixture();
    const store = new TaskStore(join(rootDir, "task-state.sqlite"));
    const bus = new PheromoneBus(new FakeClock(100), { store });
    bus.claim(bus.submit({ title: "interrupted" }).id, "worker");
    store.close();
    const cause = new Error("recovery commit failed");
    vi.spyOn(TaskStore.prototype, "append").mockImplementation(() => {
      throw cause;
    });
    const close = vi.spyOn(TaskStore.prototype, "close");
    await expect(create(rootDir)).rejects.toMatchObject({ name: "BusStorageError", cause });
    expect(effects.opened).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes the task store last after a running storage fault despite a disposer failure", async () => {
    const rootDir = fixture();
    const onFatal = vi.fn();
    const owner = await create(rootDir, onFatal);
    const task = owner.swarm.bus.submit({ title: "keep identity" });
    const close = TaskStore.prototype.close;
    vi.spyOn(TaskStore.prototype, "close").mockImplementation(function (this: TaskStore) {
      effects.closed.push("tasks");
      close.call(this);
    });
    const cause = new Error("command commit failed");
    vi.spyOn(TaskStore.prototype, "append").mockImplementation(() => {
      throw cause;
    });
    let failure: unknown;
    try {
      owner.swarm.bus.appendEvidence(task.id, "uncertain");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(BusStorageError);
    effects.failClose = true;
    await vi.advanceTimersByTimeAsync(100); // The actual factory sweep consumes the frozen bus error.
    const closing = owner.close();
    expect(owner.close()).toBe(closing);
    await expect(closing).rejects.toMatchObject({ cause: failure });
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(failure);
    expect(effects.closed.at(-1)).toBe("tasks");
    expect(effects.closed.filter((name) => name === "tasks")).toHaveLength(1);
    expect(() => owner.swarm.bus.taskGet(task.id)).toThrow(BusStorageError);
    expect(vi.getTimerCount()).toBe(0);
  });
});
