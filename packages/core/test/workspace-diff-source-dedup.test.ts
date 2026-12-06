/** Real Source and RefClosure; acquisition, storage and native execution ports are finite RAM. */
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { HuntGitRefClosure } from "../src/ant/hunt-git-ref-closure.js";
import { WorkspaceDiffSource } from "../src/ant/workspace-diff-source.js";

const ram = vi.hoisted(() => {
  const denied = vi.fn((): never => {
    throw new Error("External IO forbidden in source-dedup RAM unit");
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
  const ports: Record<string, object> = {};
  const port = (key: string): object => ports[key] ?? denied();
  return { denied, block, ports, port };
});
vi.mock("node:fs", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("node:fs/promises", async (original) =>
  ram.block(await original<Record<string, unknown>>()),
);
vi.mock("node:child_process", async (original) =>
  ram.block(await original<Record<string, unknown>>()),
);
vi.mock("node:net", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("node:http", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("node:https", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("node:http2", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("../src/ant/git-read.js", () => ({
  GitReadError: class extends Error {},
  openGitRead: () => ram.port("raw"),
}));
vi.mock("../src/ant/hunt-git.js", () => ({
  HuntGit: function () {
    return ram.port("git");
  },
}));
vi.mock("../src/ant/hunt-git-config.js", () => ({
  HuntGitConfig: function () {
    return ram.port("configuration");
  },
}));
vi.mock("../src/ant/hunt-snapshot.js", () => ({
  HuntSnapshot: function () {
    return ram.port("snapshot");
  },
}));
vi.mock("../src/ant/workspace-diff-execution.js", () => ({
  WorkspaceDiffExecution: function () {
    return ram.port("execution");
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", ram.denied);
});
afterEach(() => {
  try {
    expect(ram.denied).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    ram.denied.mockClear();
  }
});

it("keeps Source issuer/selection checks and final gates while removing duplicate object scans", async () => {
  const trace: string[] = [],
    original = new Error("Original RAM source rejection");
  let failureAt: string | undefined,
    failureOccurrence = 1,
    hits = 0;
  const step = (label: string): void => {
    trace.push(label);
    if (label === failureAt && ++hits === failureOccurrence) throw original;
  };
  const root = resolve("ram-source-workspace"),
    directory = resolve("ram-source-capture");
  const context = {
    worktree: { root },
    layout: { sourceRoot: root },
    privateView: { check: async () => step("view.check") },
  };
  const objects = {
    index: { proof: { state: "absent" } },
    stages: [],
    sparseOrigins: [],
    sharedIndex: null,
    head: { kind: "unborn" },
    stageGraphSHA256: "a".repeat(64),
    assert: () => step("objects.assert"),
    check: async () => step("objects.check"),
  };
  const selection = {
    entries: [],
    assert: () => step("selection.assert"),
    check: async () => {
      step("selection.check");
      await objects.check();
    },
  };
  ram.ports.git = {
    probe: async () => ({ repository: true }),
    describeContext: async () => context,
    prepareConfigRoots: async () => ({}),
    prepareObjects: async () => objects,
    prepareWorkingSelection: async () => selection,
    assertContext: (value: unknown) => {
      expect(value).toBe(context);
      step("git.context");
    },
    assertObjectInputs: (value: unknown) => {
      expect(value).toBe(objects);
      step("git.objects");
      objects.assert();
    },
    assertWorkingSelection: (value: unknown) => {
      expect(value).toBe(selection);
      step("git.selection");
    },
    assertSettled: () => step("git.settled"),
    finish: async () => step("git.finish"),
  };
  ram.ports.configuration = { capture: async () => {}, rows: [], provenance: {} };
  ram.ports.snapshot = {
    prepareConfigParser: async () => ({}),
    captureGitConfig: async () => ({}),
    verifyGitMetadata: async () => step("snapshot.verify"),
    assertPhysicalSettled: () => step("snapshot.physical"),
    finish: async () => step("snapshot.finish"),
  };
  ram.ports.execution = {
    settlePreparation: async () => step("execution.retire"),
    freeze: async () => ({}),
    finish: async () => step("execution.finish"),
    hasActiveWork: false,
  };
  ram.ports.raw = {
    finish: async () => step("raw.finish"),
    hasActiveWork: false,
    readBytes: ram.denied,
  };
  // Only external acquisition ports are substituted; Source.prepare/assert/check/close are real.
  const source = new WorkspaceDiffSource({
    manager: {},
    dataDirectory: directory,
    workspaceRoot: root,
    scope: {},
    signal: new AbortController().signal,
    excludedRoots: [],
    assertCurrent() {},
    budget: { assertCurrent() {} },
    readOwner: { assertSettled() {}, capture: ram.denied },
    capture: {
      dir: directory,
      sourceSnapshotDirectory: async () => directory,
      comparisonOwner: () => ({}),
    },
  } as unknown as ConstructorParameters<typeof WorkspaceDiffSource>[0]);
  const assertion = [
    "git.context",
    "git.objects",
    "objects.assert",
    "git.selection",
    "selection.assert",
  ];
  try {
    const preparation = source.prepare();
    expect(source.prepare()).toBe(preparation);
    await preparation;
    expect(source.knownIndex?.stages).toEqual([]);
    trace.length = 0;
    source.assert();
    expect(trace).toEqual(assertion);
    trace.length = 0;
    await source.check();
    expect(trace).toEqual([
      ...assertion,
      "selection.check",
      "objects.check",
      "snapshot.verify",
      "view.check",
      "snapshot.physical",
      "git.settled",
      ...assertion,
    ]);
    for (const [at, occurrence] of [
      ["selection.assert", 1],
      ["selection.check", 1],
      ["git.context", 2],
    ] as const) {
      failureAt = at;
      failureOccurrence = occurrence;
      hits = 0;
      trace.length = 0;
      await expect(source.check()).rejects.toBe(original);
      expect(trace.at(-1)).toBe(at);
      if (at === "selection.check") expect(trace).not.toContain("snapshot.verify");
      if (at === "git.context") expect(trace).toContain("view.check");
    }
  } finally {
    failureAt = undefined;
    trace.length = 0;
    await source.close();
    expect(trace).toEqual([
      "raw.finish",
      "execution.finish",
      "git.finish",
      "snapshot.finish",
      "snapshot.physical",
      "git.settled",
    ]);
  }
});

it("validates every RefClosure hop once before capture and retains terminal/recursive/OID/depth failures", async () => {
  type Mode = "valid" | "invalid" | "terminal" | "recursive" | "oid" | "cycle" | "depth";
  for (const mode of [
    "valid",
    "invalid",
    "terminal",
    "recursive",
    "oid",
    "cycle",
    "depth",
  ] as const) {
    const trace: string[] = [],
      names: string[] = [],
      original = new Error("Original RAM ref rejection");
    const nextName = mode === "invalid" ? "../untrusted" : "refs/heads/main";
    const descriptor = (name: string) => ({ sourcePath: resolve("ram-refs", name), name });
    const view = { assert() {}, map: async () => {} };
    const routes = {
      roots: { assert() {} },
      format: { objectFormat: "sha1", refStorage: "files" },
      setupHead: () => descriptor("HEAD"),
      packed: () => descriptor("packed-refs"),
      reference: async (raw: Buffer) => {
        const name = raw.toString("utf8");
        names.push(name);
        trace.push(`validate:${name}`);
        if (name === "../untrusted") throw original;
        return { descriptor: descriptor(name) };
      },
    };
    const snapshot = {
      captureGitMetadata: async (_git: unknown, value: ReturnType<typeof descriptor>) => {
        trace.push(`capture:${value.name}`);
        return {
          proof: { state: mode === "terminal" ? "file" : "absent" },
          bytes: Buffer.alloc(0),
          assert() {},
        };
      },
    };
    const output = (text: string, code = 0) => ({ code, bytes: Buffer.from(text) });
    const reader = {
      read: async (_view: unknown, purpose: string, name?: string) => {
        switch (purpose) {
          case "storage":
            return output("sha1\n");
          case "backend":
            return output("files\n");
          case "symbolic-one":
            if (name === "HEAD") return output(`${nextName}\n`);
            if (mode === "cycle") return output("HEAD\n");
            if (mode === "depth") return output(`${name}/next\n`);
            return output("", 1);
          case "symbolic-final":
            return output(`${mode === "recursive" ? "refs/heads/other" : nextName}\n`);
          case "oid":
            return mode === "oid" ? output(`${"0".repeat(40)}\n`) : output("", 1);
          default:
            return ram.denied();
        }
      },
    };
    // The real closure owns captures/loop/final checks; native name/parser and storage are RAM ports.
    const closure = new HuntGitRefClosure({
      git: {},
      snapshot,
      routes,
      view,
      reader,
      guard() {},
    } as unknown as ConstructorParameters<typeof HuntGitRefClosure>[0]);
    if (mode === "valid") {
      await expect(closure.captureHead()).resolves.toEqual({
        head: { kind: "unborn", reference: nextName },
        branch: "main",
      });
      expect(names).toEqual(["HEAD", nextName]);
      expect(trace.indexOf(`validate:${nextName}`)).toBeLessThan(
        trace.indexOf(`capture:${nextName}`),
      );
    } else if (mode === "invalid") {
      await expect(closure.captureHead()).rejects.toBe(original);
      expect(names).toEqual(["HEAD", nextName]);
      expect(trace).not.toContain(`capture:${nextName}`);
    } else {
      const expected: Record<Exclude<Mode, "valid" | "invalid">, RegExp> = {
        terminal: /unborn backend/,
        recursive: /recursive HEAD/,
        oid: /OID/,
        cycle: /循环/,
        depth: /五节点深度/,
      };
      await expect(closure.captureHead()).rejects.toThrow(expected[mode]);
      expect(new Set(names).size).toBe(names.length);
      if (mode === "depth") expect(names).toHaveLength(5);
    }
  }
});
