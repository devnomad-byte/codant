/** Actual Capture/IO/Storage/Compare/blob reader; filesystem, privacy and Git are finite RAM ports. */
import { createHash } from "node:crypto";
import type * as Fs from "node:fs";
import type { BigIntStats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ToolReadFailure, ToolReadOwner } from "../src/ant/tool-read.js";
import { WorkspaceDiffCapture } from "../src/ant/workspace-diff-capture.js";
import { compareWorkspaceDiffPayloads } from "../src/ant/workspace-diff-compare.js";
import { readWorkspaceDiffBlob } from "../src/ant/workspace-diff-records.js";
import type { WorkspaceDiffReader } from "../src/ant/workspace-diff-records.js";
import type { GitRawReadRequest } from "../src/ant/git-read.js";

const ports = vi.hoisted(() => ({
  deny: vi.fn((): never => {
    throw new Error("External IO forbidden in private-domain RAM unit");
  }),
  stat: vi.fn<(path: string) => BigIntStats>(),
  canonical: vi.fn<(path: string) => string>(),
  mkdir: vi.fn<(path: string) => Promise<void>>(),
  open: vi.fn<(path: string, flags: string | number) => Promise<unknown>>(),
  opendir: vi.fn<(path: string) => Promise<unknown>>(),
  privacy: vi.fn<() => Promise<void>>(),
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof Fs>()),
  lstatSync: ports.stat,
  realpathSync: Object.assign(ports.canonical, { native: ports.canonical }),
  openSync: ports.deny,
  closeSync: ports.deny,
  readSync: ports.deny,
  readFileSync: ports.deny,
  writeFileSync: ports.deny,
  mkdirSync: ports.deny,
  rmSync: ports.deny,
  unlinkSync: ports.deny,
}));
vi.mock("node:fs/promises", () => ({
  lstat: async (path: string) => ports.stat(path),
  stat: async (path: string) => ports.stat(path),
  realpath: async (path: string) => ports.canonical(path),
  mkdir: ports.mkdir,
  open: ports.open,
  opendir: ports.opendir,
  readlink: ports.deny,
  readFile: ports.deny,
  writeFile: ports.deny,
  mkdtemp: ports.deny,
  unlink: ports.deny,
  rm: ports.deny,
  rmdir: ports.deny,
}));
vi.mock("../src/platform.js", () => ({
  assertPrivateRuntimePath: ports.privacy,
  filesystemPathKey: (path: string) => path.replaceAll("\\", "/").toLowerCase(),
}));
vi.mock("node:child_process", () => ({
  spawn: ports.deny,
  spawnSync: ports.deny,
  exec: ports.deny,
  execSync: ports.deny,
  execFile: ports.deny,
  execFileSync: ports.deny,
  fork: ports.deny,
}));
vi.mock("node:net", () => ({
  connect: ports.deny,
  createConnection: ports.deny,
  createServer: ports.deny,
}));
vi.mock("node:http", () => ({ request: ports.deny, get: ports.deny, createServer: ports.deny }));
vi.mock("node:https", () => ({ request: ports.deny, get: ports.deny, createServer: ports.deny }));

interface RamNode {
  directory: boolean;
  bytes: Buffer;
  dev: bigint;
  ino: bigint;
  mode: bigint;
  uid: bigint;
  nlink: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}
