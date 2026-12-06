import { afterEach, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "@codant/core/ant";
import { ScoutApprovals } from "../src/scout-approvals.js";

vi.mock("@codant/core/hooks", () => ({ hookEngine: () => ({ emit() {} }) }));
const managers: ScoutApprovals[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
}); // Only approval bookkeeping; no filesystem, tools or processes.

function fixture() {
  vi.useFakeTimers();
  const manager = new ScoutApprovals(),
    notifications: ApprovalRequest[] = [];
  managers.push(manager);
  manager.connect("owner", (request) => notifications.push(request));
  const controller = new AbortController();
  const ask = () =>
    manager.run("owner", () =>
      manager.requestApproval({
        approvalId: "web",
        tool: "web_fetch",
        path: "https://fixture.invalid/one",
        signal: controller.signal,
      }),
    );
  return { manager, notifications, controller, ask };
}

it("aborted non-durable network requests never notify or wait", async () => {
  const f = fixture();
  f.controller.abort();
  let outcome: string | undefined;
  const pending = f.ask().then((decision) => {
    outcome = decision;
  });
  await Promise.resolve();
  try {
    expect(outcome).toBe("abort");
    expect(f.notifications).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    f.manager.stop();
    await pending;
  }
});

it("cancels a pending network approval and rejects its late response", async () => {
  const f = fixture(),
    pending = f.ask();
  const remove = vi.spyOn(f.controller.signal, "removeEventListener");
  f.controller.abort();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.manager.resolveApproval("web", "approved_for_session", "owner")).toBe(false);
  await expect(pending).resolves.toBe("abort");
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  expect(vi.getTimerCount()).toBe(0);
});

it("normal decision removes the internal signal from the wire and listener ownership", async () => {
  const f = fixture(),
    remove = vi.spyOn(f.controller.signal, "removeEventListener");
  const pending = f.ask();
  expect(f.notifications).toEqual([
    { approvalId: "web", tool: "web_fetch", path: "https://fixture.invalid/one" },
  ]);
  expect(f.manager.resolveApproval("web", "approved", "owner")).toBe(true);
  await expect(pending).resolves.toBe("approved");
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  expect(vi.getTimerCount()).toBe(0);
});
