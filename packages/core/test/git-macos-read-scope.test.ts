import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { Duplex, PassThrough } from "node:stream";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { GitSandboxRead } from "../src/ant/git-sandbox-read.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import { LinuxNativeCloseError } from "../src/sandbox/linux-network-artifact.js";
import { MacosReadScope } from "../src/sandbox/macos-read-scope.js";
import { prepareMacosGitLaunch } from "../src/sandbox/macos-git-launch.js";
import type { SandboxExecuteOptions, SandboxManager } from "../src/sandbox/manager.js";
import type { SandboxNativeControl } from "../src/sandbox/native-launch.js";
import type { SandboxProcessOwner } from "../src/sandbox/sandbox-process-owner.js";

// Real scope, original FD ownership, launch protocol, reader and byte budget.
// Files, installed artifact and child/Manager IO are RAM only; no Seatbelt/OS claim.
type Entry = { ino: number; directory: boolean; header?: Buffer };
const ports = vi.hoisted(() => ({
  entries: new Map<string, Entry>(),
  fds: new Map<number, Entry>(),
  opened: [] as { path: string; fd: number }[],
  closed: [] as number[],
  failClose: -1,
  failedFds: new Set<number>(),
  nextFd: 100,
  stat: undefined as unknown as (path: string) => Fs.Stats,
  fstat: undefined as unknown as (fd: number) => Fs.Stats,
  open: undefined as unknown as (path: string) => number,
  close: undefined as unknown as (fd: number) => void,
  read: undefined as unknown as (
    fd: number,
    target: Buffer,
    offset: number,
    size: number,
    position: number,
  ) => number,
  artifact: vi.fn<(...args: unknown[]) => unknown>(),
  deny: vi.fn((...args: unknown[]): never => {
    void args;
    throw new Error("Unselected host IO in macOS Git fixture");
  }),
}));
vi.mock("node:fs", async (load) => {
  const original = await load<typeof Fs>();
  const api: Record<string, unknown> = Object.fromEntries(
    Object.keys(original).map((key) => [key, ports.deny]),
  );
  Object.assign(api, {
    constants: original.constants,
    lstatSync: (path: string) => ports.stat(path),
    fstatSync: (fd: number) => ports.fstat(fd),
    openSync: (path: string) => ports.open(path),
    closeSync: (fd: number) => ports.close(fd),
    readSync: (...args: Parameters<typeof ports.read>) => ports.read(...args),
    realpathSync: Object.assign(
      (path: string) => {
        ports.stat(path);
        return path;
      },
      {
        native: (path: string) => {
          ports.stat(path);
          return path;
        },
      },
    ),
  });
  api.default = api;
  return api;
});
vi.mock("node:fs/promises", async (load) => {
  const original = await load<typeof FsPromises>();
  return Object.fromEntries(Object.keys(original).map((key) => [key, ports.deny]));
});
vi.mock("node:child_process", () => ({
  spawn: ports.deny,
  spawnSync: ports.deny,
  exec: ports.deny,
  execSync: ports.deny,
  execFile: ports.deny,
  execFileSync: ports.deny,
  fork: ports.deny,
}));
vi.mock("node:os", () => ({ homedir: () => "/Users/fixture" }));
vi.mock("../src/sandbox/macos-git-artifact.js", () => ({
  openInstalledMacosGit: (...args: unknown[]) => ports.artifact(...args),
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform");
const roots = ["/work", "/private/git", "/repo/objects"];
const selectedGit = "/usr/bin/git";
const realGit = "/Library/Developer/CommandLineTools/usr/bin/git";
const libraries = [
  "/usr/lib",
  "/System/Library/Frameworks",
  "/System/Library/PrivateFrameworks",
  "/System/Library/dyld",
  "/private/var/db/dyld",
  "/Library/Developer/CommandLineTools/usr/lib",
];
const scopes: MacosReadScope[] = [],
  readers: GitSandboxRead[] = [];
const retire: (() => Promise<void>)[] = [];
function fact(entry: Entry): Fs.Stats {
  return {
    dev: 1,
    ino: entry.ino,
    mode: entry.directory ? 0o040555 : 0o100555,
    uid: 0,
    gid: 0,
    nlink: 1,
    size: 16,
    mtimeMs: 1,
    ctimeMs: 1,
    isDirectory: () => entry.directory,
    isFile: () => !entry.directory,
    isSymbolicLink: () => false,
  } as Fs.Stats;
}
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-10-13T00:00:00Z"));
  vi.stubGlobal("fetch", ports.deny);
  ports.entries.clear();
  ports.fds.clear();
  ports.opened.length = 0;
  ports.closed.length = 0;
  ports.failedFds.clear();
  ports.failClose = -1;
  ports.nextFd = 100;
  ports.deny.mockClear();
  ports.artifact.mockReset().mockImplementation(ports.deny);
  const header = Buffer.alloc(16);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(2, 12);
  for (const [index, path] of [...roots, ...libraries, selectedGit, realGit].entries())
    ports.entries.set(path, {
      ino: index + 1,
      directory: path !== selectedGit && path !== realGit,
      header,
    });
  ports.stat = (path) => {
    const entry = ports.entries.get(path);
    if (!entry) throw Object.assign(new Error("RAM path absent"), { code: "ENOENT" });
    return fact(entry);
  };
  ports.fstat = (fd) => {
    const entry = ports.fds.get(fd);
    if (!entry) throw Object.assign(new Error("RAM descriptor closed"), { code: "EBADF" });
    return fact(entry);
  };
  ports.open = (path) => {
    const entry = ports.entries.get(path);
    if (!entry) return ports.deny(path);
    const fd = ports.nextFd++;
    ports.fds.set(fd, entry);
    ports.opened.push({ path, fd });
    return fd;
  };
  ports.close = (fd) => {
    ports.closed.push(fd);
    if (fd === ports.failClose) {
      ports.failedFds.add(fd);
      throw Object.assign(new Error("RAM original close failed"), { code: "EIO" });
    }
    if (!ports.fds.delete(fd)) throw new Error("Unknown RAM close");
  };
  ports.read = (fd, target, offset, size, position) => {
    const header = ports.fds.get(fd)?.header;
    if (!header) return ports.deny("Unknown RAM file read");
    return header.copy(target, offset, position, position + size);
  };
});
afterEach(async () => {
  try {
    const results = await Promise.allSettled(retire.splice(0).map((close) => close()));
    const errors: unknown[] = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    // A RAM fixture supplies original-FD closure evidence; never retry a real numeric FD.
    ports.failClose = -1;
    for (const fd of ports.failedFds) ports.fds.delete(fd);
    const finished = await Promise.allSettled(readers.splice(0).map((reader) => reader.finish()));
    for (const result of finished) if (result.status === "rejected") errors.push(result.reason);
    for (const scope of scopes.splice(0)) {
      try {
        scope.close();
      } catch (cause) {
        errors.push(cause);
      }
    }
    if (errors.length) throw new AggregateError(errors, "RAM owners did not settle");
    expect(ports.fds.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(ports.deny).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (platform) Object.defineProperty(process, "platform", platform);
  }
});
function scope(inputRoots = roots): MacosReadScope {
  const original = new MacosReadScope({
    roots: inputRoots,
    executable: selectedGit,
    environment: { GIT_CONFIG_NOSYSTEM: "1" },
    guard() {},
    deadline: Date.now() + 10_000,
  });
  scopes.push(original);
  return original;
}

class ControlPipe extends Duplex {
  readonly frames: string[] = [];
  readonly pending: (() => void)[] = [];
  readonly closedReceipt = new Promise<void>((resolve) => this.once("close", () => resolve()));
  written!: () => void;
  readonly firstWrite = new Promise<void>((resolve) => {
    this.written = resolve;
  });
  override _read(): void {}
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void): void {
    this.frames.push(chunk.toString("utf8"));
    this.pending.push(callback);
    this.written();
  }
  acknowledge(): void {
    for (const done of this.pending.splice(0)) done();
  }
  receive(line: string): void {
    this.emit("data", Buffer.from(line));
  }
}
function native(original: MacosReadScope) {
  const artifact = { binary: "/trusted/macos-git-helper", assertCurrent: vi.fn(), close: vi.fn() };
  ports.artifact.mockReturnValue(artifact);
  const launch = prepareMacosGitLaunch({
    readScope: original,
    command: [selectedGit, "status"],
    workspaceRoot: "/work",
    cwd: "/work/subdir",
    mode: "read-only",
    tempDir: "/private/tmp",
    dataDirectory: "/private/codant",
    ownerId: "original-owner",
    executionId: "execution",
    env: original.environment,
    readOnlyRoots: roots,
    missingReadOnlyRoots: [],
    writableRoots: [],
  });
  const pipe = new ControlPipe();
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdio: [null, null, null, pipe],
    kill: vi.fn(() => true),
  });
  let allow!: () => void;
  const permission = new Promise<void>((resolve) => {
    allow = resolve;
  });
  const hooks = {
    authorize: vi.fn(() => permission),
    state: vi.fn(),
    fail: vi.fn(),
    output: ports.deny,
    inputComplete: ports.deny,
  };
  const owner: { control?: SandboxNativeControl } = {};
  let childClosed = false;
  const closeChild = () => {
    if (!childClosed) {
      childClosed = true;
      child.emit("close", child.exitCode, child.signalCode);
    }
  };
  retire.push(async () => {
    allow();
    owner.control?.requestStop();
    pipe.acknowledge();
    closeChild();
    pipe.destroy();
    await pipe.closedReceipt;
    try {
      await owner.control?.drain();
    } finally {
      launch.closeArtifact();
    }
  });
  const control = launch.start(child as unknown as ChildProcess, hooks);
  owner.control = control;
  return { launch, control, artifact, pipe, child, hooks, allow, closeChild };
}

