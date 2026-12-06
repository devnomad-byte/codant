/** RAM only: actual Inputs capture, native callback/physical IO and unchanged ancestor gates. */
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import type * as NodePath from "node:path";
import { win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ownedFileFacts, sameOwnedFileMetadata } from "../src/ant/file-version.js";
import type { HuntGit } from "../src/ant/hunt-git.js";
import type { CapturedGitConfig, GitConfigSource } from "../src/ant/hunt-git-inputs.js";
import { HuntSnapshotInputs } from "../src/ant/hunt-snapshot-inputs.js";
import type { GitSourceLayout } from "../src/ant/hunt-snapshot-layout.js";
import { HuntSnapshotIO } from "../src/ant/hunt-snapshot-io.js";
import type { Held } from "../src/ant/hunt-snapshot-io.js";

type NativeCallback = (error: NodeJS.ErrnoException | null, resolved?: string) => void;
const ports = vi.hoisted(() => {
  const denied = vi.fn(() => {
    throw new Error("External IO forbidden in Inputs native-realpath RAM fixture");
  });
  return {
    denied,
    native: vi.fn<(path: string, callback: NativeCallback) => void>(),
    lstat: vi.fn<(path: string, options: unknown) => Promise<BigIntStats>>(),
    lstatSync: vi.fn<(path: string, options: unknown) => BigIntStats>(),
    promiseRealpath: vi.fn(() => {
      throw new Error("Broken promise realpath is not admitted");
    }),
    callbackRealpath: vi.fn(() => {
      throw new Error("Only original native callback is admitted");
    }),
  };
});
vi.mock("node:fs", () => ({
  lstatSync: ports.lstatSync,
  realpath: Object.assign(ports.callbackRealpath, { native: ports.native }),
}));
vi.mock("node:fs/promises", () => ({
  lstat: ports.lstat,
  realpath: ports.promiseRealpath,
  open: ports.denied,
  stat: ports.denied,
  readlink: ports.denied,
  readFile: ports.denied,
  writeFile: ports.denied,
  opendir: ports.denied,
  readdir: ports.denied,
  mkdir: ports.denied,
  rm: ports.denied,
}));
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execFile: ports.denied,
  fork: ports.denied,
}));
vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof NodePath>();
  return { ...actual, ...actual.win32 }; // Original Windows algorithms, no process/platform mutation.
});

const sourceRoot = "C:\\ram\\project";
const driveRoot = "C:\\";
const gitDir = win32.join(sourceRoot, ".git");
const origin = win32.join(gitDir, "config");
const config = Buffer.from("[core]\nrepositoryformatversion = 0\n");
type PendingNative = { path: string; callback: NativeCallback; completed: boolean };
type ReadConfig = (
  path: string,
  facts: BigIntStats,
  bytes: Buffer,
  boundary: () => Promise<void>,
) => Promise<{ bytes: number; sha256: string }>;
type Fixture = {
  inputs: HuntSnapshotInputs;
  physical: HuntSnapshotIO;
  source: GitConfigSource;
  git: HuntGit;
  callbacks: Set<PendingNative>;
  operations: Set<Promise<unknown>>;
  handles: Set<Held>;
  failures: unknown[];
  nativeError: Error;
  nativePaths: string[];
  record: ReturnType<typeof vi.fn<(proof: unknown) => Promise<void>>>;
  beginRetain: ReturnType<typeof vi.fn<() => void>>;
  readConfig: ReturnType<typeof vi.fn<ReadConfig>>;
  completeNative: (pending: PendingNative) => void;
  capture: () => Promise<CapturedGitConfig>;
  pending?: Promise<CapturedGitConfig>;
};
const active = new Set<Fixture>();
const retained = new Set<Fixture>();

function stat(directory: boolean, ino: number): BigIntStats {
  return {
    dev: 1n,
    ino: BigInt(ino),
    size: directory ? 0n : BigInt(config.length),
    mtimeNs: 1n,
    ctimeNs: 1n,
    mode: directory ? 0o40700n : 0o100600n,
    uid: 1n,
    nlink: 1n,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  } as unknown as BigIntStats; // Exact original RAM metadata ports; no filesystem object is obtained.
}

