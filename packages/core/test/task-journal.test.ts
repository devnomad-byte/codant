import { describe, expect, it } from "vitest";

import { decodeFacts, encodeFacts, parseFactBatch, projectFacts } from "../src/bus/journal.js";
import type { InternalFact, ProjectionLookup, ProjectionRow } from "../src/bus/journal.js";
import type { Signal } from "../src/bus/signals.js";
import type { TaskCard } from "../src/bus/task.js";
import type { AgentRecord } from "../src/bus/views.js";

const task = (): TaskCard => ({
  id: "shared",
  rootTaskId: "root",
  parentTaskId: "parent",
  title: "",
  acceptance: "",
  status: "running",
  dependencies: ["dep"],
  acceptanceMet: true,
  acceptanceEvidence: "proof",
  failure: "prior failure",
  createdAt: 0,
  updatedAt: 1,
  nextGeneration: 4,
  lease: { agentId: "ant", generation: 3, expiresAt: 120 },
});
const signal = (): Signal => ({
  id: "shared",
  type: "alarm",
  taskId: "shared",
  depositor: "ant",
  amount: 2,
  depositedAt: 0,
  expiresAt: 100,
  resolved: { by: "ant", at: 1 },
});
const agent = (): AgentRecord => ({
  id: "shared",
  caste: "worker",
  status: "busy",
  currentTaskId: "shared",
  heartbeatAt: 0,
});
const batch = (facts: unknown) => ({ schemaVersion: 1, facts });
const taskFact = (fields: object = {}) => ({
  kind: "task.create" as const,
  task: { ...task(), ...fields },
});
const patch = (set: object = {}) => ({ kind: "task.patch" as const, id: "shared", set });
const parse = (fact: unknown) => parseFactBatch(batch([fact]));
const empty: ProjectionLookup = () => undefined;
const lookup =
  (rows: ProjectionRow[]): ProjectionLookup =>
  (kind, id) =>
    rows.find((row) => row.kind === kind && row.value.id === id);
const sixFacts = (): InternalFact[] => [
  taskFact(),
  { ...patch({ title: "next" }), clear: ["failure"] },
  { kind: "signal.add", signal: signal() },
  { kind: "signal.resolve", id: "shared", resolved: { by: "other", at: 2 } },
  { kind: "agent.register", agent: agent() },
  { kind: "agent.patch", id: "shared", set: { status: "idle" }, clear: ["currentTaskId"] },
];

