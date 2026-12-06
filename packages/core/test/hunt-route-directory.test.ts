import { createHash } from "node:crypto";
import { realpath as callbackRealpath } from "node:fs";
import type { BigIntStats } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

import {
  ownedFileFacts,
  sameOwnedFileMetadata,
  samePathRouteMetadata,
} from "../src/ant/file-version.js";
import { HuntExecutionFilesystem } from "../src/ant/hunt-execution-filesystem.js";
import type { GitMetadataDescriptor, GitRepositoryContext } from "../src/ant/hunt-git-context.js";
import type { GitConfigSource } from "../src/ant/hunt-git-inputs.js";
import type { HuntGit } from "../src/ant/hunt-git.js";
import { HuntSnapshotInputs } from "../src/ant/hunt-snapshot-inputs.js";
import { HuntSnapshotIO, type Held } from "../src/ant/hunt-snapshot-io.js";
import { HuntSnapshotLayout } from "../src/ant/hunt-snapshot-layout.js";
import { HuntSnapshotMetadata } from "../src/ant/hunt-snapshot-metadata.js";
import { HuntSnapshotObjects, type GitObjectsData } from "../src/ant/hunt-snapshot-objects.js";
import { SnapshotSource } from "../src/ant/hunt-snapshot-source.js";
import { filesystemPathKey } from "../src/platform.js";
import * as platform from "../src/platform.js";
import type * as Platform from "../src/platform.js";

// Only the external ownership query is replaced. No ACL mutation or native helper is invoked.
vi.mock("../src/platform.js", async (original) => ({
  ...(await original<typeof Platform>()),
  assertGitSourceOwnership: async () => {},
}));

