import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { GitSandboxRead } from "../src/ant/git-sandbox-read.js";
import { GitReadError } from "../src/ant/git-read.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import { LinuxReadScope } from "../src/sandbox/linux-read-scope.js";
import { LinuxNativeCloseError } from "../src/sandbox/linux-network-artifact.js";
import { prepareLinuxNativeLaunch } from "../src/sandbox/linux-native-launch.js";
import type { SandboxManager, SandboxExecuteOptions } from "../src/sandbox/manager.js";
import type { SandboxProcessOwner } from "../src/sandbox/sandbox-process-owner.js";
import type { SandboxedExecResult } from "../src/sandbox/execute.js";

// Scope, original FD owner, GitSandboxRead, byte budget and ProcessOwner are real.
// Only filesystem/process IO and the borrowed external Manager are RAM ports.
// No native launch, Git source capture, OS isolation or Worker wiring is claimed here.
type Entry = { ino: number; directory: boolean; mode: number };
const ports = vi.hoisted(() => ({
  entries: new Map<string, Entry>(),
  fds: new Map<number, Entry>(),
  opened: [] as { path: string; fd: number; flags: number }[],
  closed: [] as number[],
  failedFds: new Set<number>(),
  failClose: -1,
  nextFd: 100,
  stat: undefined as unknown as (path: string) => Fs.Stats,
  fstat: undefined as unknown as (fd: number) => Fs.Stats,
  open: undefined as unknown as (path: string, flags: number) => number,
  close: undefined as unknown as (fd: number) => void,
  canonical: undefined as unknown as (path: string) => string,
  help: vi.fn<(...args: unknown[]) => unknown>(),
  helper: vi.fn<(...args: unknown[]) => { fd: number; close(): void }>(),
  deny: vi.fn((...args: unknown[]): never => {
    void args;
    throw new Error("Unselected host IO");
  }),
}));
vi.mock("node:fs", async (load) => {
  const original = await load<typeof Fs>();
  const api: Record<string, unknown> = Object.fromEntries(
    Object.keys(original).map((name) => [name, ports.deny]),
  );
  Object.assign(api, {
    constants: original.constants,
    lstatSync: (path: string) => ports.stat(path),
    fstatSync: (fd: number) => ports.fstat(fd),
    openSync: (path: string, flags: number) => ports.open(path, flags),
    closeSync: (fd: number) => ports.close(fd),
    realpathSync: Object.assign((path: string) => ports.canonical(path), {
      native: (path: string) => ports.canonical(path),
    }),
  });
  api.default = api;
  return api;
});
vi.mock("node:fs/promises", async (load) => {
  const original = await load<typeof FsPromises>();
  return Object.fromEntries(Object.keys(original).map((name) => [name, ports.deny]));
});
vi.mock("node:child_process", () => ({
  spawn: ports.deny,
  spawnSync: (...args: unknown[]) => ports.help(...args),
  exec: ports.deny,
  execSync: ports.deny,
  execFile: ports.deny,
  execFileSync: ports.deny,
  fork: ports.deny,
}));
vi.mock("../src/sandbox/linux-network.js", () => ({
  openInstalledLinuxNetwork: (...args: unknown[]) => ports.helper(...args),
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform");
const scopes: LinuxReadScope[] = [];
const readers: GitSandboxRead[] = [];
const managers: ReturnType<typeof managerPort>[] = [];
const roots = ["/work", "/private/git", "/repo/objects"];
const executable = "/opt/trusted-git";
function stat(entry: Entry, link = false): Fs.Stats {
  return {
    dev: 1,
    ino: entry.ino,
    mode: entry.mode,
    uid: 0,
    gid: 1000,
    nlink: 1,
    isDirectory: () => entry.directory,
    isFile: () => !entry.directory,
    isSymbolicLink: () => link,
  } as Fs.Stats;
}
const badFd = () => Object.assign(new Error("RAM FD closed"), { code: "EBADF" });
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux" });
  ports.entries.clear();
  ports.fds.clear();
  ports.opened.length = 0;
  ports.closed.length = 0;
  ports.failedFds.clear();
  ports.failClose = -1;
  ports.nextFd = 100;
  ports.deny.mockClear();
  ports.help.mockReset().mockImplementation(ports.deny);
  ports.helper.mockReset().mockImplementation(ports.deny);
  for (const [index, path] of ["/usr/lib", "/etc/ld.so.cache", ...roots, executable].entries())
    ports.entries.set(path, {
      ino: index + 1,
      directory: path !== "/etc/ld.so.cache" && path !== executable,
      mode: path === "/etc/ld.so.cache" ? 0o100444 : path === executable ? 0o100555 : 0o040555,
    });
  ports.canonical = (path) => (path === "/lib" ? "/usr/lib" : path);
  ports.stat = (path) => {
    const entry = ports.entries.get(ports.canonical(path));
    if (!entry) {
      if (path === "/lib64" || path === "/usr/lib64")
        throw Object.assign(new Error("Optional RAM library absent"), { code: "ENOENT" });
      return ports.deny(path);
    }
    return stat(entry, path === "/lib");
  };
  ports.fstat = (fd) => {
    const entry = ports.fds.get(fd);
    if (!entry) throw badFd();
    return stat(entry);
  };
  ports.open = (path, flags) => {
    const entry = ports.entries.get(path);
    if (!entry) return ports.deny(path);
    const fd = ports.nextFd++;
    ports.fds.set(fd, entry);
    ports.opened.push({ path, fd, flags });
    return fd;
  };
  ports.close = (fd) => {
    ports.closed.push(fd);
    if (fd === ports.failClose) {
      ports.failedFds.add(fd);
      throw Object.assign(new Error("RAM original close failed"), { code: "EIO" });
    }
    if (!ports.fds.delete(fd)) throw badFd();
  };
});
afterEach(async () => {
  // Only RAM instances: retire pending fake children before asking the real owners to drain.
  try {
    for (const manager of managers.splice(0)) manager.release();
    ports.failClose = -1;
    for (const fd of ports.failedFds) ports.fds.delete(fd);
    const results = await Promise.allSettled(readers.splice(0).map((reader) => reader.finish()));
    const errors = results
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason as unknown);
    for (const scope of scopes.splice(0)) {
      try {
        scope.close();
      } catch (cause) {
        errors.push(cause);
      }
    }
    if (errors.length) throw new AggregateError(errors, "RAM fixture owners did not retire");
    expect(ports.fds.size).toBe(0);
    expect(ports.deny).not.toHaveBeenCalled();
  } finally {
    if (platform) Object.defineProperty(process, "platform", platform);
  }
});
function scope(inputRoots = roots): LinuxReadScope {
  const original = new LinuxReadScope({
    roots: inputRoots,
    executable,
    environment: { GIT_CONFIG_NOSYSTEM: "1" },
    guard() {},
    deadline: Date.now() + 10_000,
  });
  scopes.push(original);
  return original;
}
type Plan = { stdout?: Buffer[]; stderr?: Buffer[]; unknown?: boolean };
function managerPort(plans: Plan[]) {
  const children: { owner: SandboxProcessOwner; close: () => void }[] = [];
  let blocked = false;
  const original = {
    assertSettled: vi.fn(() => {
      if (blocked) throw new Error("RAM original tree unconfirmed");
    }),
    drain: vi.fn(async () => {
      if (blocked) throw new Error("RAM original tree drain unconfirmed");
      await Promise.all(children.map(({ owner }) => owner.drain()));
    }),
    dispose: ports.deny,
    execute: vi.fn(
      async (
        argv: string | readonly string[],
        options: SandboxExecuteOptions,
      ): Promise<SandboxedExecResult> => {
        const plan = plans.shift();
        if (!plan || typeof argv === "string" || !options.ownedProcess || !options.readScope)
          return ports.deny("unexpected manager dispatch");
        options.beforeSpawn?.();
        options.readScope.bwrapArgs(argv, options.cwd ?? "");
        const owner = options.ownedProcess;
        const stdout = new PassThrough(),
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
        for (const raw of plan.stdout ?? []) owner.capture("stdout", stdout, raw);
        for (const raw of plan.stderr ?? []) owner.capture("stderr", stderr, raw);
        if (plan.unknown) blocked = true;
        else {
          close();
          await owner.drain();
        }
        return {
          // Presentation strings deliberately differ from the real byte source.
          output: "truncated presentation",
          stdout: "not raw",
          stderr: "",
          isError: owner.hasFailure,
          timedOut: false,
          denied: false,
          assemblyFailure: false,
          exitCode: 0,
          outcome: plan.unknown ? "unknown" : owner.hasFailure ? "failed" : "succeeded",
        };
      },
    ),
  };
  const result = {
    original,
    children,
    manager: original as unknown as SandboxManager,
    release() {
      blocked = false;
      for (const child of children) child.close();
    },
  };
  managers.push(result);
  return result;
}
function reader(manager: SandboxManager, budget = new WorkspaceDiffGitBudget()) {
  const original = new GitSandboxRead({
    manager,
    budget,
    roots,
    executable,
    environment: { GIT_CONFIG_NOSYSTEM: "1" },
    cwd: "/work/subdir",
    guard() {},
  });
  readers.push(original);
  return original;
}

