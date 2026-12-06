import type { BigIntStats, Dir } from "node:fs";
import type * as NativeFS from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SessionFileSuggestions } from "../src/ant/session-file-suggestions.js";
import type { SessionFileSuggestionSource } from "../src/ant/session-file-suggestions.js";
import { SessionOperations } from "../src/ant/session-operations.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { WorkspaceDiffCapture } from "../src/ant/workspace-diff-capture.js";
import type * as Platform from "../src/platform.js";

const ports = vi.hoisted(() => ({
  lstat: vi.fn(),
  stat: vi.fn(),
  realpath: vi.fn(),
  opendir: vi.fn(),
  mkdir: vi.fn(),
  open: vi.fn(),
  readlink: vi.fn(() => {
    throw new Error("No link content IO is admitted");
  }),
  privatePath: vi.fn(),
  sync: vi.fn(() => {
    throw new Error("No synchronous IO is admitted");
  }),
}));
vi.mock("node:fs/promises", () => ports);
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof NativeFS>()),
  lstatSync: ports.sync,
  realpathSync: ports.sync,
}));
vi.mock("../src/platform.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Platform>()),
  assertPrivateRuntimePath: ports.privatePath,
}));

type Shape = "node" | "bun" | "view";
type Entity = {
  kind: "file" | "directory" | "symlink";
  ino: number;
  version: bigint;
  bytes: Buffer;
};
type HandleState = { closed: boolean; closes: number; reads: number; writes: number };
type Fixture = {
  root: string;
  parent: string;
  scope: object;
  reads: ToolReadOwner;
  entities: Map<string, Entity>;
  listings: Map<string, unknown[]>;
  dirs: HandleState[];
  files: HandleState[];
  statPaths: string[];
  failures: unknown[];
  suggestions: SessionFileSuggestions;
  operations: SessionOperations;
  source: SessionFileSuggestionSource;
  captures: WorkspaceDiffCapture[];
  afterRead?: () => void;
  add(path: string, kind: Entity["kind"]): void;
  capture(): WorkspaceDiffCapture;
};
const fixtures: Fixture[] = [];

function info(entity: Entity): BigIntStats {
  return {
    dev: 1n,
    ino: BigInt(entity.ino),
    size: BigInt(entity.bytes.length),
    mtimeNs: entity.version,
    ctimeNs: entity.version,
    uid: 1n,
    nlink: 1n,
    mode:
      entity.kind === "directory" ? 0o40700n : entity.kind === "symlink" ? 0o120777n : 0o100600n,
    isDirectory: () => entity.kind === "directory",
    isFile: () => entity.kind === "file",
    isSymbolicLink: () => entity.kind === "symlink",
  } as unknown as BigIntStats; // Exact metadata/type ports, with no native ACL claim.
}

function rawName(name: string, shape: Shape, entity: Entity): unknown {
  const bytes = Buffer.from(name);
  if (shape === "node")
    return {
      name: bytes,
      isFile: () => entity.kind === "file",
      isDirectory: () => entity.kind === "directory",
      isSymbolicLink: () => entity.kind === "symlink",
    };
  if (shape === "bun") return bytes;
  const storage = new Uint8Array(bytes.length + 2);
  storage[0] = 0xff;
  storage.set(bytes, 1);
  storage[storage.length - 1] = 0xff;
  return storage.subarray(1, -1);
}

