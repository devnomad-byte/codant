import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ExecutionLease, LogicalHistorySource } from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { ScoutTaskHistory } from "../src/scout-task-history.js";
import type { ChildProjectMemorySource } from "../src/scout-subtask-types.js";

it("appends the accepted origin only to the corresponding child's original title", async () => {
  const data = await mkdtemp(join(tmpdir(), "codant-child-memory-source-"));
  const bus = new PheromoneBus(new FakeClock());
  const parent = bus.submit({ title: "Review release documentation" });
  const owner = bus.claim(parent.id, "parent-ant");
  const [child, other] = bus.decompose(parent.id, "parent-ant", owner.generation, [
    { title: "Read the checklist" },
    { title: "Read the checklist" },
  ]);
  if (child === undefined || other === undefined) throw new Error("Fixture children missing");
  const proof: ChildProjectMemorySource = {
    version: 1,
    scope: "v3-project-" + "a".repeat(64),
    parentTaskId: parent.id,
    parentAgentId: "parent-ant",
    parentGeneration: owner.generation,
    parentArtifactId: "fixture-artifact",
    childTaskId: child.id,
    intentId: "fixture-intent",
    callId: "call_orig",
    argumentsSHA256: "b".repeat(64),
  };
  const history = new ScoutTaskHistory(bus, undefined, data);
  for (const task of [child, other]) {
    const agentId = "child-ant";
    const { generation } = bus.claim(task.id, agentId);
    const execution = new ExecutionLease({ bus, taskId: task.id, agentId, generation });
    try {
      const original = history.begin(
        task.id,
        data,
        execution,
        agentId,
        generation,
        undefined,
        undefined,
        proof,
      );
      expect(original.scoutExecutionGuidance).toBe(task.id === child.id ? true : undefined);
      original.history.push(
        { role: "user", content: task.title },
        { role: "assistant", content: "Checklist read." },
      );
      await original.persistHistory();
      await history.close(task.id);
      const raw = await LogicalHistorySource.open(join(data, "task-history", task.id + ".jsonl"));
      try {
        const rows: { content: string; childProjectMemorySource?: ChildProjectMemorySource }[] = [];
        for await (const row of raw.lines())
          rows.push(JSON.parse(row.raw) as (typeof rows)[number]);
        expect(rows.map((row) => row.content)).toEqual([task.title, "Checklist read."]);
        expect(rows.map((row) => row.childProjectMemorySource)).toEqual([
          task.id === child.id ? proof : undefined,
          undefined,
        ]);
      } finally {
        await raw.close();
      }
    } finally {
      execution.close();
    }
  }
  await history.drain();
});
