import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApprovalDecision, ApprovalRequest } from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { ApprovalNotice } from "../src/approval-notice-protocol.js";
import { ScoutApprovals } from "../src/scout-approvals.js";

const outside = vi.hoisted(() => ({
  failures: [] as Error[],
  deny: () => {
    const error = new Error("Unexpected external IO in approval scope fixture");
    outside.failures.push(error);
    throw error;
  },
}));
vi.mock("node:child_process", () => ({
  spawn: outside.deny,
  spawnSync: outside.deny,
  exec: outside.deny,
  execSync: outside.deny,
  execFile: outside.deny,
  execFileSync: outside.deny,
  fork: outside.deny,
}));

// The real bus uses its in-memory mode: no TaskStore, daemon, Worker, files or model exists.
// These requests exercise the actual approval owner, durable decisions and original timers.
const fixtures: {
  approvals: ScoutApprovals;
  finish(): void;
  pending: Promise<ApprovalDecision>[];
  closing: Promise<void>;
  expected: Set<unknown>;
}[] = [];
const retainedFaults: { owner: ScoutApprovals; closing: Promise<void>; cause: Error }[] = [];
let retained: AggregateError | undefined;

beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(fixtures).toEqual([]);
  expect(outside.failures).toEqual([]);
  vi.useFakeTimers();
  vi.stubGlobal("fetch", outside.deny);
});

afterEach(async () => {
  const failures: unknown[] = [...outside.failures];
  for (const f of fixtures) {
    try {
      f.approvals.stop();
    } catch (error) {
      failures.push(error);
    }
    f.finish();
    const outcomes = await Promise.allSettled([...f.pending, f.closing]);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected" && !f.expected.has(outcome.reason))
        failures.push(outcome.reason);
    }
  }
  if (vi.getTimerCount() !== 0) failures.push(new Error("Original approval timers remain live"));
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Approval fixture original owners retained");
    throw retained;
  }
  fixtures.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture(durable: boolean) {
  const bus = new PheromoneBus(new FakeClock(100));
  const approvals = new ScoutApprovals(bus);
  const notices: ApprovalNotice[] = [];
  approvals.connect("owner", (notice) => notices.push(notice));
  const requested = vi.spyOn(bus, "requestApproval");
  const decided = vi.spyOn(bus, "decideApproval");
  const granted = vi.spyOn(bus, "recordSessionGrant");
  const pending: Promise<ApprovalDecision>[] = [];
  const expected = new Set<unknown>();
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const closing = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  // Observe this exact Promise immediately, including the intentionally failed close case.
  void closing.catch(() => undefined);
  const entry = { session: { taskId: undefined as string | undefined } };
  const live = { entry };
  const currentTaskId = () => (live.entry === entry ? entry.session.taskId : undefined);
  const task = () => {
    const submitted = bus.submit({ title: "RAM approval scope" });
    bus.claim(submitted.id, "worker");
    return submitted.id;
  };
  const ask = (approvalId: string, taskId?: string, grant = false) => {
    const request: ApprovalRequest = {
      approvalId,
      tool: durable ? "write_file" : "web_fetch",
      path: durable ? "owned.txt" : "https://fixture.invalid/owned",
      ...(taskId === undefined ? {} : { taskId }),
      ...(durable && taskId !== undefined
        ? {
            execution: {
              taskId,
              actionId: approvalId,
              agentId: "worker",
              generation: 1,
              fingerprint: "a".repeat(64),
              ...(grant ? { grantId: "original-session-grant" } : {}),
            },
          }
        : {}),
    };
    const original = approvals.run("owner", () => approvals.requestApproval(request));
    pending.push(original);
    void original.catch(() => undefined);
    return original;
  };
  const f = {
    approvals,
    notices,
    requested,
    decided,
    granted,
    pending,
    expected,
    closing,
    finish,
    fail,
    entry,
    live,
    currentTaskId,
    task,
    ask,
  };
  fixtures.push(f);
  return f;
}

