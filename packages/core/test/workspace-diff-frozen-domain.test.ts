/** Real Private/IO/Source owners; only filesystem, acquisition and execution ports are finite RAM. */
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { HuntSnapshotIO } from "../src/ant/hunt-snapshot-io.js";
import { HuntSnapshotPrivate } from "../src/ant/hunt-snapshot-private.js";
import { WorkspaceDiffSource } from "../src/ant/workspace-diff-source.js";

const ram = vi.hoisted(() => {
  const denied = vi.fn((): never => {
    throw new Error("External IO denied in frozen-domain RAM unit");
  });
  const nodes = new Map<
    string,
    { directory: boolean; bytes: Buffer; version: Record<string, bigint> }
  >();
  const opened = new Set<object>(),
    unknown = new Map<object, () => void>(),
    ports: Record<string, object> = {};
  let tick = 1n,
    fd = 10;
  const create = (path: string, directory: boolean, mode: number) => {
    if (nodes.has(path)) return denied();
    const node = {
      directory,
      bytes: Buffer.alloc(0),
      version: {
        dev: 1n,
        ino: ++tick,
        size: 0n,
        mode: BigInt(mode),
        uid: 1n,
        nlink: 1n,
        mtimeNs: tick,
        ctimeNs: tick,
      },
    };
    nodes.set(path, node);
    const parent = nodes.get(path.replace(/[\\/][^\\/]+$/u, ""));
    if (parent) {
      parent.version.mtimeNs = ++tick;
      parent.version.ctimeNs = tick;
    }
    return node;
  };
  const node = (path: string) => nodes.get(path) ?? denied();
  const stat = (path: string) => ({
    ...node(path).version,
    isFile: () => !node(path).directory,
    isDirectory: () => node(path).directory,
    isSymbolicLink: () => false,
  });
  const state: {
    pausedPath?: string;
    wait?: Promise<void>;
    entered?: () => void;
    closePath?: string;
    closeFailure?: Error;
  } = {};
  const open = async (path: string, flags: string, mode = 0o600) => {
    if (flags === "wx+") create(path, false, 0o100000 | mode);
    else if (flags !== "r") return denied();
    const value = node(path);
    if (value.directory) return denied();
    const file = {
      fd: ++fd,
      closed: false,
      stat: async () => stat(path),
      sync: async () => {},
      write: async (bytes: Buffer, start: number, length: number, position: number) => {
        if (flags !== "wx+") return denied();
        if (path === state.pausedPath) {
          state.entered?.();
          await state.wait;
        }
        const next = Buffer.alloc(Math.max(value.bytes.length, position + length));
        value.bytes.copy(next);
        bytes.copy(next, position, start, start + length);
        value.bytes = next;
        value.version.size = BigInt(next.length);
        value.version.mtimeNs = ++tick;
        value.version.ctimeNs = tick;
        return { bytesWritten: length };
      },
      read: async (buffer: Buffer, start: number, length: number, position: number) => {
        const bytesRead = Math.min(length, Math.max(0, value.bytes.length - position));
        value.bytes.copy(buffer, start, position, position + bytesRead);
        return { bytesRead };
      },
      close: async () => {
        if (file.closed) return denied();
        file.closed = true;
        opened.delete(file);
      },
    };
    opened.add(file);
    return file;
  };
  const opendir = async (path: string, options: { encoding: string }) => {
    if (!node(path).directory || options.encoding !== "buffer") return denied();
    const names = [...nodes.keys()]
      .filter((candidate) => candidate !== path && candidate.replace(/[\\/][^\\/]+$/u, "") === path)
      .map((candidate) => Buffer.from(candidate.slice(path.length + 1)));
    let offset = 0;
    const directory = {
      closed: false,
      closeCalls: 0,
      read: async () => (names[offset] === undefined ? null : { name: names[offset++] }),
      close: async () => {
        directory.closeCalls++;
        if (directory.closed) return denied();
        if (state.closePath === path && state.closeFailure !== undefined) {
          const cause = state.closeFailure;
          delete state.closeFailure;
          throw cause;
        }
        directory.closed = true;
        opened.delete(directory);
      },
    };
    opened.add(directory);
    return directory;
  };
  const realpath = Object.assign(
    (path: string) => {
      node(path);
      return path;
    },
    {
      native: (path: string) => {
        node(path);
        return path;
      },
    },
  );
  const functions = (value: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        typeof entry === "function" ? denied : entry,
      ]),
    );
  const block = (value: Record<string, unknown>) => {
    const result = functions(value);
    for (const key of ["default", "promises"]) {
      const entry = value[key];
      if (typeof entry === "object" && entry !== null) {
        const object = entry as Record<string, unknown>,
          projected = functions(object);
        if (typeof object.promises === "object" && object.promises !== null)
          projected.promises = functions(object.promises as Record<string, unknown>);
        result[key] = projected;
      }
    }
    return result;
  };
  return {
    denied,
    nodes,
    opened,
    unknown,
    ports,
    create,
    stat,
    state,
    open,
    opendir,
    realpath,
    block,
  };
});
vi.mock("node:fs", async (original) => ({
  ...ram.block(await original<Record<string, unknown>>()),
  lstatSync: ram.stat,
  realpathSync: ram.realpath,
}));
vi.mock("node:fs/promises", async (original) => ({
  ...ram.block(await original<Record<string, unknown>>()),
  lstat: async (path: string) => ram.stat(path),
  realpath: async (path: string) => ram.realpath(path),
  open: ram.open,
  opendir: ram.opendir,
  mkdir: async (path: string) => {
    ram.create(path, true, 0o040700);
  },
}));
vi.mock("node:child_process", async (original) =>
  ram.block(await original<Record<string, unknown>>()),
);
vi.mock("node:net", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("node:http", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("node:https", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("node:http2", async (original) => ram.block(await original<Record<string, unknown>>()));
vi.mock("../src/platform.js", () => ({
  filesystemPathKey: (path: string) => path,
  assertPrivateRuntimePath: vi.fn(async () => {}),
}));
vi.mock("../src/ant/git-read.js", () => ({
  GitReadError: class extends Error {},
  openGitRead: () => ram.ports.raw,
}));
vi.mock("../src/ant/hunt-git.js", () => ({
  HuntGit: function () {
    return ram.ports.git;
  },
}));
vi.mock("../src/ant/hunt-git-config.js", () => ({
  HuntGitConfig: function () {
    return ram.ports.configuration;
  },
}));
vi.mock("../src/ant/hunt-snapshot.js", () => ({
  HuntSnapshot: function () {
    return ram.ports.snapshot;
  },
}));
vi.mock("../src/ant/workspace-diff-execution.js", () => ({
  WorkspaceDiffExecution: function () {
    return ram.ports.execution;
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", ram.denied);
});
afterEach(() => {
  try {
    expect(ram.denied).not.toHaveBeenCalled();
    expect(ram.opened).toEqual(new Set(ram.unknown.keys()));
    for (const verify of ram.unknown.values()) verify();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    ram.denied.mockClear();
  }
});
const fields = ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode", "uid", "nlink"] as const;
let serial = 0;
async function privateFixture() {
  const directory = resolve("ram-private-domain-" + ++serial);
  ram.create(directory, true, 0o040700);
  const handles = new Set(),
    operations = new Set<Promise<unknown>>(),
    retains: Promise<unknown>[] = [];
  const physical = new HuntSnapshotIO({
    handles,
    operations,
    guard() {},
    notify() {},
    rejectIO() {},
    rejectClose() {},
  } as unknown as ConstructorParameters<typeof HuntSnapshotIO>[0]);
  const facts = (value: Record<string, unknown>) =>
    Object.fromEntries(fields.map((field) => [field, value[field]]));
  const same = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    fields.every((field) => a[field] === b[field]);
  const managed = new Map([[directory, facts(ram.stat(directory))]]),
    payloads = new Map();
  let capturedFailure: Error | undefined;
  const reader = new HuntSnapshotPrivate({
    dir: () => directory,
    physical,
    managed,
    payloads,
    guard() {},
    facts,
    same,
    checkManaged: async () => {},
    assertCaptured: () => {
      if (capturedFailure) throw capturedFailure;
    },
    assertSelection() {},
    assertNested() {},
    assertBlob() {},
    assertObjectFile() {},
    assertObjectStore() {},
    beginRetain() {},
    holdRetain: (original: Promise<unknown>) => {
      retains.push(original);
    },
  } as unknown as ConstructorParameters<typeof HuntSnapshotPrivate>[0]);
  const view = await reader.prepare(
    { gitDir: resolve("ram-original-git"), commonDir: resolve("ram-original-git") } as never,
    {
      repositoryFormatVersion: 0,
      objectFormat: "sha1",
      compatObjectFormat: null,
      refStorage: "files",
      refStoragePayload: null,
      worktreeConfig: false,
      preciousObjects: false,
      relativeWorktrees: false,
      submodulePathConfig: false,
    } as never,
    [],
    { prefix: "", bare: false, assert() {} } as never,
  );
  const head = {
    descriptor: { purpose: "head", privatePath: "common/HEAD" },
    proof: { state: "file" },
    bytes: Buffer.from("ref: refs/heads/main\n"),
  } as unknown as Parameters<typeof view.map>[0];
  return {
    directory,
    view,
    head,
    physical,
    retains,
    handles,
    operations,
    capturedFailure: (failure: Error) => {
      capturedFailure = failure;
    },
  };
}

it("seals the original private owner only after accepted writes close and never grants a failed freeze", async () => {
  const fixture = await privateFixture();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  ram.state.pausedPath = join(fixture.view.commonDir, "HEAD");
  ram.state.wait = gate;
  ram.state.entered = enter;
  const mapping = fixture.view.map(fixture.head);
  try {
    await entered;
    const freezing = fixture.view.freezeRead();
    expect(fixture.view.freezeRead()).toBe(freezing);
    let granted = false;
    void freezing.then(() => {
      granted = true;
    });
    const writes = [
      () => fixture.view.map(fixture.head),
      () => fixture.view.mapSelectionKind({} as never),
      () => fixture.view.mapNested({} as never),
      () => fixture.view.mapIgnoreBlob(fixture.head, {} as never),
      () => fixture.view.mapObject({} as never),
      () => fixture.view.mapObjectStore({} as never),
      () => fixture.view.refreshSharedIndex(fixture.head),
    ];
    for (const write of writes) expect(write).toThrow(/封口/);
    await Promise.resolve();
    expect(granted).toBe(false);
    expect(fixture.handles.size).toBe(1);
    release();
    await mapping;
    const read = await freezing;
    expect(read.view).toBe(fixture.view);
    expect(fixture.handles.size).toBe(0);
    for (const write of writes) expect(write).toThrow(/封口/);
    const sourceFailure = new Error("Original live metadata changed");
    fixture.capturedFailure(sourceFailure);
    let cause: unknown;
    try {
      fixture.view.assert();
    } catch (error) {
      cause = error;
    }
    expect(cause).toBe(sourceFailure);
    read.assert();
    await read.check(); // Frozen checks never consult live capture assertions.
    const privateFile = ram.nodes.get(join(fixture.view.commonDir, "HEAD"));
    if (!privateFile) throw new Error("Missing RAM private file");
    privateFile.bytes[0] = 0; // Same size/stat: complete physical hash must still reject.
    await expect(read.check()).rejects.toThrow(/完整字节/);
  } finally {
    release();
    await Promise.allSettled([mapping, ...fixture.retains]);
    delete ram.state.pausedPath;
    delete ram.state.wait;
    delete ram.state.entered;
    fixture.physical.assertSettled(undefined, undefined);
  }
  const failed = await privateFixture(),
    original = new Error("Original accepted RAM write failed");
  ram.state.pausedPath = join(failed.view.commonDir, "HEAD");
  ram.state.wait = Promise.reject(original);
  const mappingFailed = failed.view.map(failed.head),
    freezeFailed = failed.view.freezeRead();
  try {
    await expect(mappingFailed).rejects.toBe(original);
    await expect(freezeFailed).rejects.toBe(original);
    expect(failed.view.freezeRead()).toBe(freezeFailed);
    expect(() => failed.view.map(failed.head)).toThrow(/封口/);
    await failed.view.checkCwd(); // Read checks remain admitted after the sticky failed freeze.
  } finally {
    await Promise.allSettled([mappingFailed, freezeFailed, ...failed.retains]);
    delete ram.state.pausedPath;
    delete ram.state.wait;
    failed.physical.assertSettled(undefined, undefined);
  }
});

it("rejects unissued private names at freeze and retains the original Dir first-close failure", async () => {
  const unknown = await privateFixture();
  ram.create(join(unknown.view.commonDir, "unissued-entry"), false, 0o100600);
  const rejected = unknown.view.freezeRead();
  try {
    await expect(rejected).rejects.toThrow(/未签发/);
    expect(unknown.view.freezeRead()).toBe(rejected);
    expect(() => unknown.view.map(unknown.head)).toThrow(/封口/);
  } finally {
    await Promise.allSettled(unknown.retains);
    unknown.physical.assertSettled(undefined, undefined);
  }
  const closing = await privateFixture(),
    original = new Error("Original RAM Dir close rejected");
  ram.state.closePath = join(closing.directory, "git-read-view");
  ram.state.closeFailure = original;
  const failed = closing.view.freezeRead();
  let retained:
    { handle?: { closed: boolean; closeCalls: number }; firstClose?: Promise<void> } | undefined;
  try {
    await expect(failed).rejects.toBe(original);
    expect(closing.view.freezeRead()).toBe(failed);
    expect(closing.handles.size).toBe(1);
    retained = [...closing.handles][0] as typeof retained;
    expect(retained?.firstClose).toBeDefined();
    await expect(retained?.firstClose).rejects.toBe(original);
    await expect(closing.physical.close(retained as never)).rejects.toBe(original);
    expect(() => closing.physical.assertSettled(undefined, undefined)).toThrow(/首次close未确认/);
  } finally {
    delete ram.state.closePath;
    delete ram.state.closeFailure;
    await Promise.allSettled(closing.retains);
    // Keep the same RAM resource/owner unknown; never retry its underlying close to satisfy cleanup.
    retained ??= [...closing.handles][0] as typeof retained;
    const held = retained,
      directory = held?.handle;
    if (held !== undefined && directory !== undefined)
      ram.unknown.set(directory, () => {
        expect(directory.closed).toBe(false);
        expect(directory.closeCalls).toBe(1);
        expect(closing.handles.has(held)).toBe(true);
        expect(() => closing.physical.assertSettled(undefined, undefined)).toThrow(
          /首次close未确认/,
        );
      });
  }
  expect(closing.handles.size).toBe(1);
  expect(() => closing.physical.assertSettled(undefined, undefined)).toThrow(/首次close未确认/);
});

it("keeps Source full admission/final checks while raw callbacks borrow only its same private capability", async () => {
  const fixture = await privateFixture();
  await fixture.view.map(fixture.head);
  let sourceFailure: Error | undefined,
    contextFailure: Error | undefined,
    budgetFailure: Error | undefined,
    ownerFailure: Error | undefined,
    fullChecks = 0;
  const original = new Error("Original live Source version changed"),
    owner = new Error("Original query withdrawn");
  const context = {
    worktree: { root: resolve("ram-source-workspace") },
    layout: { sourceRoot: resolve("ram-source-workspace") },
    privateView: fixture.view,
  };
  const objects = {
    index: { proof: { state: "absent" } },
    stages: [],
    sparseOrigins: [],
    sharedIndex: null,
    head: { kind: "unborn" },
    stageGraphSHA256: "a".repeat(64),
    assert() {},
    check: async () => {},
  };
  const selection = {
    entries: [],
    assert() {},
    check: async () => {
      fullChecks++;
      if (sourceFailure) throw sourceFailure;
    },
  };
  let boundAssert!: () => void, boundCheck!: () => Promise<void>;
  ram.ports.git = {
    probe: async () => ({ repository: true }),
    describeContext: async () => context,
    prepareConfigRoots: async () => ({}),
    prepareObjects: async () => objects,
    prepareWorkingSelection: async () => selection,
    assertContext() {
      if (contextFailure) throw contextFailure;
    },
    assertContextCurrent: (value: unknown) => {
      expect(value).toBe(context);
    },
    assertObjectInputs() {},
    assertWorkingSelection() {},
    assertSettled() {},
    finish: async () => {},
  };
  ram.ports.configuration = { capture: async () => {} };
  ram.ports.snapshot = {
    prepareConfigParser: async () => ({}),
    captureGitConfig: async () => ({}),
    verifyGitMetadata: async () => {},
    assertPhysicalSettled: () => fixture.physical.assertSettled(undefined, undefined),
    finish: async () => {
      await Promise.allSettled(fixture.retains);
    },
  };
  ram.ports.execution = {
    settlePreparation: async () => {},
    freeze: async (_context: unknown, current: () => void, check: () => Promise<void>) => {
      boundAssert = current;
      boundCheck = check;
      await check();
      return {};
    },
    finish: async () => {},
    hasActiveWork: false,
  };
  ram.ports.raw = {
    readBytes: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }),
    finish: async () => {},
    hasActiveWork: false,
  };
  const source = new WorkspaceDiffSource({
    manager: {},
    dataDirectory: fixture.directory,
    workspaceRoot: context.worktree.root,
    capture: {
      dir: fixture.directory,
      sourceSnapshotDirectory: async () => fixture.directory,
      comparisonOwner: () => ({}),
    },
    budget: {
      assertCurrent() {
        if (budgetFailure) throw budgetFailure;
      },
    },
    readOwner: { assertSettled() {}, capture: ram.denied },
    scope: {},
    signal: new AbortController().signal,
    excludedRoots: [],
    assertCurrent: () => {
      if (ownerFailure) throw ownerFailure;
    },
  } as unknown as ConstructorParameters<typeof WorkspaceDiffSource>[0]);
  try {
    await source.prepare();
    expect(fullChecks).toBe(1);
    const reader = source.reader();
    sourceFailure = original;
    fixture.capturedFailure(original);
    boundAssert();
    await boundCheck();
    reader.assertCurrent();
    await reader.readBytes({ kind: "object-format" });
    expect(fullChecks).toBe(1);
    await expect(source.check()).rejects.toBe(original);
    expect(fullChecks).toBe(2);
    const liveContext = new Error("Original live context changed after sealed capture");
    contextFailure = liveContext;
    const nextReader = source.reader();
    nextReader.assertCurrent();
    await nextReader.readBytes({ kind: "object-format" });
    expect(() => source.assert()).toThrow(liveContext);
    const expired = new RangeError("Original query budget expired");
    budgetFailure = expired;
    let factoryCause: unknown;
    try {
      source.reader();
    } catch (cause) {
      factoryCause = cause;
    }
    expect(factoryCause).toBe(expired);
    budgetFailure = undefined;
    ownerFailure = owner;
    expect(() => source.reader()).toThrow(owner);
    let cause: unknown;
    try {
      boundAssert();
    } catch (error) {
      cause = error;
    }
    expect(cause).toBe(owner);
  } finally {
    ownerFailure = undefined;
    budgetFailure = undefined;
    await source.close();
    fixture.physical.assertSettled(undefined, undefined);
  }
});
