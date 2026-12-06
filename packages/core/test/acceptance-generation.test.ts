import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusCommands } from "../src/bus/command-draft.js";
import { BusEvents } from "../src/bus/events.js";
import type { ExecutionControl } from "../src/bus/execution-state.js";
import { LeaseCommands } from "../src/bus/lease-commands.js";
import { DEFAULT_BUS_LIMITS } from "../src/bus/signals.js";
import type { TaskCard } from "../src/bus/task.js";
import { TaskStore } from "../src/bus/task-store.js";

describe("DDD04 acceptance belongs to its execution generation", () => {
  it.each([false, true])(
    "does not complete a new lease using old acceptance (persistent=%s)",
    (persistent) => {
      const store = persistent
        ? new TaskStore(join(mkdtempSync(join(tmpdir(), "codant-acceptance-")), "tasks.sqlite"))
        : undefined;
      try {
        const clock = new FakeClock(100);
        const bus = new PheromoneBus(clock, store ? { store } : {});
        const task = bus.submit({ title: "repeat execution" });
        bus.claim(task.id, "old");
        bus.setAcceptance(task.id, "old", 1, "first attempt evidence");
        clock.advance(120);
        expect(bus.claim(task.id, "new").generation).toBe(2);
        expect(bus.taskGet(task.id).task.acceptanceMet).toBe(false);
        expect(bus.taskGet(task.id).task.acceptanceEvidence).toBe("first attempt evidence");
        bus.release(task.id, "new", 2);
        expect(bus.taskGet(task.id).task.status).toBe("pending");
        bus.claim(task.id, "new");
        bus.setAcceptance(task.id, "new", 3, "current evidence");
        bus.release(task.id, "new", 3);
        expect(bus.taskGet(task.id).task.status).toBe("completed");
        if (store) {
          expect(store.getProjection("task", task.id)).toHaveProperty(
            "value.acceptanceGeneration",
            3,
          );
          expect(store.readJournal(1, 100).flatMap((entry) => entry.facts)).toContainEqual(
            expect.objectContaining({
              kind: "task.patch",
              set: expect.objectContaining({
                acceptanceGeneration: 1,
                acceptanceEvidence: "first attempt evidence",
              }),
            }),
          );
        }
      } finally {
        store?.close();
      } // Leave dedicated SQLite fixture files for inspection.
    },
  );

  it.each([
    { version: 1, cancel: { requestedAt: 100, reason: "user cancelled" } },
    { version: 1, blocked: { reason: "leaseLost", at: 100, message: "lease lost" } },
    {
      version: 1,
      activeAction: {
        actionId: "action",
        agentId: "worker",
        generation: 1,
        fingerprint: "a".repeat(64),
        kind: "file",
        resources: [{ kind: "global" }],
        startedAt: 100,
      },
    },
  ] satisfies ExecutionControl[])(
    "cannot turn a stopped or unsettled execution into completed: %j",
    (execution) => {
      const task: TaskCard = {
        id: "task",
        rootTaskId: "task",
        title: "completion fence",
        acceptance: "checked",
        status: "claimed",
        dependencies: [],
        acceptanceMet: true,
        acceptanceGeneration: 1,
        nextGeneration: 1,
        createdAt: 100,
        updatedAt: 100,
        lease: { agentId: "worker", generation: 1, expiresAt: 220 },
        execution,
      };
      const tasks = new Map([[task.id, task]]);
      const commands = new BusCommands(
        {
          tasks,
          signals: new Map(),
          signalIndex: new Map(),
          children: new Map(),
          agents: new Map(),
          terminatedAt: new Map(),
        },
        new BusEvents(16),
      );
      const leases = new LeaseCommands(
        commands,
        new FakeClock(100),
        DEFAULT_BUS_LIMITS,
        120,
        () => [],
        () => [],
      );
      leases.release(task.id, "worker", 1);
      expect(tasks.get(task.id)?.status).toBe("pending");
    },
  );
});
