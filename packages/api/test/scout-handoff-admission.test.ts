import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { expect, it, vi } from "vitest";

import { FakeClock, PheromoneBus, originalDelegationSchema } from "@codant/core/bus";
import { filesystemPathKey } from "@codant/core/platform";

import { ScoutHandoff } from "../src/scout-handoff.js";

// Real delegation, action and settlement commands. Artifacts and scope are inert ports.
async function contend() {
  const bus = new PheromoneBus(new FakeClock(100));
  const parent = bus.submit({ title: "parent" });
  const parentClaim = { agentId: "parent", generation: bus.claim(parent.id, "parent").generation };
  const workspace = resolve("handoff-fixture");
  const parentPath = resolve(workspace, "parent");
  const original = originalDelegationSchema.parse({
    version: 1,
    intentId: randomUUID(),
    parentTaskId: parent.id,
    parentAgentId: parentClaim.agentId,
    parentGeneration: parentClaim.generation,
    task: "change a.txt",
    caste: "worker",
    kind: "code",
    turns: 2,
    workspaceRoot: workspace,
    files: [],
    writeDomain: {
      kind: "workspace",
      root: { path: workspace, physical: workspace, key: filesystemPathKey(workspace) },
      targets: [],
    },
    permissionCeiling: "confirm",
  });
  const [child] = bus.decompose(parent.id, parentClaim.agentId, parentClaim.generation, [
    { title: original.task, originalDelegation: original },
  ]);
  if (child === undefined) throw new Error("fixture delegation missing");
  const root = {
    semanticRoot: workspace,
    sourceExecutionRoot: parentPath,
    identity: {
      taskId: child.id,
      parentTaskId: parent.id,
      rootTaskId: parent.id,
      agentId: "child",
      generation: bus.claim(child.id, "child").generation,
      intentId: original.intentId,
      attempt: { logicalTaskId: child.id, ordinal: 0, previousTaskId: null, decisionId: null },
    },
  };
  const parentRoot = { identity: parentClaim, executionRoot: parentPath };
  const controller = new AbortController();
  const parentOwner = { identity: parentClaim, controller, done: Promise.resolve() };
  const assertCurrent = () => {};
  const execution = {
    signal: new AbortController().signal,
    assertFor: assertCurrent,
    assertCurrent,
  };
  const parentExecution = { ...execution, signal: controller.signal };
  const candidate = {
    complete: true,
    status: "clean",
    changedPaths: ["a.txt"],
    check: async () => {},
  };
  const witness = { independent: true, scopeRoot: { key: filesystemPathKey(parentPath) } };
  const parentArtifact = {
    preflightExecutionNamespace: vi.fn(async () => witness),
    assertExecutionNamespace: assertCurrent,
    invalidateExecutionNamespace: assertCurrent,
  };
  const childArtifact = {
    assertExecution: assertCurrent,
    assertCandidate: assertCurrent,
    assertValidatedCandidate: assertCurrent,
    assertHandoffSettled: assertCurrent,
    prepareCandidate: async () => candidate,
    recordChangeDelivery: async () => {},
    installCandidate: vi.fn(async () => {}),
  };
  const holder = bus.submit({ title: "checker" });
  const holderAction = {
    actionId: randomUUID(),
    agentId: "checker",
    generation: bus.claim(holder.id, "checker").generation,
    fingerprint: "a".repeat(64),
  };
  bus.beginAction(
    holder.id,
    { ...holderAction, kind: "bash", resources: [{ kind: "global" }] },
    {
      kind: "policy",
    },
  );
  const wait = vi.spyOn(bus, "waitForActionResource");
  const captureHandoff = vi.fn(() => ({ assertCurrent, finish: assertCurrent }));
  const owner = { returned: false };
  const handoff = new ScoutHandoff({
    bus,
    taskId: child.id,
    execution,
    root,
    parentOwner: () => parentOwner,
    assertSubmission: assertCurrent,
    scope: { captureHandoff },
    tasks: {
      capture: () => owner,
      executionFor: () => execution,
      captureArtifact: (id: string) => (id === child.id ? childArtifact : parentArtifact),
      captureExecutionRoot: (id: string) => (id === child.id ? root : parentRoot),
    },
    meta: {
      ...original,
      parentSource: {
        kind: "hunt",
        execution: parentExecution,
        huntExecutionRoot: parentRoot,
        semanticRoot: workspace,
        sourceExecutionRoot: parentPath,
        assertCurrent,
      },
    },
  } as unknown as ConstructorParameters<typeof ScoutHandoff>[0]);
  const prepared = await handoff.prepare();
  const verify = vi.fn(async () => {});
  const pending = handoff.install(prepared, verify).then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
  expect(bus.executionSnapshot(child.id).execution?.activeAction).toBeUndefined();
  expect(captureHandoff).not.toHaveBeenCalled();
  return {
    bus,
    child,
    holder,
    holderAction,
    childArtifact,
    captureHandoff,
    controller,
    pending,
    verify,
  };
}

it("revalidates the candidate and hands it off once after the original checker settles", async () => {
  const f = await contend();
  f.bus.settleAction(f.holder.id, { ...f.holderAction, outcome: "succeeded" });
  expect(await f.pending).toBeUndefined();
  expect(f.verify).toHaveBeenCalledOnce();
  expect(f.captureHandoff).toHaveBeenCalledOnce();
  expect(f.childArtifact.installCandidate).toHaveBeenCalledOnce();
  expect(f.bus.executionSnapshot(f.child.id).execution?.receipt?.outcome).toBe("succeeded");
});

it.each(["unknown", "parent cancellation", "stale candidate"] as const)(
  "does not dispatch a handoff after %s",
  async (reason) => {
    const f = await contend();
    const error = new Error(reason);
    if (reason === "parent cancellation") f.controller.abort(error);
    if (reason === "stale candidate") f.verify.mockRejectedValueOnce(error);
    f.bus.settleAction(f.holder.id, {
      ...f.holderAction,
      outcome: reason === "unknown" ? "unknown" : "succeeded",
    });
    expect(await f.pending).toBeInstanceOf(Error);
    expect(f.captureHandoff).not.toHaveBeenCalled();
    expect(f.bus.executionSnapshot(f.child.id).execution?.receipt).toBeUndefined();
  },
);