it("binds fixed roots and a real CLT Mach-O, rejecting changed commands, broad roots and scripts", () => {
  const inputRoots = [...roots],
    original = scope(inputRoots);
  inputRoots.push("/Users");
  ports.entries.delete("/private/var/db/dyld"); // Optional fixed directory absent.
  original.prepare();
  const args = original.nativeArgs("execution", [selectedGit, "status"], "/work/subdir");
  expect(args[args.indexOf("--executable") + 1]).toBe(realGit);
  expect(args.flatMap((arg, index) => (arg === "--root" ? [args[index + 1]] : []))).toEqual([
    ...roots,
    ...libraries.filter((path) => path !== "/private/var/db/dyld"),
  ]);
  expect(original.environment).toEqual({ GIT_CONFIG_NOSYSTEM: "1", LANG: "C", LC_ALL: "C" });
  expect(() => original.nativeArgs("execution", ["/other/git"], "/work")).toThrow();
  expect(() => original.nativeArgs("execution", [selectedGit], "/work-adjacent")).toThrow();
  for (const root of ["/", "/Users", "/Users/fixture", "/usr"])
    expect(() => scope([root]).prepare()).toThrow();
  const binary = ports.entries.get(realGit);
  if (!binary) throw new Error("Missing RAM Git");
  binary.header = Buffer.from("#!/bin/sh\necho x\n");
  expect(() => scope().prepare()).toThrow(/Mach-O/);
});

