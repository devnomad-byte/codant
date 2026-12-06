import { describe, expect, it } from "vitest";

import { BusCommands } from "../src/bus/command-draft.js";
import { BusEvents } from "../src/bus/events.js";
import {
  decodeFacts,
  encodeFacts,
  parseFactBatch,
  parseProjectionRow,
  projectFacts,
} from "../src/bus/journal.js";
import type { TaskCard } from "../src/bus/task.js";

const task: TaskCard = {
  id: "task",
  rootTaskId: "task",
  title: "fixture",
  acceptance: "",
  status: "pending",
  dependencies: [],
  acceptanceMet: false,
  createdAt: 0,
  updatedAt: 0,
  nextGeneration: 3,
};
const identity = {
  actionId: "action",
  agentId: "worker",
  generation: 1,
  fingerprint: "a".repeat(64),
};
const activeAction = {
  ...identity,
  kind: "file",
  resources: [{ kind: "path", key: "C:/fixture/new.txt", scope: "file" }],
  startedAt: 1,
};
const pending = {
  ...identity,
  approvalId: "approval",
  ownerId: "connection",
  createdAt: 1,
  state: "pending",
  expiresAt: 121,
};
const decided = {
  ...identity,
  approvalId: "approval",
  ownerId: "connection",
  createdAt: 1,
  state: "decided",
  decidedAt: 2,
  decision: "approved",
  source: "interactive",
};
const row = (execution: unknown) =>
  parseProjectionRow({ kind: "task", value: { ...task, execution } });

describe("durable execution facts", () => {
  it("keeps old version-one facts byte-equivalent without injecting new fields", () => {
    const old = JSON.stringify({ schemaVersion: 1, facts: [{ kind: "task.create", task }] });
    expect(encodeFacts(decodeFacts(old).facts)).toBe(old);
    expect(parseProjectionRow({ kind: "task", value: task })).toEqual({
      kind: "task",
      value: task,
    });
  });

  it("roundtrips interrupted old-generation action evidence with isolated nested resources", () => {
    const control = {
      version: 1,
      activeAction,
      blocked: { reason: "unknown", at: 2, message: "awaiting reconciliation" },
      cancel: { requestedAt: 2, reason: "user cancellation" },
      receipt: { ...identity, outcome: "unknown", settledAt: 2 },
      approval: decided,
    };
    const parsed = row(control);
    expect(parsed).toEqual({ kind: "task", value: { ...task, execution: control } });
    if (parsed.kind !== "task") throw new Error("unexpected kind");
    parsed.value.execution?.activeAction?.resources.splice(0);
    expect(control.activeAction.resources).toHaveLength(1);
    const facts = parseFactBatch({
      schemaVersion: 1,
      facts: [{ kind: "task.patch", id: task.id, set: { execution: control } }],
    }).facts;
    expect(decodeFacts(encodeFacts(facts)).facts).toEqual(facts);
    expect(projectFacts(facts, () => ({ kind: "task", value: task }), 2)[0]).toEqual({
      kind: "task",
      value: { ...task, execution: control },
    });
    expect(task).not.toHaveProperty("execution");
  });

  it.each([
    pending,
    decided,
    { ...decided, source: "sessionGrant", grantId: "grant" },
    { ...decided, source: "sessionGrant", grantId: "grant", decision: "approved_for_session" },
  ])("accepts scoped approval %#", (approval) => {
    expect(row({ version: 1, approval })).toMatchObject({ value: { execution: { approval } } });
  });

  it.each([
    { version: 2 },
    { version: 1, extra: true },
    { version: 1, activeAction: undefined },
    { version: 1, activeAction: { ...activeAction, generation: 0 } },
    { version: 1, activeAction: { ...activeAction, generation: Number.MAX_SAFE_INTEGER + 1 } },
    { version: 1, activeAction: { ...activeAction, fingerprint: "raw arguments" } },
    { version: 1, activeAction: { ...activeAction, startedAt: -1 } },
    { version: 1, activeAction: { ...activeAction, resources: [] } },
    {
      version: 1,
      activeAction: { ...activeAction, resources: [{ kind: "global", scope: "file" }] },
    },
    {
      version: 1,
      activeAction: { ...activeAction, resources: [{ kind: "path", key: "", scope: "file" }] },
    },
    {
      version: 1,
      activeAction: {
        ...activeAction,
        resources: Array.from({ length: 257 }, () => ({ kind: "global" })),
      },
    },
    { version: 1, approval: { ...pending, decision: "approved" } },
    { version: 1, approval: { ...decided, grantId: "unexpected" } },
    { version: 1, approval: { ...decided, source: "sessionGrant" } },
    {
      version: 1,
      approval: { ...decided, source: "sessionGrant", grantId: "grant", decision: "denied" },
    },
    { version: 1, receipt: { ...identity, outcome: "success", settledAt: 2 } },
    { version: 1, blocked: { reason: "unknown", at: 2, message: "x".repeat(4001) } },
  ])("rejects invalid or ambiguous execution control %#", (execution) => {
    expect(() => row(execution)).toThrow();
  });

  it("clears acceptance generation in staged and installed state while retaining execution control", () => {
    const baseline = {
      ...task,
      acceptanceMet: true,
      acceptanceGeneration: 3,
      execution: { version: 1 as const },
    };
    const commands = new BusCommands(
      {
        tasks: new Map([[task.id, baseline]]),
        signals: new Map(),
        signalIndex: new Map(),
        children: new Map(),
        agents: new Map(),
        terminatedAt: new Map(),
      },
      new BusEvents(16),
    );
    const draft = commands.draft("fixture.invalidateAcceptance");
    draft.sample(5);
    draft.add({
      kind: "task.patch",
      id: task.id,
      set: { acceptanceMet: false },
      clear: ["acceptanceGeneration"],
    });
    expect(draft.read("task", task.id)).not.toHaveProperty("value.acceptanceGeneration");
    expect(baseline.acceptanceGeneration).toBe(3);
    commands.commit(draft);
    expect(baseline).not.toHaveProperty("acceptanceGeneration");
    expect(baseline.execution).toEqual({ version: 1 });
    expect(() =>
      parseFactBatch({
        schemaVersion: 1,
        facts: [{ kind: "task.patch", id: task.id, set: {}, clear: ["execution"] }],
      }),
    ).toThrow();
  });
});