const headBytes = "ref: refs/heads/fixture\n";
const configBytes = "[core]\nrepositoryformatversion = 0\n";
const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture();
  try {
    await run(f);
  } finally {
    await f.close();
  }
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codant-route-directory-")));
  const identity = await lstat(root, { bigint: true });
  const workspace = join(root, "workspace"),
    repository = join(root, "repository");
  const marker = join(workspace, ".git"),
    head = join(repository, "HEAD"),
    config = join(repository, "config");
  const handles = new Set<Held>(),
    operations = new Set<Promise<unknown>>();
  const failures: unknown[] = [];
  const retained = new Set<Promise<unknown>>();
  const physical = new HuntSnapshotIO({
    handles,
    operations,
    guard() {},
    notify() {},
    rejectIO: (_original, error) => failures.push(error),
    rejectClose: (error) => failures.push(error),
  });
  const inside = (path: string): void => {
    const part = relative(root, path);
    if (
      !isAbsolute(path) ||
      part === "" ||
      part === ".." ||
      part.startsWith(".." + sep) ||
      isAbsolute(part)
    )
      throw new Error("test write/move escaped its new fixture");
  };
  for (const path of [workspace, join(repository, "objects", "info"), join(root, "capture")]) {
    inside(path);
    await mkdir(path, { recursive: true });
  }
  for (const [path, bytes] of [
    [marker, "gitdir: ../repository\n"],
    [head, headBytes],
    [config, configBytes],
  ] as const) {
    inside(path);
    await writeFile(path, bytes, { flag: "wx" });
  }
  // Old fixture-only timestamps make the later real mkdir change observable on coarse filesystems.
  for (const path of [root, repository])
    await utimes(path, new Date(2000, 0, 1), new Date(2000, 0, 1));
  const read = async (
    path: string,
    facts: BigIntStats,
    bytes: Buffer,
    boundary: () => Promise<void>,
  ) => {
    inside(path);
    const held = await physical.acquire(() => open(path, "r"));
    try {
      const file = await held.opening;
      if (!("readFile" in file)) throw new Error("test read expected original file FD");
      await boundary();
      const check = async (): Promise<void> => {
        expect(
          sameOwnedFileMetadata(
            ownedFileFacts(facts),
            await physical.io(() => file.stat({ bigint: true })),
          ),
        ).toBe(true);
        expect(
          sameOwnedFileMetadata(
            ownedFileFacts(facts),
            await physical.io(() => lstat(path, { bigint: true })),
          ),
        ).toBe(true);
      };
      await check();
      const actual = await physical.io(() => file.readFile());
      expect(actual.length).toBe(bytes.length);
      bytes.set(actual);
      await check();
      await boundary();
      return { bytes: actual.length, sha256: digest(actual) };
    } finally {
      await physical.close(held);
    }
  };
  const common = {
    physical,
    guard() {},
    facts: ownedFileFacts,
    same: sameOwnedFileMetadata,
    metadata() {},
    reserve() {},
    readConfig: read,
    record: async () => {},
  };
  const layout = new HuntSnapshotLayout({ ...common, root: () => workspace });
  const captureRoutes = async () => {
    const deadline = Date.now() + 30000;
    const source = await layout.discover({
      sourceRoot: workspace,
      originalCwd: workspace,
      guard() {},
      deadline: () => deadline,
      ownerRules: async () => ({ home: undefined, windows: false }),
    });
    if (source.mode !== "git-candidate") throw new Error("fixture gitfile was not discovered");
    const descriptor: GitMetadataDescriptor = Object.freeze({
      purpose: "head",
      sourcePath: head,
      privatePath: "common/HEAD",
      allowDirectory: false,
      source,
    });
    const assertDescriptor = (value: GitMetadataDescriptor): void => {
      expect(value).toBe(descriptor);
    };
    const assertSource = (value: GitConfigSource): void => {
      expect(value).toBe(source);
      layout.assertCurrent(source);
    };
    // Issuer identity is a port substitute; each component must perform its own real route checks.
    const git = {
      assertMetadataDescriptor: assertDescriptor,
      assertMetadataDescriptorCurrent: assertDescriptor,
      assertMetadataTargetPath(value: GitMetadataDescriptor, path: string) {
        assertDescriptor(value);
        expect(path).toBe(head);
      },
      assertConfigSource: assertSource,
      assertConfigSourceCurrent(value: GitConfigSource) {
        assertSource(value);
        return source;
      },
    } as unknown as HuntGit;
    const metadata = new HuntSnapshotMetadata({
      ...common,
      initialize: async () => {},
      beginRetain() {},
      read,
    });
    const inputs = new HuntSnapshotInputs({
      ...common,
      root: () => workspace,
      initialize: async () => {},
      beginRetain() {},
      reserveSourceBytes() {},
      version: (facts) => ({
        dev: String(facts.dev),
        ino: String(facts.ino),
        size: String(facts.size),
        mtimeNs: String(facts.mtimeNs),
        ctimeNs: String(facts.ctimeNs),
      }),
      checkLayout: async () => {
        layout.assertCurrent(source);
      },
      file: async () => {
        throw new Error("configuration-only test does not retain index files");
      },
      limits: { pathBytes: 4096, metadataBytes: 32 * 1024 * 1024 },
    });
    const capturedMetadata = await metadata.capture(git, descriptor);
    const capturedConfig = await inputs.captureConfig(git, source);
    return { source, descriptor, git, metadata, inputs, capturedMetadata, capturedConfig };
  };
  return {
    root,
    workspace,
    repository,
    marker,
    head,
    config,
    inside,
    physical,
    layout,
    read,
    captureRoutes,
    assertSettled() {
      expect({
        handles: handles.size,
        operations: operations.size,
        retained: retained.size,
      }).toEqual({ handles: 0, operations: 0, retained: 0 });
    },
    hold<T>(promise: Promise<T>): Promise<T> {
      retained.add(promise);
      void promise.then(
        () => retained.delete(promise),
        () => retained.delete(promise),
      );
      return promise;
    },
    async close() {
      await Promise.allSettled([...retained, ...operations]);
      this.assertSettled();
      expect(failures).toEqual([]);
      const actual = await lstat(root, { bigint: true });
      if (
        filesystemPathKey(await realpath(root)) !== filesystemPathKey(root) ||
        actual.isSymbolicLink() ||
        !actual.isDirectory() ||
        actual.dev !== identity.dev ||
        actual.ino !== identity.ino
      )
        throw new Error("new fixture cleanup root identity changed");
      await rm(root, { recursive: true });
    },
  };
}

