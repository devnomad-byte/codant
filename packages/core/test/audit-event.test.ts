import { describe, expect, it } from "vitest";

import { parseAuditEnvelope, parseAuditEvent } from "../src/bus/audit-event.js";
import { BUS_EVENT_KINDS } from "../src/bus/events.js";
import type { BusEvent } from "../src/bus/events.js";
import { parseProjectionRow } from "../src/bus/journal.js";
import type { ProjectionRow } from "../src/bus/journal.js";
import { PHEROMONE_TYPES } from "../src/bus/signals.js";
import type { BusErrorCode } from "../src/bus/signals.js";
import { TASK_STATUSES } from "../src/bus/task.js";

const envelope = (): Omit<BusEvent, "seq"> => ({
  kind: "signal/rejected",
  emittedAt: 0,
  taskId: "task",
  rootTaskId: "root",
  agentId: "ant",
  status: "running",
  generation: 1,
  signalId: "signal",
  signalType: "alarm",
  amount: -0.5,
  note: "",
  reason: "depositLimit",
  message: "",
});
const reasons = [
  "staleLease",
  "depositLimit",
  "invalidTaskState",
  "dependencyNotMet",
  "cursorTooOld",
  "unknownScenario",
] as const satisfies readonly BusErrorCode[];

describe("audit event codec", () => {
  it.each(BUS_EVENT_KINDS)(
    "accepts the existing %s envelope without extra required fields",
    (kind) => {
      const value = { kind, emittedAt: 0 };
      expect(parseAuditEnvelope(value)).toEqual(value);
      expect(parseAuditEvent({ ...value, seq: 1 })).toEqual({ ...value, seq: 1 });
    },
  );
  it("preserves every optional field and detaches both outputs", () => {
    const input = envelope();
    const numbered = { ...input, seq: Number.MAX_SAFE_INTEGER };
    const parsed = parseAuditEnvelope(input);
    const stored = parseAuditEvent(JSON.parse(JSON.stringify(numbered)));
    expect(parsed).toEqual(input);
    expect(parsed).not.toBe(input);
    expect(stored).toEqual(numbered);
    const direct = parseAuditEvent(numbered);
    expect(direct).not.toBe(numbered);
    Object.assign(input, { note: "caller change" });
    Object.assign(numbered, { message: "caller change" });
    expect(parsed.note).toBe("");
    expect(direct.message).toBe("");
    Object.assign(parsed, { taskId: "output change" });
    expect(input.taskId).toBe("task");
  });
  it("accepts every existing enum value and safe numeric upper bounds", () => {
    const fields = [
      ...TASK_STATUSES.map((status) => ({ status })),
      ...PHEROMONE_TYPES.map((signalType) => ({ signalType })),
      ...reasons.map((reason) => ({ reason })),
      { emittedAt: Number.MAX_SAFE_INTEGER, generation: Number.MAX_SAFE_INTEGER },
    ];
    for (const field of fields) {
      const value = { ...envelope(), ...field };
      expect(parseAuditEnvelope(value)).toEqual(value);
      expect(parseAuditEvent({ ...value, seq: 1 })).toEqual({ ...value, seq: 1 });
    }
  });
  it.each([0, -1, 0.5, -0.5, Number.MAX_VALUE])("preserves finite rejected amount %s", (amount) => {
    const value = { ...envelope(), amount };
    expect(parseAuditEnvelope(value).amount).toBe(amount);
    expect(parseAuditEvent({ ...value, seq: 1 }).amount).toBe(amount);
  });
  it.each([undefined, null, [], "event", 1])("rejects non-object input %s", (value) => {
    expect(() => parseAuditEnvelope(value)).toThrow();
    expect(() => parseAuditEvent(value)).toThrow();
  });
  it("requires kind and emittedAt and rejects unknown fields", () => {
    for (const value of [
      {},
      { kind: "task/created" },
      { emittedAt: 0 },
      { ...envelope(), extra: 1 },
    ]) {
      expect(() => parseAuditEnvelope(value)).toThrow();
      expect(() => parseAuditEvent({ ...value, seq: 1 })).toThrow();
    }
    expect(() =>
      parseAuditEvent(JSON.parse('{"kind":"future/event","emittedAt":0,"seq":1}')),
    ).toThrow();
  });
  it.each(Object.keys(envelope()))("rejects explicit undefined for %s", (key) => {
    const value = { ...envelope(), [key]: undefined };
    expect(() => parseAuditEnvelope(value)).toThrow();
    expect(() => parseAuditEvent({ ...value, seq: 1 })).toThrow();
  });
  it.each([
    { kind: "future/event" },
    { status: "busy" },
    { signalType: "future" },
    { reason: "future" },
    { note: null },
    { message: 1 },
    { amount: "1" },
    { amount: NaN },
    { amount: Infinity },
    { amount: -Infinity },
  ])("rejects invalid fields %j", (field) => {
    const value = { ...envelope(), ...field };
    expect(() => parseAuditEnvelope(value)).toThrow();
    expect(() => parseAuditEvent({ ...value, seq: 1 })).toThrow();
  });
  it.each(["taskId", "rootTaskId", "agentId", "signalId"])("requires nonempty string %s", (key) => {
    for (const value of ["", null, 1]) {
      expect(() => parseAuditEnvelope({ ...envelope(), [key]: value })).toThrow();
      expect(() => parseAuditEvent({ ...envelope(), [key]: value, seq: 1 })).toThrow();
    }
  });
  it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null])(
    "rejects invalid timestamp or generation %s",
    (value) => {
      for (const key of ["emittedAt", "generation"]) {
        expect(() => parseAuditEnvelope({ ...envelope(), [key]: value })).toThrow();
        expect(() => parseAuditEvent({ ...envelope(), [key]: value, seq: 1 })).toThrow();
      }
    },
  );
  it("rejects generation zero", () => {
    expect(() => parseAuditEnvelope({ ...envelope(), generation: 0 })).toThrow();
    expect(() => parseAuditEvent({ ...envelope(), generation: 0, seq: 1 })).toThrow();
  });
  it.each([undefined, null, 0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"])(
    "rejects invalid event seq %s",
    (seq) => {
      expect(() => parseAuditEvent({ ...envelope(), seq })).toThrow();
    },
  );
  it("requires a stored seq and forbids seq even when undefined in envelopes", () => {
    expect(() => parseAuditEvent(envelope())).toThrow();
    expect(() => parseAuditEnvelope({ ...envelope(), seq: 1 })).toThrow();
    expect(() => parseAuditEnvelope({ ...envelope(), seq: undefined })).toThrow();
  });
});