describe("internal fact codec", () => {
  it("round-trips six facts and full internal records", () => {
    const facts = sixFacts();
    expect(parseFactBatch(batch(facts))).toEqual(batch(facts));
    expect(decodeFacts(encodeFacts(facts))).toEqual(batch(facts));
  });
  it.each([undefined, 0, 2, "1"])("rejects version %s", (schemaVersion) => {
    expect(() => parseFactBatch({ schemaVersion, facts: [] })).toThrow();
    expect(() => decodeFacts(JSON.stringify({ schemaVersion, facts: [] }))).toThrow();
  });
  it.each(["id", "rootTaskId", "parentTaskId", "createdAt"])("rejects rewrite %s", (key) => {
    expect(() => parse(patch({ [key]: 1 }))).toThrow();
  });
  it.each([
    { kind: "approval.create" },
    taskFact({ extra: 1 }),
    taskFact({ lease: { ...task().lease, extra: 1 } }),
    patch({ extra: 1 }),
    { kind: "signal.add", signal: { ...signal(), resolved: { by: "ant", at: 0, extra: 1 } } },
    { kind: "agent.patch", id: "shared", set: { caste: "queen" } },
    { kind: "agent.register", agent: { ...agent(), extra: 1 } },
  ])("rejects unknown keys/kinds %#", (fact) => {
    expect(() => parse(fact)).toThrow();
    expect(() => parseFactBatch({ ...batch([]), extra: 1 })).toThrow();
  });
  it.each([
    taskFact({ parentTaskId: undefined }),
    taskFact({ lease: undefined }),
    patch({ acceptanceEvidence: undefined }),
    { ...patch(), clear: undefined },
    { kind: "signal.add", signal: { ...signal(), note: undefined } },
    { kind: "signal.add", signal: { ...signal(), resolved: undefined } },
    { kind: "agent.register", agent: { ...agent(), currentTaskId: undefined } },
    { kind: "agent.patch", id: "shared", set: { heartbeatAt: undefined } },
  ])("rejects explicit undefined %#", (fact) => {
    expect(() => parse(fact)).toThrow();
    expect(() => encodeFacts([fact] as unknown as InternalFact[])).toThrow();
  });
  it.each([
    { ...patch(), clear: ["lease", "lease"] },
    { ...patch({ failure: "x" }), clear: ["failure"] },
    { ...patch(), clear: ["title"] },
    { kind: "agent.patch", id: "shared", set: {}, clear: ["currentTaskId", "currentTaskId"] },
    { kind: "agent.patch", id: "shared", set: { currentTaskId: "x" }, clear: ["currentTaskId"] },
  ])("rejects duplicate/conflicting/forbidden clears %#", (fact) => {
    expect(() => parse(fact)).toThrow();
  });
  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, -Infinity])(
    "rejects number %s",
    (value) => {
      for (const field of ["createdAt", "updatedAt", "nextGeneration"]) {
        expect(() => parse(taskFact({ [field]: value }))).toThrow();
      }
      expect(() => parse({ kind: "signal.add", signal: { ...signal(), amount: value } })).toThrow();
      expect(() => projectFacts([], empty, value)).toThrow();
    },
  );
  it("enforces IDs, positive amount/generation, and accepts zero epochs/safe maximum", () => {
    for (const field of ["id", "rootTaskId", "parentTaskId"]) {
      expect(() => parse(taskFact({ [field]: "" }))).toThrow();
    }
    expect(() => parse({ ...patch(), id: "" })).toThrow();
    expect(() =>
      parse(taskFact({ lease: { agentId: "ant", generation: 0, expiresAt: 1 } })),
    ).toThrow();
    expect(() => parse({ kind: "signal.add", signal: { ...signal(), amount: 0 } })).toThrow();
    const fact = taskFact({ nextGeneration: 0, updatedAt: Number.MAX_SAFE_INTEGER });
    expect(decodeFacts(encodeFacts([fact])).facts).toEqual([fact]);
  });
  it("detaches parsed records from caller values", () => {
    const facts = sixFacts();
    const parsed = parseFactBatch(batch(facts));
    const snapshot = structuredClone(parsed);
    if (facts[0]?.kind === "task.create") {
      facts[0].task.dependencies.push("mutated");
      if (facts[0].task.lease) facts[0].task.lease.expiresAt = 999;
    }
    if (facts[2]?.kind === "signal.add" && facts[2].signal.resolved)
      facts[2].signal.resolved.at = 999;
    expect(parsed).toEqual(snapshot);
  });
});