describe("route-directory identity versus captured directory contents", () => {
  it("keeps original Layout/Metadata/Inputs proofs through sibling mkdir, but rejects file drift", async () => {
    await withFixture(async (f) => {
      const c = await f.captureRoutes();
      const before = [
        await lstat(f.root, { bigint: true }),
        await lstat(f.repository, { bigint: true }),
      ];
      const proofs = JSON.stringify([
        c.source.proof,
        c.capturedMetadata.proof,
        c.capturedConfig.proof,
      ]);
      for (const parent of [f.root, f.repository]) {
        const sibling = join(parent, "second-worker");
        f.inside(sibling);
        await mkdir(sibling);
      }
      for (const [index, path] of [f.root, f.repository].entries()) {
        const original = before[index];
        if (original === undefined) throw new Error("missing original ancestor facts");
        const now = await lstat(path, { bigint: true });
        expect(sameOwnedFileMetadata(ownedFileFacts(original), now)).toBe(false);
        expect(samePathRouteMetadata(ownedFileFacts(original), now)).toBe(true);
      }
      await f.layout.check();
      await c.metadata.check();
      await c.inputs.verifyConfigs(c.git, c.source);
      await expect(c.metadata.capture(c.git, c.descriptor)).resolves.toBe(c.capturedMetadata);
      await expect(c.inputs.captureConfig(c.git, c.source)).resolves.toBe(c.capturedConfig);
      expect(
        JSON.stringify([c.source.proof, c.capturedMetadata.proof, c.capturedConfig.proof]),
      ).toBe(proofs);
      expect(c.capturedMetadata.bytes.toString()).toBe(headBytes);
      expect(c.capturedConfig.bytes.toString()).toBe(configBytes);
      // Only this fixture's already-closed files change; no original facts are refreshed.
      f.assertSettled();
      await writeFile(f.marker, "gitdir: ../different-repository\n");
      await writeFile(f.head, "ref: refs/heads/changed\n");
      await writeFile(f.config, "[core]\nrepositoryformatversion = 1\nchanged = true\n");
      await expect(f.layout.check()).rejects.toThrow("布局positive/negative实体或版本变化");
      await expect(c.metadata.check()).rejects.toThrow("metadata实体、版本或link文本变化");
      await expect(c.inputs.verifyConfigs(c.git, c.source)).rejects.toThrow(
        "配置原文件版本终核变化",
      );
    });
  });

  it("still rejects another directory inode and changed mode/owner facts", async () => {
    await withFixture(async (f) => {
      const c = await f.captureRoutes();
      const original = await lstat(f.repository, { bigint: true });
      const facts = ownedFileFacts(original);
      // Permission comparisons only: do not change ACLs, ownership or system permissions.
      expect(samePathRouteMetadata({ ...facts, mode: facts.mode ^ 0o200n }, original)).toBe(false);
      expect(samePathRouteMetadata({ ...facts, uid: facts.uid + 1n }, original)).toBe(false);
      f.assertSettled();
      const parked = join(f.root, "retained-original-repository");
      f.inside(await realpath(f.repository));
      f.inside(parked);
      expect(dirname(parked)).toBe(f.root);
      await rename(f.repository, parked);
      await mkdir(f.repository);
      await writeFile(f.head, headBytes, { flag: "wx" });
      await writeFile(f.config, configBytes, { flag: "wx" });
      expect((await lstat(f.repository, { bigint: true })).ino).not.toBe(original.ino);
      await expect(f.layout.check()).rejects.toThrow("布局positive/negative实体或版本变化");
      await expect(c.metadata.check()).rejects.toThrow("metadata实体、版本或link文本变化");
      await expect(c.inputs.verifyConfigs(c.git, c.source)).rejects.toThrow(
        "配置原祖先或路径义务终核变化",
      );
    });
  });

  it("allows an unenumerated object-route sibling but keeps enumerated membership strict", async () => {
    await withFixture(async (f) => {
      const c = await f.captureRoutes();
      const source = new SnapshotSource({
        sourceRoot: f.workspace,
        signal: new AbortController().signal,
        assertCurrent() {},
        progress() {},
        sourceCapture: {
          kind: "git-read",
          directory: join(f.root, "capture"),
          excludedPath: () => undefined,
          append: async () => {},
        },
      });
      const context = Object.freeze({
        layout: c.source,
        compatObjectMap: null,
      }) as GitRepositoryContext;
      const records: GitObjectsData[] = [];
      const objects = new HuntSnapshotObjects({
        source: () => source,
        physical: f.physical,
        initialize: async () => {},
        guard() {},
        ownership: async () => {},
        assertContext: (value) => {
          expect(value).toBe(context);
        },
        metadata() {},
        reserveRAM() {},
        beginRetain() {},
        holdRetain: (promise) => f.hold(promise),
        checkPrivate: async () => {},
        record: async (data) => {
          records.push(data);
        },
        streamFile: async () => {
          throw new Error("empty object-directory fixture has no payload files");
        },
        readRAM: async () => {
          throw new Error("fixture has no alternates file");
        },
      });
      const captured = await objects.capture(context);
      expect(captured.files).toHaveLength(0);
      expect(records).toHaveLength(1);
      expect(records[0]?.directories.map((entry) => entry.path)).toEqual([
        join(f.repository, "objects"),
        join(f.repository, "objects", "info"),
      ]);
      const sibling = join(f.repository, "another-worker");
      f.inside(sibling);
      await mkdir(sibling);
      await captured.check();
      captured.assert();
      f.assertSettled();
      const member = join(f.repository, "objects", "new-member");
      f.inside(member);
      await writeFile(member, "new captured-directory member", { flag: "wx" });
      // check may reject synchronously at the original source-version gate before enumerating again.
      await expect(Promise.resolve().then(() => captured.check())).rejects.toThrow(
        /原object.*变化/u,
      );
      expect(records).toHaveLength(1);
    });
  });
});

