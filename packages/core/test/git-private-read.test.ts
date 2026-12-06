import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { BigIntStats } from "node:fs";
import type * as FsModule from "node:fs";
import { basename, dirname, join, parse, resolve, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { collectGitInfo } from "../src/ant/git-info.js";
import { GitReadError, openGitRead } from "../src/ant/git-read.js";
import { withGitRead } from "../src/ant/git-read-operation.js";
import { GitReadRepository } from "../src/ant/git-read-repository.js";
import type { GitReadSource } from "../src/ant/git-read-source.js";
import { gitStatus } from "../src/ant/git-tools.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import type * as PlatformModule from "../src/platform.js";

type RamEntry = { directory: boolean; bytes: Buffer; ino: bigint; clock: bigint };
type RamHandle = {
  path: string;
  entry: RamEntry;
  closed: boolean;
  fd: number;
  stat(): Promise<BigIntStats>;
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
  write(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesWritten: number }>;
  writeFile(bytes: Uint8Array | string): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
};
const ports = vi.hoisted(() => ({
  files: new Map<string, RamEntry>(),
  handles: [] as RamHandle[],
  removed: [] as string[],
  writes: [] as string[],
  privacy: [] as string[],
  closeFailure: "",
  nextIno: 1n,
  closes: [] as string[],
  stat: undefined as unknown as (path: string) => BigIntStats,
  realpath: undefined as unknown as (path: string) => string,
  open: undefined as unknown as (path: string, flags: string | number) => Promise<RamHandle>,
  mkdir: undefined as unknown as (path: string) => Promise<void>,
  mkdtemp: undefined as unknown as (prefix: string) => Promise<string>,
  unlink: undefined as unknown as (path: string) => Promise<void>,
  rmdir: undefined as unknown as (path: string) => Promise<void>,
  snapshot: undefined as unknown as () => Awaited<ReturnType<GitReadSource["prepare"]>>,
  spawn: vi.fn(),
  deny: vi.fn((): never => {
    throw new Error("unexpected external IO");
  }),
}));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof FsModule>();
  const canonical = Object.assign((path: string) => ports.realpath(path), {
    native: (path: string) => ports.realpath(path),
  });
  return {
    constants: original.constants,
    realpathSync: canonical,
    lstatSync: (path: string) => ports.stat(path),
    accessSync: () => undefined,
  };
});
vi.mock("node:fs/promises", () => ({
  lstat: (path: string) => Promise.resolve(ports.stat(path)),
  stat: (path: string) => Promise.resolve(ports.stat(path)),
  realpath: (path: string) => Promise.resolve(ports.realpath(path)),
  open: (path: string, flags: string | number) => ports.open(path, flags),
  mkdir: (path: string) => ports.mkdir(path),
  mkdtemp: (prefix: string) => ports.mkdtemp(prefix),
  unlink: (path: string) => ports.unlink(path),
  rmdir: (path: string) => ports.rmdir(path),
  opendir: (path: string) => {
    const entries = [...ports.files].filter(([name]) => dirname(name) === path);
    let position = 0;
    return Promise.resolve({
      read: () => {
        const next = entries[position++];
        return Promise.resolve(
          next === undefined
            ? null
            : {
                name: basename(next[0]),
                isDirectory: () => next[1].directory,
                isFile: () => !next[1].directory,
                isSymbolicLink: () => false,
              },
        );
      },
      close: () => Promise.resolve(),
    });
  },
}));
// B2a replaces B1's RAM layout/config probes with a captured-source input.
// Source capture/conditions are tested in git-private-config and the native fixture;
// Repository, Files, Metadata, ordinary consumers and close ownership stay real here.
vi.mock("../src/ant/git-read-source.js", () => ({
  GitReadSource: class {
    constructor(private readonly deps: { guard: () => void }) {}
    prepare() {
      this.deps.guard();
      return Promise.resolve(ports.snapshot());
    }
    check() {
      this.deps.guard();
      return Promise.resolve();
    }
    close() {
      return Promise.resolve();
    }
  },
}));
vi.mock("node:child_process", () => ({
  spawn: ports.spawn,
  execFile: ports.deny,
  exec: ports.deny,
}));
vi.mock("../src/platform.js", async (importOriginal) => ({
  ...(await importOriginal<typeof PlatformModule>()),
  // OS ACL validation is the sole platform replacement; it never loads native FFI.
  assertPrivateRuntimePath: (path: string) => {
    ports.privacy.push(path);
    return Promise.resolve();
  },
}));

