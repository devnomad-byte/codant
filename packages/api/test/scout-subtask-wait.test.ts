import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { expect, it, vi } from "vitest";
import { waitForSubtasks } from "../src/scout-subtask-wait.js";

it.each([60_000, -60_000])(
  "uses elapsed time for wait_ants when the wall clock moves by %i ms",
  async (wallClockJump) => {
    const bus = new PheromoneBus(new FakeClock());
    const parent = bus.submit({ title: "parent", acceptance: "fixture result" });
    const lease = bus.claim(parent.id, "fixture-worker");
    const [child] = bus.decompose(parent.id, "fixture-worker", lease.generation, [
      { title: "child", acceptance: "fixture child result" },
    ]);
    if (child === undefined) throw new Error("Fixture child was not created");
    const controller = new AbortController();
    const cancel = vi.fn((taskId: string, reason: string) => {
      bus.cancel(taskId, reason);
      return Promise.resolve();
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const waiting = waitForSubtasks(
      [child.id],
      0.12,
      { parentTaskId: parent.id, parentSignal: controller.signal, workspaceRoot: process.cwd() },
      {
        bus,
        assertCurrent: () => controller.signal.throwIfAborted(),
        assertChild: () => undefined,
        ownerOf: () => undefined,
        signals: [controller.signal],
        cancel,
      },
    );
    const settled = waiting.then(
      () => undefined,
      () => undefined,
    );
    try {
      wallClock.mockReturnValue(1_800_000_000_000 + wallClockJump);
      await vi.advanceTimersByTimeAsync(119);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(cancel).toHaveBeenCalledExactlyOnceWith(
        child.id,
        "wait_ants等待超时，申请取消原子任务",
      );
      await expect(waiting).resolves.toMatchObject([
        { taskId: child.id, status: "cancelled", resourcesSettled: true },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      controller.abort();
      try {
        await settled;
      } finally {
        wallClock.mockRestore();
        vi.useRealTimers();
      }
    }
  },
);

it("projects the committed child answer only after physical settlement, preserving the observed receipt", async () => {
  const bus = new PheromoneBus(new FakeClock());
  const parent = bus.submit({ title: "parent", acceptance: "fixture result" });
  const parentLease = bus.claim(parent.id, "parent-worker");
  const [child] = bus.decompose(parent.id, "parent-worker", parentLease.generation, [
    { title: "child", acceptance: "fixture child result" },
  ]);
  if (child === undefined) throw new Error("Fixture child was not created");
  const childLease = bus.claim(child.id, "child-worker");
  const evidence = "structured delivery audit ".repeat(40);
  const answer = { text: "原子任务结果 🐜", truncated: false };
  const observed = vi.fn();
  const getAnswer = vi.fn((id: string, generation: number) =>
    id === child.id && generation === childLease.generation ? answer : undefined,
  );
  let childOwner: object | undefined = {};
  const wait = () =>
    waitForSubtasks(
      [child.id],
      0,
      { parentTaskId: parent.id, parentSignal: undefined, workspaceRoot: process.cwd() },
      {
        bus,
        assertCurrent: () => undefined,
        assertChild: () => undefined,
        ownerOf: () => childOwner,
        signals: [],
        cancel: () => Promise.reject(new Error("Unexpected cancellation")),
        completedAnswer: getAnswer,
        observeWithoutCancellation: observed,
      },
    );
  bus.complete(child.id, "child-worker", childLease.generation, evidence);
  const unsettled = await wait();
  expect(unsettled[0]).toMatchObject({ status: "completed", resourcesSettled: false });
  expect(unsettled[0]).not.toHaveProperty("answerPreview");
  expect(getAnswer).not.toHaveBeenCalled();
  childOwner = undefined;
  const settled = await wait();
  expect(settled[0]).toMatchObject({ resourcesSettled: true, answerPreview: answer });
  expect(observed.mock.lastCall?.[0]).toBe(settled);
  expect(getAnswer).toHaveBeenCalledWith(child.id, childLease.generation);
  expect((await wait())[0]?.answerPreview).toBe(answer);
  expect(bus.taskGet(child.id).task.acceptanceEvidence).toBe(evidence);
});
