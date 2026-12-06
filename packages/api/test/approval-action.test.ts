import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BusStorageError, FakeClock, PheromoneBus, TaskStore } from "@codant/core/bus";
import { WorkerAnt } from "@codant/core/ant";
import type { ApprovalRequest } from "@codant/core/ant";
import type { ModelClient, NeutralStreamEvent, ModelRequest } from "@codant/core/model";
import { initHooks } from "@codant/core/hooks";
import { ScoutApprovals } from "../src/scout-approvals.js";

const owners: ScoutApprovals[] = [],
  stores: TaskStore[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.stop();
  for (const store of stores.splice(0)) store.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
}); // Retain native SQLite and safe file-write fixtures.
function fixture() {
  initHooks(undefined); // No project hook or shell load is permitted in this fixture.
  const root = mkdtempSync(join(tmpdir(), "codant-approval-action-"));
  const store = new TaskStore(join(root, "tasks.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const fatal = vi.fn(),
    approvals = new ScoutApprovals(bus, fatal);
  owners.push(approvals);
  const task = bus.submit({ title: "safe approval fixture" });
  bus.claim(task.id, "writer");
  const controller = new AbortController();
  const request = {
    approvalId: "approval",
    tool: "write_file",
    path: "result.txt",
    execution: {
      taskId: task.id,
      actionId: "action",
      agentId: "writer",
      generation: 1,
      fingerprint: "a".repeat(64),
      signal: controller.signal,
    },
  };
  const execution = (id = task.id) => {
    const row = store.getProjection("task", id);
    if (row?.kind !== "task") throw new Error("Missing task fixture");
    return row.value.execution;
  };
  const ask = () => approvals.run("owner", () => approvals.requestApproval(request));
  return { root, store, bus, fatal, approvals, task, request, controller, execution, ask };
}

it("persists request before notifying and decision before releasing, without wire metadata", async () => {
  const f = fixture();
  const notices: ApprovalRequest[] = [],
    states: unknown[] = [];
  f.approvals.connect("owner", (request) => {
    notices.push(request);
    states.push(f.execution()?.approval);
  });
  const pending = f.ask();
  expect(notices).toEqual([{ approvalId: "approval", tool: "write_file", path: "result.txt" }]);
  expect(states).toEqual([
    expect.objectContaining({ state: "pending", ownerId: "owner", actionId: "action" }),
  ]);
  expect(f.approvals.resolveApproval("approval", "approved", "wrong-owner")).toBe(false);
  expect(f.approvals.resolveApproval("approval", "approved", "owner")).toBe(true);
  await expect(pending).resolves.toBe("approved");
  expect(f.execution()?.approval).toMatchObject({ state: "decided", decision: "approved" });
});

it.each(["signal", "disconnect", "timeout"])(
  "persists %s revocation and removes pending callbacks",
  async (kind) => {
    vi.useFakeTimers();
    const f = fixture();
    f.approvals.connect("owner", () => undefined);
    const settled = vi.fn(),
      pending = f.ask().then((decision) => {
        settled(decision);
        return decision;
      });
    if (kind === "signal") f.controller.abort();
    if (kind === "disconnect") f.approvals.disconnect("owner");
    if (kind === "timeout") await vi.advanceTimersByTimeAsync(120_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledWith("abort");
    await expect(pending).resolves.toBe("abort");
    expect(f.execution()?.approval).toMatchObject({ state: "decided", decision: "abort" });
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("rejects the original storage error without approving when decision persistence fails", async () => {
  const f = fixture(),
    failure = new BusStorageError(new Error("fixture failed decision commit"));
  f.approvals.connect("owner", () => undefined);
  const outcome = f.ask().catch((error: unknown) => error);
  const other = f.bus.submit({ title: "another pending fixture" });
  f.bus.claim(other.id, "writer");
  const second = f.approvals
    .run("owner", () =>
      f.approvals.requestApproval({
        ...f.request,
        approvalId: "second",
        execution: { ...f.request.execution, taskId: other.id, actionId: "other" },
      }),
    )
    .catch((error: unknown) => error);
  vi.spyOn(f.bus, "decideApproval").mockImplementation(() => {
    throw failure;
  });
  expect(f.approvals.resolveApproval("approval", "approved", "owner")).toBe(false);
  expect(await outcome).toBe(failure);
  expect(await second).toBe(failure);
  expect(f.fatal).toHaveBeenCalledWith(failure);
  expect(f.fatal).toHaveBeenCalledOnce();
  expect(f.bus.decideApproval).toHaveBeenCalledOnce();
});

it.each(["disconnect", "signal", "stop"])(
  "defers reentrant %s until the approval request commit returns",
  async (kind) => {
    const f = fixture(),
      notify = vi.fn(),
      persist = f.bus.requestApproval.bind(f.bus);
    f.approvals.connect("owner", notify);
    vi.spyOn(f.bus, "requestApproval").mockImplementation((taskId, request) => {
      if (kind === "disconnect") f.approvals.disconnect("owner");
      if (kind === "signal") f.controller.abort();
      if (kind === "stop") f.approvals.stop();
      persist(taskId, request);
    });
    await expect(f.ask()).resolves.toBe("abort");
    expect(f.execution()?.approval).toMatchObject({ state: "decided", decision: "abort" });
    expect(notify).not.toHaveBeenCalled();
  },
);

it("carries a live Worker session grant into a new action and task without another prompt", async () => {
  const f = fixture();
  let prompts = 0;
  const sources: unknown[] = [],
    begin = f.bus.beginAction.bind(f.bus);
  vi.spyOn(f.bus, "beginAction").mockImplementation((id, request, permit) => {
    sources.push(f.execution(id)?.approval);
    begin(id, request, permit);
  });
  const approvals: ApprovalRequest[] = [];
  f.approvals.connect("owner", (request) => {
    prompts += 1;
    approvals.push(request);
    f.approvals.resolveApproval(request.approvalId, "approved_for_session", "owner");
  });
  const model = {
    bind: async () => ({ model: "fixture", contextWindow: 128_000 }),
    resolveWebSearch: async () => ({ mode: "none" }),
    adapterFor: () => ({
      async *stream(_bound: unknown, request: ModelRequest): AsyncIterable<NeutralStreamEvent> {
        if (request.messages.at(-1)?.role === "tool") yield { kind: "text-delta", text: "done" };
        else
          yield {
            kind: "tool-call",
            call: {
              callId: "write",
              name: "write_file",
              arguments: JSON.stringify({ path: "result.txt", content: "safe fixture" }),
            },
          };
        yield { kind: "finish", reason: "stop" };
      },
    }),
  } as unknown as ModelClient;
  const worker = new WorkerAnt({
    bus: f.bus,
    modelClient: model,
    workspaceRoot: f.root,
    id: "writer",
    approvalHandler: f.approvals.requestApproval,
  });
  for (let index = 0; index < 2; index += 1) {
    const task = index === 0 ? f.task : f.bus.submit({ title: "next safe turn" });
    if (index > 0) {
      f.bus.claim(task.id, "preparation");
      f.bus.release(task.id, "preparation", 1);
    }
    const generation = index === 0 ? 1 : f.bus.claim(task.id, worker.id).generation;
    await f.approvals.run("owner", () =>
      worker.runMessage({
        sessionId: "session",
        taskId: task.id,
        generation,
        text: "write fixture",
        projectDoc: { content: "", files: [], truncated: false },
        history: [],
      }),
    );
    expect(f.execution(task.id)?.receipt?.outcome).toBe("succeeded");
    f.bus.setAcceptance(task.id, worker.id, generation);
    f.bus.release(task.id, worker.id, generation);
  }
  expect(prompts).toBe(1);
  expect(approvals[0]).not.toHaveProperty("execution");
  expect(sources).toEqual([
    expect.objectContaining({ source: "interactive", generation: 1 }),
    expect.objectContaining({
      source: "sessionGrant",
      generation: 2,
      grantId: approvals[0]?.approvalId,
    }),
  ]);
  expect(readFileSync(join(f.root, "result.txt"), "utf8")).toBe("safe fixture");
});
