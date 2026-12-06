import { afterEach, expect, it, vi } from "vitest";
import { ExecutionLease } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import type {
  DesktopActionRequest,
  DesktopActionReply,
} from "@codant/core/desktop/action-protocol";
import type { DesktopTurnContext } from "@codant/core/desktop/turn";
import { DesktopAccess } from "../src/desktop-access.js";

const ram = vi.hoisted(() => ({ hosts: [] as RamHost[] }));
vi.mock("@codant/core/desktop/native-host", () => ({
  DesktopNativeHost: function RamNativeHost() {
    const host = new RamHost();
    ram.hosts.push(host);
    return host;
  },
}));
const target = {
  id: "11111111-1111-4111-8111-111111111111",
  revision: 1,
  kind: "window" as const,
  label: "RAM window",
};
const sessionId = "22222222-2222-4222-8222-222222222222";
const submissionId = "33333333-3333-4333-8333-333333333333";

/** Only native process/OS boundary is replaced. No process, screen, clipboard or file IO exists. */
class RamHost {
  hasOwner = false;
  approved = true;
  settled = true;
  closeFailed = false;
  stopped = false;
  actions = 0;
  lastActionReply: DesktopActionReply | undefined;
  acquire() {
    this.hasOwner = true;
    return this;
  }
  async control(input: { kind: string; grantId?: string }) {
    return input.kind === "confirm"
      ? { kind: "confirmed", grantId: input.grantId, approved: this.approved }
      : {
          kind: "selected",
          purpose: "modelAccess",
          selectionId: "44444444-4444-4444-8444-444444444444",
          target,
        };
  }
  assertTarget(id: string, revision: number): void {
    if (id !== target.id || revision !== 1 || this.stopped)
      throw new Error("original target unavailable");
  }
  async action(
    input: Omit<DesktopActionRequest, "version" | "id">,
    options: {
      signal: AbortSignal;
      dispatch(send: () => void): void;
      onOutcome(outcome: "accepted" | "rejected" | "unknown"): void;
    },
  ): Promise<DesktopActionReply> {
    options.signal.throwIfAborted();
    options.dispatch(() => {
      this.actions++;
    });
    this.lastActionReply = {
      version: 1,
      id: this.actions,
      actionId: input.actionId,
      targetId: input.action.targetId,
      outcome: "accepted",
      payload: { kind: "tree", elements: [], omitted: 0 },
    };
    options.onOutcome("accepted");
    return this.lastActionReply;
  }
  assertActionSettled(): void {
    if (!this.settled) throw new Error("action still owned");
  }
  stop(): void {
    this.stopped = true;
  }
  retainPendingClipboardClose(): boolean {
    return false;
  }
  limitCloseWait(): void {}
  async drain(): Promise<void> {
    this.assertSettled();
  }
  assertSettled(): void {
    if (this.closeFailed || !this.settled) throw new Error("close unconfirmed");
  }
  async close(): Promise<void> {
    this.stop();
    this.assertSettled();
    this.hasOwner = false;
  }
}
const originals: { access: DesktopAccess; execution: ExecutionLease; native: RamHost }[] = [];
async function fixture(approved = true) {
  let current = true;
  // Real ExecutionLease consumes only these two RAM bus ports; no production bus is instantiated.
  const bus = {
    assertExecution: () => {
      if (!current) throw new Error("wrong main turn");
    },
    renew: () => undefined,
  } as unknown as PheromoneBus;
  const execution = new ExecutionLease({
    bus,
    taskId: "main-task",
    agentId: "main-agent",
    generation: 1,
  });
  const connection = {};
  const access = new DesktopAccess({
    connection,
    sessionId,
    bus,
    changed: () => undefined,
    assertCurrent: () => {
      if (!current) throw new Error("original connection ended");
    },
  });
  const native = ram.hosts.at(-1);
  if (native === undefined) throw new Error("RAM native host was not constructed");
  originals.push({ access, execution, native });
  native.approved = approved;
  await access.targets({ sessionId, operation: "select", targetKind: "window" });
  const grant = () =>
    access.grant({
      scope: "turn",
      submissionId,
      durationSeconds: 30,
      permissions: [{ capability: "observe", targetId: target.id }],
    });
  const context: DesktopTurnContext = {
    sessionId,
    submissionId,
    taskId: "main-task",
    agentId: "main-agent",
    generation: 1,
    execution,
    assertCurrent: () => {
      if (!current) throw new Error("main entry changed");
    },
  };
  return {
    access,
    native,
    connection,
    grant,
    context,
    invalidate: () => {
      current = false;
    },
  };
}
afterEach(async () => {
  // Even failed assertions close only original RAM owners and real lease timers.
  for (const value of originals.splice(0)) {
    value.native.closeFailed = false;
    value.native.settled = true;
    await value.access.dispose();
    value.execution.close();
  }
  ram.hosts.length = 0;
});

