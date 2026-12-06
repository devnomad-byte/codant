/** Real query/read ownership; failed Source closure, Capture, Manager and all external IO are RAM. */
import type * as Crypto from "node:crypto";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { SessionOperations } from "../src/ant/session-operations.js";
import { SessionWorkspaceDiffAccess } from "../src/ant/session-workspace-diff-access.js";
import { ToolReadFailure, ToolReadOwner } from "../src/ant/tool-read.js";
import type { SandboxRuntime } from "../src/sandbox/sandbox-runtime.js";

const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in retirement RAM unit");
  }),
  uuid: vi.fn(),
  sourceClose: vi.fn<(source: object) => Promise<void>>(),
  captureClose: vi.fn(async (_capture: object) => {
    void _capture;
  }),
  managerDrain: vi.fn(async (_manager: object) => {
    void _manager;
  }),
  managerDispose: vi.fn(),
  sources: [] as object[],
  captures: [] as object[],
  managers: [] as object[],
  sourceOptions: [] as unknown[],
  buildCause: new Error("Original RAM capture failed"),
}));
vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof Crypto>()),
  randomUUID: ports.uuid,
}));
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("node:fs", () => ({
  lstatSync: ports.denied,
  realpathSync: ports.denied,
  openSync: ports.denied,
  closeSync: ports.denied,
  readFileSync: ports.denied,
  writeFileSync: ports.denied,
}));
vi.mock("node:fs/promises", () => ({
  open: ports.denied,
  mkdir: ports.denied,
  mkdtemp: ports.denied,
  lstat: ports.denied,
  stat: ports.denied,
  realpath: ports.denied,
  readFile: ports.denied,
  writeFile: ports.denied,
  opendir: ports.denied,
  rm: ports.denied,
  unlink: ports.denied,
}));
vi.mock("../src/ant/workspace-diff-capture.js", () => ({
  WorkspaceDiffCapture: class {
    constructor(_options: unknown) {
      void _options;
      ports.captures.push(this);
    }
    close() {
      return ports.captureClose(this);
    }
  },
}));
vi.mock("../src/ant/workspace-diff-source.js", () => ({
  WorkspaceDiffSource: class {
    constructor(options: unknown) {
      ports.sources.push(this);
      ports.sourceOptions.push(options);
    }
    close() {
      return ports.sourceClose(this);
    }
  },
}));
vi.mock("../src/ant/workspace-diff-engine.js", () => ({
  WorkspaceDiffEngine: class {
    async build(): Promise<never> {
      throw ports.buildCause;
    }
  },
}));
vi.mock("../src/sandbox/manager.js", () => ({
  SandboxManager: class {
    constructor(_options: unknown) {
      void _options;
      ports.managers.push(this);
    }
    drain() {
      return ports.managerDrain(this);
    }
    assertSettled() {}
    dispose() {
      ports.managerDispose(this);
    }
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  expect(ports.denied).not.toHaveBeenCalled();
});

it("同原Source首次关闭拒绝后，query/read owner反复确认仍保原unknown与同cause", async () => {
  vi.stubGlobal("fetch", ports.denied);
  const sessionId = "10000000-0000-4000-8000-000000000001",
    queryId = "10000000-0000-4000-8000-000000000002";
  ports.uuid
    .mockReturnValueOnce(queryId)
    .mockReturnValueOnce("10000000-0000-4000-8000-000000000003");
  const closeCause = new Error("Original RAM Source close remains unconfirmed");
  // Match Source's retained first rejected Promise; never manufacture a later successful close.
  const originalClose: Promise<void> = Promise.reject(closeCause);
  void originalClose.catch(() => undefined);
  ports.sourceClose.mockReturnValue(originalClose);
  const signal = new AbortController(),
    owner = Object.freeze({ signal: new AbortController().signal }),
    scope = {},
    reads = new ToolReadOwner(),
    fatal: unknown[] = [];
  const operations = new SessionOperations(signal.signal, (cause) => fatal.push(cause));
  const access = new SessionWorkspaceDiffAccess(
    operations,
    reads,
    signal.signal,
    resolve("C:/ram/data"),
    undefined,
    {} as SandboxRuntime,
  );
  const host = {
    sessionId,
    workspaceRoot: resolve("D:/ram/workspace"),
    scope,
    owner,
    excludedRoots: [],
    assertCurrent() {},
  };
  const originalOpen = access.query(host, { kind: "open" });
  await expect(originalOpen).rejects.toBeInstanceOf(ToolReadFailure);
  let retained: ToolReadFailure | undefined;
  try {
    reads.assertSettled(scope);
  } catch (cause) {
    if (!(cause instanceof ToolReadFailure)) throw cause;
    retained = cause;
  }
  if (!retained?.confirmClose) throw new Error("Original failed close capability was lost");
  const originalCause = retained.cause;
  expect(originalCause).toBeInstanceOf(AggregateError);
  expect((originalCause as AggregateError).errors).toEqual([ports.buildCause, closeCause]);
  expect(access.hasActiveWork).toBe(true);
  expect(reads.hasActiveWork).toBe(true);
  expect(operations.active).toBe(0);
  expect(ports.sources).toHaveLength(1);
  expect(ports.sourceOptions[0]).toMatchObject({
    manager: ports.managers[0],
    capture: ports.captures[0],
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(access.query(host, { kind: "close", queryId })).rejects.toMatchObject({
      cause: closeCause,
    });
    expect(access.hasActiveWork).toBe(true);
    expect(reads.hasActiveWork).toBe(true);
    try {
      reads.assertSettled(scope);
    } catch (cause) {
      expect(cause).toBeInstanceOf(ToolReadFailure);
      expect((cause as ToolReadFailure).cause).toBe(originalCause);
      expect((cause as ToolReadFailure).confirmClose).toBe(retained.confirmClose);
    }
  }
  expect(ports.sources).toHaveLength(1);
  expect(ports.captures).toHaveLength(1);
  expect(ports.managers).toHaveLength(1);
  expect(ports.sourceClose).toHaveBeenCalledTimes(3);
  for (const call of ports.sourceClose.mock.calls) expect(call[0]).toBe(ports.sources[0]);
  for (const result of ports.sourceClose.mock.results) expect(result.value).toBe(originalClose);
  expect(ports.captureClose).not.toHaveBeenCalled();
  expect(ports.managerDrain).not.toHaveBeenCalled();
  expect(ports.managerDispose).not.toHaveBeenCalled();
  expect(fatal).toEqual([]);
  // This expected RAM unknown stays retained. No Set clearing, replacement Source, or closed receipt.
});
