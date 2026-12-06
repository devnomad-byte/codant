/** RAM only: actual Layout discovery/IO owner, native callback contract and original path gates. */
import type { BigIntStats } from "node:fs";
import type * as NodePath from "node:path";
import { win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ownedFileFacts, sameOwnedFileMetadata } from "../src/ant/file-version.js";
import { HuntSnapshotIO } from "../src/ant/hunt-snapshot-io.js";
import type { Held } from "../src/ant/hunt-snapshot-io.js";
import { HuntSnapshotLayout } from "../src/ant/hunt-snapshot-layout.js";
import type { GitSourceLayout, GitFsLayout } from "../src/ant/hunt-snapshot-layout.js";
import type { GitSourceOwnerRules } from "../src/platform.js";

type NativeCallback = (error: NodeJS.ErrnoException | null, resolved?: string) => void;
const ports = vi.hoisted(() => {
  const denied = vi.fn(() => {
    throw new Error("Unadmitted external IO in Layout native-realpath RAM fixture");
  });
  return {
    denied,
    native: vi.fn<(path: string, callback: NativeCallback) => void>(),
    lstat: vi.fn<(path: string, options: unknown) => Promise<BigIntStats>>(),
    lstatSync: vi.fn<(path: string, options: unknown) => BigIntStats>(),
    ownership:
      vi.fn<(path: string, facts: BigIntStats, rules: GitSourceOwnerRules) => Promise<void>>(),
    promiseRealpath: vi.fn(() => {
      throw new Error("Broken promise realpath must never be used by Layout");
    }),
    callbackRealpath: vi.fn(() => {
      throw new Error("Only original realpath.native callback is admitted");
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
  readlink: ports.denied,
  open: ports.denied,
  stat: ports.denied,
  readFile: ports.denied,
  writeFile: ports.denied,
  opendir: ports.denied,
  readdir: ports.denied,
  mkdir: ports.denied,
  rm: ports.denied,
}));
vi.mock("../src/platform.js", () => ({
  assertGitSourceOwnership: ports.ownership,
  gitMetadataPath: ports.denied,
}));
vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof NodePath>();
  // Exercise Windows drive roots on every test host without changing process.platform.
  return { ...actual, ...actual.win32 };
});
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execFile: ports.denied,
  fork: ports.denied,
}));

const sourceRoot = "C:\\ram\\project";
const driveRoot = "C:\\";
const gitDir = win32.join(sourceRoot, ".git");
type PendingNative = {
  path: string;
  callback: NativeCallback;
  completed: boolean;
};
type Fixture = {
  layout: HuntSnapshotLayout;
  physical: HuntSnapshotIO;
  operations: Set<Promise<unknown>>;
  handles: Set<Held>;
  callbacks: Set<PendingNative>;
  failures: unknown[];
  nativeError: Error;
  ownerRules: ReturnType<typeof vi.fn<() => Promise<GitSourceOwnerRules>>>;
  record: ReturnType<typeof vi.fn<(proof: unknown) => Promise<void>>>;
  discover: () => Promise<GitSourceLayout | GitFsLayout>;
  completeNative: (pending: PendingNative) => void;
  discovery?: Promise<GitSourceLayout | GitFsLayout>;
};
const active = new Set<Fixture>();
const retained = new Set<Fixture>();

function stat(ino: number): BigIntStats {
  return {
    dev: 1n,
    ino: BigInt(ino),
    size: 0n,
    mtimeNs: 1n,
    ctimeNs: 1n,
    mode: 0o40700n,
    uid: 1n,
    nlink: 1n,
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
  } as unknown as BigIntStats; // Only the exact original metadata/type ports are substituted.
}

function fixture(mode: "held-root" | "native-error" | "relative-root"): Fixture {
  const deadline = Date.now() + 30_000;
  const metadata = new Map<string, BigIntStats>([
    [driveRoot, stat(1)],
    ["C:\\ram", stat(2)],
    [sourceRoot, stat(3)],
    [gitDir, stat(4)],
  ]);
  const operations = new Set<Promise<unknown>>(),
    handles = new Set<Held>();
  const callbacks = new Set<PendingNative>(),
    failures: unknown[] = [];
  const nativeError = Object.assign(new Error("Original RAM native realpath failure"), {
    code: "EIO",
  });
  let asyncStats = 0,
    syncStats = 0,
    natives = 0;
  const guard = (): void => {
    if (asyncStats > 64 || syncStats > 256 || natives > 16 || operations.size > 2)
      throw new Error("Layout RAM IO bound exceeded");
  };
  function entry(path: string, options: unknown): BigIntStats {
    expect(options).toEqual({ bigint: true });
    const facts = metadata.get(path);
    if (facts === undefined) {
      if (path !== win32.join(gitDir, "commondir"))
        throw new Error("Metadata outside the owned RAM layout");
      throw Object.assign(new Error("Original missing RAM commondir"), { code: "ENOENT" });
    }
    return facts;
  }
  ports.lstat.mockImplementation(async (path, options) => {
    asyncStats++;
    guard();
    return entry(path, options);
  });
  ports.lstatSync.mockImplementation((path, options) => {
    syncStats++;
    guard();
    return entry(path, options);
  });
  const rules: GitSourceOwnerRules = Object.freeze({ home: "C:\\ram\\home", windows: "current" });
  ports.ownership.mockImplementation(async (path, facts, supplied) => {
    expect(metadata.get(path)).toBe(facts);
    expect(supplied).toBe(rules);
    expect(facts.isDirectory()).toBe(true);
  });
  const ownerRules = vi.fn(async () => rules);
  const physical = new HuntSnapshotIO({
    operations,
    handles,
    guard,
    notify: () => undefined,
    rejectIO: (_original, cause) => failures.push(cause),
    rejectClose: (cause) => failures.push(cause),
  });
  const record = vi.fn<(proof: unknown) => Promise<void>>(async () => undefined);
  const layout = new HuntSnapshotLayout({
    root: () => sourceRoot,
    physical,
    guard,
    facts: ownedFileFacts,
    same: sameOwnedFileMetadata,
    readConfig: async () => {
      throw new Error("Directory-only marker must not read config text");
    },
    metadata: (bytes) => {
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid RAM metadata charge");
    },
    reserve: () => {
      throw new Error("Directory-only marker must not acquire file bytes");
    },
    record,
  });
  function completeNative(pending: PendingNative): void {
    if (!callbacks.has(pending) || pending.completed)
      throw new Error("Original native callback missing or already completed");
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
    natives++;
    guard();
    if (!metadata.has(path)) throw new Error("Native realpath outside the owned RAM layout");
    const pending: PendingNative = { path, callback, completed: false };
    callbacks.add(pending);
    if (mode !== "held-root" || path !== driveRoot) queueMicrotask(() => completeNative(pending));
  });
  const value: Fixture = {
    layout,
    physical,
    operations,
    handles,
    callbacks,
    failures,
    nativeError,
    ownerRules,
    record,
    completeNative,
    discover() {
      if (value.discovery !== undefined)
        throw new Error("Original Layout discovery cannot be replaced");
      const discovery = layout.discover({
        sourceRoot,
        originalCwd: sourceRoot,
        guard,
        deadline: () => deadline,
        ownerRules,
      });
      value.discovery = discovery;
      void discovery.catch(() => undefined); // Keep the exact rejection available to caller and IO ledger.
      return discovery;
    },
  };
  active.add(value);
  return value;
}

