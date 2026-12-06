/** Real HuntArtifact ownership; all filesystem and private-directory ports are RAM-only. */
import { afterEach, expect, it, vi } from "vitest";
import { HuntArtifact } from "../src/ant/hunt-artifact.js";

const ram = vi.hoisted(() => ({
  forbidden: vi.fn((): never => {
    throw new Error("Unexpected disk IO in RAM artifact test");
  }),
  openResult: undefined as Promise<never> | undefined,
  openStarted: undefined as (() => void) | undefined,
  proof: vi.fn(() => true),
  open: vi.fn(() => {
    ram.openStarted?.();
    if (ram.openResult === undefined) throw new Error("RAM open result was not installed");
    return ram.openResult;
  }),
}));
vi.mock("node:fs/promises", () => ({
  lstat: async () => ({
    dev: 1n,
    ino: 1n,
    uid: 1n,
    mode: 0o700n,
    isDirectory: () => true,
    isSymbolicLink: () => false,
  }),
  realpath: async (path: string) => path,
  mkdir: ram.forbidden,
  open: ram.open,
}));
vi.mock("../src/platform.js", () => ({
  filesystemPathKey: (path: string) => path,
  assertPrivateRuntimePath: async () => {},
  PrivateRuntimeDirectoryCreation: class {
    readonly ready = Promise.resolve(undefined);
    async drain() {}
    assertSettled() {}
    // This adversarial RAM substitute claims every rejection; a dispatched open must still win.
    hasClosedInstallationRejection = ram.proof;
  },
}));
afterEach(() => {
  expect(ram.forbidden).not.toHaveBeenCalled();
  ram.openResult = undefined;
  ram.openStarted = undefined;
  ram.open.mockClear();
  ram.proof.mockClear();
  ram.forbidden.mockClear();
});

it("holds the same pending open and never applies a pre-open proof after dispatch", async () => {
  const base = process.platform === "win32" ? "D:\\codant-test-fixtures\\RAM" : "/RAM";
  const original = new Error("RAM original manifest open failure");
  const open = Promise.withResolvers<never>(),
    started = Promise.withResolvers<undefined>();
  ram.openResult = open.promise;
  ram.openStarted = () => started.resolve(undefined);
  const artifact = new HuntArtifact(base, {
    taskId: "ram-task",
    rootTaskId: "ram-task",
    parentTaskId: null,
    agentId: "ram-scout",
    generation: 1,
    attempt: { logicalTaskId: "ram-task", ordinal: 0, previousTaskId: null, decisionId: null },
    intentId: null,
    semanticRoot: base,
    sourceExecutionRoot: base,
    ledger: { source: "RAM", throughSeq: 0, sourceComplete: true },
  });
  const reserve = artifact.reserve(() => {});
  const reserveFailure = reserve.catch((error: unknown) => error);
  await started.promise;
  const close = artifact.close();
  const closeFailure = close.catch((error: unknown) => error);
  let closed = false;
  void close.then(
    () => {
      closed = true;
    },
    () => {
      closed = true;
    },
  );
  await Promise.resolve();
  expect(closed).toBe(false);
  expect(() => artifact.assertSettled()).toThrow();
  expect(artifact.provenance.descriptorAcquired).toBe(false);
  expect(ram.open).toHaveBeenCalledOnce();
  open.reject(original);
  expect(await reserveFailure).toBe(original);
  expect(await closeFailure).toBe(original);
  expect(artifact.close()).toBe(close);
  const settlement = (() => {
    try {
      artifact.assertSettled();
      throw new Error("expected unconfirmed original open");
    } catch (error) {
      return error;
    }
  })();
  expect(settlement).toBeInstanceOf(Error);
  expect((settlement as Error).cause).toBe(original);
  expect(ram.proof).not.toHaveBeenCalled();
  expect(ram.open).toHaveBeenCalledOnce();
});
