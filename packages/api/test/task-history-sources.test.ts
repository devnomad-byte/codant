import { expect, it, vi } from "vitest";
import { createTaskHistoryClient } from "../src/task-history-client.js";
import { queryTaskHistory } from "../src/task-history-query.js";
import {
  taskHistoryParamsSchema,
  taskHistoryResponseSchema,
  taskHistorySourceParamsSchema,
  taskHistorySourceResponseSchema,
} from "../src/task-history-protocol.js";
import type { TaskQuerySource } from "../src/task-query-source.js";

const prefix = {
  source: "task-store-journal" as const,
  version: 1 as const,
  throughSeq: 3,
  fingerprint: "a".repeat(64),
};
const history = {
  state: "readable" as const,
  taskId: "task-1",
  rootTaskId: "root-1",
  source: "raw" as const,
  capturedBytes: 100,
  data: [],
  progress: { readBytes: 100, totalBytes: 100 },
  complete: true,
};
const legacy = {
  status: "found" as const,
  ...prefix,
  taskId: "task-1",
  rootTaskId: "root-1",
  history,
};
const withSources = { ...legacy, sourceDetails: true as const };

it("keeps old task history strict and forwards source mode to the original task owner", async () => {
  expect(
    taskHistoryParamsSchema.safeParse({ taskId: "task-1", includeSearchSources: true }).success,
  ).toBe(false);
  expect(
    taskHistorySourceParamsSchema.parse({ taskId: "task-1", includeSearchSources: true }),
  ).toEqual({
    taskId: "task-1",
    includeSearchSources: true,
  });
  expect(taskHistoryResponseSchema.safeParse(withSources).success).toBe(false);
  expect(taskHistorySourceResponseSchema.parse(withSources)).toEqual(withSources);
  const readTaskHistory = vi.fn(async () => history);
  const source = {
    deps: { store: {}, readTaskHistory },
    prefix: () => prefix,
    async *entries() {
      yield { facts: [{ kind: "task.create", task: { id: "task-1", rootTaskId: "root-1" } }] };
    },
  } as unknown as TaskQuerySource;
  expect(
    await queryTaskHistory(source, { taskId: "task-1", includeSearchSources: true }, "id-1"),
  ).toEqual(withSources);
  expect(readTaskHistory).toHaveBeenCalledWith(
    {
      taskId: "task-1",
      rootTaskId: "root-1",
      kind: "all",
      source: "raw",
      includeSearchSources: true,
    },
    undefined,
  );
  expect(await queryTaskHistory(source, { taskId: "task-1" }, "id-2")).toEqual(legacy);
});

it("falls back only on an unsupported first source page and never retries a cursor", async () => {
  const call = vi.fn(async (_method: string, params: Record<string, unknown>) => {
    if (params.includeSearchSources === true)
      throw Object.assign(new Error("unsupported"), { code: -32602 });
    return legacy;
  });
  const client = createTaskHistoryClient({ call, isCurrent: () => true, supported: true });
  expect(await client.history({ taskId: "task-1", includeSearchSources: true })).toEqual(legacy);
  expect(call.mock.calls.map((row) => row[1])).toEqual([
    { taskId: "task-1", includeSearchSources: true },
    { taskId: "task-1" },
  ]);
  call.mockClear();
  await expect(
    client.history({ taskId: "task-1", cursor: "opaque", includeSearchSources: true }),
  ).rejects.toMatchObject({ code: -32602 });
  expect(call).toHaveBeenCalledTimes(1);
});