it("binds only the frozen read domain through independent FD slots and private namespace argv", () => {
  const mutableRoots = [...roots],
    original = scope(mutableRoots);
  mutableRoots.push("/home");
  original.prepare();
  const args = original.bwrapArgs([executable, "status", "--porcelain=v1"], "/work/subdir");
  const mounts = args.flatMap((arg, index) =>
    arg === "--ro-bind-fd" ? [[Number(args[index + 1]), args[index + 2]]] : [],
  );
  expect(mounts).toEqual(ports.opened.map(({ path }, index) => [6 + index, path]));
  expect(mounts.map(([, path]) => path)).toEqual([
    "/usr/lib",
    "/etc/ld.so.cache",
    ...roots,
    executable,
  ]);
  expect(original.fileDescriptors).toEqual(ports.opened.map(({ fd }) => fd));
  expect(args.join(" ")).toContain("--tmpfs /dev/shm");
  expect(args.join(" ")).toContain("--symlink /usr/lib /lib");
  expect(args).toContain("--unshare-net");
  expect(args).not.toContain("--ro-bind");
  expect(args).not.toContain("--bind");
  expect(args).not.toContain("--preserve-fds");
  expect(original.environment).toMatchObject({ LANG: "C", LC_ALL: "C" });
  expect(() => original.bwrapArgs(["/other/git"], "/work")).toThrow();
  expect(() => original.bwrapArgs([executable], "/work-adjacent")).toThrow();
  const count = ports.opened.length;
  expect(() => scope(["/"]).prepare()).toThrow();
  expect(ports.opened).toHaveLength(count);
});

