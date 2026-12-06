import { expect, it, vi } from "vitest";
import { FakeClock, PheromoneBus, issueCollaborationEvidence } from "@codant/core/bus";
import type { TaskPublicView } from "@codant/core/bus";
import { ScoutTerminalNotifications } from "../src/scout-terminal-notifications.js";

it.each([false, true])(
  "reports a reclaimed child's terminal generation when current evidence exists: %s",
  async (hasCurrentResult) => {
    const bus = new PheromoneBus(new FakeClock());
    const parent = bus.submit({ title: "parent" });
    const parentLease = bus.claim(parent.id, "parent-agent");
    const [child] = bus.decompose(parent.id, parentLease.agentId, parentLease.generation, [
      { title: "child" },
    ]);
    if (child === undefined) throw new Error("Missing child task");
    const old = bus.claim(child.id, "old-agent");
    bus.release(child.id, old.agentId, old.generation);
    const current = bus.claim(child.id, "current-agent");
    const terminal = vi.fn<(task: TaskPublicView, generation: number, text: string) => void>();
    const onError = vi.fn();
    const retirement = Promise.withResolvers<undefined>();
    const notifications = new ScoutTerminalNotifications({
      bus,
      tasks: {
        capture: (id) =>
          id === child.id
            ? { controller: new AbortController(), done: retirement.promise, returned: false }
            : undefined,
      },
      sessions: { captureTask: () => undefined },
      collaboration: { terminal },
      onError,
    });
    const saveResult = (generation: number, replyPreview: string): void => {
      bus.appendCollaborationEvidence(
        issueCollaborationEvidence(child.id, {
          kind: "terminal-source",
          taskId: child.id,
          generation,
          replyPreview,
          toolResults: 1,
        }),
      );
    };
    try {
      if (hasCurrentResult) saveResult(current.generation, "本轮结果");
      bus.cancel(child.id, "本轮已取消");
      saveResult(old.generation, "上一轮结果");
      await Promise.resolve();
      expect(terminal).not.toHaveBeenCalled();
      retirement.resolve(undefined);
      await notifications.drain();
      expect(onError).not.toHaveBeenCalled();
      expect(terminal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: child.id, status: "cancelled", parentTaskId: parent.id }),
        current.generation,
        expect.stringContaining(hasCurrentResult ? "本轮结果" : "没有已确认的模型回复"),
      );
      expect(terminal.mock.calls[0]?.[2]).not.toContain("上一轮结果");
      expect(bus.evidence(child.id).data.some((entry) => entry.text.includes("上一轮结果"))).toBe(
        true,
      );
    } finally {
      retirement.resolve(undefined);
      notifications.dispose();
    }
  },
);

it("keeps an unclaimed child's cancellation at generation zero", async () => {
  const bus = new PheromoneBus(new FakeClock());
  const parent = bus.submit({ title: "parent" });
  const lease = bus.claim(parent.id, "parent-agent");
  const [child] = bus.decompose(parent.id, lease.agentId, lease.generation, [{ title: "pending" }]);
  if (child === undefined) throw new Error("Missing child task");
  const terminal = vi.fn();
  const onError = vi.fn();
  const notifications = new ScoutTerminalNotifications({
    bus,
    tasks: { capture: () => undefined },
    sessions: { captureTask: () => undefined },
    collaboration: { terminal },
    onError,
  });
  try {
    bus.cancel(child.id, "排队时取消");
    await notifications.drain();
    expect(onError).not.toHaveBeenCalled();
    expect(terminal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: child.id, status: "cancelled", parentTaskId: parent.id }),
      0,
      expect.stringContaining("排队时取消"),
    );
  } finally {
    notifications.dispose();
  }
});