it("retains a failed original FD close and never closes a reused numeric descriptor", () => {
  const original = scope();
  original.prepare();
  const fd = ports.opened[0]?.fd;
  if (fd === undefined) throw new Error("Missing RAM original FD");
  ports.failClose = fd;
  let failure: unknown;
  try {
    original.close();
  } catch (cause) {
    failure = cause;
  }
  expect(failure).toBeInstanceOf(LinuxNativeCloseError);
  if (!(failure instanceof LinuxNativeCloseError))
    throw new Error("Expected original closure owner");
  expect(original.hasActiveWork).toBe(true);
  expect(() => failure.confirmClose()).toThrow();
  expect(ports.closed.filter((closed) => closed === fd)).toHaveLength(1);
  ports.fds.set(fd, { ino: 999, directory: true }); // RAM OS evidence of numeric FD reuse.
  failure.confirmClose();
  expect(original.hasActiveWork).toBe(false);
  expect(ports.fds.get(fd)?.ino).toBe(999);
  expect(ports.closed.filter((closed) => closed === fd)).toHaveLength(1);
});

it("treats EXEC as intent, waits for original child/control closure and cancels before late GO", async () => {
  const original = scope();
  original.prepare();
  const run = native(original);
  run.pipe.receive("READY codant-macos-git-read 1.0.0 execution\n");
  expect(run.hooks.state.mock.calls).toEqual([["prepared"]]);
  run.allow();
  await run.pipe.firstWrite;
  expect(run.pipe.frames).toEqual(["GO codant-macos-git-read 1.0.0 execution\n"]);
  // Node may report exit before FD3 delivers the helper's final EXEC bytes.
  run.child.exitCode = 0;
  run.child.emit("exit", 0, null);
  expect(run.hooks.fail).not.toHaveBeenCalled();
  expect(run.hooks.state.mock.calls).toEqual([["prepared"]]);
  run.pipe.receive("EXEC execution\n");
  expect(run.hooks.state.mock.calls).toEqual([["prepared"]]);
  let settled = false;
  const draining = run.control.drain().then(
    () => {
      settled = true;
      return { ok: true };
    },
    (error: unknown) => ({ ok: false, error }),
  );
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(() => run.control.assertTreeSettled()).toThrow();
  run.closeChild();
  run.pipe.acknowledge();
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(() => run.control.assertTreeSettled()).toThrow();
  run.pipe.destroy();
  await run.pipe.closedReceipt;
  expect(await draining).toEqual({ ok: true });
  expect(run.hooks.state.mock.calls).toEqual([["prepared"], ["spawned"], ["target-exit", 0]]);
  expect(() => run.control.assertTreeSettled()).not.toThrow();
  expect(run.hooks.fail).not.toHaveBeenCalled();

  const cancelled = native(original);
  cancelled.pipe.receive("READY codant-macos-git-read 1.0.0 execution\n");
  cancelled.control.requestStop();
  cancelled.allow();
  cancelled.child.signalCode = "SIGKILL";
  cancelled.child.emit("exit", null, "SIGKILL");
  cancelled.closeChild();
  cancelled.pipe.destroy();
  await cancelled.pipe.closedReceipt;
  await cancelled.control.drain();
  expect(cancelled.child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  expect(cancelled.pipe.frames).toEqual([]);
  expect(cancelled.hooks.state.mock.calls).toEqual([["prepared"]]);
});

it("dispatches the macOS reader through its borrowed Manager and shares original raw byte limits", async () => {
  const bytes = Buffer.from("€"),
    budget = new WorkspaceDiffGitBudget();
  budget.consume(4 * 1024 * 1024 - 4);
  const children: { owner: SandboxProcessOwner; close(): void }[] = [];
  const originalManager = {
    assertSettled: vi.fn(),
    dispose: ports.deny,
    drain: async () => {
      await Promise.all(children.map(({ owner }) => owner.drain()));
    },
    execute: vi.fn(async (argv: string | readonly string[], options: SandboxExecuteOptions) => {
      if (
        typeof argv === "string" ||
        !options.ownedProcess ||
        !(options.readScope instanceof MacosReadScope)
      )
        return ports.deny("Mac reader bypassed its original Manager/scope");
      options.beforeSpawn?.();
      options.readScope.nativeArgs("execution", argv, options.cwd ?? "");
      const owner = options.ownedProcess,
        stdout = new PassThrough(),
        stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), { pid: 777, stdin: null, stdout, stderr });
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        stdout.destroy();
        stderr.destroy();
        child.emit("close", 0, null);
      };
      children.push({ owner, close });
      owner.bind(child as unknown as ChildProcess, { stdin: "ignore", stop: close });
      if (children.length === 1) {
        owner.capture("stdout", stdout, bytes.subarray(0, 1));
        owner.capture("stdout", stdout, bytes.subarray(1));
      } else owner.capture("stderr", stderr, Buffer.from("xx"));
      close();
      await owner.drain();
      return {
        output: "presentation only",
        stdout: "not raw",
        stderr: "",
        isError: owner.hasFailure,
        timedOut: false,
        denied: false,
        assemblyFailure: false,
        exitCode: 0,
        outcome: owner.hasFailure ? ("failed" as const) : ("succeeded" as const),
      };
    }),
  };
  retire.push(async () => {
    for (const child of children) child.close();
    await originalManager.drain();
  });
  const original = new GitSandboxRead({
    manager: originalManager as unknown as SandboxManager,
    budget,
    roots,
    executable: selectedGit,
    environment: { GIT_CONFIG_NOSYSTEM: "1" },
    cwd: "/work/subdir",
    guard() {},
  });
  readers.push(original);
  expect((await original.read([selectedGit, "status"])).stdout).toEqual(bytes);
  expect(budget.remainingBytes).toBe(1);
  await expect(original.read([selectedGit, "diff"])).rejects.toMatchObject({
    readFailure: { kind: "unavailable" },
  });
  expect(originalManager.execute.mock.calls.map(([, options]) => options.maxOutputBytes)).toEqual([
    4, 1,
  ]);
  expect(children[1]?.owner.failure).toBeInstanceOf(RangeError);
  expect(children[1]?.owner.snapshot.rawBytes.stderr).toBe(2);
  expect(budget.remainingBytes).toBe(1);
  await original.finish();
  expect(original.hasActiveWork).toBe(false);
});