function fixture(mode: "held-root" | "native-error" | "relative-root"): Fixture {
  const metadata = new Map<string, BigIntStats>([
    [driveRoot, stat(true, 1)],
    ["C:\\ram", stat(true, 2)],
    [sourceRoot, stat(true, 3)],
    [gitDir, stat(true, 4)],
    [origin, stat(false, 5)],
  ]);
  const source: GitSourceLayout = Object.freeze({
    sourceRoot,
    gitDir,
    commonDir: gitDir,
    mode: "git-candidate",
    originalCwd: sourceRoot,
    gitDirAbsolute: gitDir,
    worktreeRoot: sourceRoot,
    prefix: "",
    headPath: win32.join(gitDir, "HEAD"),
    indexPath: win32.join(gitDir, "index"),
    assert() {},
    proof: Object.freeze({
      kind: "git-source-layout",
      sourceRoot,
      mode: "git-candidate",
      originalCwd: sourceRoot,
      entries: [],
      files: [],
      resourcesClosed: true,
      headVersionConfirmed: false,
      inputGraphComplete: false,
      privateViewReady: false,
    }),
  });
  const assertConfigSource = vi.fn((value: GitConfigSource) => {
    expect(value).toBe(source);
  });
  // Only the existing Hunt source-admission port is replaced; all Inputs capture logic is real.
  const git = {
    assertConfigSource,
    assertConfigSourceCurrent: (value: GitConfigSource) => {
      assertConfigSource(value);
      return source;
    },
  } as unknown as HuntGit;
  const callbacks = new Set<PendingNative>(),
    operations = new Set<Promise<unknown>>();
  const handles = new Set<Held>(),
    failures: unknown[] = [],
    nativePaths: string[] = [];
  const nativeError = Object.assign(new Error("Original Inputs native realpath callback error"), {
    code: "EIO",
  });
  let stats = 0,
    heldFirstRoot = false;
  const guard = (): void => {
    if (stats > 128 || nativePaths.length > 32 || operations.size > 2)
      throw new Error("Inputs RAM IO bound exceeded");
  };
  function entry(path: string, options: unknown): BigIntStats {
    stats++;
    guard();
    expect(options).toEqual({ bigint: true });
    const value = metadata.get(path);
    if (value === undefined) throw new Error("Metadata outside original RAM Inputs");
    return value;
  }
  ports.lstat.mockImplementation(async (path, options) => entry(path, options));
  ports.lstatSync.mockImplementation(entry);
  const physical = new HuntSnapshotIO({
    operations,
    handles,
    guard,
    notify: () => undefined,
    rejectIO: (_original, cause) => failures.push(cause),
    rejectClose: (cause) => failures.push(cause),
  });
  const record = vi.fn<(proof: unknown) => Promise<void>>(async () => undefined);
  const beginRetain = vi.fn<() => void>();
  const readConfig = vi.fn<ReadConfig>(async (path, facts, bytes, boundary) => {
    expect(path).toBe(origin);
    expect(facts).toBe(metadata.get(origin));
    expect(bytes.length).toBe(config.length);
    await boundary();
    config.copy(bytes);
    await boundary();
    return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
  const inputs = new HuntSnapshotInputs({
    root: () => sourceRoot,
    physical,
    guard,
    initialize: async () => undefined,
    facts: ownedFileFacts,
    same: sameOwnedFileMetadata,
    version: (facts) => ({
      dev: String(facts.dev),
      ino: String(facts.ino),
      size: String(facts.size),
      mtimeNs: String(facts.mtimeNs),
      ctimeNs: String(facts.ctimeNs),
    }),
    metadata: (bytes) => {
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid RAM metadata charge");
    },
    reserveSourceBytes: (bytes) => {
      expect(bytes).toBe(config.length);
    },
    file: async () => {
      throw new Error("Input payload FD forbidden in config-only RAM fixture");
    },
    readConfig,
    checkLayout: async () => undefined,
    record,
    beginRetain,
    limits: { pathBytes: 4096, metadataBytes: 32 * 1024 * 1024 },
  });
  function completeNative(pending: PendingNative): void {
    if (!callbacks.has(pending) || pending.completed)
      throw new Error("Original Inputs native callback missing or repeated");
    pending.completed = true;
    callbacks.delete(pending);
    if (pending.path === driveRoot && mode === "native-error") pending.callback(nativeError);
    else
      pending.callback(
        null,
        pending.path === driveRoot && mode === "relative-root" ? "C:" : pending.path,
      );
  }
  ports.native.mockImplementation((path, callback) => {
    nativePaths.push(path);
    guard();
    if (!metadata.has(path)) throw new Error("Native path outside original RAM Inputs");
    const pending: PendingNative = { path, callback, completed: false };
    callbacks.add(pending);
    if (mode === "held-root" && path === driveRoot && !heldFirstRoot) heldFirstRoot = true;
    else queueMicrotask(() => completeNative(pending));
  });
  const value: Fixture = {
    inputs,
    physical,
    source,
    git,
    callbacks,
    operations,
    handles,
    failures,
    nativeError,
    nativePaths,
    record,
    beginRetain,
    readConfig,
    completeNative,
    capture() {
      if (value.pending !== undefined)
        throw new Error("Original Inputs capture cannot be replaced");
      const pending = inputs.captureConfig(git, source);
      value.pending = pending;
      void pending.catch(() => undefined);
      return pending;
    },
  };
  active.add(value);
  return value;
}

async function settle(original: Fixture): Promise<void> {
  // Only this fixture's original native callbacks are completed, including original EIO outcomes.
  for (const callback of original.callbacks) original.completeNative(callback);
  await Promise.allSettled(original.pending === undefined ? [] : [original.pending]);
  await Promise.resolve();
  expect(original.callbacks.size).toBe(0);
  expect(original.operations.size).toBe(0);
  expect(original.handles.size).toBe(0);
  if (original.failures.length > 0) {
    expect(() => original.physical.assertSettled(undefined, original.failures[0])).toThrow();
    retained.add(original);
  } else original.physical.assertSettled(undefined, undefined);
  active.delete(original);
}
afterEach(async () => {
  for (const original of active) await settle(original);
  for (const original of retained) expect(original.failures[0]).toBe(original.nativeError);
  expect(ports.denied).not.toHaveBeenCalled();
  expect(ports.promiseRealpath).not.toHaveBeenCalled();
  expect(ports.callbackRealpath).not.toHaveBeenCalled();
  ports.native.mockReset();
  ports.lstat.mockReset();
  ports.lstatSync.mockReset();
  ports.denied.mockClear();
  ports.promiseRealpath.mockClear();
  ports.callbackRealpath.mockClear();
  vi.restoreAllMocks();
});

describe("WIKI128 Inputs native realpath original capture", () => {
  it("captures via native drive-root callbacks, preserves callback errors and refuses drive-relative boundaries", async () => {
    for (const mode of ["held-root", "native-error", "relative-root"] as const) {
      const original = fixture(mode);
      const pending = original.capture();
      if (mode === "held-root") {
        let completed = false;
        void pending.then(
          () => {
            completed = true;
          },
          () => undefined,
        );
        for (let turn = 0; turn < 8 && original.callbacks.size === 0; turn++)
          await new Promise<void>((done) => setImmediate(done));
        const callback = [...original.callbacks].find((value) => value.path === driveRoot);
        expect(callback).toBeDefined();
        if (callback === undefined) throw new Error("Inputs did not reach original drive root");
        expect(completed).toBe(false);
        expect(original.operations.size).toBe(1);
        expect(original.inputs.captureConfig(original.git, original.source)).toBe(pending);
        original.completeNative(callback);
        const captured = await pending;
        expect(captured.source).toBe(original.source);
        expect(captured.bytes).toEqual(config);
        expect(captured.proof).toMatchObject({
          origin,
          present: true,
          bytes: config.length,
          sha256: createHash("sha256").update(config).digest("hex"),
        });
        expect(captured.proof.ancestors).toContainEqual(
          expect.objectContaining({ path: driveRoot }),
        );
        expect(original.readConfig).toHaveBeenCalledOnce();
        expect(original.record).toHaveBeenCalledOnce();
        await original.inputs.verifyConfigs(original.git, original.source);
        expect(original.failures).toEqual([]);
      } else if (mode === "native-error") {
        await expect(pending).rejects.toBe(original.nativeError);
        expect(original.failures).toEqual([original.nativeError]);
        expect(original.readConfig).not.toHaveBeenCalled();
        expect(original.record).not.toHaveBeenCalled();
      } else {
        await expect(pending).rejects.toThrow("祖先实体、版本或边界变化");
        expect(original.failures).toEqual([]);
        expect(original.readConfig).not.toHaveBeenCalled();
        expect(original.record).not.toHaveBeenCalled();
      }
      expect(original.nativePaths).toContain(driveRoot);
      expect(original.beginRetain).toHaveBeenCalledTimes(mode === "held-root" ? 2 : 1);
      // The next isolated Inputs/port is created only after this original capture and IO settle.
      await settle(original);
    }
  });
});
