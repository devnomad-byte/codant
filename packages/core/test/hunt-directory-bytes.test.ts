import type { BigIntStats, Dir } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HuntSnapshotFilesystem } from "../src/ant/hunt-snapshot-filesystem.js";
import { HuntSnapshotIO } from "../src/ant/hunt-snapshot-io.js";
import type { Held } from "../src/ant/hunt-snapshot-io.js";
import { HuntSnapshotVerification } from "../src/ant/hunt-snapshot-verification.js";
import type { SnapshotEntry } from "../src/ant/hunt-snapshot-verification.js";
import type { HuntArtifactData } from "../src/ant/hunt-artifact.js";

const ports = vi.hoisted(() => ({
  lstat: vi.fn(),
  opendir: vi.fn(),
  realpath: vi.fn(),
  readlink: vi.fn(() => {
    throw new Error("No links are admitted by this RAM directory fixture");
  }),
}));
vi.mock("node:fs/promises", () => ports);

const names = ["ascii.txt", "中文.txt", "emoji-😀.txt"] as const;
type Fixture = {
  root: string;
  capture: HuntSnapshotFilesystem;
  verification: HuntSnapshotVerification;
  physical: HuntSnapshotIO;
  handles: Set<Held>;
  operations: Set<Promise<unknown>>;
  failures: unknown[];
  dirs: { closed: boolean; reads: number; closes: number }[];
  entries: Map<string, SnapshotEntry>;
  records: HuntArtifactData[];
  change(next: unknown[]): void;
};
const fixtures: Fixture[] = [];
type Shape = "node" | "bun" | "view";

function bytes(name: string, shape: Shape): unknown {
  const value = Buffer.from(name);
  if (shape === "node") return { name: value };
  if (shape === "bun") return value;
  const storage = new Uint8Array(value.length + 2);
  storage[0] = 0xff;
  storage.set(value, 1);
  storage[storage.length - 1] = 0xff;
  return storage.subarray(1, -1); // Outside bytes are intentionally invalid UTF-8.
}

function stat(directory: boolean, ino: number): BigIntStats {
  return {
    dev: 1n,
    ino: BigInt(ino),
    size: 0n,
    mtimeNs: 1n,
    ctimeNs: 1n,
    mode: directory ? 0o40755n : 0o100644n,
    uid: 1n,
    nlink: 1n,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  } as unknown as BigIntStats; // Exact metadata/type ports used by the real consumers.
}

function fixture(items: unknown[]): Fixture {
  const root = resolve("/snapshot-ram-source");
  const artifactDir = resolve("/snapshot-ram-artifact");
  const metadata = new Map<string, BigIntStats>([[root, stat(true, 1)]]);
  for (const [index, name] of names.entries())
    metadata.set(join(root, name), stat(false, index + 2));
  const handles = new Set<Held>();
  const operations = new Set<Promise<unknown>>();
  const failures: unknown[] = [];
  const dirs: { closed: boolean; reads: number; closes: number }[] = [];
  const entries = new Map<string, SnapshotEntry>();
  const records: HuntArtifactData[] = [];
  let listing = items;
  let visited = 0;
  let charged = 0;
  const physical = new HuntSnapshotIO({
    handles,
    operations,
    guard: () => {
      if (dirs.length > 4 || charged > 64 * 1024) throw new Error("RAM fixture budget exceeded");
    },
    notify: () => undefined,
    rejectIO: (_original, error) => failures.push(error),
    rejectClose: (error) => failures.push(error),
  });
  ports.lstat.mockImplementation(async (path: string) => {
    const value = metadata.get(path);
    if (value === undefined) throw new Error("Unowned RAM metadata path");
    return value;
  });
  ports.realpath.mockImplementation(async (path: string) => {
    if (path !== root) throw new Error("Unowned RAM realpath");
    return root;
  });
  ports.opendir.mockImplementation(async (path: string, options: unknown) => {
    if (path !== root) throw new Error("Unowned RAM directory");
    expect(options).toEqual({ encoding: "buffer", bufferSize: 1, recursive: false });
    const originalItems = [...listing];
    const state = { closed: false, reads: 0, closes: 0 };
    dirs.push(state);
    return {
      async read() {
        if (state.closed || state.reads > 16) throw new Error("Original RAM read not available");
        return originalItems[state.reads++] ?? null;
      },
      async close() {
        if (state.closed) throw new Error("Original RAM directory closed twice");
        state.closes++;
        state.closed = true;
      },
    } as unknown as Dir;
  });
  const facts = (value: BigIntStats): SnapshotEntry["facts"] => ({
    dev: value.dev,
    ino: value.ino,
    size: value.size,
    mtimeNs: value.mtimeNs,
    ctimeNs: value.ctimeNs,
    mode: value.mode,
    uid: value.uid,
    nlink: value.nlink,
  });
  const same = (a: SnapshotEntry["facts"], b: SnapshotEntry["facts"]): boolean =>
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.nlink === b.nlink;
  const boundary = async (path: string): Promise<void> => {
    if (path !== root && !path.startsWith(root + "/") && !path.startsWith(root + "\\"))
      throw new Error("RAM path escaped its original root");
  };
  const capture = new HuntSnapshotFilesystem({
    physical,
    entries,
    keys: new Set(),
    entities: new Set(),
    limits: { entries: 16, pathBytes: 4096, sourceBytes: 1024 },
    root: () => root,
    artifactDir: () => artifactDir,
    guard: () => {
      if (visited > 16) throw new Error("RAM visit bound exceeded");
    },
    incrementVisited: () => ++visited,
    sourceBytes: () => 0,
    addSourceBytes: () => {
      throw new Error("No links are admitted");
    },
    metadata: (size) => {
      charged += size;
      if (charged > 64 * 1024) throw new Error("RAM metadata bound exceeded");
    },
    facts,
    version: (value) => ({
      dev: String(value.dev),
      ino: String(value.ino),
      size: String(value.size),
      mtimeNs: String(value.mtimeNs),
      ctimeNs: String(value.ctimeNs),
      mode: String(value.mode),
      uid: String(value.uid),
      nlink: String(value.nlink),
    }),
    same,
    boundary,
    file: async (path) => {
      if (!metadata.has(path)) throw new Error("Unowned RAM payload");
      return {
        path: "payload/" + String(metadata.get(path)?.ino),
        bytes: 0,
        sha256: "0".repeat(64),
      };
    },
    record: async (record) => {
      if (records.length > 16) throw new Error("RAM record bound exceeded");
      records.push(record);
    },
  });
  const verification = new HuntSnapshotVerification({
    physical,
    entries,
    payloads: new Map(),
    same,
    boundary,
    checkManaged: async () => undefined, // No managed payload IO is admitted in this fixture.
  });
  const result = {
    root,
    capture,
    verification,
    physical,
    handles,
    operations,
    failures,
    dirs,
    entries,
    records,
    change: (next: unknown[]) => (listing = next),
  };
  fixtures.push(result);
  return result;
}

