/** Engine/Budget/error types are real; Source/Capture and every external IO port are finite RAM. */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { GitReadError } from "../src/ant/git-read.js";
import { ToolReadFailure } from "../src/ant/tool-read.js";
import type { WorkspaceDiffCapture } from "../src/ant/workspace-diff-capture.js";
import { WorkspaceDiffEngine } from "../src/ant/workspace-diff-engine.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import type { WorkspaceDiffSource } from "../src/ant/workspace-diff-source.js";
import type { WorkspaceDiffReason } from "../src/ant/workspace-diff-types.js";

const { denied, block } = vi.hoisted(() => {
  const denied = vi.fn((): never => {
    throw new Error("External IO forbidden in verification-reason RAM unit");
  });
  Object.assign(denied, { native: denied });
  const functions = (value: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        typeof entry === "function" ? denied : entry,
      ]),
    );
  const block = (value: Record<string, unknown>) => {
    const result = functions(value);
    for (const key of ["promises", "default"]) {
      const entry = value[key];
      if (typeof entry !== "object" || entry === null) continue;
      const object = entry as Record<string, unknown>,
        projected = functions(object);
      if (typeof object.promises === "object" && object.promises !== null)
        projected.promises = functions(object.promises as Record<string, unknown>);
      result[key] = projected;
    }
    return result;
  };
  return { denied, block };
});
vi.mock("node:fs", async (original) => block(await original<Record<string, unknown>>()));
vi.mock("node:fs/promises", async (original) => block(await original<Record<string, unknown>>()));
vi.mock("node:child_process", async (original) => block(await original<Record<string, unknown>>()));
vi.mock("node:net", async (original) => block(await original<Record<string, unknown>>()));
vi.mock("node:http", async (original) => block(await original<Record<string, unknown>>()));
vi.mock("node:https", async (original) => block(await original<Record<string, unknown>>()));
vi.mock("node:http2", async (original) => block(await original<Record<string, unknown>>()));

beforeEach(() => {
  vi.stubGlobal("fetch", denied);
});
afterEach(() => {
  try {
    expect(denied).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    denied.mockClear();
  }
});

type Point = "source:1" | "capture:1" | "source:2" | "capture:2";
type Kind = "deadline" | "consume" | "capture" | "generic" | "timeout" | "overflow";
type Failure = { at: Point; kind: Kind; expected: WorkspaceDiffReason };