const base = join(parse(process.cwd()).root, "__codant_ram_git_read");
const project = join(base, "project");
const cwd = join(project, "sub");
const gitdir = join(project, ".git");
const data = join(base, "data");
const executable = join(base, process.platform === "win32" ? "git.exe" : "git");
const missing = (): Error => Object.assign(new Error("RAM path missing"), { code: "ENOENT" });

function stat(entry: RamEntry): BigIntStats {
  return {
    dev: 1n,
    ino: entry.ino,
    size: BigInt(entry.bytes.length),
    mtimeNs: entry.clock,
    ctimeNs: entry.clock,
    mode: entry.directory ? 0o40700n : 0o100600n,
    uid: 1n,
    nlink: 1n,
    isFile: () => !entry.directory,
    isDirectory: () => entry.directory,
    isSymbolicLink: () => false,
  } as BigIntStats;
}

function put(path: string, bytes: Uint8Array | string = "", directory = false): RamEntry {
  const value = { directory, bytes: Buffer.from(bytes), ino: ports.nextIno++, clock: 1n };
  ports.files.set(path, value);
  return value;
}

class Child extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly kill = vi.fn(() => true);
  closed = false;
  close(code = 0, output = ""): void {
    if (this.closed) return;
    this.closed = true;
    if (output !== "") this.stdout.emit("data", Buffer.from(output));
    this.stdout.emit("close");
    this.stderr.emit("close");
    this.emit("close", code);
  }
}

const children: Child[] = [];
const context = (signal?: AbortSignal) => ({
  workspaceRoot: cwd,
  dataDirectory: data,
  signal,
  assertCurrent: () => undefined,
});

beforeEach(() => {
  ports.files.clear();
  ports.handles.length = 0;
  ports.removed.length = 0;
  ports.writes.length = 0;
  ports.privacy.length = 0;
  ports.closeFailure = "";
  ports.closes.length = 0;
  ports.nextIno = 1n;
  ports.spawn.mockReset();
  ports.deny.mockClear();
  children.length = 0;
  ports.stat = (path) => {
    const entry = ports.files.get(path);
    if (entry === undefined) throw missing();
    return stat(entry);
  };
  ports.realpath = (path) => (basename(path) === basename(executable) ? executable : resolve(path));
  ports.mkdir = (path) => {
    for (let parent = path; !ports.files.has(parent); parent = dirname(parent)) {
      put(parent, "", true);
      if (parent === dirname(parent)) break;
    }
    return Promise.resolve();
  };
  ports.mkdtemp = async (prefix) => {
    const path = prefix + "owned-" + String(ports.nextIno);
    await ports.mkdir(path);
    return path;
  };
  const remove = (path: string): Promise<void> => {
    if (!path.startsWith(data + sep)) throw new Error("attempted cleanup outside owned RAM data");
    ports.removed.push(path);
    ports.files.delete(path);
    return Promise.resolve();
  };
  ports.unlink = remove;
  ports.rmdir = remove;
  ports.open = (path, flags) => {
    let entry = ports.files.get(path);
    if (flags === "wx+") {
      if (entry !== undefined) throw Object.assign(new Error("RAM exists"), { code: "EEXIST" });
      entry = put(path);
      ports.writes.push(path);
    }
    if (entry === undefined) throw missing();
    const original = entry;
    const handle: RamHandle = {
      path,
      entry: original,
      closed: false,
      fd: ports.handles.length + 10,
      stat: () => Promise.resolve(stat(original)),
      read: (buffer, offset, length, position) => {
        const bytes = original.bytes.subarray(position, position + length);
        buffer.set(bytes, offset);
        return Promise.resolve({ bytesRead: bytes.length });
      },
      write: (buffer, offset, length, position) => {
        if (!path.startsWith(data + sep)) throw new Error("attempted write outside owned RAM data");
        const next = Buffer.alloc(Math.max(original.bytes.length, position + length));
        next.set(original.bytes);
        next.set(buffer.subarray(offset, offset + length), position);
        original.bytes = next;
        original.clock++;
        return Promise.resolve({ bytesWritten: length });
      },
      writeFile: (bytes) => {
        if (!path.startsWith(data + sep)) throw new Error("attempted write outside owned RAM data");
        original.bytes = Buffer.from(bytes);
        original.clock++;
        return Promise.resolve();
      },
      sync: () => Promise.resolve(),
      close: () => {
        ports.closes.push(path);
        if (ports.closeFailure === path) return Promise.reject(new Error("RAM close unconfirmed"));
        handle.closed = true;
        return Promise.resolve();
      },
    };
    ports.handles.push(handle);
    return Promise.resolve(handle);
  };
  for (const path of [parse(base).root, base, project, cwd, gitdir, data]) put(path, "", true);
  put(executable, "RAM trusted Git");
  put(join(gitdir, "HEAD"), "ref: refs/heads/main\n");
  put(join(gitdir, "config"), "[core]\nrepositoryformatversion=0\n");
  const header = Buffer.alloc(12);
  header.write("DIRC");
  header.writeUInt32BE(2, 4);
  put(join(gitdir, "index"), Buffer.concat([header, createHash("sha1").update(header).digest()]));
  ports.snapshot = () => ({
    context: {
      layout: { gitDir: gitdir, commonDir: gitdir },
      worktree: { root: project },
      format: {
        objectFormat: "sha1",
        repositoryFormatVersion: 0,
        refStorage: "files",
        refStoragePayload: null,
        compatObjectFormat: null,
      },
      refRoots: { common: { path: gitdir }, current: { path: gitdir } },
    } as Awaited<ReturnType<GitReadSource["prepare"]>>["context"],
    rows: [],
    excludes: undefined,
    exclude: undefined,
    paths: new Map(),
  });
});