function fixture(shape: Shape): Fixture {
  const root = resolve("/daily-bytes-ram/workspace"),
    parent = resolve("/daily-bytes-ram/private");
  const entities = new Map<string, Entity>();
  const listings = new Map<string, unknown[]>();
  const dirs: HandleState[] = [],
    files: HandleState[] = [],
    statPaths: string[] = [];
  const failures: unknown[] = [];
  const signal = new AbortController().signal,
    scope = {};
  const reads = new ToolReadOwner();
  const operations = new SessionOperations(signal, (error) => failures.push(error));
  const source: SessionFileSuggestionSource = {
    sessionId: "daily-bytes-session",
    workspaceRoot: root,
    scope,
    owner: {},
    signal,
    excludedRoots: [join(root, "host-private")],
    assertCurrent: () => {},
  };
  const suggestions = new SessionFileSuggestions(operations, reads, signal);
  const captures: WorkspaceDiffCapture[] = [];
  const add = (path: string, kind: Entity["kind"]): void => {
    if (entities.size >= 64 || entities.has(path))
      throw new Error("RAM entity bound/identity conflict");
    entities.set(path, { kind, ino: entities.size + 1, version: 1n, bytes: Buffer.alloc(0) });
  };
  add(root, "directory");
  add(parent, "directory");
  const result: Fixture = {
    root,
    parent,
    scope,
    reads,
    entities,
    listings,
    dirs,
    files,
    statPaths,
    failures,
    suggestions,
    operations,
    source,
    captures,
    add,
    capture: () => {
      const capture = new WorkspaceDiffCapture({
        workspaceRoot: root,
        parentDirectory: parent,
        scope,
        readOwner: reads,
        signal,
        excludedRoots: source.excludedRoots,
        assertCurrent: source.assertCurrent,
      });
      captures.push(capture);
      return capture;
    },
  };
  fixtures.push(result);
  const named = (path: string): Entity => {
    const entity = entities.get(path);
    if (entity === undefined) throw new Error("Unowned RAM entity");
    return entity;
  };
  ports.lstat.mockImplementation(async (path: string) => {
    if (statPaths.length >= 2000) throw new Error("RAM metadata bound exceeded");
    statPaths.push(path);
    return info(named(path));
  });
  ports.stat.mockImplementation(async (path: string) => {
    if (path !== root) throw new Error("Only original RAM root stat is admitted");
    return info(named(path));
  });
  ports.realpath.mockImplementation(async (path: string) => {
    if (named(path).kind === "symlink") throw new Error("RAM link following is forbidden");
    return path;
  });
  ports.mkdir.mockImplementation(async (path: string, options: unknown) => {
    if (!path.startsWith(parent + "/") && !path.startsWith(parent + "\\"))
      throw new Error("RAM private creation escaped");
    expect(options).toEqual({ mode: 0o700 });
    named(dirname(path));
    add(path, "directory");
  });
  ports.privatePath.mockImplementation(async (path: string, metadata: BigIntStats, fd?: number) => {
    const entity = named(path);
    if (path !== parent && !path.startsWith(parent + "/") && !path.startsWith(parent + "\\"))
      throw new Error("RAM private checker escaped");
    expect(metadata.ino).toBe(BigInt(entity.ino));
    if (fd !== undefined) expect(files.some((_file, index) => fd === 1000 + index)).toBe(true);
  });
  ports.opendir.mockImplementation(async (path: string, options: unknown) => {
    if (named(path).kind !== "directory" || dirs.length >= 4) throw new Error("RAM Dir bound/type");
    expect(options).toEqual({ encoding: "buffer", bufferSize: 1, recursive: false });
    const items =
      listings.get(path) ??
      [...entities.entries()]
        .filter(([child]) => child !== path && dirname(child) === path)
        .map(([child, entity]) => rawName(basename(child), shape, entity));
    const original = [...items];
    const state: HandleState = { closed: false, closes: 0, reads: 0, writes: 0 };
    dirs.push(state);
    return {
      async read() {
        if (state.closed || state.reads >= 64) throw new Error("RAM original Dir read bound");
        const value = original[state.reads++] ?? null;
        result.afterRead?.();
        return value;
      },
      async close() {
        if (state.closed) throw new Error("RAM original Dir closed twice");
        state.closes++;
        state.closed = true;
      },
    } as unknown as Dir;
  });
  ports.open.mockImplementation(async (path: string, flags: string, mode: number) => {
    if (files.length >= 1 || dirname(dirname(path)) !== captures[0]?.dir)
      throw new Error("Unowned RAM opaque file");
    expect(flags).toBe("wx+");
    expect(mode).toBe(0o600);
    named(dirname(path));
    add(path, "file");
    const entity = named(path),
      fd = 1000 + files.length;
    const state: HandleState = { closed: false, closes: 0, reads: 0, writes: 0 };
    files.push(state);
    const current = (): void => {
      if (state.closed) throw new Error("Original RAM FD already closed");
    };
    return {
      fd,
      async stat() {
        current();
        return info(entity);
      },
      async write(buffer: Buffer, offset: number, length: number, position: number) {
        current();
        if (++state.writes > 2 || length > 1024 || position !== 0)
          throw new Error("RAM write bound");
        entity.bytes = Buffer.from(buffer.subarray(offset, offset + length));
        entity.version++;
        return { bytesWritten: length, buffer };
      },
      async read(buffer: Buffer, offset: number, length: number, position: number) {
        current();
        if (++state.reads > 2 || length > 1024 || position !== 0) throw new Error("RAM read bound");
        const bytesRead = entity.bytes.copy(buffer, offset, position, position + length);
        return { bytesRead, buffer };
      },
      async sync() {
        current();
      },
      async close() {
        current();
        state.closes++;
        state.closed = true;
      },
    } as unknown as FileHandle;
  });
  return result;
}