it("object hot liveness retains full layout settlement and post-IO cancellation", async () => {
  for (const scenario of ["layout", "cancel"] as const) {
    await withFixture(async (f) => {
      const payloadPath = join(f.repository, "objects", "fixture-object");
      f.inside(payloadPath);
      await writeFile(payloadPath, "bounded object input\n", { flag: "wx" });
      const c = await f.captureRoutes(),
        controller = new AbortController(),
        cancelled = new Error("original object read cancelled after real IO"),
        guard = vi.fn(() => controller.signal.throwIfAborted()),
        layoutChecks = vi.spyOn(f.layout, "assert");
      let cancelAfterIO = false;
      const source = new SnapshotSource({
        sourceRoot: f.workspace,
        signal: controller.signal,
        assertCurrent: guard,
        progress() {},
        sourceCapture: {
          kind: "git-read",
          directory: join(f.root, "capture"),
          excludedPath: () => undefined,
          append: async () => {},
        },
      });
      const context = Object.freeze({
        layout: c.source,
        compatObjectMap: null,
      }) as GitRepositoryContext;
      const records: GitObjectsData[] = [];
      // Private-retention/issuer ports are substituted; route, bytes, original FDs and layout are real.
      const objects = new HuntSnapshotObjects({
        source: () => source,
        physical: f.physical,
        initialize: async () => {},
        guard,
        ownership: async () => {},
        assertContext(value) {
          guard();
          expect(value).toBe(context);
          f.layout.assertCurrent(value.layout);
        },
        metadata() {},
        reserveRAM() {},
        beginRetain() {},
        holdRetain: (promise) => f.hold(promise),
        checkPrivate: async () => {
          if (!cancelAfterIO) return;
          await f.physical.io(() => lstat(f.config, { bigint: true }));
          controller.abort(cancelled);
        },
        record: async (data) => {
          records.push(data);
        },
        streamFile: async (path, facts, input) => {
          const bytes = Buffer.alloc(Number(facts.size));
          return { path, ...(await f.read(path, facts, bytes, input.boundary)) };
        },
        readRAM: async () => {
          throw new Error("fixture has no alternates file");
        },
      });
      try {
        const captured = await objects.capture(context),
          file = captured.files[0];
        expect(captured.files).toHaveLength(1);
        if (file === undefined) throw new Error("actual retained object input missing");
        expect(file.payload.sha256).toBe(digest(Buffer.from("bounded object input\n")));
        layoutChecks.mockClear();
        guard.mockClear();
        captured.assertCurrent();
        objects.assertFileCurrent(file);
        captured.assertCurrent();
        expect(guard.mock.calls.length).toBeGreaterThanOrEqual(3);
        expect(layoutChecks).not.toHaveBeenCalled();
        captured.assert();
        objects.assertFile(file);
        expect(layoutChecks).toHaveBeenCalledTimes(2);
        if (scenario === "layout") {
          f.inside(f.marker);
          await writeFile(f.marker, "gitdir: ../repository\n# changed original descriptor\n");
          expect(() => captured.assert()).toThrow(/原布局/u);
          expect(() => objects.assertFile(file)).toThrow(/原布局/u);
          await expect(Promise.resolve().then(() => captured.check())).rejects.toThrow(/原布局/u);
        } else {
          cancelAfterIO = true;
          await expect(captured.check()).rejects.toBe(cancelled);
          expect(controller.signal.aborted).toBe(true);
          expect(() => captured.assertCurrent()).toThrow(cancelled);
        }
        expect(records).toHaveLength(1);
        f.assertSettled();
      } finally {
        layoutChecks.mockRestore();
      }
    });
  }
});