const rows = (): ProjectionRow[] => [
  {
    kind: "task",
    value: {
      id: "task",
      rootTaskId: "task",
      title: "",
      acceptance: "",
      status: "completed",
      dependencies: ["dep"],
      acceptanceMet: true,
      createdAt: 0,
      updatedAt: 9,
      nextGeneration: 2,
      lease: { agentId: "ant", generation: 1, expiresAt: 10 },
    },
    terminalRecordedAt: 7,
  },
  {
    kind: "signal",
    value: {
      id: "signal",
      type: "alarm",
      taskId: "task",
      depositor: "ant",
      amount: 1,
      depositedAt: 0,
      expiresAt: 10,
      resolved: { by: "ant", at: 1 },
    },
  },
  { kind: "agent", value: { id: "ant", caste: "worker", status: "idle", heartbeatAt: 0 } },
];

describe("projection row parser", () => {
  it("parses all row kinds and detaches nested state", () => {
    for (const input of rows()) {
      const parsed = parseProjectionRow(input);
      expect(parsed).toEqual(input);
      expect(parsed).not.toBe(input);
      expect(parsed.value).not.toBe(input.value);
      const snapshot = structuredClone(parsed);
      if (input.kind === "task") {
        input.value.dependencies.push("caller change");
        if (input.value.lease) input.value.lease.expiresAt = 99;
        if (parsed.kind === "task") {
          expect(parsed.value.dependencies).not.toBe(input.value.dependencies);
          expect(parsed.value.lease).not.toBe(input.value.lease);
        }
      }
      if (input.kind === "signal" && input.value.resolved) input.value.resolved.at = 99;
      expect(parsed).toEqual(snapshot);
    }
  });
  it("rejects malformed, unknown, incomplete or extra row fields", () => {
    for (const value of [
      null,
      [],
      {},
      { kind: "future", value: {} },
      { kind: "task", value: {} },
    ]) {
      expect(() => parseProjectionRow(value)).toThrow();
    }
    for (const row of rows()) {
      expect(() => parseProjectionRow({ ...row, extra: 1 })).toThrow();
      expect(() => parseProjectionRow({ ...row, value: { ...row.value, extra: 1 } })).toThrow();
      expect(() => parseProjectionRow({ ...row, value: { ...row.value, id: "" } })).toThrow();
      expect(() => parseProjectionRow({ ...row, terminalRecordedAt: undefined })).toThrow();
      if (row.kind !== "task")
        expect(() => parseProjectionRow({ ...row, terminalRecordedAt: 0 })).toThrow();
    }
  });
  it("retains the fact schemas' nested validation and positive signal amount", () => {
    for (const row of rows()) {
      const fields =
        row.kind === "task"
          ? [{ lease: undefined }, { lease: { agentId: "ant", generation: 0, expiresAt: 0 } }]
          : row.kind === "signal"
            ? [
                { resolved: { by: "ant", at: 0, extra: 1 } },
                { amount: 0 },
                { amount: -1 },
                { amount: 0.5 },
              ]
            : [{ status: "running" }, { currentTaskId: undefined }];
      for (const field of fields) {
        expect(() => parseProjectionRow({ ...row, value: { ...row.value, ...field } })).toThrow();
      }
    }
    for (const terminalRecordedAt of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parseProjectionRow({ ...rows()[0], terminalRecordedAt })).toThrow();
    }
  });
});