interface RamHandle {
  closed: boolean;
  closeCalls: number;
  failure?: unknown;
}
const owned: { capture: WorkspaceDiffCapture; unknown: boolean; handles: RamHandle[] }[] = [];
beforeEach(() => {
  ports.deny.mockClear();
  ports.privacy.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", ports.deny);
});
afterEach(async () => {
  try {
    for (const owner of owned) {
      if (owner.unknown) {
        await expect(owner.capture.close()).rejects.toBeInstanceOf(AggregateError);
        expect(owner.capture.hasActiveWork).toBe(true);
        expect(owner.handles.filter((handle) => !handle.closed)).toHaveLength(1);
      } else {
        await owner.capture.close();
        expect(owner.capture.hasActiveWork).toBe(false);
        expect(owner.handles.every((handle) => handle.closed)).toBe(true);
      }
    }
    expect(ports.deny).not.toHaveBeenCalled();
  } finally {
    owned.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

function fixture() {
  const workspace = resolve("C:/ram/private-domain/workspace"),
    parent = resolve("C:/ram/private-domain/data/run");
  const nodes = new Map<string, RamNode>(),
    handles: RamHandle[] = [],
    reads: string[] = [];
  let next = 1n,
    clock = 1n,
    fd = 20;
  let failNextFileClose: unknown;
  const add = (path: string, directory: boolean, bytes = Buffer.alloc(0)): RamNode => {
    const node: RamNode = {
      directory,
      bytes: Buffer.from(bytes),
      dev: 1n,
      ino: next++,
      mode: directory ? 0o40700n : 0o100600n,
      uid: 1n,
      nlink: 1n,
      mtimeNs: clock++,
      ctimeNs: clock++,
    };
    nodes.set(path, node);
    const container = nodes.get(dirname(path));
    if (container) {
      container.mtimeNs = clock++;
      container.ctimeNs = clock++;
    }
    return node;
  };
  const node = (path: string): RamNode => {
    const found = nodes.get(path);
    if (!found) throw Object.assign(new Error("RAM ENOENT"), { code: "ENOENT" });
    return found;
  };
  const stat = (path: string): BigIntStats => {
    reads.push(path);
    const value = node(path);
    return {
      ...value,
      size: BigInt(value.bytes.length),
      isDirectory: () => value.directory,
      isFile: () => !value.directory,
      isSymbolicLink: () => false,
    } as unknown as BigIntStats;
  };
  const originalClose = (record: RamHandle) => {
    let first: Promise<void> | undefined;
    return (): Promise<void> => {
      record.closeCalls++;
      return (first ??=
        record.failure === undefined
          ? Promise.resolve().then(() => {
              record.closed = true;
            })
          : Promise.reject(record.failure));
    };
  };
  add(workspace, true);
  add(parent, true);
  add(join(workspace, "live.txt"), false, Buffer.from("captured live\n"));
  ports.stat.mockImplementation(stat);
  ports.canonical.mockImplementation((path) => {
    node(path);
    return path;
  });
  ports.mkdir.mockImplementation(async (path) => {
    if (nodes.has(path)) throw Error("RAM EEXIST");
    add(path, true);
  });
  ports.open.mockImplementation(async (path, flags) => {
    if (flags === "wx+") {
      if (nodes.has(path)) throw Error("RAM EEXIST");
      add(path, false);
    }
    const value = node(path);
    if (value.directory) throw Error("RAM directory open");
    const record: RamHandle = { closed: false, closeCalls: 0 };
    if (failNextFileClose !== undefined) {
      record.failure = failNextFileClose;
      failNextFileClose = undefined;
    }
    handles.push(record);
    return {
      fd: fd++,
      stat: async () => stat(path),
      sync: async () => {},
      close: originalClose(record),
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        reads.push(path);
        const bytesRead = Math.max(0, Math.min(length, value.bytes.length - position));
        value.bytes.copy(buffer, offset, position, position + bytesRead);
        return { bytesRead, buffer };
      },
      write: async (buffer: Buffer, offset: number, length: number, position: number) => {
        const bytes = Buffer.alloc(Math.max(value.bytes.length, position + length));
        value.bytes.copy(bytes);
        buffer.copy(bytes, position, offset, offset + length);
        value.bytes = bytes;
        value.mtimeNs = clock++;
        value.ctimeNs = clock++;
        return { bytesWritten: length, buffer };
      },
    };
  });
  ports.opendir.mockImplementation(async (path) => {
    const value = node(path);
    if (!value.directory) throw Error("RAM not directory");
    const entries = [...nodes.keys()]
      .filter((key) => dirname(key) === path)
      .map((key) => Buffer.from(key.slice(path.length + 1)));
    const record: RamHandle = { closed: false, closeCalls: 0 };
    handles.push(record);
    return { read: async () => entries.shift() ?? null, close: originalClose(record) };
  });
  const readOwner = new ToolReadOwner(),
    scope = {},
    signal = new AbortController().signal;
  const capture = new WorkspaceDiffCapture({
    workspaceRoot: workspace,
    parentDirectory: parent,
    excludedRoots: [],
    signal,
    readOwner,
    scope,
    assertCurrent() {},
  });
  const owner = { capture, handles, unknown: false };
  owned.push(owner);
  return {
    capture,
    readOwner,
    scope,
    workspace,
    nodes,
    handles,
    reads,
    node,
    add,
    owner,
    failClose(cause: unknown) {
      failNextFileClose = cause;
    },
  };
}

describe("DDD30 frozen capture private domain", () => {
  it("real pair and Compare check private bytes only; full source verification still rejects live changes", async () => {
    const f = fixture();
    const source = await f.capture.sourceEntry("live.txt");
    if (source.kind !== "file") throw Error("RAM original file capture missing");
    const right = await f.capture.bytes(Buffer.from("different\n"));
    await f.capture.verifySources();
    const full = vi.spyOn(f.capture, "verifySources");
    const originalLive = f.node(join(f.workspace, "live.txt"));
    originalLive.mtimeNs++;
    f.reads.length = 0;
    const reader: WorkspaceDiffReader = {
      assertCurrent() {},
      async readBytes(request) {
        if (request.kind !== "raw-compare") throw Error("Only original pair read expected");
        await f.capture.comparisonOwner().check(request.pair);
        return {
          stdout: Buffer.from("original RAM patch\n"),
          stderr: Buffer.alloc(0),
          exitCode: 1,
        };
      },
    };
    const result = await compareWorkspaceDiffPayloads(reader, f.capture, source.payload, right);
    expect(result.patch.body).toBe("original RAM patch\n");
    expect(result.equal).toBe(false);
    expect(full).not.toHaveBeenCalled();
    expect(f.reads).not.toContain(join(f.workspace, "live.txt"));
    await expect(f.capture.verifySources()).rejects.toThrow("工作区版本变化");
    expect(full).toHaveBeenCalledTimes(1);
    await expect(f.capture.bytes(Buffer.from("late"))).rejects.toThrow("进入比较");
  });

  it("same issued pair rejects namespace, bytes, owner/nlink changes and retains the original failed FD close", async () => {
    const f = fixture(),
      left = await f.capture.bytes(Buffer.from("left")),
      right = await f.capture.bytes(Buffer.from("right"));
    const pair = await f.capture.comparison(left, right),
      owner = f.capture.comparisonOwner();
    expect(() => owner.assert(Object.freeze({ ...pair }))).toThrow("同capture");
    const leftPath = await f.capture.payloadPath(left),
      value = f.node(leftPath);
    value.nlink = 2n;
    expect(() => owner.assert(pair)).toThrow("nlink");
    value.nlink = 1n;
    value.uid = 2n;
    await expect(owner.check(pair)).rejects.toThrow("完整字节版本");
    value.uid = 1n;
    const originalBytes = value.bytes;
    value.bytes = Buffer.from("evil"); // Equal length/facts still require the complete original SHA.
    await expect(owner.check(pair)).rejects.toThrow("摘要变化");
    value.bytes = originalBytes;
    const extraPath = join(f.capture.dir, "unexpected");
    const root = f.node(f.capture.dir),
      oldTime = { mtimeNs: root.mtimeNs, ctimeNs: root.ctimeNs };
    f.add(extraPath, false);
    Object.assign(root, oldTime); // Complete names must not rely only on directory version facts.
    await expect(owner.check(pair)).rejects.toThrow("名称集合");
    f.nodes.delete(extraPath);
    const closeCause = new Error("RAM original payload close failure");
    f.failClose(closeCause);
    f.owner.unknown = true;
    let failure: unknown;
    try {
      await owner.check(pair);
    } catch (cause) {
      failure = cause;
    }
    expect(failure).toBeInstanceOf(ToolReadFailure);
    expect(((failure as ToolReadFailure).cause as ToolReadFailure).cause).toBe(closeCause);
    expect((failure as ToolReadFailure).confirmClose).toBeTypeOf("function");
    expect(f.readOwner.hasActiveWork).toBe(true);
    expect(f.capture.hasActiveWork).toBe(true);
    const retained = f.handles.filter((handle) => !handle.closed);
    expect(retained).toHaveLength(1);
    await expect((failure as ToolReadFailure).confirmClose?.()).rejects.toBeInstanceOf(
      AggregateError,
    );
    expect(retained[0]?.closeCalls).toBe(1);
    expect(() => owner.assert(pair)).toThrow(ToolReadFailure);
  });

  it("blob reads only size and native typed body, rejecting size, native type, length and requested-OID failures", async () => {
    const bytes = Buffer.from("exact raw blob\n"),
      oid = createHash("sha1")
        .update("blob " + bytes.length + "\0")
        .update(bytes)
        .digest("hex");
    const requests: GitRawReadRequest[] = [];
    let size = bytes.length,
      body = bytes,
      exitCode = 0;
    const reader: WorkspaceDiffReader = {
      assertCurrent() {},
      async readBytes(request) {
        requests.push(request);
        if (request.kind !== "object" || (request.view !== "size" && request.view !== "blob"))
          throw Error("Unexpected blob command; independent type lookup forbidden");
        return {
          stdout: request.view === "size" ? Buffer.from(size + "\n") : body,
          stderr: exitCode === 0 ? Buffer.alloc(0) : Buffer.from("RAM typed blob rejected"),
          exitCode: request.view === "blob" ? exitCode : 0,
        };
      },
    };
    expect((await readWorkspaceDiffBlob(reader, oid, "sha1", bytes.length)).bytes).toEqual(bytes);
    expect(
      requests.map((request) => (request.kind === "object" ? request.view : request.kind)),
    ).toEqual(["size", "blob"]);
    requests.length = 0;
    size = bytes.length + 1;
    await expect(readWorkspaceDiffBlob(reader, oid, "sha1", bytes.length)).rejects.toThrow(
      RangeError,
    );
    expect(requests).toHaveLength(1);
    size = bytes.length;
    exitCode = 128;
    await expect(readWorkspaceDiffBlob(reader, oid, "sha1", bytes.length)).rejects.toMatchObject({
      code: "object",
    });
    exitCode = 0;
    body = bytes.subarray(1);
    await expect(readWorkspaceDiffBlob(reader, oid, "sha1", bytes.length)).rejects.toThrow(
      "实际对象ID",
    );
    body = bytes;
    const tagOid = createHash("sha1")
      .update("tag " + bytes.length + "\0")
      .update(bytes)
      .digest("hex");
    await expect(readWorkspaceDiffBlob(reader, tagOid, "sha1", bytes.length)).rejects.toThrow(
      "实际对象ID",
    );
    expect(requests.every((request) => request.kind === "object" && request.view !== "type")).toBe(
      true,
    );
  });
});