async function discoverLayout(f: Awaited<ReturnType<typeof fixture>>) {
  const deadline = Date.now() + 30000;
  const source = await f.layout.discover({
    sourceRoot: f.workspace,
    originalCwd: f.workspace,
    guard() {},
    deadline: () => deadline,
    ownerRules: async () => ({ home: undefined, windows: false }),
  });
  if (source.mode !== "git-candidate") throw new Error("fixture descriptor was not discovered");
  return source;
}

describe("linear descriptor route", () => {
  it("captures deep gitfile and commondir with linearly bounded real IO", async () => {
    const measure = async (depth: number): Promise<number> => {
      let calls = 0;
      await withFixture(async (f) => {
        const parts = Array.from({ length: depth }, (_, index) => `d${index}`);
        const git = join(f.root, "deep-git", ...parts),
          common = join(f.root, "deep-common", ...parts);
        for (const path of [git, common]) {
          f.inside(path);
          await mkdir(path, { recursive: true });
        }
        await writeFile(f.marker, `gitdir: ${git}\n`);
        await writeFile(join(git, "commondir"), `${common}\n`, { flag: "wx" });
        const io = vi.spyOn(f.physical, "io");
        try {
          const source = await discoverLayout(f);
          expect(source.gitDir).toBe(await realpath(git));
          expect(source.commonDir).toBe(await realpath(common));
          expect(source.proof.files.map((file) => file.purpose).sort()).toEqual([
            "commondir",
            "gitfile",
          ]);
          await f.layout.check();
          calls = io.mock.calls.length;
          f.assertSettled();
        } finally {
          io.mockRestore();
        }
      });
      return calls;
    };
    const shallow = await measure(3),
      deep = await measure(15);
    expect(shallow).toBeGreaterThan(0);
    expect(deep).toBeGreaterThan(shallow);
    // Whole-capture upper bound, not an exact implementation-call snapshot. The old prefix/ancestor
    // triangular traversal exceeds this; both descriptors still perform all actual filesystem reads.
    expect(deep - shallow).toBeLessThanOrEqual(36 * (15 - 3));
  });

  it("rejects an actual regular file before .. even when the normalized target exists", async () => {
    await withFixture(async (f) => {
      const blocked = join(f.root, "file-not-directory");
      f.inside(blocked);
      await writeFile(blocked, "fixture blocker", { flag: "wx" });
      const literal = `${blocked}${sep}..${sep}repository`;
      await writeFile(f.marker, `gitdir: ${literal}\n`);
      expect((await lstat(f.repository)).isDirectory()).toBe(true);
      await expect(discoverLayout(f)).rejects.toThrow("原布局目标并非实际目录");
    });
  });

  it("preserves native link/.. routing and rejects link text or absent-target drift", async () => {
    await withFixture(async (f) => {
      const parent = join(f.root, "route"),
        physical = join(f.root, "physical");
      const link = join(parent, "linked"),
        branch = join(physical, "branch"),
        changed = join(physical, "changed");
      for (const path of [join(parent, "target"), join(physical, "target"), branch, changed]) {
        f.inside(path);
        await mkdir(path, { recursive: true });
      }
      const kind = process.platform === "win32" ? "junction" : "dir";
      try {
        await symlink(branch, link, kind);
      } catch (error) {
        throw new Error(
          "linear descriptor route 未验证：无法创建本次fixture的目录链接，不降低为普通目录",
          { cause: error },
        );
      }
      const literal = `${link}${sep}..${sep}target`;
      // Use the native resolver's actual host semantics, never path.normalize to predict link/...
      const expected = await promisify(callbackRealpath.native)(literal);
      f.inside(expected);
      await writeFile(f.marker, `gitdir: ${literal}\n`);
      const source = await discoverLayout(f);
      expect(source.gitDir).toBe(expected);
      const originalText = await readlink(link, { encoding: "buffer" });
      expect(source.proof.entries.find((entry) => entry.path === link)?.linkSHA256).toBe(
        digest(originalText),
      );
      await f.layout.check();
      f.assertSettled();
      const parked = join(parent, "retained-original-link");
      f.inside(link);
      f.inside(parked);
      f.inside(await realpath(link));
      await rename(link, parked);
      await symlink(changed, link, kind);
      expect((await readlink(link, { encoding: "buffer" })).equals(originalText)).toBe(false);
      expect(await promisify(callbackRealpath.native)(literal)).toBe(expected);
      await expect(f.layout.check()).rejects.toThrow("布局positive/negative实体或版本变化");
    });
    await withFixture(async (f) => {
      const source = await discoverLayout(f);
      const target = join(f.root, "previously-absent-ref-root");
      f.inside(target);
      const retained = await f.layout.refRoot(
        source,
        `..${sep}previously-absent-ref-root`,
        "common/refs",
        false,
      );
      retained.assert();
      await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
      f.assertSettled();
      await mkdir(target);
      expect(() => retained.assert()).toThrow("布局positive/negative实体或版本变化");
    });
  });
});

