import { randomUUID } from "node:crypto";
import type * as FileSystem from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommandRuleCursorError,
  CommandRuleStorageError,
  CommandRuleStore,
  commandRuleRecordSchema,
  commandRuleScopeSchema,
} from "../src/sandbox/command-rule-store.js";
import type { CommandRuleGrant, CommandRuleScope } from "../src/sandbox/command-rule-schema.js";

const safety = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof FileSystem>();
  const deny = (name: string) => () => {
    safety.calls.push(name);
    throw new Error(`Forbidden test I/O: ${name}`);
  };
  return {
    constants: fs.constants,
    closeSync: deny("close"),
    fstatSync: deny("fstat"),
    lstatSync: deny("lstat"),
    mkdirSync: deny("mkdir"),
    openSync: deny("open"),
    readSync: deny("read"),
    realpathSync: deny("realpath"),
  };
});
vi.mock("../src/runtime-privacy-win32.js", () => ({
  assertWindowsInstallationIntegrity: () => {
    safety.calls.push("win32");
    throw new Error("No native privacy I/O");
  },
  assertWindowsRuntimePrivacy: () => {
    safety.calls.push("win32");
    throw new Error("No native privacy I/O");
  },
}));
vi.mock("../src/runtime-privacy-darwin.js", () => ({
  assertDarwinRuntimePrivacy: () => {
    safety.calls.push("darwin");
    throw new Error("No native privacy I/O");
  },
}));
vi.mock(
  "node:child_process",
  () =>
    new Proxy(
      {},
      {
        get: () => {
          safety.calls.push("process");
          throw new Error("No process I/O");
        },
      },
    ),
);
const stores: CommandRuleStore[] = [];
function store(): CommandRuleStore {
  const value = new CommandRuleStore(":memory:");
  stores.push(value);
  return value;
}
const scope: CommandRuleScope = {
  command: "printf '%s' 'hello world'",
  workspaceRoot: "/workspace",
  physicalWorkspaceRoot: "/physical/workspace",
  cwd: "/workspace",
};
function input(command = scope.command): CommandRuleGrant {
  return {
    operationId: randomUUID(),
    scope: { ...scope, command },
    source: {
      approvalId: "approval-1",
      ownerId: "connection-1",
      taskId: "task-1",
      actionId: "action-1",
      agentId: "agent-1",
      generation: 1,
      fingerprint: "a".repeat(64),
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  try {
    for (const value of stores) value.close();
  } finally {
    stores.length = 0;
    expect(safety.calls.splice(0)).toEqual([]);
  }
});

describe("persistent exact command rules (RAM SQLite; no command execution)", () => {
  it("stores original identity and matches all four exact fields without normalization", () => {
    const owner = store(),
      request = input(),
      saved = owner.grant(request);
    expect(commandRuleRecordSchema.parse(saved)).toEqual(saved);
    expect(saved.revision).toBe(1);
    expect(saved.source.ownerId).toBe("connection-1");
    request.scope.command = "later mutation";
    saved.source.ownerId = "mutated result";
    const original = owner.find(scope);
    expect(original?.source.ownerId).toBe("connection-1");
    expect(original?.scope).toEqual(scope);
    for (const key of ["command", "workspaceRoot", "physicalWorkspaceRoot", "cwd"] as const)
      expect(owner.find({ ...scope, [key]: scope[key] + " " })).toBeUndefined();
    expect(owner.find({ ...scope, command: "" })).toBeUndefined();
    expect(() => owner.assertActive(saved.ruleId, saved.revision, scope)).not.toThrow();
    expect(
      commandRuleScopeSchema.safeParse({ ...scope, command: "界".repeat(10923) }).success,
    ).toBe(false);
    expect(() => owner.grant(input("\\".repeat(25000)))).toThrow();
    expect(owner.list().data).toHaveLength(1);
    expect(() =>
      owner.grant({ ...input(), source: { ...input().source, generation: 0 } }),
    ).toThrow();
  });

  it("retrieves durable operation receipts, keeps history on revoke and does not repeat grants", () => {
    const owner = store(),
      request = input(),
      saved = owner.grant(request);
    expect(owner.grant(structuredClone(request))).toEqual(saved);
    expect(owner.getOperation(request.operationId)).toEqual(saved);
    expect(() =>
      owner.grant({ ...request, source: { ...request.source, ownerId: "other-owner" } }),
    ).toThrow("identity conflicts");
    const unrelated = owner.grant(input("printf unrelated"));
    expect(() => owner.assertActive(saved.ruleId, saved.revision, scope)).not.toThrow();
    const operationId = randomUUID(),
      revoked = owner.revoke(saved.ruleId, operationId);
    expect(revoked.revision).toBe(3);
    expect(owner.revoke(saved.ruleId, operationId)).toEqual(revoked);
    expect(owner.getOperation(request.operationId)).toEqual(saved);
    expect(owner.getOperation(operationId)).toEqual(revoked);
    expect(owner.find(scope)).toBeUndefined();
    expect(() => owner.assertActive(saved.ruleId, saved.revision, scope)).toThrow("revoked");
    expect(owner.grant(request)).toEqual(saved);
    expect(owner.find(scope)).toBeUndefined();
    expect(owner.list().data.map((entry) => entry.ruleId)).toEqual([unrelated.ruleId]);
  });

  it("uses complete fixed-revision pages, rejects stale cursors and retains failed transactions", () => {
    const owner = store();
    const expected = [
      owner.grant(input("printf one")),
      owner.grant(input("printf two")),
      owner.grant(input("printf three")),
    ];
    const first = owner.list({ limit: 2 });
    expect(first.data).toEqual(expected.slice(0, 2));
    if (!first.nextCursor) throw new Error("Missing continuation");
    const cursor = first.nextCursor;
    expect(owner.list({ limit: 2, cursor: first.nextCursor })).toEqual({
      revision: 3,
      data: expected.slice(2),
      nextCursor: null,
    });
    const exec = DatabaseSync.prototype.exec;
    const failure = new Error("controlled begin rejection");
    const hook = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === "BEGIN IMMEDIATE") throw failure;
      exec.call(this, sql);
    });
    expect(() => owner.grant(input("printf failed"))).toThrow(failure);
    hook.mockRestore();
    expect(owner.list().data).toEqual(expected);
    owner.grant(input("printf fourth"));
    expect(() => owner.list({ cursor })).toThrow(CommandRuleCursorError);
    expect(() => owner.list({ limit: 101 })).toThrow();
  });

  it("retains the original owner after unknown commit, rollback or close without reopening", () => {
    const commitOwner = store(),
      request = input(),
      exec = DatabaseSync.prototype.exec;
    const original = new Set<DatabaseSync>();
    const commitHook = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      exec.call(this, sql);
      if (sql === "COMMIT") {
        original.add(this);
        throw new Error("lost commit acknowledgement");
      }
    });
    let failure: unknown;
    try {
      commitOwner.grant(request);
    } catch (error) {
      failure = error;
    }
    commitHook.mockRestore();
    expect(failure).toBeInstanceOf(CommandRuleStorageError);
    expect((failure as CommandRuleStorageError).owner).toBe(commitOwner);
    expect(
      original
        .values()
        .next()
        .value?.prepare("SELECT COUNT(*) AS count FROM command_rule_events")
        .get()?.count,
    ).toBe(1);
    expect(() => commitOwner.find(scope)).toThrow(failure as Error);
    expect(() => commitOwner.grant(request)).toThrow(failure as Error);
    const rollbackOwner = store();
    const rollbackHook = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === "ROLLBACK") throw new Error("unknown rollback");
      exec.call(this, sql);
    });
    expect(() => rollbackOwner.grant(input("\\".repeat(25000)))).toThrow(CommandRuleStorageError);
    rollbackHook.mockRestore();
    expect(() => rollbackOwner.find(scope)).toThrow(CommandRuleStorageError);
    const closeOwner = store(),
      closeHook = vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(() => {
        throw new Error("unknown close");
      });
    expect(() => closeOwner.close()).toThrow(CommandRuleStorageError);
    expect(() => closeOwner.list()).toThrow(CommandRuleStorageError);
    closeHook.mockRestore();
    expect(() => closeOwner.close()).not.toThrow();
    expect(() => closeOwner.close()).not.toThrow();
  });
});
