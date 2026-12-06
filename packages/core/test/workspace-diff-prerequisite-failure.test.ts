/** Real Engine and cold-manifest builder; only the upstream Source/Capture are finite RAM ports. */
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type { WorkspaceDiffCapture } from "../src/ant/workspace-diff-capture.js";
import { WorkspaceDiffEngine } from "../src/ant/workspace-diff-engine.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import { WorkspaceDiffPages } from "../src/ant/workspace-diff-pages.js";
import type { WorkspaceDiffKnownIndex } from "../src/ant/workspace-diff-partial.js";
import type { WorkspaceDiffSource } from "../src/ant/workspace-diff-source.js";
import { ToolReadFailure } from "../src/ant/tool-read.js";
import { WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE } from "../src/context/workspace-diff-schema.js";
import { gitMetadataReadDenied } from "../src/sandbox/git-metadata-policy.js";

const denied = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error("External IO forbidden in prerequisite-failure RAM unit");
  }),
);
vi.mock("node:child_process", () => ({ spawn: denied, exec: denied, execFile: denied }));
vi.mock("node:fs/promises", () => ({
  open: denied,
  opendir: denied,
  lstat: denied,
  realpath: denied,
  mkdir: denied,
  readFile: denied,
  writeFile: denied,
  unlink: denied,
  rm: denied,
}));
vi.mock("node:net", () => ({ connect: denied, createConnection: denied, createServer: denied }));

afterEach(() => {
  expect(denied).not.toHaveBeenCalled();
  denied.mockClear();
});

it("preserves cold index facts after inventory succeeds but hints lose their original Source; without facts rethrows that same failure", async () => {
  const root = resolve("ram-prerequisite-workspace"),
    oid = "a".repeat(40),
    graph = "b".repeat(64),
    records = Object.freeze({ count: 3, sha256: "c".repeat(64) });
  const known = Object.freeze<WorkspaceDiffKnownIndex>({
    workspaceRoot: root,
    repositoryRoot: root,
    path: undefined,
    excludedRoots: [],
    captureDirectory: resolve("ram-prerequisite-capture"),
    head: { kind: "unborn" },
    stageGraphSHA256: graph,
    stages: [
      {
        path: "history.txt",
        mode: "100644",
        oid,
        stage: 0,
        skipWorktree: false,
        assumeUnchanged: false,
        intentToAdd: false,
        sparseInherited: false,
      },
    ],
  });
  for (const hasKnown of [true, false]) {
    const budget = new WorkspaceDiffGitBudget(),
      failure = new RangeError("Original RAM source budget failure after inventory"),
      prepare = vi.fn(async () => {}),
      inventory = vi.fn(async () => {});
    let objectReads = 0;
    const source = {
      prepare,
      assert() {},
      get objects() {
        objectReads++;
        if (objectReads === 2) {
          budget.consume(budget.remainingBytes);
          throw failure;
        }
        return { head: { kind: "unborn" }, stageGraphSHA256: graph, stages: known.stages };
      },
      reader: () => ({ assertCurrent() {}, readBytes: denied }),
      context: { worktree: { root }, layout: { sourceRoot: root } },
      selection: { entries: [], opaquePaths: [] },
      flags: { stages: known.stages.map((stage) => ({ stage })) },
      excludedPath: () => false,
      inventory,
      requestedPath: undefined,
      knownIndex: hasKnown ? known : undefined,
      check: denied,
    };
    const capture = { sourceRecords: records, bytes: denied, verifySources: denied };
    // These ports deliberately expose only the completed prerequisites consumed by this failure.
    const engine = new WorkspaceDiffEngine(
      source as unknown as WorkspaceDiffSource,
      capture as unknown as WorkspaceDiffCapture,
      budget,
    );
    const original = engine.build();
    if (hasKnown) {
      const manifest = await original;
      expect(manifest).toMatchObject({
        kind: "raw-bytes",
        complete: false,
        inventoryComplete: false,
        sourceVersionsConfirmed: false,
        head: { kind: "unborn" },
        counts: { paths: 1, records: 2, compared: 0, equal: 0, changed: 0, partial: 2 },
        provenance: {
          stageGraphSHA256: graph,
          sourceRecordCount: 3,
          sourceRecordSHA256: records.sha256,
        },
      });
      expect(manifest.reasons).toContain("git-budget");
      expect(manifest.files.map((file) => file.view)).toEqual(["staged", "worktree"]);
      for (const file of manifest.files) {
        expect(file.path).toBe("history.txt");
        expect(file.complete).toBe(false);
        expect(file.status).toBe("partial");
        expect(file.reason).toBe("git-budget");
        expect(file.comparison).toBeUndefined();
      }
      expect(manifest.files[0]?.to).toEqual({ kind: "blob", mode: "100644", oid });
      expect(manifest.files[1]?.from).toEqual({ kind: "blob", mode: "100644", oid });
    } else await expect(original).rejects.toBe(failure);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(inventory).toHaveBeenCalledTimes(1);
    expect(objectReads).toBe(2);
    expect(engine.build()).toBe(original);
  }
  // No native process, Source close, or physical publication is simulated by this Engine-only test.
});

