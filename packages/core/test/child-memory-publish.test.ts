import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";

import type { MemoryTaskSource } from "../src/context/memory-task-source-schema.js";
import { projectScope, MemoryStore } from "../src/memory/store.js";
import type { MemoryCommitSource } from "../src/memory/commit-plan.js";
import { processMemoryTask } from "../src/memory/task-pipeline.js";
import type { MemoryTaskRead } from "../src/memory/task-source.js";
import type * as ProjectScope from "../src/memory/project-scope.js";

vi.mock("../src/memory/project-scope.js", async (load) => ({
  ...(await load<typeof ProjectScope>()),
  projectMemoryScopes: () => [sharedScope, "v2-legacy"],
}));

const sharedScope = "v3-project-" + "a".repeat(64);
const source: MemoryTaskSource = {
  version: 1,
  taskId: "original-child",
  rootTaskId: "original-parent",
  agentId: "child-ant",
  generation: 1,
  workspaceRoot: resolve("fixture-scope-only"),
  status: "completed",
  title: "Read the report convention",
  watermark: "sha256-v1:" + "b".repeat(64),
};
const exact: MemoryCommitSource = {
  kind: "task",
  scope: projectScope(source.workspaceRoot),
  key: source.taskId,
  version: source.watermark,
};
const trace = {
  delegation: {
    version: 1 as const,
    scope: sharedScope,
    parentTaskId: source.rootTaskId,
    parentAgentId: "parent-ant",
    parentGeneration: 1,
    parentArtifactId: "parent-artifact",
    childTaskId: source.taskId,
    intentId: "intent",
    callId: "spawn-call",
    argumentsSHA256: "c".repeat(64),
  },
  reads: [],
  answerSHA256: "d".repeat(64),
};
const read = async (): Promise<MemoryTaskRead> => ({
  source,
  records: [],
  eligible: true,
  childTrace: trace,
});
const guard = (): void => {};
const job = { signal: new AbortController().signal, assertCurrent: guard };

it.each([true, false])(
  "uses shared scope only with a proven original child source (%s)",
  async (verified) => {
    const store = new MemoryStore(await mkdtemp(join(tmpdir(), "codant-child-publish-")));
    try {
      const extract = vi.fn(async () => undefined);
      await processMemoryTask(source, job, {
        store,
        read,
        guard,
        verifyChild: async () => verified,
        extract,
        consolidate: vi.fn(),
      });
      const scope = verified ? sharedScope : exact.scope;
      expect(extract).toHaveBeenCalledWith(
        expect.anything(),
        { ...exact, scope },
        expect.anything(),
      );
      expect((await store.originalTaskPlan(exact))?.source).toEqual({ ...exact, scope });
    } finally {
      await store.drain();
      store.close();
    }
  },
);

it("replays a prior exact plan without giving a later proof a new scope", async () => {
  const store = new MemoryStore(await mkdtemp(join(tmpdir(), "codant-child-publish-")));
  try {
    await store.commitAutomatic(await store.prepareAutomatic(exact, []), {
      assertCurrent: guard,
      verifySource: async () => {},
    });
    const extract = vi.fn(),
      verifyChild = vi.fn(async () => true);
    await processMemoryTask(source, job, {
      store,
      read,
      guard,
      extract,
      verifyChild,
      consolidate: vi.fn(),
    });
    expect(extract).not.toHaveBeenCalled();
    expect(verifyChild).not.toHaveBeenCalled();
    expect((await store.originalTaskPlan(exact))?.source).toEqual(exact);
  } finally {
    await store.drain();
    store.close();
  }
});

it("does not accept a shared plan after its original source loses verification", async () => {
  const store = new MemoryStore(await mkdtemp(join(tmpdir(), "codant-child-publish-")));
  try {
    const verifyChild = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    await expect(
      processMemoryTask(source, job, {
        store,
        read,
        guard,
        verifyChild,
        extract: async () => undefined,
        consolidate: vi.fn(),
      }),
    ).rejects.toThrow("原Task共享项目范围已变化");
    expect(await store.originalTaskPlan(exact)).toBeUndefined();
  } finally {
    await store.drain();
    store.close();
  }
});

it("recovers completed receipts from a prior verified directory without re-planning", async () => {
  const store = new MemoryStore(await mkdtemp(join(tmpdir(), "codant-child-publish-")));
  try {
    const oldSource = { ...exact, scope: "v3-project-" + "e".repeat(64) };
    await store.commitAutomatic(await store.prepareAutomatic(oldSource, []), {
      assertCurrent: guard,
      verifySource: async () => {},
    });
    const extract = vi.fn();
    await processMemoryTask(source, job, {
      store,
      read,
      guard,
      extract,
      verifyChild: async () => false,
      consolidate: vi.fn(),
    });
    expect(extract).not.toHaveBeenCalled();
    expect((await store.originalTaskPlan(exact))?.source).toEqual(oldSource);
  } finally {
    await store.drain();
    store.close();
  }
});