afterEach(async () => {
  for (const original of active) {
    // Complete only this fixture's accepted native callback, including its original error outcome.
    for (const callback of original.callbacks) original.completeNative(callback);
    await Promise.allSettled(original.discovery === undefined ? [] : [original.discovery]);
    await Promise.resolve();
    expect(original.callbacks.size).toBe(0);
    expect(original.operations.size).toBe(0);
    expect(original.handles.size).toBe(0);
    if (original.failures.length > 0) {
      const cause = original.failures[0];
      expect(() => original.physical.assertSettled(undefined, cause)).toThrow();
      retained.add(original); // Error/owner facts remain; drained callbacks do not manufacture success.
    } else original.physical.assertSettled(undefined, undefined);
    active.delete(original);
  }
  for (const original of retained) expect(original.failures[0]).toBeInstanceOf(Error);
  expect(ports.denied).not.toHaveBeenCalled();
  expect(ports.promiseRealpath).not.toHaveBeenCalled();
  expect(ports.callbackRealpath).not.toHaveBeenCalled();
  ports.native.mockReset();
  ports.lstat.mockReset();
  ports.lstatSync.mockReset();
  ports.ownership.mockReset();
  ports.denied.mockClear();
  ports.promiseRealpath.mockClear();
  ports.callbackRealpath.mockClear();
  vi.restoreAllMocks();
});

describe("WIKI128 Layout native realpath original contract", () => {
  it("discovers the actual candidate through directory ancestors and waits for the native drive-root callback", async () => {
    const original = fixture("held-root");
    let completed = false;
    const discovering = original.discover();
    void discovering.then(
      () => {
        completed = true;
      },
      () => undefined,
    );
    for (let turn = 0; turn < 8 && original.callbacks.size === 0; turn++)
      await new Promise<void>((done) => setImmediate(done));
    const pending = [...original.callbacks].find((callback) => callback.path === driveRoot);
    expect(pending).toBeDefined();
    if (pending === undefined) throw new Error("Original drive-root callback was not reached");
    expect(completed).toBe(false);
    expect(original.operations.size).toBe(1);
    original.completeNative(pending);
    const source = await discovering;
    expect(source).toMatchObject({ mode: "git-candidate", sourceRoot, gitDir, commonDir: gitDir });
    expect(source.proof.entries).toContainEqual(
      expect.objectContaining({ path: driveRoot, present: true }),
    );
    expect(ports.native.mock.calls.some(([path]) => path === driveRoot)).toBe(true);
    expect(original.ownerRules).toHaveBeenCalledOnce();
    original.layout.assertIssued(source);
    await original.layout.check();
    expect(original.record).toHaveBeenCalledOnce();
    expect(original.failures).toEqual([]);
  });

  it("propagates the original native callback error without signing a successful layout or clearing the IO owner cause", async () => {
    const original = fixture("native-error");
    const cause: unknown = await original.discover().catch((error: unknown) => error);
    expect(cause).toBeInstanceOf(Error);
    expect(cause).toBe(original.nativeError);
    expect(original.failures).toEqual([cause]);
    expect(original.record).not.toHaveBeenCalled();
    const failure: unknown = (() => {
      try {
        original.physical.assertSettled(undefined, cause);
      } catch (error) {
        return error;
      }
      throw new Error("Original failed IO was falsely confirmed");
    })();
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).cause).toBe(cause);
  });

  it("rejects a genuinely drive-relative native result at the existing absolute-path gate", async () => {
    const original = fixture("relative-root");
    await expect(original.discover()).rejects.toThrow("非绝对路径");
    expect(ports.native.mock.calls.some(([path]) => path === driveRoot)).toBe(true);
    expect(ports.lstat.mock.calls.some(([path]) => path === "C:")).toBe(false);
    expect(ports.lstatSync.mock.calls.some(([path]) => path === "C:")).toBe(false);
    expect(original.record).not.toHaveBeenCalled();
    expect(original.failures).toEqual([]); // Callback succeeded; Layout still refuses the invalid source.
  });
});