it("publishes a path-free hint only for an original external ignore denial", async () => {
  const workspaceRoot = resolve("ram-prerequisite-workspace");
  const external = resolve("ram-private-home", ".config", "git", "ignore");
  const knownIndex: WorkspaceDiffKnownIndex = {
    workspaceRoot,
    repositoryRoot: workspaceRoot,
    path: "tracked.txt",
    excludedRoots: [],
    captureDirectory: resolve("ram-prerequisite-capture"),
    head: { kind: "unborn" },
    stageGraphSHA256: "b".repeat(64),
    stages: [
      {
        path: "tracked.txt",
        mode: "100644",
        oid: "a".repeat(40),
        stage: 0,
        skipWorktree: false,
        assumeUnchanged: false,
        intentToAdd: false,
        sparseInherited: false,
      },
    ],
  };
  const originalDenial = gitMetadataReadDenied(external, "excludes");
  for (const [sourceError, expected] of [
    [originalDenial, true],
    [new Error(originalDenial.message, { cause: originalDenial.cause }), false],
    [gitMetadataReadDenied(external, "include"), false],
  ] as const) {
    const source = {
      knownIndex,
      prepare: async () => {
        throw new ToolReadFailure(sourceError);
      },
    } as unknown as WorkspaceDiffSource;
    const capture = {
      sourceRecords: { count: 3, sha256: "c".repeat(64) },
      bytes: denied,
      verifySources: denied,
    } as unknown as WorkspaceDiffCapture;
    const manifest = await new WorkspaceDiffEngine(
      source,
      capture,
      new WorkspaceDiffGitBudget(),
    ).build();
    expect(manifest.complete).toBe(false);
    expect(manifest.reasons).toEqual(["inventory", "source-unavailable"]);
    expect(manifest.files.map((file) => [file.view, file.status])).toEqual([
      ["staged", "partial"],
      ["worktree", "partial"],
    ]);
    const page = new WorkspaceDiffPages(
      manifest,
      {
        sessionId: "ram-session",
        queryId: "00000000-0000-4000-8000-000000000001",
        version: "00000000-0000-4000-8000-000000000002",
        capturedAt: 0,
      },
      { workspaceRoot, path: "tracked.txt" },
    ).next();
    const hints = page.chunks.filter((chunk) => chunk.kind === "hints");
    if (expected) {
      expect(page.summary.conversionHints).toBe("captured");
      expect(hints).toHaveLength(1);
      const [hint] = hints;
      if (hint === undefined) throw new Error("Expected a complete original hint fragment");
      expect(JSON.parse(Buffer.from(hint.body, "base64").toString("utf8"))).toEqual({
        kind: "not-compared",
        complete: false,
        conversionExecuted: false,
        matchingEvaluated: false,
        sources: [],
        unresolved: [WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE],
      });
    } else {
      expect(page.summary.conversionHints).toBeUndefined();
      expect(hints).toHaveLength(0);
    }
  }
});