it("batched execution root authorization keeps every real entity and renews on the next call", async () => {
  // Only private-owner inspection is substituted here; all directory identities and original FD IO
  // are real. This new group never invokes the existing fixture's Git/native helper journeys.
  const privacy = vi.spyOn(platform, "assertPrivateRuntimePath").mockResolvedValue(undefined);
  try {
    await withFixture(async (f) => {
      const signal = new AbortController();
      const runtimeGuard = vi.fn(() => signal.signal.throwIfAborted());
      const filesystem = new HuntExecutionFilesystem({
        artifactRoot: f.root,
        physical: f.physical,
        guard: () => signal.signal.throwIfAborted(),
        runtimeGuard,
        facts: ownedFileFacts,
        metadata() {},
        assertEntry() {
          throw new Error("root assertion must not read a working-tree entry");
        },
      });
      const first = await filesystem.directory(join(f.root, "first-execution"));
      const second = await filesystem.directory(join(f.root, "second-execution"));
      const original = await lstat(second, { bigint: true });
      expect(privacy).toHaveBeenCalledTimes(2);
      const proof = join(first, "proof.txt");
      f.inside(proof);
      const held = await f.physical.acquire(() => open(proof, "wx", 0o600));
      try {
        const file = await held.opening;
        if (!("writeFile" in file)) throw new Error("new fixture expected its original file FD");
        await f.physical.io(() => file.writeFile("batch roots fixture\n"));
        runtimeGuard.mockClear();
        filesystem.assertRoots([first, second]);
        expect(runtimeGuard).toHaveBeenCalledTimes(1);
        filesystem.assertRoots([first, second]);
        expect(runtimeGuard).toHaveBeenCalledTimes(2);
      } finally {
        await f.physical.close(held);
      }
      f.assertSettled();
      const parked = join(f.root, "retained-second-execution");
      f.inside(await realpath(second));
      f.inside(parked);
      await rename(second, parked);
      await mkdir(second);
      expect((await lstat(second, { bigint: true })).ino).not.toBe(original.ino);
      expect(() => filesystem.assertRoot(first)).not.toThrow();
      runtimeGuard.mockClear();
      expect(() => filesystem.assertRoots([first, second])).toThrow("原实体已变化");
      expect(runtimeGuard).toHaveBeenCalledTimes(1);
      const cancelled = new Error("original batch authority was cancelled");
      signal.abort(cancelled);
      let caught: unknown;
      try {
        filesystem.assertRoots([first, second]);
      } catch (cause) {
        caught = cause;
      }
      expect(caught).toBe(cancelled);
      expect(runtimeGuard).toHaveBeenCalledTimes(2);
      f.assertSettled();
    });
  } finally {
    privacy.mockRestore();
  }
});
