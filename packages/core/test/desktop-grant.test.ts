import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ExecutionLease } from "../src/ant/execution-lease.js";
import type { PheromoneBus } from "../src/bus/bus.js";
import { DesktopGrantOwner } from "../src/desktop/grant.js";
import type { DesktopGrantResource, DesktopTurnSubject } from "../src/desktop/grant.js";
import { desktopGrantRequestSchema } from "../src/desktop/grant-schema.js";
import type { DesktopCapability, DesktopTarget } from "../src/desktop/grant-schema.js";

const windowTarget: DesktopTarget = {
  id: "11111111-1111-4111-8111-111111111111",
  revision: 1,
  kind: "window",
  label: "RAM selected window",
};
const desktopTarget: DesktopTarget = {
  id: "22222222-2222-4222-8222-222222222222",
  revision: 1,
  kind: "desktop",
  label: "RAM interaction desktop",
};
const clipboardTarget: DesktopTarget = {
  id: "33333333-3333-4333-8333-333333333333",
  revision: 1,
  kind: "clipboard",
  label: "RAM clipboard scope",
};
const submissionId = "44444444-4444-4444-8444-444444444444";
const anotherSubmission = "55555555-5555-4555-8555-555555555555";
const targets = [windowTarget, desktopTarget, clipboardTarget];
const fixtures: {
  leases: ExecutionLease[];
  owner: DesktopGrantOwner;
  physicalClose: () => void;
}[] = [];

/** Real grants and ExecutionLease; only the two bus ports and host resource are RAM. */
function fixture() {
  const facts = { current: true, connected: true, physicallyClosed: false };
  const revisions = new Map(targets.map((target) => [target.id, target.revision]));
  const settledActions = new Set<string>();
  let resolveClose: () => void = () => undefined;
  const closeGate = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });
  const busPorts = {
    assertExecution: vi.fn((taskId: string, agentId: string, generation: number) => {
      if (!facts.current || taskId !== "main-task" || agentId !== "main-agent" || generation !== 1)
        throw new Error("Original RAM execution is no longer current");
    }),
    renew: vi.fn(),
  };
  // ExecutionLease consumes only assertExecution/renew; no production bus or storage is created.
  const bus = busPorts as unknown as PheromoneBus;
  const leases: ExecutionLease[] = [];
  const newLease = () => {
    const lease = new ExecutionLease({
      bus,
      taskId: "main-task",
      agentId: "main-agent",
      generation: 1,
    });
    leases.push(lease);
    return lease;
  };
  const subject: DesktopTurnSubject = {
    connection: {},
    sessionId: "original-session",
    submissionId,
    taskId: "main-task",
    agentId: "main-agent",
    generation: 1,
    execution: newLease(),
  };
  const resource = {
    assertTarget: vi.fn((id: string, revision: number) => {
      if (facts.physicallyClosed || revisions.get(id) !== revision)
        throw new Error("Original RAM target changed");
    }),
    assertActionSettled: vi.fn((actionId: string) => {
      if (!facts.physicallyClosed && !settledActions.has(actionId))
        throw new Error("Original RAM action has not settled");
    }),
    stop: vi.fn(),
    drain: vi.fn(() => closeGate),
    assertSettled: vi.fn(() => {
      if (!facts.physicallyClosed) throw new Error("Original RAM close remains unknown");
    }),
  } satisfies DesktopGrantResource;
  const owner = new DesktopGrantOwner({
    connection: subject.connection,
    sessionId: subject.sessionId,
    bus,
    assertCurrent: () => {
      if (!facts.connected) throw new Error("Original RAM connection ended");
    },
    assertTurn: (candidate) => {
      if (
        candidate.submissionId !== subject.submissionId ||
        candidate.taskId !== subject.taskId ||
        candidate.agentId !== subject.agentId ||
        candidate.generation !== subject.generation ||
        candidate.execution !== subject.execution
      )
        throw new Error("Not the original admitted MAIN execution");
    },
  });
  const request = (durationSeconds = 30) => ({
    scope: "turn" as const,
    submissionId,
    durationSeconds,
    permissions: [{ capability: "observe" as const, targetId: windowTarget.id }],
  });
  const value = {
    owner,
    resource,
    subject,
    request,
    facts,
    revisions,
    settledActions,
    busPorts,
    leases,
    newLease,
    physicalClose: () => {
      facts.physicallyClosed = true;
      resolveClose();
    },
  };
  fixtures.push(value);
  return value;
}