describe("affected-row projection", () => {
  it("reduces sequential facts on separate same-ID records deterministically", () => {
    const facts = sixFacts();
    const rows = projectFacts(facts, empty, 10);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      kind: "task",
      value: { ...task(), title: "next", failure: undefined },
    });
    expect(rows[0]?.value).not.toHaveProperty("failure");
    expect(rows[1]).toEqual({
      kind: "signal",
      value: { ...signal(), resolved: { by: "other", at: 2 } },
    });
    expect(rows[2]?.value).toMatchObject({ status: "idle" });
    expect(rows[2]?.value).not.toHaveProperty("currentTaskId");
    expect(projectFacts(decodeFacts(encodeFacts(facts)).facts, empty, 10)).toEqual(rows);
    expect(projectFacts([], empty, 10)).toEqual([]);
  });
  it("removes optional keys and reads only affected records", () => {
    const row: ProjectionRow = { kind: "task", value: task() };
    const fact: InternalFact = { ...patch(), clear: ["lease", "acceptanceEvidence", "failure"] };
    const rows = projectFacts(
      [fact],
      (kind, id) => {
        expect([kind, id]).toEqual(["task", "shared"]);
        return row;
      },
      10,
    );
    for (const key of fact.clear ?? []) expect(rows[0]?.value).not.toHaveProperty(key);
    expect(row.value).toEqual(task());
  });
  it.each(["completed", "failed", "cancelled"] as const)(
    "retains first terminal time: %s",
    (status) => {
      const rows = projectFacts([taskFact(), patch({ status, updatedAt: 999 })], empty, 20);
      expect(rows[0]).toMatchObject({ terminalRecordedAt: 20 });
      const evidence = patch({ acceptanceEvidence: "later", updatedAt: 3000 });
      expect(projectFacts([evidence], lookup(rows), 30)[0]).toMatchObject({
        terminalRecordedAt: 20,
      });
      expect(projectFacts([taskFact({ status })], empty, 0)[0]).toMatchObject({
        terminalRecordedAt: 0,
      });
    },
  );
  it.each<InternalFact>([
    { ...patch({ title: "x" }), id: "missing" },
    { kind: "signal.resolve", id: "missing", resolved: { by: "ant", at: 1 } },
    { kind: "agent.patch", id: "missing", set: { status: "idle" } },
    taskFact(),
    { kind: "signal.add", signal: signal() },
    { kind: "agent.register", agent: agent() },
  ])("rolls back late missing/duplicate target %#", (last) => {
    const creates = sixFacts().filter((fact) =>
      ["task.create", "signal.add", "agent.register"].includes(fact.kind),
    );
    const rows = projectFacts(creates, empty, 0);
    const snapshot = structuredClone(rows);
    const facts = [patch({ dependencies: ["replacement"] }), last];
    const factSnapshot = structuredClone(facts);
    expect(() => projectFacts(facts, lookup(rows), 10)).toThrow();
    expect(rows).toEqual(snapshot);
    expect(facts).toEqual(factSnapshot);
  });
  it("validates the whole batch before lookup", () => {
    const invalid = [patch(), patch({ title: undefined })];
    const unreachable = () => {
      throw new Error("lookup was reached");
    };
    expect(() => projectFacts(invalid, unreachable, 10)).toThrow(/undefined|string/);
  });
  it("rejects corrupt lookup identities and terminal metadata", () => {
    const wrongId: ProjectionRow = { kind: "task", value: { ...task(), id: "wrong" } };
    const wrongKind: ProjectionRow = { kind: "agent", value: agent() };
    for (const row of [wrongId, wrongKind]) {
      expect(() => projectFacts([patch()], () => row, 10)).toThrow(/identity mismatch/);
    }
    for (const terminalRecordedAt of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const row: ProjectionRow = { kind: "task", value: task(), terminalRecordedAt };
      expect(() => projectFacts([patch()], () => row, 10)).toThrow();
    }
  });
  it("detects duplicate creates inside one staged batch", () => {
    const creates = sixFacts().filter((fact) =>
      ["task.create", "signal.add", "agent.register"].includes(fact.kind),
    );
    for (const fact of creates)
      expect(() => projectFacts([fact, fact], empty, 10)).toThrow(/Duplicate/);
  });
  it("detaches projected arrays/leases/resolved markers from facts and lookup records", () => {
    const original = task();
    const originalMarker = { by: "ant", at: 1 };
    const originalSignal = { ...signal(), resolved: originalMarker };
    const base: ProjectionRow[] = [
      { kind: "task", value: original },
      { kind: "signal", value: originalSignal },
    ];
    const dependencies = ["replacement"];
    const lease = { agentId: "other", generation: 4, expiresAt: 400 };
    const resolved = { by: "other", at: 4 };
    const facts: InternalFact[] = [
      patch({ dependencies, lease }),
      { kind: "signal.resolve", id: "shared", resolved },
    ];
    const rows = projectFacts(facts, lookup(base), 10);
    const snapshot = structuredClone(rows);
    dependencies.push("caller change");
    lease.expiresAt = resolved.at = 999;
    original.dependencies.push("base change");
    if (original.lease) original.lease.expiresAt = 999;
    originalMarker.at = 999;
    expect(rows).toEqual(snapshot);
    if (rows[0]?.kind === "task") rows[0].value.dependencies.push("output change");
    expect(original.dependencies).toEqual(["dep", "base change"]);
  });
});