afterEach(() => {
  // Complete only this fixture's RAM streams/handles. No filesystem cleanup is invoked here.
  for (const child of children) child.close();
  ports.closeFailure = "";
  vi.useRealTimers();
  expect(ports.deny).not.toHaveBeenCalled();
});

const repository = (): GitReadRepository =>
  new GitReadRepository({
    cwd,
    dataDirectory: data,
    guard: () => undefined,
    signal: new AbortController().signal,
    budget: new WorkspaceDiffGitBudget(),
  });

type SpawnCall = { args: string[]; env: NodeJS.ProcessEnv; cwd: string; child: Child };
function start(holdStatus = false): SpawnCall[] {
  const calls: SpawnCall[] = [];
  ports.spawn.mockImplementation(
    (_file: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd: string }) => {
      const child = new Child();
      children.push(child);
      calls.push({ args, env: options.env, cwd: options.cwd, child });
      let output: string;
      if (args.includes("--show-toplevel")) output = project + "\n";
      else if (args.includes("--show-prefix")) output = "sub/\n";
      else if (args.includes("status")) output = "## main\0";
      else if (args.includes("get-url")) output = "https://example.test/project\n";
      else throw new Error("unexpected RAM Git command: " + args.join(" "));
      if (!(holdStatus && args.includes("status"))) queueMicrotask(() => child.close(0, output));
      return child;
    },
  );
  return calls;
}

async function until(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < 3000; turn++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("RAM operation did not reach the expected finite checkpoint");
}