it("reports a revoked selection as closing while its original native resources are unconfirmed", async () => {
  const f = await fixture();
  expect(f.access.status(f.connection).grant.state).toBe("idle");
  f.native.closeFailed = true;
  f.access.revoke();
  await expect(f.access.drain()).rejects.toThrow("close unconfirmed");
  expect(f.access.status(f.connection)).toMatchObject({
    owned: true,
    grant: {
      grantId: null,
      state: "closing",
      reason: "revoked",
      permissions: [],
      targets: [],
      inFlight: null,
    },
  });
  expect(f.access.hasActiveWork).toBe(true);
  expect(f.access.factory(sessionId, submissionId)).toBeUndefined();
});

it("only the original native confirmation admits the matching main submission", async () => {
  const declined = await fixture(false);
  await expect(declined.grant()).rejects.toThrow("未确认授权");
  expect(declined.access.factory(sessionId, submissionId)).toBeUndefined();
  const f = await fixture();
  await f.grant();
  expect(f.access.factory(sessionId, "55555555-5555-4555-8555-555555555555")).toBeUndefined();
  const tools = f.access.factory(sessionId, submissionId)?.(f.context);
  if (tools === undefined) throw new Error("original desktop grant was not bound");
  const receipt = await tools.execute(
    { kind: "inspect", targetId: target.id },
    { callId: "call-1", turnId: "turn-1" },
  );
  expect(receipt.audit).toMatchObject({
    source: "host-desktop",
    taskId: "main-task",
    outcome: "accepted",
    resourcesSettled: true,
  });
  expect(receipt.canDeliver()).toBe(true);
  f.invalidate();
  expect(receipt.canDeliver()).toBe(false);
  await tools.finish();
  tools.assertSettled();
  expect(f.native.actions).toBe(1);
});

it("keeps actual effects separate from unknown closure, then recovers only the original owner", async () => {
  const f = await fixture();
  await f.grant();
  const tools = f.access.factory(sessionId, submissionId)?.(f.context);
  if (tools === undefined) throw new Error("original desktop grant was not bound");
  f.native.settled = false;
  f.native.closeFailed = true;
  const receipt = await tools.execute(
    { kind: "inspect", targetId: target.id },
    { callId: "call-2", turnId: "turn-2" },
  );
  expect(receipt.audit).toMatchObject({ outcome: "accepted", resourcesSettled: false });
  expect(receipt.canDeliver()).toBe(false);
  await expect(tools.finish()).rejects.toThrow();
  expect(f.access.hasActiveWork).toBe(true);
  expect(() => tools.assertSettled()).toThrow();
  f.native.settled = true;
  f.native.closeFailed = false;
  await tools.drain();
  tools.assertSettled();
  expect(f.access.hasActiveWork).toBe(false);
  expect(f.native.actions).toBe(1);
  expect(ram.hosts).toHaveLength(1);
});

it("seals a captured factory on disconnect and never transfers another connection's ownership", async () => {
  const f = await fixture();
  await f.grant();
  const factory = f.access.factory(sessionId, submissionId);
  if (factory === undefined) throw new Error("original desktop factory was not captured");
  expect(f.access.status({}).owned).toBe(false);
  const close = f.access.dispose();
  expect(() => factory(f.context)).toThrow();
  await close;
  expect(f.native.actions).toBe(0);
});