afterEach(async () => {
  for (const current of fixtures) {
    await current.suggestions.releaseSession(current.source.sessionId, current.source.owner);
    expect(await current.suggestions.drain()).toEqual([]);
    await current.operations.drain();
    for (const capture of current.captures) {
      await capture.close();
      expect(capture.hasActiveWork).toBe(false);
    }
    expect(await current.reads.drain()).toEqual([]);
    current.reads.assertSettled(current.scope);
    expect(current.suggestions.hasActiveWork).toBe(false);
    expect(current.operations.active).toBe(0);
    expect(current.reads.hasActiveWork).toBe(false);
    expect(
      [...current.dirs, ...current.files].every((handle) => handle.closed && handle.closes === 1),
    ).toBe(true);
    expect(current.failures).toEqual([]);
  }
  expect(ports.readlink).not.toHaveBeenCalled();
  expect(ports.sync).not.toHaveBeenCalled();
  fixtures.length = 0;
  for (const port of [
    ports.lstat,
    ports.stat,
    ports.realpath,
    ports.opendir,
    ports.mkdir,
    ports.open,
    ports.privatePath,
  ])
    port.mockReset();
});

describe("DDD30 original directory byte consumers", () => {
  it("keeps visible types, exclusions and original query pagination across Node, Bun and subviews", async () => {
    for (const shape of ["node", "bun", "view"] as const) {
      const current = fixture(shape);
      const names = [
        "中文 空格😀.txt",
        "target",
        ...Array.from({ length: 32 }, (_value, index) => `file-${index}.txt`),
      ];
      for (const name of names) current.add(join(current.root, name), "file");
      for (const name of ["src", "node_modules", ".git", "host-private"])
        current.add(join(current.root, name), "directory");
      current.add(join(current.root, "shortcut"), "symlink");
      current.add(join(current.root, "src", "deep.txt"), "file");
      const first = await current.suggestions.query(current.source, { query: "", revision: 1 });
      expect(first.items).toHaveLength(32);
      expect(first.complete).toBe(false);
      expect(first.nextCursor).toBeDefined();
      const cursor = first.nextCursor;
      if (cursor === undefined) throw new Error("Original suggestion cursor not issued");
      const next = await current.suggestions.query(current.source, {
        query: "",
        revision: 1,
        cursor,
      });
      expect(next.queryId).toBe(first.queryId);
      expect(next.revision).toBe(1);
      expect(next.visitedEntries).toBeGreaterThan(first.visitedEntries);
      expect(next.accountedPathBytes).toBeGreaterThan(first.accountedPathBytes);
      expect(next.complete).toBe(true);
      expect(next.reasons).toEqual([]);
      expect(next.nextCursor).toBeUndefined();
      const all = [...first.items, ...next.items];
      expect(all).toContainEqual({ path: names[0], kind: "file" });
      expect(all).toContainEqual({ path: "target", kind: "file" });
      expect(all).toContainEqual({ path: "src", kind: "directory" });
      expect(all).toContainEqual({ path: "src/deep.txt", kind: "file" });
      expect(all).toContainEqual({ path: "shortcut", kind: "symlink" });
      expect(all).toHaveLength(37);
      expect(all.some((item) => [".git", "node_modules", "host-private"].includes(item.path))).toBe(
        false,
      );
      expect(current.statPaths).not.toContain(join(current.root, "host-private"));
      expect(current.statPaths).not.toContain(join(current.root, ".git"));
      expect(current.dirs).toHaveLength(2);
    }
  });

  it("keeps malformed names partial and rejects a changed original root after Dir read", async () => {
    for (const item of [Buffer.from([0xc3, 0x28]), "bad.txt", {}, Buffer.alloc(4097, 65)]) {
      const current = fixture("bun");
      current.listings.set(current.root, [item]);
      const page = await current.suggestions.query(current.source, { query: "", revision: 2 });
      expect(page.items).toEqual([]);
      expect(page.complete).toBe(false);
      expect(page.reasons).toEqual(["path_unrepresentable"]);
      expect(page.nextCursor).toBeUndefined();
      expect(current.dirs).toEqual([{ closed: true, closes: 1, reads: 2, writes: 0 }]);
    }
    const changed = fixture("bun");
    changed.add(join(changed.root, "file.txt"), "file");
    changed.afterRead = () => {
      const original = changed.entities.get(changed.root);
      if (original === undefined) throw new Error("Original RAM root not registered");
      changed.entities.set(changed.root, { ...original, ino: original.ino + 100 });
      delete changed.afterRead;
    };
    await expect(
      changed.suggestions.query(changed.source, { query: "", revision: 2 }),
    ).rejects.toThrow("原会话根实体已变化");
    expect(changed.dirs).toEqual([{ closed: true, closes: 1, reads: 1, writes: 0 }]);
  });

  it("verifies original opaque payload names and rejects fresh set or source version changes", async () => {
    for (const shape of ["node", "bun", "view"] as const) {
      const current = fixture(shape),
        capture = current.capture();
      const payload = await capture.bytes(Buffer.from("same bytes"));
      expect(payload.bytes).toBe(10);
      await capture.verifySources();
      expect(capture.capturedBytes).toBe(10);
      expect(capture.hasActiveWork).toBe(false);
      expect(current.dirs).toHaveLength(2);
      expect(current.files[0]?.closes).toBe(1);
    }
    for (const change of [
      "added",
      "missing",
      "repeat",
      "non-ascii",
      "unknown",
      "version",
    ] as const) {
      const current = fixture("bun"),
        capture = current.capture();
      await capture.bytes(Buffer.from("same bytes"));
      const payloadRoot = join(capture.dir, "payloads");
      if (change === "version") {
        const original = current.entities.get(current.root);
        if (original === undefined) throw new Error("Original RAM root not registered");
        current.entities.set(current.root, { ...original, version: 2n });
      } else
        current.listings.set(
          payloadRoot,
          change === "missing"
            ? []
            : change === "repeat"
              ? [Buffer.from("0.blob"), Buffer.from("0.blob")]
              : change === "added"
                ? [Buffer.from("0.blob"), Buffer.from("extra")]
                : [change === "non-ascii" ? Buffer.from("中文") : {}],
        );
      await expect(capture.verifySources()).rejects.toThrow(
        change === "version"
          ? "原差异捕获终核发现工作区版本变化"
          : /opaque payload名称集合已变化|payload名称缺失/,
      );
      expect(capture.hasActiveWork).toBe(false);
      expect(current.dirs.every((dir) => dir.closed && dir.closes === 1)).toBe(true);
    }
  });
});
