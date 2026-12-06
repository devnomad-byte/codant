/** Real SourceChecks, SnapshotGit, Inputs and Layout; all filesystem/storage/ownership ports are RAM. */
import type { BigIntStats } from "node:fs";
import type * as Fs from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type * as Platform from "../src/platform.js";

import { fixedGitEnvironment } from "../src/ant/git-read.js";
import type { HuntGit } from "../src/ant/hunt-git.js";
import { HuntGitSourceChecks } from "../src/ant/hunt-git-source-checks.js";
import type { GitConfigSource, GitInputSource } from "../src/ant/hunt-git-inputs.js";
import { HuntSnapshotGit } from "../src/ant/hunt-snapshot-git.js";
import { HuntSnapshotLayout } from "../src/ant/hunt-snapshot-layout.js";
import type { GitSourceLayout } from "../src/ant/hunt-snapshot-layout.js";

type NativeCallback = (error: NodeJS.ErrnoException | null, path?: string) => void;
const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in source-admission RAM test");
  }),
  facts: vi.fn<(path: string) => BigIntStats>(),
  native: vi.fn<(path: string, callback: NativeCallback) => void>(),
  ancestors: [] as string[],
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof Fs>()),
  lstatSync: (path: string) => ports.facts(path),
  realpathSync: Object.assign((path: string) => path, { native: (path: string) => path }),
  realpath: Object.assign(ports.native, { native: ports.native }),
  openSync: ports.denied,
  readSync: ports.denied,
  closeSync: ports.denied,
  readFileSync: ports.denied,
  writeFileSync: ports.denied,
}));
vi.mock("node:fs/promises", () => ({
  lstat: async (path: string) => {
    ports.ancestors.push(path);
    return ports.facts(path);
  },
  realpath: ports.denied,
  readlink: ports.denied,
  open: ports.denied,
  mkdir: ports.denied,
  mkdtemp: ports.denied,
  readFile: ports.denied,
  writeFile: ports.denied,
  opendir: ports.denied,
  rmdir: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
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
vi.mock("../src/platform.js", async (original) => ({
  ...(await original<typeof Platform>()),
  assertGitSourceOwnership: async () => {},
}));
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    for (const close of closers) await close();
    expect(ports.denied).not.toHaveBeenCalled();
  } finally {
    closers.length = 0;
    ports.ancestors.length = 0;
    ports.denied.mockClear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
const noop = () => {};
function admission() {
  const state = {
    layout: undefined as GitSourceLayout | undefined,
    config: undefined as GitConfigSource | undefined,
    input: undefined as GitInputSource | undefined,
    environment: undefined as { home: string | undefined; profile: string | undefined } | undefined,
    signal: new AbortController(),
    budgetCause: undefined as unknown,
    failed: undefined as unknown,
    finished: false,
    snapshot: undefined as HuntSnapshotGit | undefined,
  };
  const bridge = {
    assertConfigSource: (source: GitConfigSource) => checks.assertConfigSource(source),
    assertConfigSourceCurrent: (source: GitConfigSource) =>
      checks.assertConfigSourceCurrent(source),
  };
  const checks = new HuntGitSourceChecks({
    git: bridge as HuntGit,
    assertBudget: () => {
      if (state.budgetCause !== undefined) throw state.budgetCause;
    },
    signal: () => state.signal.signal,
    assertRuntimeCurrent: noop,
    finished: () => state.finished,
    inputPreparationComplete: () => true,
    inventoryDeadline: () => undefined,
    nativeDeadline: ports.denied,
    firstUnsettledCause: () => state.failed,
    assertInvocationCurrent: noop,
    assertIssuedLayout: (layout) => state.snapshot?.assertGitLayout(layout),
    ownsConfigSource: (source) =>
      (source === state.config || source === state.input) && state.snapshot !== undefined,
    readExecution: () => undefined,
    sourceRoot: () => resolve("C:/ram/admission"),
    environment: () => state.environment,
    root: () => undefined,
    rootFacts: () => undefined,
    executable: () => undefined,
    executableFacts: () => undefined,
    hashes: new Map(),
    guardCPU: ports.denied,
    routes: ports.denied,
    version: ports.denied,
    targets: new Map(),
    managedRoot: ports.denied,
    guard: ports.denied,
    deadline: ports.denied,
    setRoot: ports.denied,
    setRootFacts: ports.denied,
    setExecutable: ports.denied,
    setExecutableFacts: ports.denied,
    setSnapshot: ports.denied,
    setLayout: ports.denied,
    layout: () => state.layout,
    setConfigSource: ports.denied,
    prepareVersion: ports.denied,
  });
  return { state, checks, bridge };
}

it("projects only HOME/USERPROFILE keys with original alias/value semantics and preserves admission causes", () => {
  const f = admission(),
    originalProcess = process;
  const scenarios: NodeJS.ProcessEnv[] = [
    { PATH: "ignored", HOME: "first", home: "last", USERPROFILE: "profile" },
    { HOME: "", home: undefined, UserProfile: "profile" },
    { HOME: undefined, userprofile: "first", USERPROFILE: "last" },
    {},
  ];
  for (const values of scenarios) {
    vi.stubGlobal(
      "process",
      Object.assign(Object.create(originalProcess) as NodeJS.Process, { env: values }),
    );
    const before = fixedGitEnvironment();
    const unrelated = vi.fn((): never => {
      throw new Error("Unrelated value must not be read");
    });
    Object.defineProperty(values, "UNRELATED_VALUE", { enumerable: true, get: unrelated });
    f.state.environment = { home: before.HOME, profile: before.USERPROFILE };
    expect(() => f.checks.checkSource()).not.toThrow();
    expect(unrelated).not.toHaveBeenCalled();
    f.state.environment = { home: "different", profile: undefined };
    expect(() => f.checks.checkSource()).toThrow("HOME/USERPROFILE上下文已变化");
  }
  vi.unstubAllGlobals();
  f.state.environment = undefined;
  const budget = new RangeError("Original RAM budget"),
    failed = new Error("Original RAM child failure"),
    cancelled = new Error("Original RAM cancellation");
  const originalFailure = (original: Error): void => {
    let caught: unknown;
    try {
      f.checks.assertSource();
    } catch (cause) {
      caught = cause;
    }
    expect(caught).toBe(original);
  };
  f.state.budgetCause = budget;
  originalFailure(budget);
  f.state.budgetCause = undefined;
  f.state.failed = failed;
  originalFailure(failed);
  f.state.failed = undefined;
  f.state.signal.abort(cancelled);
  originalFailure(cancelled);
});

async function snapshotFixture() {
  const root = resolve("C:/ram/admission"),
    config = join(root, ".git/config"),
    gitDir = dirname(config),
    facts = new Map<string, BigIntStats>();
  const parents = new Set<string>();
  for (let path = dirname(root); ; path = dirname(path)) {
    parents.add(path);
    if (path === dirname(path)) break;
  }
  ports.native.mockImplementation((path, callback) => callback(null, resolve(path)));
  ports.facts.mockImplementation((path) => {
    path = resolve(path);
    if (path === join(gitDir, "commondir"))
      throw Object.assign(new Error("Absent RAM commondir"), { code: "ENOENT" });
    if (!(parents.has(path) || path === root || path.startsWith(root + sep))) return ports.denied();
    let value = facts.get(path);
    if (!value) {
      const directory = path !== config;
      value = {
        dev: 1n,
        ino: BigInt(facts.size + 1),
        size: 0n,
        mtimeNs: 1n,
        ctimeNs: 1n,
        mode: directory ? 0o40700n : 0o100600n,
        uid: 1n,
        nlink: 1n,
        isDirectory: () => directory,
        isFile: () => !directory,
        isSymbolicLink: () => false,
      } as BigIntStats;
      facts.set(path, value);
    }
    return value;
  });
  const f = admission(),
    pending: Promise<unknown>[] = [],
    records: unknown[] = [];
  const physical = {
    io: <T>(call: () => Promise<T>): Promise<T> => call(),
  } as ConstructorParameters<typeof HuntSnapshotGit>[0]["physical"];
  const snapshot = new HuntSnapshotGit({
    root: () => root,
    dir: () => resolve("C:/ram/snapshot"),
    physical,
    managed: new Map(),
    payloads: new Map(),
    guard: noop,
    initialize: async () => {},
    checkManaged: async () => {},
    metadata: noop,
    reserveSourceBytes: noop,
    facts: (value) => value,
    same: (before, after) =>
      before.dev === after.dev && before.ino === after.ino && before.mtimeNs === after.mtimeNs,
    version: (value) => ({
      dev: String(value.dev),
      ino: String(value.ino),
      size: String(value.size),
      mtimeNs: String(value.mtimeNs),
      ctimeNs: String(value.ctimeNs),
    }),
    file: ports.denied,
    readConfig: async (_path, _facts, bytes, boundary) => {
      await boundary();
      return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    },
    record: async (data) => {
      records.push(data);
    },
    assertSelection: ports.denied,
    ignoreDirectoryPath: ports.denied,
    beginRetain: noop,
    holdRetain: (promise) => {
      pending.push(promise);
      void promise.catch(() => undefined);
    },
    limits: {
      fileBytes: 1024,
      sourceBytes: 8192,
      entries: 100,
      pathBytes: 4096,
      metadataBytes: 65536,
    },
  });
  f.state.snapshot = snapshot;
  const deadline = Date.now() + 10_000;
  const layout = await snapshot.discoverGitLayout({
    sourceRoot: root,
    originalCwd: root,
    guard: noop,
    deadline: () => deadline,
    ownerRules: async () => ({ home: undefined, windows: false }),
  });
  if (layout.mode !== "git-candidate") throw new Error("Actual RAM layout discovery failed");
  const input: GitInputSource = Object.freeze<GitInputSource>({
    sourceRoot: root,
    gitDir,
    commonDir: gitDir,
    headPath: join(gitDir, "HEAD"),
    indexPath: join(gitDir, "index"),
    objectFormat: "sha1",
    head: { kind: "unborn", reference: "refs/heads/main" },
  });
  f.state.layout = layout;
  f.state.config = layout;
  f.state.input = input;
  closers.push(async () => {
    await Promise.allSettled(pending);
  });
  ports.ancestors.length = 0;
  return { ...f, snapshot, layout, input, root, records };
}

it("binds the real Inputs boundary to its original Snapshot layout, waits the full check, and rejects foreign/clone issuers", async () => {
  vi.stubGlobal("fetch", ports.denied);
  const f = await snapshotFixture();
  expect(f.checks.assertConfigSourceCurrent(f.input)).toBe(f.layout);
  expect(() => f.checks.assertConfigSourceCurrent({ ...f.input })).toThrow(
    "同原owner实际layout来源",
  );
  const originalCheck = HuntSnapshotLayout.prototype.check;
  let release!: (value: undefined) => void, markEntered!: (value: undefined) => void;
  const gate = new Promise<undefined>((done) => {
    release = done;
  });
  const entered = new Promise<undefined>((done) => {
    markEntered = done;
  });
  const check = vi
    .spyOn(HuntSnapshotLayout.prototype, "check")
    .mockImplementationOnce(async function (this: HuntSnapshotLayout) {
      markEntered(undefined);
      await gate;
      return Reflect.apply(originalCheck, this, []);
    });
  const capture = f.snapshot.captureGitConfig(f.bridge as HuntGit, f.input);
  void capture.catch(() => undefined);
  closers.unshift(async () => {
    release(undefined);
    await Promise.allSettled([capture]);
  });
  await entered;
  expect(ports.ancestors).toEqual([]);
  release(undefined);
  const captured = await capture;
  expect(captured.source).toBe(f.input);
  expect(captured.proof.resourcesClosed).toBe(true);
  expect(ports.ancestors.length).toBeGreaterThan(0);
  expect(check).toHaveBeenCalled();
  check.mockRestore();
  const other = await snapshotFixture();
  for (const foreign of [other.layout, { ...other.layout }]) {
    const current = await snapshotFixture();
    ports.ancestors.length = 0;
    const git = {
      ...current.bridge,
      assertConfigSourceCurrent: (source: GitConfigSource) => {
        current.checks.assertConfigSourceCurrent(source);
        return foreign;
      },
    } as HuntGit;
    await expect(current.snapshot.captureGitConfig(git, current.input)).rejects.toThrow(
      "布局并非同Snapshot已签发原来源",
    );
    expect(ports.ancestors).toEqual([]);
  }
  const rejected = await snapshotFixture(),
    cause = new Error("Original RAM full layout check failed");
  vi.spyOn(HuntSnapshotLayout.prototype, "check").mockRejectedValueOnce(cause);
  ports.ancestors.length = 0;
  await expect(
    rejected.snapshot.captureGitConfig(rejected.bridge as HuntGit, rejected.input),
  ).rejects.toBe(cause);
  expect(ports.ancestors).toEqual([]);
});
