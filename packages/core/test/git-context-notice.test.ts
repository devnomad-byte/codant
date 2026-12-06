import { resolve } from "node:path";
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import type * as Net from "node:net";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { GitReadContext, GitReadOperation, GitReadRequest } from "../src/ant/git-read.js";

const ports = vi.hoisted(() => ({
  read: vi.fn<
    (
      context: GitReadContext,
      consume: (operation: GitReadOperation) => Promise<unknown>,
    ) => Promise<unknown>
  >(),
  canonical: vi.fn((path: string) => path),
  denied: vi.fn((): never => {
    throw new Error("Git notice fixture forbids external I/O");
  }),
}));

// The collector is real. Canonical paths, Git reads and the complete close boundary are RAM.
vi.mock("../src/ant/git-read-operation.js", () => ({ withGitRead: ports.read }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>();
  const denied = Object.fromEntries(
    Object.entries(actual).map(([key, value]) => [
      key,
      typeof value === "function" ? ports.denied : value,
    ]),
  );
  const realpathSync = Object.assign(() => ports.denied(), { native: ports.canonical });
  const realpath = Object.assign(() => ports.denied(), { native: () => ports.denied() });
  return { ...denied, realpathSync, realpath, default: { ...denied, realpathSync, realpath } };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FsPromises>();
  const denied = Object.fromEntries(
    Object.entries(actual).map(([key, value]) => [
      key,
      typeof value === "function" ? ports.denied : value,
    ]),
  );
  return { ...denied, default: denied };
});
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("node:net", async (original) => {
  const actual = await original<typeof Net>();
  return {
    ...actual,
    createConnection: ports.denied,
    connect: ports.denied,
    createServer: ports.denied,
  };
});

import { collectGitInfo } from "../src/ant/git-info.js";
import { GitReadError, GitReadNoRepository } from "../src/ant/git-read-error.js";

const root = resolve("RAM-git-context-notice");
const context = (): GitReadContext => ({ workspaceRoot: root, assertCurrent: () => undefined });

function statusOperation(exitCode: number): GitReadOperation {
  return {
    boundary: { logicalRoot: root, realRoot: root },
    hasActiveWork: false,
    assertCurrent: () => undefined,
    finish: async () => undefined,
    read: async (request: GitReadRequest) => {
      expect(request).toEqual({ kind: "status" });
      return { exitCode, stdout: "", stderr: "private cause and path" };
    },
    readBytes: ports.denied,
  };
}

beforeEach(() => {
  ports.read.mockReset();
  ports.canonical.mockClear();
  ports.denied.mockClear();
  vi.stubGlobal("fetch", ports.denied);
});
afterEach(() => {
  try {
    expect(ports.denied).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("silently omits only a confirmed non-repository source", async () => {
  ports.read.mockRejectedValueOnce(
    new GitReadError("source", {
      kind: "unavailable",
      cause: new GitReadNoRepository("confirmed fixture non-repository"),
    }),
  );
  const notice = vi.fn();
  await expect(collectGitInfo(context(), notice)).resolves.toBeUndefined();
  expect(notice).not.toHaveBeenCalled();
});

it.each([
  new GitReadError("sandbox", { kind: "unavailable", cause: new Error("private failure") }),
  new GitReadError("source", {
    kind: "unavailable",
    cause: new Error("outer", { cause: new GitReadNoRepository("nested only") }),
  }),
  new GitReadError("sandbox", {
    kind: "unavailable",
    cause: new GitReadNoRepository("not a source failure"),
  }),
])("reports a confirmed unavailable Git source once", async (failure) => {
  ports.read.mockRejectedValueOnce(failure);
  const notice = vi.fn();
  await expect(collectGitInfo(context(), notice)).resolves.toBeUndefined();
  expect(notice).toHaveBeenCalledOnce();
  expect(notice).toHaveBeenCalledWith();
});

it("waits for the original read and close boundary before reporting a nonzero status", async () => {
  const consumed = Promise.withResolvers<undefined>();
  const closed = Promise.withResolvers<undefined>();
  const notice = vi.fn();
  ports.read.mockImplementationOnce(async (_context, consume) => {
    const result = await consume(statusOperation(128));
    consumed.resolve(undefined);
    await closed.promise;
    return result;
  });
  const operation = collectGitInfo(context(), notice);
  // A setup/read failure must release the waiter instead of timing out the fixture.
  void operation.catch((error: unknown) => consumed.reject(error));
  try {
    await consumed.promise;
    expect(notice).not.toHaveBeenCalled();
  } finally {
    closed.resolve(undefined);
    await expect(operation).resolves.toBeUndefined();
  }
  expect(notice).toHaveBeenCalledOnce();
  expect(notice).toHaveBeenCalledWith();
});

it("retains an unconfirmed close after a nonzero status without reporting success", async () => {
  const confirmClose = vi.fn(async () => undefined);
  const closeFailure = new GitReadError("close", {
    kind: "unconfirmed",
    cause: new Error("original close is unknown"),
    confirmClose,
  });
  ports.read.mockImplementationOnce(async (_context, consume) => {
    await consume(statusOperation(128));
    throw closeFailure;
  });
  const notice = vi.fn();
  await expect(collectGitInfo(context(), notice)).rejects.toBe(closeFailure);
  expect(notice).not.toHaveBeenCalled();
  expect(confirmClose).not.toHaveBeenCalled();
  expect(closeFailure.readFailure.confirmClose).toBe(confirmClose);
});

it("propagates cancellation and unknown failures without a notice", async () => {
  const cancelled = new GitReadError("cancelled", {
    kind: "unavailable",
    cause: new Error("cancelled"),
  });
  const unknown = new Error("unconfirmed external failure");
  const notice = vi.fn();
  ports.read.mockRejectedValueOnce(cancelled).mockRejectedValueOnce(unknown);
  await expect(collectGitInfo(context(), notice)).rejects.toBe(cancelled);
  await expect(collectGitInfo(context(), notice)).rejects.toBe(unknown);
  expect(notice).not.toHaveBeenCalled();

  const controller = new AbortController();
  const reason = new Error("original cancellation");
  controller.abort(reason);
  await expect(collectGitInfo({ ...context(), signal: controller.signal }, notice)).rejects.toBe(
    reason,
  );
  expect(ports.read).toHaveBeenCalledTimes(2);
  expect(notice).not.toHaveBeenCalled();
});

it("propagates a guard failure after close instead of publishing a stale notice", async () => {
  const guardFailure = new Error("original guard failure");
  let closed = false;
  ports.read.mockImplementationOnce(async (_context, consume) => {
    const result = await consume(statusOperation(128));
    closed = true;
    return result;
  });
  const notice = vi.fn();
  const guarded: GitReadContext = {
    workspaceRoot: root,
    assertCurrent: () => {
      if (closed) throw guardFailure;
    },
  };
  await expect(collectGitInfo(guarded, notice)).rejects.toBe(guardFailure);
  expect(notice).not.toHaveBeenCalled();
});
