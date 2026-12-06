import type { BigIntStats, Dir } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ownedFileFacts } from "../src/ant/file-version.js";
import { HuntCandidateVerification } from "../src/ant/hunt-candidate-verification.js";
import type { HuntMergeNode } from "../src/ant/hunt-filesystem-three-way.js";
import { HuntSnapshotIO } from "../src/ant/hunt-snapshot-io.js";
import type { Held } from "../src/ant/hunt-snapshot-io.js";

const ports = vi.hoisted(() => ({
  lstat: vi.fn(),
  opendir: vi.fn(),
  readlink: vi.fn(() => {
    throw new Error("No link IO is admitted by this RAM candidate fixture");
  }),
}));
vi.mock("node:fs/promises", () => ports);

const names = ["ascii.txt", "中文.txt", "emoji-😀.txt"] as const;
type Shape = "node" | "bun" | "view";
type Fixture = {
  root: string;
  verification: HuntCandidateVerification;
  physical: HuntSnapshotIO;
  nodes: readonly HuntMergeNode[];
  handles: Set<Held>;
  operations: Set<Promise<unknown>>;
  failures: unknown[];
  dirs: { closed: boolean; reads: number; closes: number }[];
  change(next: unknown[]): void;
  changeRootVersion(): void;
};
const fixtures: Fixture[] = [];

function bytes(name: string, shape: Shape): unknown {
  const value = Buffer.from(name);
  if (shape === "node") return { name: value };
  if (shape === "bun") return value;
  const storage = new Uint8Array(value.length + 2);
  storage[0] = 0xff;
  storage.set(value, 1);
  storage[storage.length - 1] = 0xff;
  return storage.subarray(1, -1); // Invalid bytes outside the original view must stay unread.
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
  } as unknown as BigIntStats; // Only the exact original metadata/type ports are substituted.
}

function fixture(items: unknown[]): Fixture {
  const root = resolve("/candidate-ram-root");
  const metadata = new Map<string, BigIntStats>([[root, stat(true, 1)]]);
  for (const [index, name] of names.entries())
    metadata.set(join(root, name), stat(false, index + 2));
  const nodes: readonly HuntMergeNode[] = [".", ...names].map((path) => ({
    path,
    type: path === "." ? "directory" : "file",
    mode: String(path === "." ? 0o40755 : 0o100644),
    source: null,
    bytes: 0,
    sha256: path === "." ? null : "0".repeat(64),
    comparisonSHA256: path === "." ? null : "0".repeat(64),
    targetBytes: null,
  }));
  const handles = new Set<Held>();
  const operations = new Set<Promise<unknown>>();
  const failures: unknown[] = [];
  const dirs: Fixture["dirs"] = [];
  let listing = items;
  let stats = 0;
  const guard = (): void => {
    if (dirs.length > 4 || stats > 16 || dirs.reduce((sum, dir) => sum + dir.reads, 0) > 32)
      throw new Error("RAM candidate fixture budget exceeded");
  };
  const physical = new HuntSnapshotIO({
    handles,
    operations,
    guard,
    notify: () => undefined,
    rejectIO: (_original, error) => failures.push(error),
    rejectClose: (error) => failures.push(error),
  });
  ports.lstat.mockImplementation(async (path: string, options: unknown) => {
    if (++stats > 16) throw new Error("RAM candidate metadata bound exceeded");
    expect(options).toEqual({ bigint: true });
    const value = metadata.get(path);
    if (value === undefined) throw new Error("Unowned RAM candidate metadata path");
    return value;
  });
  ports.opendir.mockImplementation(async (path: string, options: unknown) => {
    if (path !== root || dirs.length >= 4) throw new Error("Unowned RAM candidate directory");
    expect(options).toEqual({ encoding: "buffer", bufferSize: 1, recursive: false });
    const originalItems = [...listing];
    const state = { closed: false, reads: 0, closes: 0 };
    dirs.push(state);
    return {
      async read() {
        if (state.closed || state.reads >= 16) throw new Error("Original RAM read unavailable");
        return originalItems[state.reads++] ?? null;
      },
      async close() {
        if (state.closed) throw new Error("Original RAM candidate directory closed twice");
        state.closes++;
        state.closed = true;
      },
    } as unknown as Dir;
  });
  const verification = new HuntCandidateVerification({
    physical,
    completeModes: true,
    guard,
    facts: ownedFileFacts,
  });
  const result: Fixture = {
    root,
    verification,
    physical,
    nodes,
    handles,
    operations,
    failures,
    dirs,
    change: (next) => {
      listing = next;
    },
    changeRootVersion: () => {
      metadata.set(root, { ...stat(true, 1), mtimeNs: 2n });
    },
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
});

describe("DDD29 candidate original directory bytes", () => {
  it("seals and checks the same complete candidate digest for Node, Bun and byte subviews", async () => {
    const digests: string[] = [];
    for (const shape of ["node", "bun", "view"] as const) {
      const current = fixture(names.map((name) => bytes(name, shape)));
      const digest = await current.verification.seal(current.root, current.nodes, new Map());
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      const original = current.verification.rootFacts(current.root, digest);
      await current.verification.check(current.root, digest);
      expect(current.verification.rootFacts(current.root, digest)).toBe(original);
      expect(current.dirs).toHaveLength(2);
      digests.push(digest);
    }
    expect(new Set(digests).size).toBe(1);
  });

  it("keeps malformed byte, string, unknown and duplicate rejection with original close", async () => {
    for (const item of [Buffer.from([0xc3, 0x28]), "ascii.txt", { name: "ascii.txt" }, {}]) {
      const current = fixture([item]);
      await expect(
        current.verification.seal(current.root, current.nodes, new Map()),
      ).rejects.toThrow("候选目录名字缺完整UTF8原字节");
      expect(current.dirs).toEqual([{ closed: true, reads: 1, closes: 1 }]);
      expect(current.handles.size).toBe(0);
    }
    const repeated = fixture([bytes(names[0], "bun"), bytes(names[0], "bun")]);
    await expect(
      repeated.verification.seal(repeated.root, repeated.nodes, new Map()),
    ).rejects.toThrow("候选目录名字重复");
    expect(repeated.dirs).toEqual([{ closed: true, reads: 2, closes: 1 }]);
    expect(repeated.handles.size).toBe(0);
  });

  it("rejects changed members and versions while retaining the same sealed candidate identity", async () => {
    for (const change of ["added", "missing", "version"] as const) {
      const current = fixture(names.map((name) => bytes(name, "bun")));
      const digest = await current.verification.seal(current.root, current.nodes, new Map());
      const original = current.verification.rootFacts(current.root, digest);
      if (change === "version") current.changeRootVersion();
      else
        current.change(
          (change === "added" ? [...names, "added.txt"] : names.slice(1)).map((name) =>
            bytes(name, "bun"),
          ),
        );
      await expect(current.verification.check(current.root, digest)).rejects.toThrow(
        change === "version"
          ? "完整候选实体/原版本已变，checks失效"
          : "候选完整name集合已变，checks失效",
      );
      expect(current.verification.rootFacts(current.root, digest)).toBe(original);
      expect(original.mtimeNs).toBe(1n);
      expect(current.dirs).toHaveLength(change === "version" ? 1 : 2);
      expect(current.dirs.every((dir) => dir.closed && dir.closes === 1)).toBe(true);
    }
  });
});