it("retains the original failed FD close without re-closing its numeric replacement", () => {
  const original = scope();
  original.prepare();
  const fd = original.fileDescriptors[0];
  if (fd === undefined) throw new Error("RAM original FD missing");
  ports.failClose = fd;
  let failure: unknown;
  try {
    original.close();
  } catch (cause) {
    failure = cause;
  }
  expect(failure).toBeInstanceOf(LinuxNativeCloseError);
  if (!(failure instanceof LinuxNativeCloseError)) throw new Error("Expected retained close");
  expect(original.hasActiveWork).toBe(true);
  expect(() => failure.confirmClose()).toThrow();
  expect(ports.closed.filter((item) => item === fd)).toHaveLength(1);
  ports.fds.delete(fd); // RAM proof of the original close; no actual OS descriptor is involved.
  failure.confirmClose();
  expect(original.hasActiveWork).toBe(false);
  expect(ports.closed.filter((item) => item === fd)).toHaveLength(1);
});

it("counts original raw bytes across reads and rejects overflow without using truncated presentation", async () => {
  const bytes = Buffer.from("€"),
    budget = new WorkspaceDiffGitBudget();
  budget.consume(4 * 1024 * 1024 - 4); // Earlier preparation uses this same operation budget.
  const external = managerPort([
    { stdout: [bytes.subarray(0, 1), bytes.subarray(1)] },
    { stderr: [Buffer.from("xx")] },
  ]);
  const original = reader(external.manager, budget);
  const result = await original.read([executable, "status"]);
  expect(result.stdout).toEqual(bytes);
  expect(budget.remainingBytes).toBe(1);
  await expect(original.read([executable, "diff"])).rejects.toMatchObject({
    readFailure: { kind: "unavailable" },
  });
  expect(external.original.execute.mock.calls.map(([, options]) => options.maxOutputBytes)).toEqual(
    [4, 1],
  );
  expect(external.children[1]?.owner.failure).toBeInstanceOf(RangeError);
  expect(external.children[1]?.owner.snapshot.rawBytes.stderr).toBe(2);
  expect(budget.remainingBytes).toBe(1);
  await original.finish();
  expect(original.hasActiveWork).toBe(false);
});

