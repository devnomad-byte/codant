/** Real freeze/Capture issuers and Execution/Scope/Session/ProcessOwner; only external IO is RAM. */
import type { ChildProcess } from "node:child_process";
import type { BigIntStats, Dir } from "node:fs";
import type * as Fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { EventEmitter, once } from "node:events";
import { basename, dirname, join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { GitReadError } from "../src/ant/git-read.js";
import type { GitRawReadRequest, GitRawRepositoryOwner } from "../src/ant/git-read.js";
import { GitReadFrozen } from "../src/ant/git-read-frozen.js";
import { GitSandboxRead } from "../src/ant/git-sandbox-read.js";
import type { GitRepositoryContext } from "../src/ant/hunt-git-context.js";
import type { HuntGitInvocationOwner, HuntGitReadRequest } from "../src/ant/hunt-git-process.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { WorkspaceDiffCapture } from "../src/ant/workspace-diff-capture.js";
import { WorkspaceDiffExecution } from "../src/ant/workspace-diff-execution.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import type { SandboxedExecResult } from "../src/sandbox/execute.js";
import type { SandboxManager } from "../src/sandbox/manager.js";
import type { SandboxNativeContext } from "../src/sandbox/native-launch.js";
import type { SandboxProcessOwner } from "../src/sandbox/sandbox-process-owner.js";
import type { WindowsGitArtifact } from "../src/sandbox/windows-git-artifact.js";
import { WindowsGitReadScope } from "../src/sandbox/windows-git-read-scope.js";
import type { WindowsGitRequest } from "../src/sandbox/windows-git-read-scope.js";
import type * as Platform from "../src/platform.js";

const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in frozen-session RAM unit");
  }),
  artifact: vi.fn<() => WindowsGitArtifact>(),
  facts: vi.fn<(path: string) => BigIntStats>(),
  canonical: vi.fn<(path: string) => string>(),
  mkdir: vi.fn<(path: string) => Promise<void>>(),
  open: vi.fn<(path: string, flags: string) => Promise<FileHandle>>(),
  opendir: vi.fn<(path: string) => Promise<Dir>>(),
  privacy: vi.fn<(path: string) => Promise<void>>(),
  config: vi.fn<() => string>(),
  fileClose: vi.fn(),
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
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof Fs>()),
  lstatSync: ports.facts,
  realpathSync: Object.assign(ports.canonical, { native: ports.canonical }),
  openSync: ports.denied,
  closeSync: ports.denied,
  readSync: ports.denied,
  readFileSync: ports.denied,
  writeFileSync: ports.denied,
  mkdirSync: ports.denied,
  unlinkSync: ports.denied,
  rmSync: ports.denied,
  statSync: ports.denied,
  accessSync: ports.denied,
}));
vi.mock("node:fs/promises", () => ({
  lstat: async (path: string) => ports.facts(path),
  realpath: async (path: string) => ports.canonical(path),
  mkdir: ports.mkdir,
  open: ports.open,
  opendir: ports.opendir,
  stat: ports.denied,
  mkdtemp: ports.denied,
  readlink: ports.denied,
  readFile: ports.denied,
  writeFile: ports.denied,
  rmdir: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
}));
vi.mock("node:net", () => ({
  connect: ports.denied,
  createConnection: ports.denied,
  createServer: ports.denied,
}));
vi.mock("node:http", () => ({
  request: ports.denied,
  get: ports.denied,
  createServer: ports.denied,
}));
vi.mock("node:https", () => ({
  request: ports.denied,
  get: ports.denied,
  createServer: ports.denied,
}));
vi.mock("../src/platform.js", async (original) => ({
  ...(await original<typeof Platform>()),
  assertPrivateRuntimePath: ports.privacy,
}));
vi.mock("../src/sandbox/windows-git-artifact.js", () => ({
  openInstalledWindowsGit: ports.artifact,
}));
vi.mock("../src/ant/git-read-files.js", () => ({
  GitReadFiles: class {
    hasActiveWork = false;
    constructor(private readonly guard: () => void) {}
    async create() {
      this.guard();
      this.hasActiveWork = true;
      return ports.config();
    }
    async write() {
      this.guard();
    }
    async check() {
      this.guard();
    }
    async close() {
      ports.fileClose();
      this.hasActiveWork = false;
    }
  },
}));