afterEach(async () => {
  for (const current of fixtures) {
    for (const held of current.handles) await current.physical.close(held);
    expect(current.handles.size).toBe(0);
    expect(current.operations.size).toBe(0);
    expect(current.failures).toEqual([]);
    expect(current.dirs.every((dir) => dir.closed && dir.closes === 1)).toBe(true);
    current.physical.assertSettled(undefined, undefined);
  }
  fixtures.length = 0;
  ports.lstat.mockReset();
  ports.opendir.mockReset();
  ports.realpath.mockReset();
});

describe("DDD29 original directory bytes", () => {
  it("captures and verifies Node names and Bun original bytes, including only the Uint8Array view", async () => {
    for (const shape of ["node", "bun", "view"] as const) {
      const current = fixture(names.map((name) => bytes(name, shape)));
      await current.capture.walk(current.root);
      expect(current.entries.get(current.root)?.names).toEqual(new Set(names));
      const captured = current.records.filter((record) => record.kind === "snapshot-entry");
      expect(captured.map((record) => record.path)).toEqual([...names, "."]);
      for (const record of captured)
        expect(Buffer.from(record.pathBytes, "base64").toString("utf8")).toBe(record.path);
      await current.verification.verify();
      expect(current.dirs).toHaveLength(2);
    }
  });

  it("rejects malformed UTF8, string and unknown shapes while closing the original Dir", async () => {
    for (const item of [Buffer.from([0xc3, 0x28]), "ascii.txt", { name: "ascii.txt" }, {}]) {
      const current = fixture([item]);
      await expect(current.capture.walk(current.root)).rejects.toThrow(
        "原目录路径不能无损表达为UTF8",
      );
      expect(current.dirs).toEqual([{ closed: true, reads: 1, closes: 1 }]);
      expect(current.records).toEqual([]);
      expect(current.handles.size).toBe(0);
    }
  });

  it("still rejects added, repeated and missing members during original final verification", async () => {
    for (const changed of [
      [...names, "added.txt"],
      [names[0], names[0], ...names.slice(1)],
      names.slice(1),
    ]) {
      const current = fixture(names.map((name) => bytes(name, "bun")));
      await current.capture.walk(current.root);
      current.change(changed.map((name) => bytes(name, "bun")));
      await expect(current.verification.verify()).rejects.toThrow(
        /原目录最终集合变化|原完整目录集合或版本未确认/,
      );
      expect(current.entries.get(current.root)?.names).toEqual(new Set(names));
      expect(current.dirs).toHaveLength(2);
      expect(current.dirs.every((dir) => dir.closed && dir.closes === 1)).toBe(true);
    }
  });
});
