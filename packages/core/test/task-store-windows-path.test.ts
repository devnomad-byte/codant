import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { TaskStore } from "../src/bus/task-store.js";

/** The acceptance runner points the fixture parent or TEMP at D:. No fixture is removed. */
function fixture(): string {
  const parent = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  return realpathSync(mkdtempSync(join(parent, "codant-task-store-windows-path-")));
}

function seed(path: string): void {
  const store = new TaskStore(path);
  try {
    const receipt = store.append({
      command: "fixture.seed",
      recordedAt: 1,
      facts: [
        {
          kind: "task.create",
          task: {
            id: "fixture-task",
            rootTaskId: "fixture-task",
            title: "original task",
            acceptance: "done",
            status: "pending",
            dependencies: [],
            acceptanceMet: false,
            createdAt: 1,
            updatedAt: 1,
            nextGeneration: 0,
          },
        },
      ],
      events: [{ kind: "task/created", taskId: "fixture-task", emittedAt: 1 }],
    });
    expect(receipt?.journalSeq).toBe(1);
  } finally {
    store.close();
  }
}

function snapshot(directory: string) {
  return readdirSync(directory, { withFileTypes: true })
    .map((entry) => {
      if (!entry.isFile()) throw new Error("Fixture target contains an unexpected object");
      const path = join(directory, entry.name);
      const facts = lstatSync(path);
      return {
        name: entry.name,
        bytes: readFileSync(path),
        dev: facts.dev,
        ino: facts.ino,
        nlink: facts.nlink,
        size: facts.size,
        mtimeMs: facts.mtimeMs,
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

/** An unexpected successful open still owns a real SQLite connection. */
function openFailure(path: string): unknown {
  let opened: TaskStore | undefined;
  let failure: unknown;
  try {
    opened = new TaskStore(path);
  } catch (error) {
    failure = error;
  } finally {
    opened?.close();
  }
  return failure;
}

describe.runIf(process.platform === "win32")("TaskStore Windows path identity", () => {
  it.each(["missing", "empty"] as const)(
    "creates and reopens the real %s database with its original task",
    (initial) => {
      const path = join(fixture(), "tasks.sqlite");
      if (initial === "empty") writeFileSync(path, "", { flag: "wx" });
      seed(path);

      const reopened = new TaskStore(path);
      try {
        expect(reopened.watermarks).toEqual({ lastJournalSeq: 1, lastBusSeq: 1 });
        expect(reopened.getProjection("task", "fixture-task")).toMatchObject({
          value: { id: "fixture-task", title: "original task" },
        });
      } finally {
        reopened.close();
      }
    },
  );

  it.each(["missing", "existing"] as const)(
    "refuses a junction ancestor before opening a %s target database",
    (database) => {
      const root = fixture();
      const target = join(root, "target");
      const redirect = join(root, "junction");
      mkdirSync(target);
      writeFileSync(join(target, "original.txt"), "unchanged fixture", { flag: "wx" });
      if (database === "existing") seed(join(target, "tasks.sqlite"));
      symlinkSync(target, redirect, "junction");
      expect(lstatSync(redirect).isSymbolicLink()).toBe(true);
      expect(realpathSync(redirect).toLowerCase()).toBe(realpathSync(target).toLowerCase());
      const before = snapshot(target);

      const failure = openFailure(join(redirect, "tasks.sqlite"));
      const after = snapshot(target);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/link|reparse|junction/iu);
      expect(after).toEqual(before);
    },
  );

  it("refuses both names of a hard-linked task database without changing the original", () => {
    const root = fixture();
    const original = join(root, "original.sqlite");
    const alias = join(root, "alias.sqlite");
    seed(original);
    linkSync(original, alias);
    const source = lstatSync(original);
    const linked = lstatSync(alias);
    expect(source.nlink).toBeGreaterThan(1);
    expect([linked.dev, linked.ino, linked.nlink]).toEqual([source.dev, source.ino, source.nlink]);
    const before = snapshot(root);

    const aliasFailure = openFailure(alias);
    const originalFailure = openFailure(original);
    const after = snapshot(root);

    for (const failure of [aliasFailure, originalFailure]) {
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/link|reparse|junction/iu);
    }
    expect(after).toEqual(before);
  });
});