it.each([true, false])(
  "settles current and late session approvals while preserving peers (durable=%s)",
  async (durable) => {
    const f = fixture(durable);
    const current = f.task();
    const peer = f.task();
    const successor = f.task();
    const waiting = f.ask("current", current);
    const other = f.ask("peer", peer);
    f.entry.session.taskId = current;
    f.approvals.closeSessionApprovals(f.entry, f.closing, f.currentTaskId);
    await expect(waiting).resolves.toBe("abort");
    expect(f.approvals.resolveApproval("current", "approved", "owner")).toBe(false);
    expect(f.notices.map((notice) => notice.approvalId)).toEqual(["current", "peer"]);
    expect(f.approvals.resolveApproval("peer", "approved", "owner")).toBe(true);
    await expect(other).resolves.toBe("approved");
    const before = f.requested.mock.calls.length;
    await expect(f.ask("late-current", current, true)).resolves.toBe("abort");
    f.entry.session.taskId = successor;
    await expect(f.ask("late-successor", successor, true)).resolves.toBe("abort");
    expect(f.requested).toHaveBeenCalledTimes(before);
    expect(f.granted).not.toHaveBeenCalled();
    expect(f.notices).toHaveLength(2);
    expect(f.decided.mock.calls.map(([id, decision]) => [id, decision.decision])).toEqual(
      durable
        ? [
            [current, "abort"],
            [peer, "approved"],
          ]
        : [],
    );
    for (const notice of f.notices) {
      expect(notice).not.toHaveProperty("taskId");
      expect(notice).not.toHaveProperty("execution");
    }
    expect(vi.getTimerCount()).toBe(0);
    f.finish();
    await f.closing;
    const afterClose = f.ask("after-success", successor);
    expect(f.approvals.resolveApproval("after-success", "denied", "owner")).toBe(true);
    await expect(afterClose).resolves.toBe("denied");

    const delayed = fixture(durable);
    delayed.approvals.closeSessionApprovals(delayed.entry, delayed.closing, delayed.currentTaskId);
    const unscoped = delayed.ask("no-task-metadata");
    expect(delayed.approvals.resolveApproval("no-task-metadata", "denied", "owner")).toBe(true);
    await expect(unscoped).resolves.toBe("denied");
    const laterTask = delayed.task();
    delayed.entry.session.taskId = laterTask;
    await expect(delayed.ask("created-after-history", laterTask)).resolves.toBe("abort");
    delayed.live.entry = { session: { taskId: laterTask } };
    const replacement = delayed.ask("replacement-entry", laterTask);
    expect(delayed.approvals.resolveApproval("replacement-entry", "approved", "owner")).toBe(true);
    await expect(replacement).resolves.toBe("approved");
    expect(delayed.notices.map((notice) => notice.approvalId)).toEqual([
      "no-task-metadata",
      "replacement-entry",
    ]);
  },
);

it.each([true, false])(
  "retains the original failed session close and rejects later approvals (durable=%s)",
  async (durable) => {
    const f = fixture(durable);
    const current = f.task();
    const successor = f.task();
    const peer = f.task();
    f.entry.session.taskId = current;
    f.approvals.closeSessionApprovals(f.entry, f.closing, f.currentTaskId);
    const cause = new Error("Original Session close failed");
    f.expected.add(cause);
    retainedFaults.push({ owner: f.approvals, closing: f.closing, cause });
    f.fail(cause);
    await expect(f.closing).rejects.toBe(cause);
    const ignored = Promise.resolve();
    f.approvals.closeSessionApprovals(f.entry, ignored, () => peer);
    await ignored;
    await expect(f.ask("late-after-failure", current, true)).resolves.toBe("abort");
    f.entry.session.taskId = successor;
    await expect(f.ask("successor-after-failure", successor, true)).resolves.toBe("abort");
    const other = f.ask("peer-after-failure", peer);
    expect(f.approvals.resolveApproval("peer-after-failure", "approved", "owner")).toBe(true);
    await expect(other).resolves.toBe("approved");
    expect(f.notices.map((notice) => notice.approvalId)).toEqual(["peer-after-failure"]);
    expect(f.granted).not.toHaveBeenCalled();
    expect(f.approvals.resolveApproval("late-after-failure", "approved", "owner")).toBe(false);
    expect(retainedFaults.at(-1)?.owner).toBe(f.approvals);
    expect(retainedFaults.at(-1)?.closing).toBe(f.closing);
    expect(retainedFaults.at(-1)?.cause).toBe(cause);
    expect(vi.getTimerCount()).toBe(0);
  },
);