function tracked<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined);
  return promise;
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
});

afterEach(async () => {
  try {
    // All actions, close gates and timers belong to RAM fixtures, including failed assertions.
    await Promise.all(
      fixtures.splice(0).map(async (f) => {
        for (const lease of f.leases) lease.close();
        f.physicalClose();
        await f.owner.dispose();
      }),
    );
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it("keeps observation, application actions, desktop input and clipboard scopes separate", () => {
  const f = fixture();
  const mismatches: [DesktopCapability, DesktopTarget][] = [
    ["observe", desktopTarget],
    ["windowAction", desktopTarget],
    ["desktopInput", windowTarget],
    ["clipboardRead", windowTarget],
    ["clipboardWrite", windowTarget],
  ];
  for (const [capability, target] of mismatches) {
    expect(() =>
      f.owner.prepare(
        { ...f.request(), permissions: [{ capability, targetId: target.id }] },
        [target],
        f.resource,
      ),
    ).toThrow();
    expect(f.owner.status.state).toBe("idle");
  }
  const confirmation = f.owner.prepare(f.request(), [windowTarget], f.resource);
  f.owner.confirm(confirmation);
  const binding = f.owner.bindTurn(f.subject);
  for (const [capability, targetId] of [
    ["windowAction", windowTarget.id],
    ["desktopInput", desktopTarget.id],
    ["clipboardRead", clipboardTarget.id],
    ["clipboardWrite", clipboardTarget.id],
    ["observe", desktopTarget.id],
  ] as const)
    expect(() => f.owner.begin(binding, capability, targetId)).toThrow();
  const send = vi.fn();
  const capture = f.owner.begin(binding, "observe", windowTarget.id);
  capture.dispatch(send);
  capture.record("accepted");
  f.settledActions.add(capture.actionId);
  capture.release();
  expect(send).toHaveBeenCalledOnce();
  expect(capture.canDeliver()).toBe(true); // Physical completion alone does not revoke the grant.
  const changed = f.owner.begin(binding, "observe", windowTarget.id);
  f.revisions.set(windowTarget.id, 2);
  expect(() => changed.dispatch(send)).toThrow("target changed");
  expect(send).toHaveBeenCalledOnce();
  expect(f.owner.status).toMatchObject({ state: "closing", reason: "target-changed" });
  expect(capture.canDeliver()).toBe(false);
});

it("requires original confirmation, connection, submission, binding and actual live MAIN lease", () => {
  const f = fixture();
  for (const extra of [{ confirmed: true }, { generation: 1 }, { owner: {} }, { mode: "full" }])
    expect(desktopGrantRequestSchema.safeParse({ ...f.request(), ...extra }).success).toBe(false);
  const confirmation = f.owner.prepare(f.request(), [windowTarget], f.resource);
  expect(() => f.owner.bindTurn(f.subject)).toThrow();
  expect(() =>
    f.owner.begin({ taskId: f.subject.taskId, generation: 1 }, "observe", windowTarget.id),
  ).toThrow();
  expect(() => f.owner.confirm({ ...confirmation })).toThrow();
  expect(f.owner.status.state).toBe("selecting");
  f.owner.confirm(confirmation);
  for (const changed of [
    { connection: {} },
    { sessionId: "different-session" },
    { submissionId: anotherSubmission },
    { agentId: "child-agent" },
    { generation: 2 },
    { execution: f.newLease() },
  ])
    expect(() => f.owner.bindTurn({ ...f.subject, ...changed })).toThrow();
  const binding = f.owner.bindTurn(f.subject);
  expect(f.owner.bindTurn(f.subject)).toBe(binding);
  expect(() => f.owner.begin({ ...binding }, "observe", windowTarget.id)).toThrow();
  expect(() => f.owner.finishTurn({ ...binding })).toThrow();
  const ticket = f.owner.begin(binding, "observe", windowTarget.id);
  const send = vi.fn();
  f.facts.current = false; // Lease is lost after preparation, immediately before dispatch.
  expect(() => ticket.dispatch(send)).toThrow("no longer current");
  expect(send).not.toHaveBeenCalled();
  expect(ticket.signal.aborted).toBe(true);
  expect(f.owner.status).toMatchObject({ state: "closing", reason: "execution-ended" });
});

it("preserves actual in-flight receipts but suppresses late delivery after revoke or expiry", async () => {
  for (const reason of ["revoked", "expired"] as const) {
    const f = fixture();
    const confirmation = f.owner.prepare(f.request(1), [windowTarget], f.resource);
    f.owner.confirm(confirmation);
    const binding = f.owner.bindTurn(f.subject);
    const ticket = f.owner.begin(binding, "observe", windowTarget.id);
    const send = vi.fn();
    ticket.dispatch(send);
    if (reason === "revoked") f.owner.revoke();
    else await vi.advanceTimersByTimeAsync(1000);
    expect(ticket.signal.aborted).toBe(true);
    expect(f.owner.status).toMatchObject({ state: "closing", reason });
    ticket.record("accepted"); // Preserve the real late ACK; it is not authority to deliver pixels.
    expect(ticket.outcome).toBe("accepted");
    expect(ticket.canDeliver()).toBe(false);
    expect(() => ticket.dispatch(send)).toThrow();
    expect(() => f.owner.begin(binding, "observe", windowTarget.id)).toThrow();
    expect(send).toHaveBeenCalledOnce();
    expect(() => ticket.release()).toThrow("has not settled");
    expect(f.owner.status.inFlight).toMatchObject({
      actionId: ticket.actionId,
      outcome: "accepted",
    });
    f.settledActions.add(ticket.actionId);
    ticket.release();
    expect(ticket.canDeliver()).toBe(false);
    expect(f.owner.status.inFlight).toBeNull();
  }
});

it("retains unknown actions and the original owner through failed or delayed physical close", async () => {
  const f = fixture();
  const confirmation = f.owner.prepare(f.request(), [windowTarget], f.resource);
  f.owner.confirm(confirmation);
  const binding = f.owner.bindTurn(f.subject);
  const ticket = f.owner.begin(binding, "observe", windowTarget.id);
  const partial = new Error("RAM dispatch may have been accepted before failure");
  const send = vi.fn(() => {
    throw partial;
  });
  expect(() => ticket.dispatch(send)).toThrow(partial);
  expect(ticket.outcome).toBe("unknown");
  expect(() => ticket.dispatch(send)).toThrow();
  expect(() => ticket.record("accepted")).toThrow();
  expect(ticket.canDeliver()).toBe(false);
  expect(send).toHaveBeenCalledOnce();
  const failedClose = new Error("RAM transport close not confirmed");
  f.resource.drain.mockRejectedValueOnce(failedClose);
  await expect(f.owner.close()).rejects.toBe(failedClose);
  expect(f.owner.hasActiveWork).toBe(true);
  expect(f.owner.status).toMatchObject({ state: "closing", inFlight: { outcome: "unknown" } });
  expect(() => f.owner.prepare(f.request(), [windowTarget], f.resource)).toThrow();
  let closed = false;
  const closing = tracked(
    f.owner.close().then(() => {
      closed = true;
    }),
  );
  await Promise.resolve();
  expect(closed).toBe(false);
  expect(f.owner.hasActiveWork).toBe(true);
  expect(f.resource.assertSettled).not.toHaveBeenCalled();
  expect(() => f.owner.prepare(f.request(), [windowTarget], f.resource)).toThrow();
  f.physicalClose();
  await closing;
  expect(closed).toBe(true);
  expect(f.resource.assertSettled).toHaveBeenCalledOnce();
  expect(f.resource.assertActionSettled).toHaveBeenCalledWith(ticket.actionId);
  expect(f.owner.hasActiveWork).toBe(false);
  expect(f.owner.status).toMatchObject({ state: "closed", inFlight: null });
  expect(ticket.outcome).toBe("unknown");
});