it("keeps classified final-verification failures and the first file reason without claiming source changes", async () => {
  const scenarios: readonly (readonly Failure[])[] = [
    [{ at: "source:1", kind: "deadline", expected: "git-budget" }],
    [{ at: "capture:1", kind: "consume", expected: "git-budget" }],
    [{ at: "source:2", kind: "generic", expected: "source-unavailable" }],
    [{ at: "capture:2", kind: "capture", expected: "capture-budget" }],
    [{ at: "source:1", kind: "timeout", expected: "git-budget" }],
    [{ at: "capture:2", kind: "overflow", expected: "git-budget" }],
    [
      { at: "source:1", kind: "generic", expected: "source-unavailable" },
      { at: "capture:2", kind: "capture", expected: "capture-budget" },
    ],
  ];
  const root = resolve("ram-verification-workspace"),
    empty = Buffer.alloc(0),
    digest = createHash("sha256").update(empty).digest("hex"),
    payload = Object.freeze({ bytes: 0, sha256: digest });

  for (const failures of scenarios) {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000),
      budget = new WorkspaceDiffGitBudget(),
      trace: Point[] = [],
      thrown: { original: Error; value: Error; kind: Kind }[] = [];
    let pass = 0;
    const verification = (point: Point): void => {
      trace.push(point);
      const spec = failures.find((failure) => failure.at === point);
      if (!spec) return;
      let original: Error;
      if (spec.kind === "deadline" || spec.kind === "consume") {
        let caught: unknown;
        try {
          if (spec.kind === "deadline") {
            clock.mockReturnValue(budget.deadline);
            budget.assertCurrent();
          } else {
            budget.consume(budget.remainingBytes);
            budget.consume(1);
          }
        } catch (cause) {
          caught = cause;
        }
        if (!(caught instanceof RangeError)) throw new Error("Original Budget did not reject");
        original = caught;
      } else
        original =
          spec.kind === "capture"
            ? new RangeError("Original finite capture boundary")
            : new Error("Original finite verification failure");
      const value =
        spec.kind === "deadline" || spec.kind === "consume"
          ? new ToolReadFailure(
              new GitReadError("sandbox", { kind: "unavailable", cause: original }),
            )
          : spec.kind === "generic"
            ? new ToolReadFailure(original)
            : spec.kind === "timeout" || spec.kind === "overflow"
              ? new GitReadError(spec.kind, { kind: "unavailable", cause: original })
              : original;
      thrown.push({ original, value, kind: spec.kind });
      throw value;
    };
    const source = {
      prepare: vi.fn(async () => {}),
      assert() {},
      objects: { head: { kind: "unborn" }, stageGraphSHA256: "a".repeat(64), stages: [] },
      reader: () => ({ assertCurrent() {}, readBytes: denied }),
      context: {
        worktree: { root },
        layout: { sourceRoot: root },
        format: { objectFormat: "sha1" },
      },
      selection: { entries: [], opaquePaths: [] },
      flags: { stages: [] },
      excludedPath: () => false,
      requestedPath: undefined,
      configurationRows: [],
      inventory: vi.fn(async (kind: string, accept: (raw: Buffer) => Promise<void>) => {
        if (kind !== "others") return denied();
        await accept(Buffer.from("proof.txt\0"));
      }),
      check: vi.fn(async () => {
        pass++;
        if (pass !== 1 && pass !== 2) throw new Error("Unexpected verification pass");
        verification(`source:${pass}`);
      }),
    };
    const capture = {
      sourceRecords: Object.freeze({ count: 0, sha256: digest }),
      capturedBytes: 0,
      reservePath: vi.fn((path: string) => {
        if (path !== "proof.txt") denied();
      }),
      bytes: vi.fn(async (raw: Buffer) => {
        if (!Buffer.isBuffer(raw) || !raw.equals(empty)) return denied();
        return payload;
      }),
      readSourceBytes: vi.fn(async (path: string) => {
        if (path !== ".gitattributes") return denied();
        return { entry: { kind: "absent", path } };
      }),
      sourceEntry: vi.fn(async (path: string) => {
        if (path !== "proof.txt") return denied();
        return { kind: "absent", path };
      }),
      verifySources: vi.fn(async () => {
        if (pass !== 1 && pass !== 2) throw new Error("Capture outside verification pass");
        verification(`capture:${pass}`);
      }),
      comparison: denied,
    };
    // Explicit upstream ports, not a substitute Engine or a simulated OS close receipt.
    const engine = new WorkspaceDiffEngine(
      source as unknown as WorkspaceDiffSource,
      capture as unknown as WorkspaceDiffCapture,
      budget,
    );
    try {
      const original = engine.build(),
        manifest = await original,
        first = failures[0];
      if (!first) throw new Error("Missing planned failure");
      expect(engine.build()).toBe(original);
      expect(manifest).toMatchObject({
        kind: "raw-bytes",
        complete: false,
        inventoryComplete: true,
        sourceVersionsConfirmed: false,
        head: { kind: "unborn" },
        counts: { paths: 1, records: 1, compared: 0, equal: 0, changed: 0, partial: 1 },
      });
      expect(manifest.reasons).toEqual([...new Set(failures.map((failure) => failure.expected))]);
      expect(manifest.reasons).not.toContain("source-changed");
      expect(manifest.files).toHaveLength(1);
      expect(manifest.files[0]).toMatchObject({
        path: "proof.txt",
        view: "untracked",
        complete: false,
        status: "partial",
        reason: first.expected,
      });
      expect(manifest.files[0]?.comparison).toBeUndefined();
      expect(source.check).toHaveBeenCalledTimes(2);
      expect(trace).toEqual(
        failures.some((failure) => failure.at === "source:1")
          ? ["source:1", "source:2", "capture:2"]
          : failures.some((failure) => failure.at === "source:2")
            ? ["source:1", "capture:1", "source:2"]
            : ["source:1", "capture:1", "source:2", "capture:2"],
      );
      expect(thrown).toHaveLength(failures.length);
      for (const failure of thrown) {
        if (failure.kind === "capture") expect(failure.value).toBe(failure.original);
        else if (failure.kind === "deadline" || failure.kind === "consume") {
          expect(failure.value).toBeInstanceOf(ToolReadFailure);
          expect(failure.value.cause).toBeInstanceOf(GitReadError);
          expect((failure.value.cause as GitReadError).cause).toBe(failure.original);
        } else expect(failure.value.cause).toBe(failure.original);
      }
      expect(source.prepare).toHaveBeenCalledTimes(1);
      expect(source.inventory).toHaveBeenCalledTimes(1);
      expect(capture.bytes).toHaveBeenCalledTimes(1);
      expect(capture.readSourceBytes).toHaveBeenCalledTimes(1);
      expect(capture.sourceEntry).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  }
  // There are no timers, native children, file handles or physical cleanup paths in these RAM ports.
});