it("retains unknown process and mount owners until finish and never treats a source error as clean", async () => {
  const external = managerPort([{ unknown: true }]),
    original = reader(external.manager);
  let failure: unknown;
  try {
    await original.read([executable, "status"]);
  } catch (cause) {
    failure = cause;
  }
  expect(failure).toBeInstanceOf(GitReadError);
  if (!(failure instanceof GitReadError)) throw new Error("Expected original Git failure");
  expect(failure.readFailure.kind).toBe("unconfirmed");
  expect(original.hasActiveWork).toBe(true);
  expect(ports.closed).toEqual([]);
  await expect(original.finish()).rejects.toThrow("unconfirmed");
  await expect(original.read([executable, "status"])).rejects.toThrow();
  expect(external.original.execute).toHaveBeenCalledTimes(1);
  expect(external.children[0]?.owner.snapshot.childClosed).toBe(false);
  external.release();
  if (!failure.readFailure.confirmClose) throw new Error("Original confirmation missing");
  await failure.readFailure.confirmClose();
  expect(original.hasActiveWork).toBe(false);
  expect(external.children[0]?.owner.snapshot.pipes).toEqual({ stdout: true, stderr: true });
  const warning = managerPort([
    { stderr: [Buffer.from("error: alternate object directory is unavailable\n")] },
  ]);
  await expect(reader(warning.manager).read([executable, "status"])).rejects.toMatchObject({
    readFailure: { kind: "unavailable", cause: { message: "Git对象来源读取失败" } },
  });
  expect(ports.deny).not.toHaveBeenCalled(); // Includes spawn/native and borrowed Manager.dispose.
});

it("checks fixed help through the original bwrap FD and refuses unsupported mounts before a target launch", () => {
  const original = scope();
  original.prepare();
  ports.entries.set("/", { ino: 50, directory: true, mode: 0o040555 });
  ports.entries.set("/trusted-bwrap", { ino: 51, directory: false, mode: 0o100555 });
  const closeHelper = vi.fn();
  ports.helper.mockReturnValue({ fd: 500, close: closeHelper });
  ports.help.mockReturnValue({ status: 0, stdout: Buffer.from("  --ro-bind SRC DEST\n") });
  const args = original.bwrapArgs([executable, "status"], "/work");
  let failure: unknown;
  try {
    prepareLinuxNativeLaunch(
      {
        readScope: original,
        command: [executable, "status"],
        workspaceRoot: "/work",
        cwd: "/work",
        mode: "read-only",
        tempDir: "/private/tmp",
        dataDirectory: "/private",
        ownerId: "owner",
        executionId: "execution",
        env: original.environment,
        readOnlyRoots: roots,
        missingReadOnlyRoots: [],
        writableRoots: [],
      },
      "/trusted-bwrap",
      args,
      [],
    );
  } catch (cause) {
    failure = cause;
  }
  expect(failure).toBeInstanceOf(LinuxNativeCloseError);
  if (!(failure instanceof LinuxNativeCloseError))
    throw new Error("Expected unsupported mount failure");
  expect(failure.errors).toEqual([
    expect.objectContaining({ message: expect.stringContaining("无宿主回退") }),
  ]);
  const bwrapFd = ports.opened.find(({ path }) => path === "/trusted-bwrap")?.fd;
  expect(bwrapFd).toBeDefined();
  expect(ports.help).toHaveBeenCalledExactlyOnceWith("/proc/self/fd/3", ["--help"], {
    stdio: ["ignore", "pipe", "pipe", bwrapFd],
    env: { LANG: "C", LC_ALL: "C" },
    shell: false,
    windowsHide: true,
    timeout: expect.any(Number),
    maxBuffer: 65536,
  });
  const options = ports.help.mock.calls[0]?.[2] as { timeout: number };
  expect(options.timeout).toBeGreaterThan(0);
  expect(options.timeout).toBeLessThanOrEqual(1000);
  expect(closeHelper).toHaveBeenCalledTimes(1);
  expect(ports.closed).toEqual([bwrapFd]);
  expect(original.hasActiveWork).toBe(true); // Caller still owns its mount FDs until finish.
  expect(ports.deny).not.toHaveBeenCalled();
});