describe("WIKI061 B1 ordinary Git private-index ownership", () => {
  // The retired condition-rejection case is replaced by B2a's real ordered graph cases.
  it("keeps private index separate and disables both case-distinct executable filter drivers", async () => {
    const original = ports.files.get(join(gitdir, "index"));
    expect(original).toBeDefined();
    const bytes = Buffer.from(original?.bytes ?? []);
    const snapshot = ports.snapshot();
    ports.snapshot = () => ({
      ...snapshot,
      rows: [
        ["filter.Driver.clean", "fixture-dangerous-command"],
        ["filter.Driver.process", "fixture-other-command"],
        ["filter.driver.required", "true"],
      ].map(([key = "", value = ""], row) => ({
        key,
        value,
        rawKey: Buffer.from(key),
        rawValue: Buffer.from(value),
        origin: join(gitdir, "config"),
        row,
      })),
    });
    const owner = repository();
    try {
      await owner.prepare();
      const env = owner.environment;
      expect(env).toMatchObject({
        GIT_WORK_TREE: project,
      });
      expect(env.GIT_COMMON_DIR).not.toBe(gitdir);
      expect(env.GIT_DIR).not.toBe(gitdir);
      expect(ports.files.get(env.GIT_INDEX_FILE ?? "")?.bytes).toEqual(bytes);
      const config = ports.files.get(join(env.GIT_COMMON_DIR ?? "", "config"))?.bytes.toString();
      for (const name of ["Driver", "driver"]) {
        expect(config).toContain('[filter "' + name + '"]\n\tclean = ""\n');
        expect(config).toContain('[filter "' + name + '"]\n\tprocess = ""\n');
        expect(config).toContain('[filter "' + name + '"]\n\trequired = "false"\n');
      }
      expect(config).not.toContain("fixture-dangerous-command");
      expect(original?.bytes).toEqual(bytes);
      expect(original?.clock).toBe(1n);
    } finally {
      await owner.close();
    }
    expect(owner.hasActiveWork).toBe(false);
    expect(ports.removed.length).toBeGreaterThan(0);
    expect(ports.removed.every((path) => path.startsWith(data + sep))).toBe(true);
  });

  it("retains the original failed FD close and never dispatches cleanup or a replacement close", async () => {
    ports.closeFailure = join(gitdir, "HEAD");
    const readFailure = new Error("RAM original metadata read failure");
    const originalOpen = ports.open;
    ports.open = async (path, flags) => {
      const handle = await originalOpen(path, flags);
      if (path === ports.closeFailure) handle.read = () => Promise.reject(readFailure);
      return handle;
    };
    const owner = repository();
    const failure = await owner.prepare().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors[0]).toBe(readFailure);
    expect((failure as AggregateError).errors[1]).toMatchObject({
      message: "RAM close unconfirmed",
    });
    expect(owner.hasActiveWork).toBe(true);
    ports.closeFailure = "";
    await expect(owner.close()).rejects.toThrow("RAM close unconfirmed");
    expect(ports.closes.filter((path) => path === join(gitdir, "HEAD"))).toHaveLength(1);
    expect(ports.removed).toEqual([]);
    expect(owner.hasActiveWork).toBe(true);
  });

  it("actual status and collectGitInfo consumers finish their private metadata", async () => {
    const calls = start();
    expect(await gitStatus(context())).toMatchObject({ branch: "main", files: [] });
    expect(await collectGitInfo(context())).toMatchObject({ branch: "main", dirtyCount: 0 });
    const business = calls.filter((call) => call.args.includes("status"));
    expect(business).toHaveLength(2);
    for (const call of business) {
      expect(call.cwd).toBe(cwd);
      expect(call.env.GIT_DIR).not.toBe(gitdir);
      expect(call.env.GIT_WORK_TREE).toBe(project);
      expect(ports.files.has(call.env.GIT_DIR ?? "")).toBe(false);
    }
    expect(ports.handles.every((handle) => handle.closed)).toBe(true);
  });

  it("withGitRead preserves business and cleanup failures and transfers the original owner", async () => {
    const calls = start();
    const businessFailure = new Error("RAM business failure");
    const closeFailure = new Error("RAM private cleanup unconfirmed");
    const originalUnlink = ports.unlink;
    ports.unlink = () => Promise.reject(closeFailure);
    const error = await withGitRead(context(), async (op) => {
      await op.read({ kind: "status" });
      throw businessFailure;
    }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(GitReadError);
    const failure = (error as GitReadError).readFailure;
    expect(failure.kind).toBe("unconfirmed");
    expect(failure.cause).toBeInstanceOf(AggregateError);
    expect((failure.cause as AggregateError).errors).toEqual([businessFailure, closeFailure]);
    // Exact empty directories may already have retired before the first file unlink fails.
    expect(ports.removed.every((path) => path.startsWith(data + sep))).toBe(true);
    expect(ports.removed.every((path) => !ports.writes.includes(path))).toBe(true);
    const owned = calls.find((call) => call.args.includes("status"))?.env.GIT_DIR;
    expect(ports.files.has(owned ?? "")).toBe(true);
    expect(ports.files.has(join(owned ?? "", "HEAD"))).toBe(true);
    expect(ports.files.has(join(owned ?? "", "index"))).toBe(true);
    ports.unlink = originalUnlink;
    expect(failure.confirmClose).toBeTypeOf("function");
    await failure.confirmClose?.();
    expect(ports.files.has(owned ?? "")).toBe(false);
    expect(ports.handles.every((handle) => handle.closed)).toBe(true);
  });

  it("abort keeps unknown child/stdio and private files owned until original close confirms", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const calls = start(true),
      controller = new AbortController();
    const op = openGitRead(context(controller.signal));
    const result = op.read({ kind: "status" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await until(() => calls.some((call) => call.args.includes("status")));
    const call = calls.find((item) => item.args.includes("status"));
    expect(call).toBeDefined();
    controller.abort(new Error("RAM user cancellation"));
    await vi.advanceTimersByTimeAsync(2001);
    const error = await result;
    expect(error).toBeInstanceOf(GitReadError);
    expect((error as GitReadError).readFailure.kind).toBe("unconfirmed");
    expect(op.hasActiveWork).toBe(true);
    expect(ports.removed).toEqual([]);
    expect(call?.child.kill).toHaveBeenCalledOnce();
    call?.child.close();
    await op.finish();
    expect(op.hasActiveWork).toBe(false);
    expect(ports.files.has(call?.env.GIT_DIR ?? "")).toBe(false);
  });
});