const workspace = resolve("C:/ram/frozen/workspace"),
  privateRoot = resolve("C:/ram/frozen/private"),
  binary = resolve("C:/ram/frozen/install/codant-windows-git-wasi.exe");
const wireSchema = z
  .object({
    seq: z.number().int().positive(),
    message: z
      .object({
        type: z.enum(["prepare", "commit", "stop", "finish"]),
        request: z
          .custom<WindowsGitRequest>((value) => typeof value === "object" && value !== null)
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();
type Wire = z.infer<typeof wireSchema>;
type Entity = { directory: boolean; ino: bigint; version: bigint; bytes: Buffer };
const active: { cleanup(): Promise<void> }[] = [];
const flush = async () => {
  for (let n = 0; n < 8; n++) await new Promise<void>((done) => setImmediate(done));
};
const encode = (value: unknown) => {
  const bytes = Buffer.from(JSON.stringify(value)),
    header = Buffer.alloc(4);
  header.writeUInt32LE(bytes.length);
  return Buffer.concat([header, bytes]);
};

function ramStorage() {
  const entities = new Map<string, Entity>(),
    handles: { closed: boolean }[] = [];
  const named = (path: string): Entity => {
    const entity = entities.get(path);
    if (!entity) throw new Error("Unowned RAM path");
    return entity;
  };
  const add = (path: string, directory: boolean) => {
    if (entities.size >= 48 || entities.has(path))
      throw new Error("RAM entity bound/identity conflict");
    entities.set(path, {
      directory,
      ino: BigInt(entities.size + 1),
      version: 1n,
      bytes: Buffer.alloc(0),
    });
    const parent = entities.get(dirname(path));
    if (parent) parent.version++;
  };
  for (const path of [workspace, privateRoot]) add(path, true);
  ports.facts.mockImplementation((path) => {
    const entity = named(path);
    return {
      dev: 1n,
      ino: entity.ino,
      size: BigInt(entity.bytes.length),
      mtimeNs: entity.version,
      ctimeNs: entity.version,
      nlink: 1n,
      uid: 1n,
      mode: entity.directory ? 0o40700n : 0o100600n,
      isDirectory: () => entity.directory,
      isFile: () => !entity.directory,
      isSymbolicLink: () => false,
    } as BigIntStats;
  });
  ports.canonical.mockImplementation((path) => {
    named(path);
    return path;
  });
  ports.privacy.mockImplementation(async (path) => {
    expect(path === privateRoot || path.startsWith(privateRoot + "\\")).toBe(true);
    named(path);
  });
  ports.mkdir.mockImplementation(async (path) => {
    named(dirname(path));
    add(path, true);
  });
  ports.open.mockImplementation(async (path, flags) => {
    expect(flags).toBe("wx+");
    named(dirname(path));
    add(path, false);
    const entity = named(path),
      state = { closed: false };
    handles.push(state);
    return {
      fd: 1000 + handles.length,
      stat: async () => ports.facts(path),
      sync: async () => {},
      write: async (buffer: Buffer, offset: number, length: number, position: number) => {
        expect(state.closed).toBe(false);
        expect(position).toBe(entity.bytes.length);
        entity.bytes = Buffer.concat([entity.bytes, buffer.subarray(offset, offset + length)]);
        entity.version++;
        return { bytesWritten: length, buffer };
      },
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        expect(state.closed).toBe(false);
        const count = entity.bytes.copy(buffer, offset, position, position + length);
        return { bytesRead: count, buffer };
      },
      close: async () => {
        expect(state.closed).toBe(false);
        state.closed = true;
      },
    } as unknown as FileHandle;
  });
  ports.opendir.mockImplementation(async (path) => {
    expect(named(path).directory).toBe(true);
    const state = { closed: false };
    handles.push(state);
    const names = [...entities.keys()]
      .filter((child) => child !== path && dirname(child) === path)
      .map((child) => basename(child));
    let cursor = 0;
    return {
      read: async () => {
        expect(state.closed).toBe(false);
        const name = names[cursor++];
        return name === undefined ? null : { name: Buffer.from(name) };
      },
      close: async () => {
        expect(state.closed).toBe(false);
        state.closed = true;
      },
    } as unknown as Dir;
  });
  let configs = 0;
  ports.config.mockImplementation(() => {
    const path = join(privateRoot, "config-" + configs++);
    add(path, true);
    return path;
  });
  return { handles };
}

/** The upstream source projection is RAM; freeze itself and both capability issuers are real. */
function sourceContext(): GitRepositoryContext {
  const view = join(privateRoot, "view"),
    worktree = join(view, "worktree"),
    gitDir = join(view, "common");
  return {
    privateView: {
      cwd: worktree,
      worktree,
      gitDir,
      commonDir: gitDir,
      map: ports.denied,
      mapNested: ports.denied,
      mapIgnoreBlob: ports.denied,
      mapSelectionKind: ports.denied,
      mapObject: ports.denied,
      mapObjectStore: ports.denied,
      refreshSharedIndex: ports.denied,
      checkCurrent: ports.denied,
      assertCurrent: ports.denied,
      assert: ports.denied,
      check: ports.denied,
      checkCwd: ports.denied,
    },
    get layout() {
      return ports.denied();
    },
    get format() {
      return ports.denied();
    },
    get version() {
      return ports.denied();
    },
    get worktree() {
      return ports.denied();
    },
    get compatObjectMap() {
      return ports.denied();
    },
    get refRoots() {
      return ports.denied();
    },
    get head() {
      return ports.denied();
    },
    get branch() {
      return ports.denied();
    },
    refClosureComplete: true,
    objectClosureComplete: false,
  };
}

function fixture() {
  const storage = ramStorage(),
    budget = new WorkspaceDiffGitBudget(),
    signal = new AbortController();
  const operations: Promise<unknown>[] = [],
    releases: (() => void)[] = [],
    borrowers: (() => Promise<void>)[] = [],
    nativeFailures: unknown[] = [],
    invocations: HuntGitInvocationOwner[] = [];
  const resource = Promise.withResolvers<undefined>(),
    resourceCause = new Error("Original RAM resource callback is still unconfirmed");
  let resourceHeld = false,
    artifactClosed = false;
  const artifactClose = vi.fn(() => {
    artifactClosed = true;
  });
  ports.artifact.mockReturnValue({
    binary,
    assertCurrent() {
      if (artifactClosed) throw new Error("Original RAM artifact already closed");
    },
    close: artifactClose,
  } as unknown as WindowsGitArtifact);
  const launches: {
    scope: WindowsGitReadScope;
    session: NonNullable<WindowsGitReadScope["invocationSession"]>;
    observer: SandboxProcessOwner;
    sent: Wire[];
    closed: boolean;
    reply: (index: number, stdout?: Buffer, stderr?: Buffer, extraUsage?: number) => Promise<void>;
    close: () => Promise<void>;
  }[] = [];
  const ready: (() => void)[] = [];
  const manager: Pick<SandboxManager, keyof SandboxManager> = {
    workspaceRoot: workspace,
    tempRoot: join(privateRoot, "temp"),
    availability: ports.denied,
    dispose: ports.denied,
    assertSettled() {
      if (launches.some((launch) => !launch.closed) || resourceHeld) throw resourceCause;
    },
    drain: vi.fn(async () => {
      manager.assertSettled();
    }),
    execute(command, options) {
      const scope = options.readScope,
        observer = options.ownedProcess;
      if (!(scope instanceof WindowsGitReadScope) || !observer || typeof command === "string")
        return ports.denied();
      const session = scope.invocationSession;
      if (!session) return ports.denied();
      const done = Promise.withResolvers<SandboxedExecResult>(),
        sent: Wire[] = [];
      let seq = 1;
      const child = Object.assign(new EventEmitter(), {
        pid: 17,
        stdin: new Writable({
          write(raw: Buffer, encoding, callback) {
            void encoding;
            expect(raw.readUInt32LE(0)).toBe(raw.length - 4);
            expect(sent.length).toBeLessThan(32);
            const wire = wireSchema.parse(JSON.parse(raw.subarray(4).toString()));
            sent.push(wire);
            seq = wire.seq;
            callback();
            for (const notify of ready.splice(0)) notify();
          },
        }),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const original = child as unknown as ChildProcess;
      const context: SandboxNativeContext = {
        command,
        readScope: scope,
        workspaceRoot: workspace,
        cwd: options.cwd ?? workspace,
        mode: "read-only",
        tempDir: manager.tempRoot,
        dataDirectory: join(privateRoot, "data"),
        ownerId: "ram-owner",
        executionId: "ram-execution-" + launches.length,
        env: {},
        readOnlyRoots: [],
        missingReadOnlyRoots: [],
        writableRoots: [],
      };
      const launch = session.launch(context, {
        file: binary,
        env: {},
        assertCurrent: () => scope.assertCurrent(),
        close() {},
      });
      observer.bind(original, { stdin: "pipe", framed: true, stop: () => session.stop() });
      const control = launch.start(original, {
        authorize: async () => {},
        state() {},
        inputComplete() {},
        output: (channel, raw) => observer.captureNative(channel, original, raw),
        fail: (cause) => nativeFailures.push(cause),
      });
      const frame = (message: unknown) =>
        child.stdout.write(
          encode({
            version: 1,
            ownerId: context.ownerId,
            executionId: context.executionId,
            seq,
            message,
          }),
        );
      const value = {
        scope,
        session,
        observer,
        sent,
        closed: false,
        async reply(
          index: number,
          stdout: Buffer = Buffer.from("ok"),
          stderr: Buffer = Buffer.alloc(0),
          extraUsage = 0,
        ) {
          const prepare = sent.filter((wire) => wire.message.type === "prepare")[index];
          if (!prepare) throw new Error("Missing original Prepare");
          seq = prepare.seq;
          frame({ type: "prepared" });
          await flush();
          expect(sent.some((wire) => wire.seq === seq && wire.message.type === "commit")).toBe(
            true,
          );
          frame({ type: "spawned", pid: 19 });
          frame({ type: "input-complete" });
          for (const [stream, raw] of [
            ["stdout", stdout],
            ["stderr", stderr],
          ] as const)
            for (let offset = 0; offset < raw.length; offset += 16384)
              frame({
                type: "output",
                stream,
                data: raw.subarray(offset, offset + 16384).toString("base64"),
              });
          frame({ type: "usage", bytes: stdout.length + stderr.length + extraUsage });
          frame({ type: "invocation-done", code: 0 });
          await flush();
        },
        async close() {
          if (value.closed) return;
          expect(sent.some((wire) => ["stop", "finish"].includes(wire.message.type))).toBe(true);
          frame({ type: "target-exit", code: 0 });
          frame({
            type: "tree-settled",
            code: 0,
            active: 0,
            stopped: sent.some((wire) => wire.message.type === "stop"),
          });
          const pipes = [child.stdin, child.stdout, child.stderr],
            closed = pipes.map((pipe) => (pipe.closed ? Promise.resolve() : once(pipe, "close")));
          // Only after original Stop/Finish: drain the finite RAM transport's queued control tail.
          child.stdout.resume();
          child.stderr.resume();
          for (const pipe of pipes) if (!pipe.writableEnded) pipe.end();
          await Promise.all(closed);
          child.emit("close", 0, null);
          await control.drain();
          await observer.drain();
          control.assertTreeSettled();
          observer.assertSettled();
          value.closed = true;
          done.resolve({
            output: "",
            stdout: "",
            stderr: "",
            isError: false,
            timedOut: false,
            denied: false,
            assemblyFailure: false,
            exitCode: 0,
            outcome: "succeeded",
          });
        },
      };
      launches.push(value);
      for (const notify of ready.splice(0)) notify();
      return done.promise;
    },
  };
  vi.stubGlobal("fetch", ports.denied);
  vi.stubEnv("HOME", workspace);
  vi.stubEnv("USERPROFILE", workspace);
  const execution = new WorkspaceDiffExecution({
    manager: manager as SandboxManager,
    workspaceRoot: workspace,
    dataDirectory: join(privateRoot, "data"),
    preparationRoots: [join(privateRoot, "preparation-only")],
    signal: signal.signal,
    budget,
    guard() {},
  });
  const capture = new WorkspaceDiffCapture({
    workspaceRoot: workspace,
    parentDirectory: privateRoot,
    scope: {},
    readOwner: new ToolReadOwner(),
    signal: new AbortController().signal,
    excludedRoots: [],
    assertCurrent() {},
  });
  let repository: GitRawRepositoryOwner | undefined;
  const track = <T>(pending: Promise<T>): Promise<T> => {
    operations.push(pending);
    void pending.catch(() => undefined);
    return pending;
  };
  const f = {
    storage,
    budget,
    signal,
    execution,
    capture,
    launches,
    manager,
    invocations,
    artifactClose,
    nativeFailures,
    resourceCause,
    track,
    request(root = workspace): HuntGitReadRequest {
      return {
        executable: binary,
        root,
        prefix: [],
        args: ["ls-files", "-z"],
        env: { HOME: workspace },
        signal: signal.signal,
        guard: () => budget.assertCurrent(),
        progress() {},
        register: ports.denied,
        registerInvocation: (owner) => invocations.push(owner),
        getRemaining: () => budget.remainingBytes,
        consumeBytes: (bytes) => budget.consume(bytes),
        getDeadline: () => budget.deadline,
        recordProgressFailure(cause) {
          throw cause;
        },
        rawConfigOutput: true,
      };
    },
    gate() {
      const gate = Promise.withResolvers<undefined>();
      releases.push(() => gate.resolve(undefined));
      return gate;
    },
    async next(launch: number, invocation: number, operation: Promise<unknown>) {
      let ended = false;
      void operation
        .finally(() => {
          ended = true;
          for (const notify of ready.splice(0)) notify();
        })
        .catch(() => undefined);
      const waiting = (async () => {
        while (
          !ended &&
          !launches[launch]?.sent.filter((wire) => wire.message.type === "prepare")[invocation]
        )
          await new Promise<void>((done) => ready.push(done));
        const found = launches[launch];
        if (!found || !found.sent.filter((wire) => wire.message.type === "prepare")[invocation])
          throw new Error("Missing original RAM Prepare");
        return found;
      })();
      return Promise.race([
        waiting,
        operation.then(() => {
          throw new Error("Invocation ended before original Prepare");
        }),
      ]);
    },
    async freeze() {
      const left = await capture.bytes(Buffer.from("left\n")),
        right = await capture.bytes(Buffer.from("right\n")),
        pair = await capture.comparison(left, right),
        comparison = capture.comparisonOwner();
      const pending = track(
        execution.freeze(
          sourceContext(),
          () => {},
          async () => {},
          comparison,
        ),
      );
      await flush();
      for (const launch of launches) if (!launch.closed) await launch.close();
      repository = await pending;
      return {
        repository,
        pair,
        comparison,
        port: repository.windowsReadExecution as NonNullable<
          GitRawRepositoryOwner["windowsReadExecution"]
        >,
      };
    },
    closeWith(close: () => Promise<void>) {
      borrowers.push(close);
    },
    borrow(
      owner: GitRawRepositoryOwner,
      consumeOutput?: (channel: "stdout" | "stderr", raw: Buffer) => Promise<void>,
    ) {
      const reader = new GitSandboxRead({
        manager: manager as SandboxManager,
        roots: owner.readRoots,
        executable: binary,
        environment: owner.environment,
        cwd: owner.cwd,
        guard: () => owner.assert(),
        budget,
        signal: signal.signal,
        windowsReadExecution: owner.windowsReadExecution as NonNullable<
          GitRawRepositoryOwner["windowsReadExecution"]
        >,
        windowsRepository: owner,
        ...(consumeOutput ? { consumeOutput } : {}),
      });
      borrowers.push(() => reader.finish());
      return reader;
    },
    holdResource() {
      resourceHeld = true;
      void resource.promise.then(() => {
        resourceHeld = false;
      });
    },
    async releaseResource() {
      resource.resolve(undefined);
      await resource.promise;
    },
    async cleanup() {
      for (const release of releases) release();
      await f.releaseResource();
      for (const launch of launches)
        if (!launch.closed) {
          if (!launch.sent.some((wire) => ["finish", "stop"].includes(wire.message.type)))
            launch.session.stop();
          await launch.close();
        }
      await Promise.allSettled(operations);
      for (const close of borrowers) await close();
      await execution.finish();
      await capture.close();
      expect(execution.hasActiveWork).toBe(false);
      expect(capture.hasActiveWork).toBe(false);
      expect(storage.handles.every((handle) => handle.closed)).toBe(true);
      expect(launches.every((launch) => launch.closed)).toBe(true);
      for (const launch of launches) launch.observer.assertSettled();
      expect(artifactClose).toHaveBeenCalledTimes(1);
    },
  };
  active.push(f);
  return f;
}

afterEach(async () => {
  const failures: unknown[] = [];
  try {
    for (const f of active)
      try {
        await f.cleanup();
      } catch (cause) {
        failures.push(cause);
      }
    expect(ports.denied).not.toHaveBeenCalled();
    if (failures.length) throw new AggregateError(failures, "Original frozen RAM cleanup failed");
  } finally {
    active.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const port of Object.values(ports)) port.mockReset();
  }
});

describe.skipIf(process.platform !== "win32")("one query frozen Session ownership", () => {
  it("retires preparation, retains the first frozen Scope, and awaits each original guard/usage/async accept on one launch", async () => {
    const f = fixture(),
      preparation = f.track(f.execution.run(f.request())),
      prep = await f.next(0, 0, preparation);
    await prep.reply(0);
    await preparation;
    const { repository, port } = await f.freeze();
    expect(prep.closed).toBe(true);
    expect(f.launches).toHaveLength(1);
    const gate = f.gate(),
      entered = f.gate(),
      accepted: Buffer[] = [],
      request = f.request(repository.cwd);
    let firstDeadline = f.budget.deadline - 100;
    request.getDeadline = () => firstDeadline;
    request.accept = async (raw) => {
      accepted.push(Buffer.from(raw));
      f.budget.consume(raw.length);
      entered.resolve(undefined);
      await gate.promise;
    };
    const guard = vi.spyOn(request, "guard"),
      before = f.budget.remainingBytes,
      first = f.track(f.execution.run(request)),
      frozen = await f.next(1, 0, first),
      scopeClose = vi.spyOn(frozen.scope, "close");
    let delivered = false;
    void first.then(
      () => {
        delivered = true;
      },
      () => {},
    );
    const stdout = Buffer.alloc(70 * 1024, 97),
      stderr = Buffer.from("err");
    await frozen.reply(0, stdout, stderr, 7);
    await Promise.race([
      entered.promise,
      first.then(() => {
        throw new Error("Original accept callback never entered");
      }),
    ]);
    expect(delivered).toBe(false);
    expect(f.invocations.at(-1)?.completed).toBe(false);
    expect(() => f.manager.assertSettled()).toThrow(f.resourceCause);
    gate.resolve(undefined);
    await first;
    expect(Buffer.concat(accepted)).toEqual(stdout);
    expect(f.budget.remainingBytes).toBe(before - stdout.length - stderr.length - 7);
    expect(guard.mock.calls.length).toBeGreaterThan(1);
    expect(f.invocations.at(-1)?.completed).toBe(true);
    expect(scopeClose).not.toHaveBeenCalled();
    firstDeadline = Date.now() - 1;
    const now = f.budget.deadline - 50;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      frozen.scope.assertCurrent();
      expect(frozen.scope.remainingMs).toBe(f.budget.deadline - now);
      expect(frozen.scope.remainingMs).toBe(50);
    } finally {
      clock.mockRestore();
    }
    const second = f.track(f.execution.run(f.request(repository.cwd)));
    await f.next(1, 1, second);
    await frozen.reply(1);
    await second;
    expect(f.launches).toHaveLength(2);
    expect(frozen.session).not.toBe(prep.session);
    expect(
      frozen.sent.filter((wire) => wire.message.type === "prepare").map((wire) => wire.seq),
    ).toEqual([1, 2]);
    for (const wire of frozen.sent.filter((wire) => wire.message.type === "prepare"))
      expect(wire.message.request?.repositories.every((item) => item.frozen)).toBe(true);
    expect(frozen.session.deadline).toBe(f.budget.deadline);
    expect(f.artifactClose).not.toHaveBeenCalled();
    const finish = port.finish();
    expect(port.finish()).toBe(finish);
    await flush();
    expect(scopeClose).not.toHaveBeenCalled();
    await frozen.close();
    await finish;
    expect(scopeClose).toHaveBeenCalledTimes(1);
  });

  it("shares the real freeze/Capture capability across inventory, raw and compare without admitting foreign identity or permanent comparison roots", async () => {
    const f = fixture(),
      { repository, pair, comparison, port } = await f.freeze(),
      context = { manager: f.manager as SandboxManager, budget: f.budget };
    const inventory = f.track(f.execution.run(f.request(repository.cwd))),
      launch = await f.next(0, 0, inventory);
    await launch.reply(0);
    await inventory;
    const before = launch.sent.length;
    expect(() => port.runFrozen({ ...repository }, f.request(repository.cwd), context)).toThrow(
      "同原owner",
    );
    expect(() =>
      port.runFrozen(repository, f.request(repository.cwd), {
        ...context,
        manager: { ...f.manager } as SandboxManager,
      }),
    ).toThrow("同原owner");
    expect(() =>
      port.runFrozen(repository, f.request(repository.cwd), {
        ...context,
        budget: new WorkspaceDiffGitBudget(),
      }),
    ).toThrow("同原owner");
    expect(() =>
      port.runFrozen(repository, f.request(comparison.cwd), {
        ...context,
        comparison: { owner: comparison, pair: { ...pair } },
      }),
    ).toThrow("同capture已签发");
    expect(() =>
      port.runFrozen(repository, f.request(comparison.cwd), {
        ...context,
        comparison: { owner: f.capture.comparisonOwner(), pair },
      }),
    ).toThrow("同原payload");
    expect(launch.sent).toHaveLength(before);
    const raw = new GitReadFrozen({
      context: {
        workspaceRoot: workspace,
        assertCurrent: () => repository.assert(),
        sandbox: () => f.manager as SandboxManager,
        rawRepository: repository,
        privateComparison: comparison,
        workspaceDiffBudget: f.budget,
        signal: f.signal.signal,
      },
      budget: f.budget,
      executable: binary,
      prefix: [],
      check: () => repository.assert(),
      setWorking() {},
    });
    f.closeWith(() => raw.finish());
    const run = async (request: GitRawReadRequest, index: number) => {
      const args = await raw.arguments(
        request,
        () => new GitReadError("invalid", { kind: "unavailable", cause: undefined }),
      );
      const operation = f.track(
        raw.run(args.command, args.args, () => repository.assert(), true, args.comparison, request),
      );
      await f.next(0, index, operation);
      await launch.reply(index);
      await operation;
    };
    await run({ kind: "object", oid: "1".repeat(40), view: "blob" }, 1);
    await run({ kind: "raw-compare", pair }, 2);
    await run({ kind: "object", oid: "1".repeat(40), view: "type" }, 3);
    await raw.finish();
    const requests = launch.sent
      .filter((wire) => wire.message.type === "prepare")
      .map((wire) => wire.message.request as WindowsGitRequest);
    expect(f.launches).toHaveLength(1);
    expect(requests.map((request) => request.command[1])).toEqual([
      "ls-files",
      "--no-replace-objects",
      "--no-replace-objects",
      "--no-replace-objects",
    ]);
    expect(requests[2]?.repositories[0]?.readRoots).toContain(comparison.cwd.replaceAll("\\", "/"));
    for (const index of [0, 1, 3])
      expect(requests[index]?.repositories[0]?.readRoots).not.toContain(
        comparison.cwd.replaceAll("\\", "/"),
      );
    expect(repository.readRoots).not.toContain(comparison.cwd);
    expect(repository.readRoots).not.toContain(join(privateRoot, "preparation-only"));
    expect(repository.readRoots).not.toContain(privateRoot);
    const borrower = f.borrow(repository);
    await borrower.finish();
    expect(borrower.hasActiveWork).toBe(false);
    expect(() => f.manager.assertSettled()).toThrow(f.resourceCause);
    expect(launch.sent.some((wire) => wire.message.type === "finish")).toBe(false);
    const finish = f.execution.finish();
    await flush();
    await launch.close();
    await finish;
  });

  it("waits borrowed accepted IO, stops on the original cancellation and retains unknown owners/cause until their real late resource callback", async () => {
    const f = fixture(),
      { repository, port } = await f.freeze(),
      gate = f.gate(),
      entered = f.gate(),
      cancelled = new Error("Original RAM query cancellation");
    const borrower = f.borrow(repository, async (channel, raw) => {
      void channel;
      f.budget.consume(raw.length);
      entered.resolve(undefined);
      await gate.promise;
    });
    const read = f.track(borrower.read([binary, "cat-file", "blob", "1".repeat(40)])),
      launch = await f.next(0, 0, read);
    await launch.reply(0);
    await Promise.race([
      entered.promise,
      read.then(() => {
        throw new Error("Original borrowed accept callback never entered");
      }),
    ]);
    const borrowedClose = f.track(borrower.finish());
    let borrowedClosed = false;
    void borrowedClose.then(
      () => {
        borrowedClosed = true;
      },
      () => {},
    );
    await flush();
    expect(borrowedClosed).toBe(false);
    expect(launch.sent.some((wire) => ["finish", "stop"].includes(wire.message.type))).toBe(false);
    f.holdResource();
    f.signal.abort(cancelled);
    gate.resolve(undefined);
    await flush();
    expect(launch.sent.some((wire) => wire.message.type === "stop")).toBe(true);
    await launch.close();
    const result = await Promise.allSettled([read, borrowedClose]);
    const rejected = result[0];
    if (!rejected || rejected.status !== "rejected" || !(rejected.reason instanceof GitReadError))
      throw new Error("Original shared unconfirmed read missing");
    const failure = rejected.reason;
    expect(failure.readFailure.kind).toBe("unconfirmed");
    expect(launch.observer.failure).toBe(cancelled);
    expect(borrower.hasActiveWork).toBe(true);
    expect(port.hasActiveWork).toBe(true);
    expect(f.artifactClose).not.toHaveBeenCalled();
    expect(() =>
      port.runFrozen(repository, f.request(repository.cwd), {
        manager: f.manager as SandboxManager,
        budget: f.budget,
      }),
    ).toThrow();
    const originalCause = failure.cause,
      confirm = failure.readFailure.confirmClose;
    if (!confirm) throw new Error("Original confirmClose missing");
    await expect(confirm()).rejects.toBe(f.resourceCause);
    await f.releaseResource();
    const clock = vi.spyOn(Date, "now").mockReturnValue(f.budget.deadline);
    try {
      await confirm();
    } finally {
      clock.mockRestore();
    }
    expect(borrower.hasActiveWork).toBe(false);
    expect(port.hasActiveWork).toBe(false);
    expect(failure.cause).toBe(originalCause);
    expect(launch.observer.failure).toBe(cancelled);
    expect(f.artifactClose).toHaveBeenCalledTimes(1);
  });
});
